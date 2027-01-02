import { nonEmpty } from "./validation.js";
import fs from "node:fs";
import { validPort } from "./port.js";
import type { SourceConfig } from "../types/config.js";
import { SQLSERVER_FIELDS, sqlServerOptions } from "../connectors/sqlserver/options.js";
import { MYSQL_FIELDS, mysqlOptions } from "../connectors/mysql/options.js";
import { resolveAwsIam } from "../connectors/aws-iam.js";
import { CONNECTOR_TYPES, DATABASES, type ConnectorType, isConnectorType, isCommandConnectorType } from "../connectors/databases.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { MAX_KEEPALIVE_SECONDS, validKeepalive } from "../utils/ssh-keepalive.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";
import { MAX_CONNECTION_TIMEOUT_SECONDS } from "../utils/connect-timeout.js";
import { MAX_QUERY_TIMEOUT_SECONDS } from "../utils/query-timeout.js";
import { SESSION_SETTINGS_ENGINES, validateSessionSettings } from "../utils/session-settings.js";
import { parseRedisDatabase, parseRedisDsn } from "../utils/redis-dsn.js";
import { postgresCertificateError, SSL_FILES, SSL_MODES, supportedSslModes } from "../utils/dsn-ssl.js";
import { ORACLE_WALLET_FIELDS, resolveOracleWallet } from "../connectors/oracle/wallet.js";
import { checkDsnConflicts, resolveSourceFields, type SourceDsn } from "./source-dsn.js";

// These validators also check options supplied through the DSN alone.
const ENGINE_VALIDATORS = [
  { type: "postgres", fields: SSL_FILES, validate: validatePostgresCertificates },
  { type: "sqlserver", fields: SQLSERVER_FIELDS, validate: validateSqlServerOptions },
  { type: "mysql", fields: MYSQL_FIELDS, validate: validateMysqlOptions },
  { type: "oracle", fields: ORACLE_WALLET_FIELDS, validate: validateOracleWallet },
] as const;

// Check each option immediately before its value so the first reported error stays stable.
const OPTION_ENGINES = {
  pool_max_connections: ["postgres", "mysql"],
  search_path: ["postgres"],
  timezone: ["mysql", "mariadb"],
  charset: ["mysql", "mariadb"],
  collation: ["mysql", "mariadb"],
  session: SESSION_SETTINGS_ENGINES,
} as const satisfies Partial<Record<keyof SourceConfig, readonly ConnectorType[]>>;

function requireSupportedEngine<K extends keyof typeof OPTION_ENGINES>(
  source: SourceConfig, field: K, prefix: string
): (typeof OPTION_ENGINES)[K][number] {
  const engines = OPTION_ENGINES[field];
  const match = engines.find(type => type === source.type);
  if (match) return match;
  const label = field === "session" ? "[sources.session]" : `'${field}'`;
  const names = engines.map(type => DATABASES[type].name);
  const supported = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  throw new Error(`${prefix} has ${label} but it is only supported for ${supported} sources.`);
}

export function resolveAndValidateSource(source: SourceConfig, configPath: string): void {
  const prefix = `Configuration file ${configPath}: source '${source.id}'`;
  // Validate text before expanding paths or parsing the DSN.
  for (const field of [
    "description", "dsn", "type", "host", "database", "user", "password", "init_script",
    "ssh_host", "ssh_user", "ssh_password", "ssh_key", "ssh_passphrase", "ssh_proxy_jump",
  ] as const) {
    if (source[field] !== undefined && typeof source[field] !== "string") {
      throw new Error(`${prefix} has invalid ${field}. Must be a string.`);
    }
  }
  if (source.lazy !== undefined && typeof source.lazy !== "boolean") {
    throw new Error(`${prefix} has invalid lazy. Must be a boolean (true or false).`);
  }
  // Check explicit ports before filling display fields from the driver's DSN.
  for (const field of ["port", "ssh_port"] as const) {
    const port = source[field];
    if (port !== undefined && !validPort(port)) {
      throw new Error(`${prefix} has invalid ${field}. Must be an integer between 1 and 65535.`);
    }
  }
  const parsed = resolveSourceFields(source, configPath, prefix);

  const hasConnectionParams =
    source.type &&
    (source.type === "sqlite" || source.type === "duckdb" ? source.database : source.host);

  if (!source.dsn && !hasConnectionParams) {
    throw new Error(
      `${prefix} must have either:\n` +
        `  - 'dsn' field (e.g., dsn = "postgres://user:pass@host:5432/dbname")\n` +
        `  - OR connection parameters (type, host, database, user, password)\n` +
        `  - For SQLite: type = "sqlite" and database path\n` +
        `  - For DuckDB: type = "duckdb" and database (a path, ":memory:", or a target such as "quack:host:9494")`
    );
  }

  if (source.type && !isConnectorType(source.type)) {
    throw new Error(
      `${prefix} has invalid type '${source.type}'. ` +
        `Valid types: ${CONNECTOR_TYPES.join(", ")}`
    );
  }

  resolveAwsIam(source, prefix);
  validateConnectionOptions(source, prefix);
  validateSsh(source, prefix);
  if (isCommandConnectorType(source.type)) validateCommandSource(source, prefix, parsed);
  validateSslMode(source, prefix);
  if (parsed) checkDsnConflicts(source, parsed, prefix);
  validateEngineOptions(source, prefix, parsed?.query);
  validateSessionOptions(source, prefix);

  for (const field of ["readonly", "max_rows"] as const) {
    if (field in source) {
      throw new Error(
        `${prefix} has '${field}' field, but ${field} must be configured per-tool, not per-source. ` +
          `Move '${field}' to [[tools]] configuration instead.`
      );
    }
  }
}

function validateConnectionOptions(source: SourceConfig, prefix: string): void {
  // Node clamps non-finite or overflowing timer delays to 1 ms.
  for (const [field, max] of [
    ["connection_timeout", MAX_CONNECTION_TIMEOUT_SECONDS],
    ["query_timeout", MAX_QUERY_TIMEOUT_SECONDS],
  ] as const) {
    const seconds = source[field];
    if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds > max)) {
      throw new Error(`${prefix} has invalid ${field}. Must be a positive number of seconds, at most ${max}.`);
    }
  }
  const size = source.pool_max_connections;
  if (size === undefined) return;
  requireSupportedEngine(source, "pool_max_connections", prefix);
  if (!Number.isInteger(size) || size < 1 || size > 1000) {
    throw new Error(`${prefix} has invalid pool_max_connections. Must be an integer between 1 and 1000.`);
  }
}

function validateSsh(source: SourceConfig, prefix: string): void {
  for (const [field, max] of [
    ["ssh_keepalive_interval", MAX_KEEPALIVE_SECONDS],
    ["ssh_keepalive_count_max", Number.MAX_SAFE_INTEGER],
  ] as const) {
    const value = source[field];
    if (value !== undefined && !validKeepalive(value, max)) {
      throw new Error(`${prefix} has invalid ${field}. Must be an integer between 0 and ${max}.`);
    }
  }
  const { ssh_agent, ssh_host_key_fingerprint: pin } = source;
  if (ssh_agent !== undefined && !nonEmpty(ssh_agent)) {
    throw new Error(`${prefix} has invalid ssh_agent. Must be a path to an SSH agent socket.`);
  }
  try {
    parseHostKeyFingerprints(pin);
  } catch (error) {
    throw new Error(`${prefix} has invalid ssh_host_key_fingerprint. ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateCommandSource(source: SourceConfig, prefix: string, parsed?: SourceDsn): void {
  const redis = source.type === "redis";
  const { name } = DATABASES[source.type];
  if (source.sslmode !== undefined || (!redis && parsed?.query.has("sslmode"))) {
    const tls = redis ? "a rediss:// DSN for TLS" : "the connection string's own TLS options (e.g. tls=true, tlsCAFile=...)";
    throw new Error(`${prefix} has sslmode but it is not a ${name} option. Remove it and use ${tls}.`);
  }
  if (redis) validateRedisSource(source, prefix, parsed);
  if (source.init_script !== undefined) {
    throw new Error(`${prefix} has init_script but it is a SQL script and is not supported for ${name} sources.`);
  }
  const sshFields = Object.keys(source).filter((key) => key.startsWith("ssh_"));
  if (sshFields.length) {
    throw new Error(
      `${prefix} has ${sshFields.join(", ")} but SSH tunnels are not supported for ${name} sources. ` +
        `Remove the SSH settings and connect to the ${redis ? "server" : "deployment"} directly.`
    );
  }
}

function validateRedisSource(source: SourceConfig, prefix: string, parsed?: SourceDsn): void {
  if (source.dsn !== undefined) {
    try {
      parseRedisDsn(source.dsn, parsed?.url);
    } catch (error) {
      throw new Error(`${prefix} has an invalid Redis DSN: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (source.dsn === undefined && source.user && !source.password) {
    throw new Error(
      `${prefix} has user '${source.user}' but no password, so the connection would run as the default user. ` +
        `Add the password (any text for a user created with nopass).`
    );
  }
  if (source.database !== undefined && source.database !== parsed?.info?.database) {
    parseRedisDatabase(source.database, `${prefix} has invalid database`);
  }
  if (source.query_timeout !== undefined) {
    // Redis has no per-command time limit and runs one command at a time, so
    // a deadline could only abandon the reply, never stop the work.
    throw new Error(
      `${prefix} has query_timeout but Redis cannot stop a command once it is sent, so DBHub would promise a limit that is not there. ` +
        `Remove it; bound a read with the command's own range or COUNT.`
    );
  }
}

function validateSslMode(source: SourceConfig, prefix: string): void {
  const { type, sslmode } = source;
  if (sslmode === undefined) return;
  if (type === "sqlite") {
    throw new Error(`${prefix} has sslmode but SQLite does not support SSL. Remove the sslmode field for SQLite sources.`);
  }
  if (type === "duckdb") {
    throw new Error(
      `${prefix} has sslmode but DuckDB does not use it. ` +
        "Remove the sslmode field for DuckDB sources; a remote target's transport follows its scheme (e.g. https://, quack:)."
    );
  }
  if (!SSL_MODES.includes(sslmode)) {
    throw new Error(`${prefix} has invalid sslmode '${sslmode}'. Valid values: ${SSL_MODES.join(", ")}`);
  }
  const supported = supportedSslModes(type);
  if (!supported.includes(sslmode)) {
    throw new Error(`${prefix} has sslmode '${sslmode}' which is not supported for ${type}. Valid values for ${type}: ${supported.join(", ")}`);
  }
}

function validateReadableFile(prefix: string, field: string, filePath: string): void {
  const expandedPath = expandHomeDir(filePath);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(expandedPath);
  } catch {
    throw new Error(`${prefix} ${field} file not found or not accessible: '${expandedPath}'`);
  }
  if (!stats.isFile()) {
    throw new Error(`${prefix} ${field} path is not a regular file: '${expandedPath}'`);
  }
  try {
    fs.accessSync(expandedPath, fs.constants.R_OK);
  } catch {
    throw new Error(`${prefix} ${field} file is not readable: '${expandedPath}'`);
  }
}

function validateEngineOptions(source: SourceConfig, prefix: string, query?: Map<string, string[]>): void {
  for (const { type, fields, validate } of ENGINE_VALIDATORS) {
    if (source.type === type) {
      validate(source, prefix, query);
      continue;
    }
    const field = fields.find(key => source[key] !== undefined);
    if (!field) continue;
    const option = field === "sslcert" || field === "sslkey" ? "sslcert/sslkey but they are" : `${field} but it is`;
    throw new Error(`${prefix} has ${option} only supported for ${DATABASES[type].name}.`);
  }
}

function validatePostgresCertificates(source: SourceConfig, prefix: string): void {
  const error = postgresCertificateError(source.sslmode, source);
  if (error) throw new Error(`${prefix}: ${error}`);
  for (const field of SSL_FILES) {
    const file = source[field];
    if (file !== undefined) validateReadableFile(prefix, field, file);
  }
}

function validateSqlServerOptions(source: SourceConfig, prefix: string, query?: Map<string, string[]>): void {
  try {
    sqlServerOptions(query, source);
  } catch (error) {
    throw new Error(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateMysqlOptions(source: SourceConfig, prefix: string, query?: Map<string, string[]>): void {
  try {
    mysqlOptions(query, source);
  } catch (error) {
    throw new Error(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateOracleWallet(source: SourceConfig, prefix: string, query?: Map<string, string[]>): void {
  const { wallet } = resolveOracleWallet(source, query, prefix);
  Object.assign(source, wallet);
  const walletDir = wallet.wallet_location;
  if (!walletDir) return;
  try {
    if (fs.statSync(walletDir).isDirectory()) return;
  } catch {
    // Missing and inaccessible directories get the same configuration error.
  }
  throw new Error(`${prefix} wallet_location is not an accessible directory: '${walletDir}'`);
}

function validateSessionOptions(source: SourceConfig, prefix: string): void {
  if (source.search_path !== undefined) {
    requireSupportedEngine(source, "search_path", prefix);
    if (!nonEmpty(source.search_path)) {
      throw new Error(
        `${prefix} has invalid search_path. ` +
          `Must be a non-empty string of comma-separated schema names (e.g., "myschema,public").`
      );
    }
  }

  for (const field of ["timezone", "charset", "collation"] as const) {
    const value = source[field];
    if (value === undefined) continue;
    requireSupportedEngine(source, field, prefix);
    const invalid = `${prefix} has invalid ${field} '${value}'.`;
    if (field === "timezone") {
      if (typeof value !== "string" || !/^(?:local|Z|[+-]\d\d:\d\d)$/.test(value)) {
        throw new Error(`${invalid} Must be "local", "Z" (UTC), or an offset like "+09:00".`);
      }
    } else if (!nonEmpty(value)) {
      // The driver checks the names supported by its server version.
      const example = field === "charset" ? 'character set (e.g. "utf8mb4")' : 'collation (e.g. "utf8mb4_0900_ai_ci")';
      throw new Error(`${invalid} Must be a non-empty string naming a ${example}.`);
    }
  }

  if (source.session !== undefined) {
    const engine = requireSupportedEngine(source, "session", prefix);
    const problem = validateSessionSettings(source.session, engine);
    if (problem !== undefined) {
      throw new Error(`${prefix} [sources.session] ${problem}`);
    }
  }
}
