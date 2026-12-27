import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

import type { SSHTunnelConfig } from "../types/ssh.js";
import { parseSSHConfig, looksLikeSSHAlias, getDefaultSSHConfigPath } from "../utils/ssh-config-parser.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";
import type { SourceConfig } from "../types/config.js";
import { loadTomlConfig } from "./toml-loader.js";
import { obfuscateDSNPassword, parseConnectionInfoFromDSN } from "../utils/dsn-obfuscate.js";
import { SafeURL, bracketIPv6 } from "../utils/safe-url.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { buildSqliteDSN, normalizeSqliteDsn, resolveSqliteFilePath } from "../utils/sqlite-dsn.js";
import { buildDuckdbDSN, isDuckdbRemoteTarget, normalizeDuckdbDsn } from "../utils/duckdb-dsn.js";
import { isMongodbDsn } from "../utils/mongodb-dsn.js";

// Create __dirname equivalent for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * A setting that used to live on the command line / in the environment and is
 * now configured per tool in dbhub.toml.
 */
interface RemovedSetting {
  /** The `[[tools]]` line that replaces it */
  tomlLine: string;
  /** Anchor on https://dbhub.ai/docs/tools/execute-sql describing the replacement */
  docsAnchor: string;
}

const REMOVED_READONLY: RemovedSetting = { tomlLine: "readonly = true", docsAnchor: "read-only-mode" };
const REMOVED_MAX_ROWS: RemovedSetting = { tomlLine: "max_rows = 1000", docsAnchor: "row-limiting" };

/**
 * Exit with the migration hint for a removed setting. Silently ignoring one
 * would be worse than failing: someone who set READONLY expects writes to be
 * rejected.
 */
function failRemovedSetting(label: string, setting: RemovedSetting): never {
  console.error(`\nERROR: ${label} is no longer supported.`);
  console.error("Use dbhub.toml with [[tools]] configuration instead:\n");
  console.error("  [[sources]]");
  console.error("  id = \"default\"");
  console.error("  dsn = \"...\"\n");
  console.error("  [[tools]]");
  console.error("  name = \"execute_sql\"");
  console.error("  source = \"default\"");
  console.error(`  ${setting.tomlLine}\n`);
  console.error(`See https://dbhub.ai/docs/tools/execute-sql#${setting.docsAnchor} for details.\n`);
  process.exit(1);
}

/**
 * Reject the removed READONLY / MAX_ROWS environment variables, whether they
 * were exported or came from a .env file. Called at startup and again after a
 * .env file is loaded, so the check does not depend on such a file existing.
 */
export function rejectRemovedEnvVars(): void {
  if (process.env.READONLY !== undefined) {
    failRemovedSetting("READONLY environment variable", REMOVED_READONLY);
  }
  if (process.env.MAX_ROWS !== undefined) {
    failRemovedSetting("MAX_ROWS environment variable", REMOVED_MAX_ROWS);
  }
}

// Parse command line arguments
export function parseCommandLineArgs() {
  // Check if any args start with '--' (the way tsx passes them)
  const args = process.argv.slice(2);
  const parsedManually: Record<string, string> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const parts = arg.substring(2).split("=");
      const key = parts[0];

      // Fail immediately on removed flags
      if (key === "readonly") {
        failRemovedSetting("--readonly flag", REMOVED_READONLY);
      }
      if (key === "max-rows") {
        failRemovedSetting("--max-rows flag", REMOVED_MAX_ROWS);
      }

      const value = parts.length > 1 ? parts.slice(1).join("=") : undefined;
      if (value) {
        // Handle --key=value format
        parsedManually[key] = value;
      } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        // Handle --key value format
        parsedManually[key] = args[i + 1];
        i++; // Skip the next argument as it's the value
      } else {
        // Handle --key format (boolean flag)
        parsedManually[key] = "true";
      }
    }
  }

  // Just use the manually parsed args - removed parseArgs dependency for Node.js <18.3.0 compatibility
  return parsedManually;
}

/**
 * Locate the env file that loadEnvFiles() would load, without loading it.
 */
function findEnvFile(): string | null {
  // Determine if we're in development or production mode
  const isDevelopment = process.env.NODE_ENV === "development" || process.argv[1]?.includes("tsx");

  // Select environment file names based on environment
  const envFileNames = isDevelopment
    ? [".env.local", ".env"] // In development, try .env.local first, then .env
    : [".env"]; // In production, only look for .env

  // Build paths to check for environment files. The working directory is
  // checked before the package root, so a project's own .env wins over one
  // shipped alongside the install.
  const envPaths = [];
  for (const fileName of envFileNames) {
    envPaths.push(
      path.join(process.cwd(), fileName), // Current working directory
      path.join(__dirname, "..", "..", fileName) // Two levels up (src/config -> src -> root)
    );
  }

  for (const envPath of envPaths) {
    if (fs.existsSync(envPath)) {
      return envPath;
    }
  }

  return null;
}

/**
 * Load environment files from various locations
 * Returns the name of the file that was loaded, or null if none was found
 */
export function loadEnvFiles(): string | null {
  const envPath = findEnvFile();

  if (envPath) {
    dotenv.config({ path: envPath });

    // The file may have just defined a removed variable
    rejectRemovedEnvVars();

    // Return the name of the file that was loaded
    return path.basename(envPath);
  }

  return null;
}

/**
 * Check if demo mode is enabled from command line args
 * Returns true if --demo flag is provided
 */
export function isDemoMode(): boolean {
  const args = parseCommandLineArgs();
  return args.demo === "true";
}


/**
 * Build DSN from individual environment variables
 * Returns the constructed DSN or null if required variables are missing
 */
export function buildDSNFromEnvParams(): { dsn: string; source: string } | null {
  // Check for required environment variables
  const dbType = process.env.DB_TYPE;
  const dbHost = process.env.DB_HOST;
  const dbUser = process.env.DB_USER;
  const dbPassword = process.env.DB_PASSWORD;
  const dbName = process.env.DB_NAME;
  const dbPort = process.env.DB_PORT;

  // For SQLite and DuckDB, only DB_TYPE and DB_NAME are required
  if (dbType?.toLowerCase() === 'sqlite' || dbType?.toLowerCase() === 'duckdb') {
    if (!dbName) {
      return null;
    }
  } else {
    // For other databases, require all essential parameters
    if (!dbType || !dbHost || !dbUser || !dbPassword || !dbName) {
      return null;
    }
  }

  // Validate supported database types
  const supportedTypes = ['postgres', 'postgresql', 'mysql', 'mariadb', 'sqlserver', 'sqlite', 'oracle', 'clickhouse', 'duckdb', 'mongodb', 'redis'];
  if (!supportedTypes.includes(dbType.toLowerCase())) {
    throw new Error(`Unsupported DB_TYPE: ${dbType}. Supported types: ${supportedTypes.join(', ')}`);
  }

  // SQLite is a file, not a network endpoint: DB_NAME is its path (relative to
  // the working directory unless absolute). Handled before the port logic so a
  // DB_HOST / DB_PORT / DB_USER left over in the environment cannot turn it
  // into a network-style DSN.
  if (dbType.toLowerCase() === 'sqlite') {
    return {
      dsn: buildSqliteDSN(resolveSqliteFilePath(dbName as string)),
      source: 'individual environment variables'
    };
  }

  // DuckDB: DB_NAME is a local path (relative to the working directory unless
  // absolute), ":memory:", or a remote target such as "quack:host:9494".
  if (dbType.toLowerCase() === 'duckdb') {
    const database = dbName as string;
    return {
      dsn: buildDuckdbDSN(isDuckdbRemoteTarget(database) ? database : resolveSqliteFilePath(database)),
      source: 'individual environment variables'
    };
  }

  // Determine default port based on database type
  let port = dbPort;
  if (!port) {
    switch (dbType.toLowerCase()) {
      case 'postgres':
      case 'postgresql':
        port = '5432';
        break;
      case 'mysql':
      case 'mariadb':
        port = '3306';
        break;
      case 'sqlserver':
        port = '1433';
        break;
      case 'oracle':
        port = '1521';
        break;
      case 'clickhouse':
        // The HTTP interface; DB_* variables carry no sslmode, so never 8443.
        port = '8123';
        break;
      case 'mongodb':
        port = '27017';
        break;
      case 'redis':
        port = '6379';
        break;
      default:
        throw new Error(`Unknown database type for port determination: ${dbType}`);
    }
  }

  // At this point, dbUser, dbPassword, and dbName are guaranteed to be non-null due to earlier checks.
  const user: string = dbUser as string;
  const password: string = dbPassword as string;
  const dbNameStr: string = dbName as string;
  const encodedUser = encodeURIComponent(user);
  const encodedPassword = encodeURIComponent(password);
  const encodedDbName = encodeURIComponent(dbNameStr);

  // Construct DSN
  const protocol = dbType.toLowerCase() === 'postgresql' ? 'postgres' : dbType.toLowerCase();
  const dsn = `${protocol}://${encodedUser}:${encodedPassword}@${bracketIPv6(dbHost as string)}:${port}/${encodedDbName}`;

  return {
    dsn,
    source: 'individual environment variables'
  };
}

/**
 * Resolve DSN from command line args, environment variables, or .env files
 * Returns the DSN and its source, or null if not found
 */
export function resolveDSN(): { dsn: string; source: string; isDemo?: boolean } | null {
  // Get command line arguments
  const args = parseCommandLineArgs();

  // Check for demo mode first (highest priority)
  if (isDemoMode()) {
    // Will use in-memory SQLite with demo data
    return {
      dsn: "sqlite:///:memory:",
      source: "demo mode",
      isDemo: true,
    };
  }

  // 1. Check command line arguments
  if (args.dsn) {
    return { dsn: args.dsn, source: "command line argument" };
  }

  // 2. Check environment variables before loading .env
  if (process.env.DSN) {
    return { dsn: process.env.DSN, source: "environment variable" };
  }

  // 3. Check for individual DB parameters from environment
  const envParamsResult = buildDSNFromEnvParams();
  if (envParamsResult) {
    return envParamsResult;
  }

  // 4. Try loading from .env files
  const loadedEnvFile = loadEnvFiles();

  // 5. Check for DSN in .env file
  if (loadedEnvFile && process.env.DSN) {
    return { dsn: process.env.DSN, source: `${loadedEnvFile} file` };
  }

  // 6. Check for individual DB parameters from .env file
  if (loadedEnvFile) {
    const envFileParamsResult = buildDSNFromEnvParams();
    if (envFileParamsResult) {
      return {
        dsn: envFileParamsResult.dsn,
        source: `${loadedEnvFile} file (individual parameters)`
      };
    }
  }

  return null;
}

/**
 * Resolve transport type from command line args or environment variables
 * Returns 'stdio' or 'http' (streamable HTTP), with 'stdio' as the default
 */
export function resolveTransport(): { type: "stdio" | "http"; source: string } {
  // Get command line arguments
  const args = parseCommandLineArgs();

  // 1. Check command line arguments first (highest priority)
  if (args.transport) {
    // A bare --transport parses as "true", so it is rejected here too
    const type = args.transport.trim().toLowerCase();
    if (type !== "stdio" && type !== "http") {
      console.error(`ERROR: Invalid --transport value "${args.transport}". Use "stdio" or "http".`);
      process.exit(1);
    }
    return { type, source: "command line argument" };
  }

  // 2. Check environment variables. Unrecognized values fall back to stdio:
  //    TRANSPORT is a generic name that may be set for some other program.
  if (process.env.TRANSPORT) {
    const type = process.env.TRANSPORT.trim().toLowerCase() === "http" ? "http" : "stdio";
    return { type, source: "environment variable" };
  }

  // 3. Default to stdio
  return { type: "stdio", source: "default" };
}


/**
 * Resolve port from command line args or environment variables
 * Returns port number with 8080 as the default
 *
 * Note: The port option is only applicable when using --transport=http
 * as it controls the HTTP server port for streamable HTTP connections.
 */
export function resolvePort(): { port: number; source: string } {
  // Get command line arguments
  const args = parseCommandLineArgs();

  // 1. Check command line arguments first (highest priority)
  if (args.port) {
    const port = parseInt(args.port, 10);
    return { port, source: "command line argument" };
  }

  // 2. Check environment variables
  if (process.env.PORT) {
    const port = parseInt(process.env.PORT, 10);
    return { port, source: "environment variable" };
  }

  // 3. Default to 8080
  return { port: 8080, source: "default" };
}

/**
 * Resolve a string-valued flag (e.g. `--host`) that must carry a real value,
 * rejecting every value-less form with a single friendly error and exit(1).
 *
 * This works around a limitation of parseCommandLineArgs(): it collapses a bare
 * `--flag`, an empty `--flag=`, and an explicit `--flag=true` all into the
 * sentinel string "true", and can even bind a following positional to `--flag=`.
 * To distinguish a genuine value-less flag from `--flag=true`, we inspect argv
 * directly. Reuse this for any future flag that needs the same treatment rather
 * than re-implementing the scan.
 *
 * Returns the trimmed value, or undefined if the flag is absent.
 */
export function requireFlagValue(
  flag: string,
  args: Record<string, string>,
  example: string
): string | undefined {
  const fail = (): never => {
    console.error(`ERROR: --${flag} requires a value (e.g., --${flag}=${example}).`);
    process.exit(1);
  };

  // Scan the entire argv (no early break) so a later bare/duplicate `--flag`
  // does not slip past an earlier valid occurrence.
  const rawArgs = process.argv.slice(2);
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];

    if (token === `--${flag}`) {
      // Bare flag, followed by nothing or another --flag → no value.
      const next = rawArgs[i + 1];
      if (!next || next.startsWith("--")) fail();
    } else if (token === `--${flag}=`) {
      // Empty after equals is always an error, even if a positional follows:
      // the space makes intent ambiguous and the positional would otherwise be
      // silently bound as the value.
      fail();
    }
  }

  // parseCommandLineArgs() holds the resolved value (an explicit `--flag=true`
  // passes through and fails later at the consumer, e.g. listen()). Trim so a
  // whitespace-only value (e.g. from `--flag="   "`) gets the same friendly
  // error rather than an opaque downstream failure.
  if (args[flag] === undefined) return undefined;
  const value = args[flag].trim();
  if (!value) fail();
  return value;
}

/**
 * Resolve HTTP bind host from command line args or environment variables.
 * Returns the host with "0.0.0.0" as the default (listen on all interfaces).
 *
 * Note: Only applicable when using --transport=http. Default "0.0.0.0" keeps
 * backward compatibility; production deployments should set "127.0.0.1" and
 * front DBHub with a reverse proxy or firewall.
 */
export function resolveHost(): { host: string; source: string } {
  const args = parseCommandLineArgs();

  // 1. Command line argument has highest priority.
  const cliHost = requireFlagValue("host", args, "127.0.0.1");
  if (cliHost !== undefined) {
    return { host: cliHost, source: "command line argument" };
  }

  // 2. Environment variable (trimmed; empty or whitespace-only is unset)
  //    Using DBHUB_HOST rather than generic HOST to avoid collisions — HOST is
  //    set by default in csh/tcsh, some CI systems, and Docker base images
  //    (often to the machine hostname), which would silently redirect binds.
  //    Trimming matches the --host flag's validation so `DBHUB_HOST="   "`
  //    doesn't get handed to listen() and fail with an obscure bind error.
  const envHost = process.env.DBHUB_HOST?.trim();
  if (envHost) {
    return { host: envHost, source: "environment variable" };
  }

  // 3. Default: bind all interfaces
  return { host: "0.0.0.0", source: "default" };
}

/**
 * Resolve the list of additional hostnames the HTTP transport accepts in the
 * `Host`/`Origin` headers (DNS-rebinding allow-list). Loopback hosts and the
 * concrete bind host are always allowed by buildAllowedHosts(); this returns
 * only the operator-supplied extras.
 *
 * Sources (highest priority first):
 *   1. --allowed-hosts=host1,host2
 *   2. DBHUB_ALLOWED_HOSTS=host1,host2 environment variable
 *
 * Use a single "*" to disable Host validation (only when DBHub is fronted by
 * your own authentication/proxy). Entries may include a port, which is ignored
 * (only the hostname is matched). IPv6 literals must be bracketed, e.g. [::1].
 */
export function resolveAllowedHosts(): { hosts: string[]; source: string } {
  const args = parseCommandLineArgs();

  const cliValue = requireFlagValue("allowed-hosts", args, "db.internal,app.example.com");
  if (cliValue !== undefined) {
    return { hosts: splitHostList(cliValue), source: "command line argument" };
  }

  const envValue = process.env.DBHUB_ALLOWED_HOSTS?.trim();
  if (envValue) {
    return { hosts: splitHostList(envValue), source: "environment variable" };
  }

  return { hosts: [], source: "default" };
}

/** Split a comma-separated host list, trimming and dropping empty entries. */
function splitHostList(value: string): string[] {
  return value
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
}

/**
 * Resolve the list of bearer tokens accepted by the HTTP transport.
 *
 * Sources (highest priority first):
 *   1. --auth-token=token1,token2
 *   2. DBHUB_AUTH_TOKEN=token1,token2 environment variable
 *
 * An empty list (the default) means auth is disabled — configuring a token
 * is itself the opt-in, so there is no separate "--require-auth" flag to
 * forget. A comma-separated list supports zero-downtime token rotation (add
 * the new token, redeploy, remove the old one) and per-client tokens.
 */
export function resolveAuthTokens(): { tokens: string[]; source: string } {
  const args = parseCommandLineArgs();

  const cliValue = requireFlagValue("auth-token", args, "secret1,secret2");
  if (cliValue !== undefined) {
    return { tokens: splitTokenList(cliValue), source: "command line argument" };
  }

  const envValue = process.env.DBHUB_AUTH_TOKEN?.trim();
  if (envValue) {
    return { tokens: splitTokenList(envValue), source: "environment variable" };
  }

  return { tokens: [], source: "default" };
}

/**
 * Split a comma-separated token list, trimming and dropping empty entries.
 * Deliberately separate from `splitHostList()` even though the bodies match
 * today: hostnames may later gain normalization (lowercasing, port-stripping)
 * that must never apply to tokens, which are compared byte-for-byte.
 */
function splitTokenList(value: string): string[] {
  return value
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/**
 * Resolve whether the Oracle connector runs node-oracledb in Thick mode
 * (Oracle Instant Client) instead of the default Thin mode.
 *
 * Sources (highest priority first):
 *   1. --oracle-thick (bare, or --oracle-thick=true|false)
 *   2. DBHUB_ORACLE_THICK=true|false environment variable
 *
 * This is a server-level setting rather than a per-source one because
 * node-oracledb cannot mix modes: the first Oracle pool fixes the mode for
 * the whole process.
 *
 * An unrecognized value throws instead of falling back to Thin mode. The only
 * symptom of a silently ignored `DBHUB_ORACLE_THICK=yes` would be the same
 * NJS-533 the setting exists to fix. It throws rather than exits because the
 * Oracle connector calls this on every connect, where a failure belongs to
 * that source; startup calls it too, so a bad value is normally caught there.
 */
export function resolveOracleThick(): { thick: boolean; source: string } {
  const args = parseCommandLineArgs();

  // parseCommandLineArgs() turns an empty `--oracle-thick=` into "true" (or
  // binds the token after it), so it would read as the bare flag. Check argv
  // for it: a launch script that expands an unset variable there should get an
  // error, not Thick mode.
  if (process.argv.slice(2).includes("--oracle-thick=")) {
    throw new Error('Invalid value for --oracle-thick: "". Use true or false.');
  }

  const cliValue = args["oracle-thick"];
  if (cliValue !== undefined) {
    return { thick: parseBooleanSetting("--oracle-thick", cliValue), source: "command line argument" };
  }

  const envValue = process.env.DBHUB_ORACLE_THICK?.trim();
  if (envValue) {
    return { thick: parseBooleanSetting("DBHUB_ORACLE_THICK", envValue), source: "environment variable" };
  }

  return { thick: false, source: "default" };
}

/** Parse an on/off setting, rejecting anything that is not clearly one or the other. */
function parseBooleanSetting(label: string, value: string): boolean {
  switch (value.trim().toLowerCase()) {
    case "true":
    case "1":
      return true;
    case "false":
    case "0":
      return false;
    default:
      throw new Error(`Invalid value for ${label}: "${value}". Use true or false.`);
  }
}

/**
 * Resolve ID from command line args or environment variables
 * Returns ID or null if not provided
 */
export function resolveId(): { id: string; source: string } | null {
  // Get command line arguments
  const args = parseCommandLineArgs();

  // 1. Check command line arguments first (highest priority)
  if (args.id) {
    return { id: args.id, source: "command line argument" };
  }

  // 2. Check environment variables
  if (process.env.ID) {
    return { id: process.env.ID, source: "environment variable" };
  }

  return null;
}

/**
 * Resolve SSH tunnel configuration from command line args or environment variables
 * Returns SSH config or null if no SSH options are provided
 */
export function resolveSSHConfig(): { config: SSHTunnelConfig; source: string } | null {
  // Get command line arguments
  const args = parseCommandLineArgs();

  // Check if any SSH options are provided
  const hasSSHArgs = args["ssh-host"] || process.env.SSH_HOST;
  if (!hasSSHArgs) {
    return null;
  }

  // Build SSH config from command line and environment variables
  let config: Partial<SSHTunnelConfig> = {};
  let sources: string[] = [];
  let sshConfigHost: string | undefined;

  // SSH Host (required)
  if (args["ssh-host"]) {
    sshConfigHost = args["ssh-host"];
    config.host = args["ssh-host"];
    sources.push("ssh-host from command line");
  } else if (process.env.SSH_HOST) {
    sshConfigHost = process.env.SSH_HOST;
    config.host = process.env.SSH_HOST;
    sources.push("SSH_HOST from environment");
  }

  // Check if the host looks like an SSH config alias
  if (sshConfigHost && looksLikeSSHAlias(sshConfigHost)) {
    // Try to parse SSH config for this host, default to ~/.ssh/config
    const sshConfigPath = getDefaultSSHConfigPath();
    console.error(`Attempting to parse SSH config for host '${sshConfigHost}' from: ${sshConfigPath}`);
    const sshConfigData = parseSSHConfig(sshConfigHost, sshConfigPath);
    if (sshConfigData) {
      // Use SSH config as base, but allow command line/env to override
      config = { ...sshConfigData };
      sources.push(`SSH config for host '${sshConfigHost}'`);
      
      // The host from SSH config has already been set, no need to override
    }
  }

  // SSH Port (optional, default: 22)
  if (args["ssh-port"]) {
    config.port = parseInt(args["ssh-port"], 10);
    sources.push("ssh-port from command line");
  } else if (process.env.SSH_PORT) {
    config.port = parseInt(process.env.SSH_PORT, 10);
    sources.push("SSH_PORT from environment");
  }

  // SSH User (required)
  if (args["ssh-user"]) {
    config.username = args["ssh-user"];
    sources.push("ssh-user from command line");
  } else if (process.env.SSH_USER) {
    config.username = process.env.SSH_USER;
    sources.push("SSH_USER from environment");
  }

  // SSH Password (optional)
  if (args["ssh-password"]) {
    config.password = args["ssh-password"];
    sources.push("ssh-password from command line");
  } else if (process.env.SSH_PASSWORD) {
    config.password = process.env.SSH_PASSWORD;
    sources.push("SSH_PASSWORD from environment");
  }

  // SSH Private Key (optional)
  if (args["ssh-key"]) {
    config.privateKey = expandHomeDir(args["ssh-key"]);
    config.privateKeyDiscovered = false;
    sources.push("ssh-key from command line");
  } else if (process.env.SSH_KEY) {
    config.privateKey = expandHomeDir(process.env.SSH_KEY);
    config.privateKeyDiscovered = false;
    sources.push("SSH_KEY from environment");
  }

  // SSH Key Passphrase (optional)
  if (args["ssh-passphrase"]) {
    config.passphrase = args["ssh-passphrase"];
    sources.push("ssh-passphrase from command line");
  } else if (process.env.SSH_PASSPHRASE) {
    config.passphrase = process.env.SSH_PASSPHRASE;
    sources.push("SSH_PASSPHRASE from environment");
  }

  // SSH Agent socket (optional) - SSH_AUTH_SOCK is the standard environment
  // variable and is read by the tunnel itself when no socket is configured
  const cliAgent = requireFlagValue("ssh-agent", args, "~/.ssh/agent.sock");
  if (cliAgent) {
    config.agent = expandHomeDir(cliAgent);
    sources.push("ssh-agent from command line");
  }

  // SSH ProxyJump (optional) - for multi-hop SSH connections
  if (args["ssh-proxy-jump"]) {
    config.proxyJump = args["ssh-proxy-jump"];
    sources.push("ssh-proxy-jump from command line");
  } else if (process.env.SSH_PROXY_JUMP) {
    config.proxyJump = process.env.SSH_PROXY_JUMP;
    sources.push("SSH_PROXY_JUMP from environment");
  }

  const parseNonNegativeInteger = (value: string, name: string): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`Invalid value for ${name}: "${value}". Expected a non-negative integer.`);
    }
    return parsed;
  };

  // SSH Keepalive Interval (optional) - seconds between keepalive packets
  if (args["ssh-keepalive-interval"]) {
    config.keepaliveInterval = parseNonNegativeInteger(args["ssh-keepalive-interval"], "ssh-keepalive-interval");
    sources.push("ssh-keepalive-interval from command line");
  } else if (process.env.SSH_KEEPALIVE_INTERVAL) {
    config.keepaliveInterval = parseNonNegativeInteger(process.env.SSH_KEEPALIVE_INTERVAL, "SSH_KEEPALIVE_INTERVAL");
    sources.push("SSH_KEEPALIVE_INTERVAL from environment");
  }

  // SSH Keepalive Count Max (optional) - max missed keepalive responses
  if (args["ssh-keepalive-count-max"]) {
    config.keepaliveCountMax = parseNonNegativeInteger(args["ssh-keepalive-count-max"], "ssh-keepalive-count-max");
    sources.push("ssh-keepalive-count-max from command line");
  } else if (process.env.SSH_KEEPALIVE_COUNT_MAX) {
    config.keepaliveCountMax = parseNonNegativeInteger(process.env.SSH_KEEPALIVE_COUNT_MAX, "SSH_KEEPALIVE_COUNT_MAX");
    sources.push("SSH_KEEPALIVE_COUNT_MAX from environment");
  }

  // SSH host key fingerprints (optional) - pin the server's host key. A bare flag
  // or an empty SSH_HOST_KEY_FINGERPRINT (e.g. a secret that failed to inject) is
  // an error rather than silently leaving the tunnel unverified.
  const cliHostKeyFingerprint = requireFlagValue("ssh-host-key-fingerprint", args, "SHA256:...");
  if (cliHostKeyFingerprint) {
    config.hostKeyFingerprints = parseHostKeyFingerprints(cliHostKeyFingerprint);
    sources.push("ssh-host-key-fingerprint from command line");
  } else if (process.env.SSH_HOST_KEY_FINGERPRINT !== undefined) {
    config.hostKeyFingerprints = parseHostKeyFingerprints(process.env.SSH_HOST_KEY_FINGERPRINT);
    sources.push("SSH_HOST_KEY_FINGERPRINT from environment");
  }

  // Validate required fields
  if (!config.host || !config.username) {
    throw new Error("SSH tunnel configuration requires at least --ssh-host and --ssh-user");
  }

  // Validate authentication method
  if (!config.password && !config.privateKey && !config.agent && !process.env.SSH_AUTH_SOCK) {
    throw new Error("SSH tunnel configuration requires either --ssh-password or --ssh-key (or an SSH agent via --ssh-agent or SSH_AUTH_SOCK) for authentication");
  }

  return {
    config: config as SSHTunnelConfig,
    source: sources.join(", ")
  };
}

/**
 * Resolve source configurations from TOML config or fallback to single DSN
 * Sources come from either TOML config (--config flag only; no cwd auto-discovery)
 * or a single DSN/env vars — never both. Supplying both throws.
 * Returns array of source configs and the source of the configuration.
 * `configPath` is set only when the sources came from the TOML file: that is
 * what decides whether the file is watched for changes.
 */
export async function resolveSourceConfigs(): Promise<{
  sources: SourceConfig[];
  tools?: import("../types/config.js").ToolConfig[];
  /** The file's access sections, when it has principals. A DSN has none. */
  access?: import("../types/config.js").AccessConfig;
  source: string;
  configPath?: string;
} | null> {
  // Before anything else: an exported READONLY / MAX_ROWS must stop startup
  // even when no .env file is ever loaded (e.g. `docker run -e READONLY=true`).
  rejectRemovedEnvVars();

  // Load .env before parsing TOML so `${VAR}` interpolation in the config file
  // resolves against it — keeping credentials in .env and referencing them as
  // `dsn = "${DSN}"` is the recommended pattern, and it only works if the file
  // is loaded first.
  //
  // Scoped to TOML mode: on the DSN path resolveDSN() loads .env itself, and it
  // has to do so after checking process.env in order to report whether a value
  // came from the environment or from the file.
  if (parseCommandLineArgs().config) {
    loadEnvFiles();
  }

  // 1. Try loading from TOML configuration file (skip if --demo flag is set)
  if (!isDemoMode()) {
    const tomlConfig = loadTomlConfig();
    if (tomlConfig) {
      // Validate that --id flag is not used with TOML config
      const idData = resolveId();
      if (idData) {
        throw new Error(
          "The --id flag cannot be used with TOML configuration. " +
          "TOML config defines source IDs directly. " +
          "Either remove the --id flag or use command-line DSN configuration instead."
        );
      }
      // TOML config and a --dsn flag are mutually exclusive: TOML defines
      // sources for one or more databases, a DSN configures exactly one, so
      // passing both flags is ambiguous.
      //
      // Only the flag counts. DSN environment variables — whether exported or
      // read from a .env file — are left alone, because TOML interpolation
      // legitimately reads them: `dsn = "${DSN}"` is a supported way to keep
      // credentials out of the config file.
      if (parseCommandLineArgs().dsn) {
        throw new Error(
          `The --dsn flag cannot be used with TOML configuration (${tomlConfig.source}). ` +
          "TOML config defines database sources directly and supports multiple databases, " +
          "while a DSN configures a single database. " +
          "Either remove the --dsn flag or drop the --config flag."
        );
      }

      return tomlConfig;
    }
  }

  // 2. Fallback to single DSN configuration (including demo mode)
  const dsnResult = resolveDSN();
  if (dsnResult) {
    // Parse DSN to extract database type. A MongoDB connection string can
    // list several hosts, which SafeURL cannot read; its scheme is enough.
    let protocol: string;
    if (isMongodbDsn(dsnResult.dsn)) {
      protocol = 'mongodb';
    } else {
      try {
        protocol = new SafeURL(dsnResult.dsn).protocol.replace(':', '');
      } catch (error) {
        throw new Error(
          `Invalid DSN format: ${obfuscateDSNPassword(dsnResult.dsn)}. Expected format: protocol://[user[:password]@]host[:port]/database`
        );
      }
    }

    // Map protocol to database type
    let dbType: SourceConfig["type"];
    if (protocol === 'postgresql' || protocol === 'postgres') {
      dbType = 'postgres';
    } else if (protocol === 'mysql') {
      dbType = 'mysql';
    } else if (protocol === 'mariadb') {
      dbType = 'mariadb';
    } else if (protocol === 'sqlserver') {
      dbType = 'sqlserver';
    } else if (protocol === 'sqlite') {
      dbType = 'sqlite';
    } else if (protocol === 'oracle') {
      dbType = 'oracle';
    } else if (protocol === 'clickhouse') {
      dbType = 'clickhouse';
    } else if (protocol === 'duckdb') {
      dbType = 'duckdb';
    } else if (protocol === 'mongodb') {
      dbType = 'mongodb';
    } else if (protocol === 'redis' || protocol === 'rediss') {
      dbType = 'redis';
    } else {
      throw new Error(`Unsupported database type in DSN: ${protocol}`);
    }

    // Get --id flag value (if specified) to use as source ID
    // If not specified, use "default". Either way a single source keeps the
    // bare tool names; suffixing depends on the number of sources.
    const idData = resolveId();
    const sourceId = idData?.id || "default";

    // A SQLite DSN may name a relative path. Resolve it against the working
    // directory now, so the startup output and API responses show the file
    // that is actually opened.
    let dsn = dsnResult.dsn;
    if (dbType === 'sqlite') {
      try {
        dsn = normalizeSqliteDsn(dsn);
      } catch (error) {
        throw new Error(
          `Invalid SQLite DSN: ${error instanceof Error ? error.message : String(error)}. ` +
            `Expected format: sqlite:///path/to/database.db`
        );
      }
    }

    if (dbType === 'duckdb') {
      try {
        dsn = normalizeDuckdbDsn(dsn);
      } catch (error) {
        throw new Error(
          `Invalid DuckDB DSN: ${error instanceof Error ? error.message : String(error)}. ` +
            `Expected format: duckdb:///path/to/database.duckdb`
        );
      }
    }

    // Create a single source config from the resolved DSN
    const source: SourceConfig = {
      id: sourceId,
      type: dbType,
      dsn,
    };

    // Parse DSN to populate connection info fields for API responses
    const connectionInfo = parseConnectionInfoFromDSN(dsn);
    if (connectionInfo) {
      if (connectionInfo.host) {
        source.host = connectionInfo.host;
      }
      if (connectionInfo.port !== undefined) {
        source.port = connectionInfo.port;
      }
      if (connectionInfo.database) {
        source.database = connectionInfo.database;
      }
      if (connectionInfo.user) {
        source.user = connectionInfo.user;
      }
    }

    // Add SSH config if available
    const sshResult = resolveSSHConfig();
    if (sshResult) {
      source.ssh_host = sshResult.config.host;
      source.ssh_port = sshResult.config.port;
      source.ssh_user = sshResult.config.username;
      source.ssh_password = sshResult.config.password;
      source.ssh_key = sshResult.config.privateKey;
      source.ssh_key_discovered = sshResult.config.privateKeyDiscovered;
      source.ssh_passphrase = sshResult.config.passphrase;
      source.ssh_agent = sshResult.config.agent;
      source.ssh_proxy_jump = sshResult.config.proxyJump;
      source.ssh_keepalive_interval = sshResult.config.keepaliveInterval;
      source.ssh_keepalive_count_max = sshResult.config.keepaliveCountMax;
      source.ssh_host_key_fingerprint = sshResult.config.hostKeyFingerprints?.join(",");
    }

    // Add init script for demo mode
    if (dsnResult.isDemo) {
      const { getSqliteInMemorySetupSql } = await import('./demo-loader.js');
      source.init_script = getSqliteInMemorySetupSql();
    }

    return {
      sources: [source],
      tools: [],
      source: dsnResult.isDemo ? "demo mode" : dsnResult.source,
    };
  }

  return null;
}
