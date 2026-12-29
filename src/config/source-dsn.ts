import path from "node:path";
import type { SourceConfig } from "../types/config.js";
import { DATABASES, getDefaultPortForType, supportsAwsIam } from "../connectors/databases.js";
import { parseConnectionInfoFromDSN, type ParsedConnectionInfo } from "../utils/dsn-obfuscate.js";
import { SafeURL, bracketIPv6 } from "../utils/safe-url.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { SQLITE_DSN_PREFIX, buildSqliteDSN, normalizeSqliteDsn, resolveSqliteFilePath } from "../utils/sqlite-dsn.js";
import {
  DUCKDB_DSN_PREFIX, DUCKDB_MEMORY_PATH, buildDuckdbDSN, isDuckdbRemoteTarget,
  normalizeDuckdbDsn, parseDuckdbDsn, redactDuckdbTarget,
} from "../utils/duckdb-dsn.js";
import { buildMongodbDSN, isMongodbDsn, parseMongodbDsn } from "../utils/mongodb-dsn.js";
import { buildRedisDSN, isRedisDsn } from "../utils/redis-dsn.js";

const SQLSERVER_FIELDS = ["instanceName", "authentication", "domain", "applicationIntent"] as const;
const SSL_FILES = ["sslrootcert", "sslcert", "sslkey"] as const;
export const ORACLE_WALLET_FIELDS = ["wallet_location", "wallet_password", "ssl_server_cert_dn"] as const;
export const CLIENT_CERT_SSL_MODES: readonly string[] = ["require", "verify-ca", "verify-full"];

// SafeURL drops empty values and keeps the last occurrence. When comparing or
// appending TOML fields we need to distinguish absent, empty and repeated keys.
// Preserve literal '+' and '=' in credentials, including Oracle wallet passwords.
function readDsnQuery(dsn: string): Map<string, string[]> {
  const params = new Map<string, string[]>();
  const start = dsn.indexOf("?");
  if (start === -1) return params;

  const query = dsn.slice(start + 1);
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const key = eq === -1 ? pair : pair.slice(0, eq);
    let value = eq === -1 ? "" : pair.slice(eq + 1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep a literal '%' just as it was written.
    }
    const values = params.get(key);
    if (values) values.push(value);
    else params.set(key, [value]);
  }

  // SQL Server decodes these two keys as well as their values, and accepts
  // ADO.NET casing for ApplicationIntent.
  if (dsn.startsWith("sqlserver://")) {
    const decoded = new URLSearchParams(query);
    const modes = decoded.getAll("sslmode");
    if (modes.length) params.set("sslmode", modes);
    const intents = [...decoded].filter(([key]) => key.toLowerCase() === "applicationintent");
    if (intents.length) params.set("applicationIntent", intents.map(([, value]) => value));
  }
  return params;
}

// A backslash in a POSIX filename is literal. Drive-letter paths follow
// Windows separator rules on every host.
function duckdbFilePath(file: string): string {
  return process.platform === "win32" || /^[a-z]:[\\/]/i.test(file) ? file.replace(/\\/g, "/") : file;
}

function resolveFilePaths(source: SourceConfig, baseDir: string, prefix: string): void {
  const duckdb = source.dsn?.startsWith(DUCKDB_DSN_PREFIX);
  const sqlite = source.dsn?.startsWith(SQLITE_DSN_PREFIX);
  if (source.type === "sqlite" && source.database) {
    source.database = resolveSqliteFilePath(source.database, baseDir).replace(/\\/g, "/");
  }
  if ((source.type === "duckdb" || duckdb) && source.database && !isDuckdbRemoteTarget(source.database)) {
    source.database = duckdbFilePath(resolveSqliteFilePath(source.database, baseDir));
  }

  try {
    if (source.dsn && duckdb) {
      source.dsn = normalizeDuckdbDsn(source.dsn, baseDir);
    } else if (source.dsn && sqlite) {
      source.dsn = normalizeSqliteDsn(source.dsn, baseDir);
    } else if (!source.dsn && source.type === "duckdb" && source.database) {
      parseDuckdbDsn(buildDuckdbDSN(source.database));
    }
  } catch (error) {
    const field = sqlite ? "SQLite DSN" : duckdb ? "DuckDB DSN" : "DuckDB database";
    throw new Error(`${prefix} has an invalid ${field}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Keep parsed credentials local to validation, separate from the source's
// display fields. An absent URL is normal for MongoDB seed lists.
interface SourceDsn {
  info: ParsedConnectionInfo | null;
  query: Map<string, string[]>;
  url?: SafeURL;
}

/** Resolve paths and fill missing fields before checking engine-specific options. */
export function resolveSourceFields(source: SourceConfig, configPath: string, prefix: string): SourceDsn | undefined {
  // Internal markers are never taken from TOML.
  delete source.ssh_key_discovered;
  delete source.tools_read_only;
  if (typeof source.ssh_agent === "string") source.ssh_agent = expandHomeDir(source.ssh_agent);
  for (const field of ["ssh_key", ...SSL_FILES] as const) {
    const value = source[field];
    if (value) source[field] = expandHomeDir(value);
  }
  resolveFilePaths(source, path.dirname(configPath), prefix);
  const { dsn } = source;
  if (!dsn) return;

  const info = parseConnectionInfoFromDSN(dsn);
  if (info) {
    if (!source.type && info.type) source.type = info.type;
    if (!source.host && info.host) source.host = info.host;
    if (source.port === undefined && info.port !== undefined) source.port = info.port;
    if (!source.user && info.user) source.user = info.user;
    // DuckDB display names can be redacted. Compare the explicit target first.
    if (!source.database && info.database && info.type !== "duckdb") source.database = info.database;
  }

  const query = readDsnQuery(dsn);
  // Even empty wallet options must reach validation, including on a lazy
  // source whose host cannot be parsed yet.
  if (source.type === "oracle") {
    for (const key of ORACLE_WALLET_FIELDS) {
      const value = query.get(key)?.[0];
      if (value !== undefined) source[key] ??= value;
    }
  }
  if (isMongodbDsn(dsn)) return { info, query };
  let url: SafeURL;
  try {
    url = new SafeURL(dsn);
  } catch {
    // A lazy source may have an unparseable DSN. Its connector reports it on use.
    return { info, query };
  }
  if (!isRedisDsn(dsn)) {
    const sslmode = url.getSearchParam("sslmode");
    if (source.sslmode === undefined && sslmode) source.sslmode = sslmode as SourceConfig["sslmode"];
    for (const key of SSL_FILES) {
      const value = url.getSearchParam(key);
      if (!source[key] && value) source[key] = value;
    }
  }
  return { info, query, url };
}

function conflict(prefix: string, field: string, fieldValue: string, dsnValue: string): never {
  throw new Error(
    `${prefix} has conflicting ${field}: the DSN specifies '${dsnValue}' but the ${field} field is '${fieldValue}'. ` +
      `Set ${field} in only one place, or make the two values match.`
  );
}

/** Explicit fields must agree with the connection string the driver receives. */
export function checkDsnConflicts(source: SourceConfig, parsed: SourceDsn, prefix: string): void {
  const { info, query, url } = parsed;
  if (source.type && info?.type && source.type !== info.type) conflict(prefix, "type", source.type, info.type);
  if (info?.type === "sqlite") return;
  if (info?.type === "duckdb") {
    // Compare the actual targets before substituting a redacted display name.
    if (source.database !== undefined) {
      const target = parseDuckdbDsn(source.dsn!);
      const database = target.kind === "file" ? duckdbFilePath(target.path)
        : target.kind === "remote" ? target.target : DUCKDB_MEMORY_PATH;
      if (source.database !== database) {
        conflict(prefix, "database", redactDuckdbTarget(source.database), redactDuckdbTarget(database));
      }
    }
    source.database = info.database;
    return;
  }

  const mongodb = info?.type === "mongodb";
  if (!url && !mongodb) return;
  if (info) {
    if (source.host && info.host && source.host.toLowerCase() !== info.host.toLowerCase()) {
      conflict(prefix, "host", source.host, info.host);
    }
    if (source.port !== undefined && info.port !== undefined && source.port !== info.port) {
      conflict(prefix, "port", String(source.port), String(info.port));
    }
    if (source.database && info.database && source.database !== info.database) {
      conflict(prefix, "database", source.database, info.database);
    }
    if (source.database && !info.database) {
      throw new Error(
        `${prefix} has a 'database' field but the DSN names no database. ` +
          "The field is ignored at connection time — add the database to the DSN, or use individual connection parameters instead of a DSN."
      );
    }
    if (source.user && info.user && source.user !== info.user) conflict(prefix, "user", source.user, info.user);
  }
  const password = mongodb && source.password ? parseMongodbDsn(source.dsn!).password : url?.password;
  if (source.password && source.password !== password) {
    throw new Error(password
      ? `${prefix} has a 'password' field that conflicts with the password in the DSN. Set the password in only one place.`
      : `${prefix} has a 'password' field but the DSN has no password. ` +
        "The field is ignored at connection time — add the password to the DSN, or use individual connection parameters instead of a DSN.");
  }
  if (!mongodb) checkQueryFields(source, query, prefix);
}

function checkQueryFields(source: SourceConfig, query: Map<string, string[]>, prefix: string): void {
  for (const key of ORACLE_WALLET_FIELDS) {
    if ((query.get(key)?.length ?? 0) > 1) {
      throw new Error(`${prefix} has ${key} more than once in the DSN. Set it once.`);
    }
  }
  for (const key of ["sslmode", ...SSL_FILES, ...SQLSERVER_FIELDS, ...ORACLE_WALLET_FIELDS] as const) {
    const value = source[key];
    const param = query.get(key)?.[0];
    if (!value || param === undefined || value === param) continue;
    if (key === "wallet_password") {
      throw new Error(
        `${prefix} has conflicting wallet_password: the DSN and the wallet_password field differ. Set wallet_password in only one place.`
      );
    }
    if (key === "sslmode" && source.type === "sqlserver") {
      throw new Error("Conflicting SQL Server sslmode. Set sslmode in only one place, or make the two values match.");
    }
    if (key === "applicationIntent" && String(value).toLowerCase() === param.toLowerCase()) continue;
    if (key === "wallet_location" || key === "sslrootcert" || key === "sslcert" || key === "sslkey") {
      const path = expandHomeDir(value);
      const dsnPath = expandHomeDir(param);
      if (path !== dsnPath) conflict(prefix, key, path, dsnPath);
    } else {
      conflict(prefix, key, value, param);
    }
  }
}

/** Both DSN paths emit the same options, without rewriting a supplied query. */
function appendSourceOptions(dsn: string, source: SourceConfig): string {
  const { type, sslmode } = source;
  if (type === "sqlite" || type === "duckdb" || type === "mongodb" || type === "redis") return dsn;
  if (source.dsn) {
    try {
      new SafeURL(dsn);
    } catch {
      return dsn;
    }
  }
  const existing = readDsnQuery(dsn);
  const additions: string[] = [];
  const add = (key: keyof SourceConfig, value: string | undefined) => {
    if (value && !existing.has(key)) additions.push(`${key}=${encodeURIComponent(value)}`);
  };

  if (type === "sqlserver") {
    for (const key of SQLSERVER_FIELDS) add(key, source[key]);
  }
  add("sslmode", sslmode);
  if (type === "postgres") {
    if (source.sslrootcert && (sslmode === "verify-ca" || sslmode === "verify-full")) {
      add("sslrootcert", expandHomeDir(source.sslrootcert));
    }
    if (source.sslcert && source.sslkey && CLIENT_CERT_SSL_MODES.includes(sslmode ?? "")) {
      add("sslcert", expandHomeDir(source.sslcert));
      add("sslkey", expandHomeDir(source.sslkey));
    }
  }
  if (type === "oracle") {
    for (const key of ORACLE_WALLET_FIELDS) {
      const value = source[key];
      add(key, key === "wallet_location" && value ? expandHomeDir(value) : value);
    }
  }
  if (!additions.length) return dsn;
  const separator = !dsn.includes("?") ? "?" : /[?&]$/.test(dsn) ? "" : "&";
  return dsn + separator + additions.join("&");
}

export function buildDSNFromSource(source: SourceConfig): string {
  if (source.dsn) return appendSourceOptions(source.dsn, source);

  const { type, database, host } = source;
  const prefix = `Source '${source.id}':`;
  if (!type) throw new Error(`${prefix} 'type' field is required when 'dsn' is not provided`);
  if (type === "sqlite" || type === "duckdb") {
    if (!database) throw new Error(`${prefix} 'database' field is required for ${DATABASES[type].name}`);
    return type === "sqlite" ? buildSqliteDSN(database) : buildDuckdbDSN(database);
  }
  if (type === "mongodb" || type === "redis") {
    if (!host) throw new Error(`${prefix} 'host' field is required for ${DATABASES[type].name}`);
    return type === "mongodb" ? buildMongodbDSN({ ...source, host }) : buildRedisDSN({ ...source, host });
  }

  if (!host || !source.user || !database) {
    throw new Error(`${prefix} missing required connection parameters. Required: type, host, user, database`);
  }
  const passwordOptional =
    source.authentication === "azure-active-directory-access-token" ||
    source.authentication === "entra-service-principal" ||
    (source.aws_iam_auth === true && supportsAwsIam(type)) ||
    type === "clickhouse";
  if (!passwordOptional && !source.password) {
    throw new Error(
      `${prefix} password is required. ` +
        "(Password is optional for azure-active-directory-access-token or entra-service-principal authentication, " +
        "when aws_iam_auth=true, or for ClickHouse)"
    );
  }
  const port = source.port || getDefaultPortForType(type, source.sslmode);
  if (!port) throw new Error(`${prefix} unable to determine port`);
  const credentials = `${encodeURIComponent(source.user)}:${encodeURIComponent(source.password || "")}`;
  return appendSourceOptions(`${type}://${credentials}@${bracketIPv6(host)}:${port}/${encodeURIComponent(database)}`, source);
}
