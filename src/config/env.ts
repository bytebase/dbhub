import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

import { parsePort } from "./port.js";
import { resolveSSHHost } from "./ssh.js";
import { type CliOptions, rejectRemovedEnvVars } from "./cli-options.js";
import { CONNECTOR_TYPES, DATABASES, connectorTypeForScheme, isConnectorType } from "../connectors/databases.js";
import type { ConfigInput, SourceConfig, SSHConfig } from "../types/config.js";
import { loadTomlConfig } from "./toml-loader.js";
import { obfuscateDSNPassword, parseConnectionInfoFromDSN } from "../utils/dsn-obfuscate.js";
import { SafeURL, bracketIPv6 } from "../utils/safe-url.js";
import { buildSqliteDSN, normalizeSqliteDsn, resolveSqliteFilePath } from "../utils/sqlite-dsn.js";
import { buildDuckdbDSN, isDuckdbRemoteTarget, normalizeDuckdbDsn } from "../utils/duckdb-dsn.js";
import { isMongodbDsn } from "../utils/mongodb-dsn.js";

// Development prefers .env.local. For each filename the working directory
// wins over the package root. dotenv leaves exported values in place.
function loadEnvFiles(): string | undefined {
  const development = process.env.NODE_ENV === "development" || process.argv[1]?.includes("tsx");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  for (const name of development ? [".env.local", ".env"] : [".env"]) {
    for (const dir of [process.cwd(), root]) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      dotenv.config({ path: file });
      rejectRemovedEnvVars();
      return name;
    }
  }
}

/**
 * Build DSN from individual environment variables
 * Returns the constructed DSN or null if required variables are missing
 */
export function buildDSNFromEnvParams(): { dsn: string; source: string } | null {
  const { DB_TYPE, DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT } = process.env;
  if (!DB_TYPE || !DB_NAME) return null;

  const source = "individual environment variables";
  const type = DB_TYPE.toLowerCase();
  if (type === "sqlite") {
    return { dsn: buildSqliteDSN(resolveSqliteFilePath(DB_NAME)), source };
  }
  if (type === "duckdb") {
    const database = isDuckdbRemoteTarget(DB_NAME) ? DB_NAME : resolveSqliteFilePath(DB_NAME);
    return { dsn: buildDuckdbDSN(database), source };
  }

  if (!DB_HOST || !DB_USER || !DB_PASSWORD) return null;

  // Only postgresql is interchangeable with its canonical name. rediss and
  // mongodb+srv carry connection options and require a complete DSN.
  const protocol = type === DATABASES.postgres.alias ? "postgres" : type;
  if (!isConnectorType(protocol)) {
    const supported = [...CONNECTOR_TYPES, DATABASES.postgres.alias];
    throw new Error(`Unsupported DB_TYPE: ${DB_TYPE}. Supported types: ${supported.join(", ")}`);
  }

  const port = DB_PORT ? parsePort(DB_PORT, "DB_PORT") : DATABASES[protocol].port;
  const credentials = `${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD)}`;
  const dsn = `${protocol}://${credentials}@${bracketIPv6(DB_HOST)}:${port}/${encodeURIComponent(DB_NAME)}`;
  return { dsn, source };
}

// Check the inherited environment before loading a file so DB_* there
// takes precedence over a DSN in the file and the startup label is accurate.
export function resolveDSN(args: CliOptions): { dsn: string; source: string } | null {
  const { value: dsn, source } = args.resolve("dsn");
  if (dsn) return { dsn, source };
  const params = buildDSNFromEnvParams();
  if (params) return params;

  const file = loadEnvFiles();
  if (!file) return null;
  if (process.env.DSN) return { dsn: process.env.DSN, source: `${file} file` };
  const fromFile = buildDSNFromEnvParams();
  return fromFile ? { dsn: fromFile.dsn, source: `${file} file (individual parameters)` } : null;
}

/** Command-line SSH options override the environment, then the matching Host stanza. */
export function resolveSSHConfig(args: CliOptions): SSHConfig | undefined {
  const host = args.get("ssh-host");
  if (!host) return;
  const key = args.get("ssh-key");
  const settings: SSHConfig = {
    ssh_port: args.get("ssh-port"),
    ssh_user: args.get("ssh-user"),
    ssh_password: args.get("ssh-password"),
    ssh_key: key,
    ssh_key_discovered: key ? false : undefined,
    ssh_passphrase: args.get("ssh-passphrase"),
    ssh_agent: args.get("ssh-agent"),
    ssh_proxy_jump: args.get("ssh-proxy-jump"),
    ssh_keepalive_interval: args.get("ssh-keepalive-interval"),
    ssh_keepalive_count_max: args.get("ssh-keepalive-count-max"),
    ssh_host_key_fingerprint: args.get("ssh-host-key-fingerprint"),
  };
  return { ...settings, ...resolveSSHHost(host, settings) };
}

function singleSource(dsn: string, id: string): SourceConfig {
  // A MongoDB seed list is not a URL. Its scheme is enough for routing.
  let protocol: string;
  try {
    protocol = isMongodbDsn(dsn) ? "mongodb" : new SafeURL(dsn).protocol.replace(":", "");
  } catch {
    throw new Error(
      `Invalid DSN format: ${obfuscateDSNPassword(dsn)}. Expected format: protocol://[user[:password]@]host[:port]/database`
    );
  }
  const type = connectorTypeForScheme(protocol);
  if (!type) throw new Error(`Unsupported database type in DSN: ${protocol}`);

  // Resolve relative paths before the startup table and API see them.
  try {
    if (type === "sqlite") dsn = normalizeSqliteDsn(dsn);
    if (type === "duckdb") dsn = normalizeDuckdbDsn(dsn);
  } catch (error) {
    throw new Error(
      `Invalid ${DATABASES[type].name} DSN: ${error instanceof Error ? error.message : String(error)}. ` +
        `Expected format: ${DATABASES[type].sampleDSN}`
    );
  }

  return { ...parseConnectionInfoFromDSN(dsn), id, type, dsn };
}

interface SourceConfigs extends ConfigInput {
  source: string;
  /** Only the TOML path selected at startup is watched for changes. */
  configPath?: string;
}

export async function resolveSourceConfigs(args: CliOptions): Promise<SourceConfigs | null> {
  rejectRemovedEnvVars();
  // TOML interpolation needs the environment before the file is parsed.
  if (args.has("config")) loadEnvFiles();
  const demo = args.get("demo");
  const configPath = demo ? undefined : args.get("config");
  if (configPath) {
    const file = loadTomlConfig(configPath);
    if (args.get("id")) {
      throw new Error(
        "The --id flag cannot be used with TOML configuration. " +
        "TOML config defines source IDs directly. " +
        "Either remove the --id flag or use command-line DSN configuration instead."
      );
    }
    // An environment DSN may be referenced by the file itself.
    if (args.has("dsn")) {
      throw new Error(
        `The --dsn flag cannot be used with TOML configuration (${file.source}). ` +
        "TOML config defines database sources directly and supports multiple databases, " +
        "while a DSN configures a single database. " +
        "Either remove the --dsn flag or drop the --config flag."
      );
    }
    return file;
  }

  const result = demo ? { dsn: "sqlite:///:memory:", source: "demo mode" } : resolveDSN(args);
  if (!result) return null;
  const source = singleSource(result.dsn, args.get("id") || "default");
  Object.assign(source, resolveSSHConfig(args));
  if (demo) {
    const { getSqliteInMemorySetupSql } = await import("./demo-loader.js");
    source.init_script = getSqliteInMemorySetupSql();
  }
  return { sources: [source], tools: [], source: result.source };
}
