import fs from "node:fs";
import type { SourceConfig } from "../types/config.js";
import { CONNECTOR_TYPES, DATABASES, isConnectorType, isCommandConnectorType, supportsAwsIam } from "../connectors/databases.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";
import { MAX_CONNECTION_TIMEOUT_SECONDS } from "../utils/connect-timeout.js";
import { MAX_QUERY_TIMEOUT_SECONDS } from "../utils/query-timeout.js";
import { supportsSessionSettings, validateSessionSettings } from "../utils/session-settings.js";
import { parseRedisDsn } from "../utils/redis-dsn.js";
import { CLIENT_CERT_SSL_MODES, ORACLE_WALLET_FIELDS, checkDsnConflicts, resolveSourceFields } from "./source-dsn.js";

function nonEmpty(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

export function resolveAndValidateSource(source: SourceConfig, configPath: string): void {
  const prefix = `Configuration file ${configPath}: source '${source.id}'`;
  const parsed = resolveSourceFields(source, configPath, prefix);
  if (source.description !== undefined && typeof source.description !== "string") {
    throw new Error(`${prefix} has invalid description. Must be a string.`);
  }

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

  validateAwsIam(source, prefix);
  validateConnectionOptions(source, prefix);
  validateSsh(source, prefix);
  if (isCommandConnectorType(source.type)) validateCommandSource(source, prefix, parsed?.query.has("sslmode") ?? false);
  validateSslMode(source, prefix);
  if (parsed) checkDsnConflicts(source, parsed, prefix);
  validatePostgresCertificates(source, prefix);
  validateSqlServerOptions(source, prefix);
  validateOracleWallet(source, prefix);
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

function validateAwsIam(source: SourceConfig, prefix: string): void {
  const { aws_iam_auth, aws_region, aws_profile } = source;
  if (aws_iam_auth !== undefined && typeof aws_iam_auth !== "boolean") {
    throw new Error(`${prefix} has invalid aws_iam_auth. Must be a boolean (true or false).`);
  }
  if (aws_region !== undefined && !nonEmpty(aws_region)) {
    throw new Error(`${prefix} has invalid aws_region. Must be a non-empty string (e.g., "eu-west-1").`);
  }
  if (aws_profile !== undefined) {
    if (!nonEmpty(aws_profile)) throw new Error(`${prefix} has invalid aws_profile. Must be a non-empty string.`);
    if (!aws_iam_auth) throw new Error(`${prefix} aws_profile requires aws_iam_auth = true.`);
  }
  if (!aws_iam_auth) return;
  if (!source.type || !supportsAwsIam(source.type)) {
    throw new Error(`${prefix} has aws_iam_auth enabled, but this is only supported for postgres, mysql, and mariadb sources.`);
  }
  if (!aws_region) throw new Error(`${prefix} has aws_iam_auth enabled but aws_region is not specified.`);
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
  if (source.type !== "postgres" && source.type !== "mysql") {
    throw new Error(`${prefix} has 'pool_max_connections' but it is only supported for PostgreSQL and MySQL sources.`);
  }
  if (!Number.isInteger(size) || size < 1 || size > 1000) {
    throw new Error(`${prefix} has invalid pool_max_connections. Must be an integer between 1 and 1000.`);
  }
}

function validateSsh(source: SourceConfig, prefix: string): void {
  const { ssh_port, ssh_agent, ssh_host_key_fingerprint: pin } = source;
  if (ssh_port !== undefined && (typeof ssh_port !== "number" || ssh_port <= 0 || ssh_port > 65535)) {
    throw new Error(`${prefix} has invalid ssh_port. Must be between 1 and 65535.`);
  }
  if (ssh_agent !== undefined && !nonEmpty(ssh_agent)) {
    throw new Error(`${prefix} has invalid ssh_agent. Must be a path to an SSH agent socket.`);
  }
  if (pin === undefined) return;
  const invalid = `${prefix} has invalid ssh_host_key_fingerprint.`;
  if (typeof pin !== "string") {
    throw new Error(`${invalid} Must be a string of one or more comma-separated SHA256 fingerprints.`);
  }
  try {
    parseHostKeyFingerprints(pin);
  } catch (error) {
    throw new Error(`${invalid} ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateCommandSource(source: SourceConfig, prefix: string, dsnHasSslmode: boolean): void {
  const redis = source.type === "redis";
  const { name } = DATABASES[source.type];
  if (source.sslmode !== undefined || dsnHasSslmode) {
    const tls = redis ? "a rediss:// DSN for TLS" : "the connection string's own TLS options (e.g. tls=true, tlsCAFile=...)";
    throw new Error(`${prefix} has sslmode but it is not a ${name} option. Remove it and use ${tls}.`);
  }
  if (redis) validateRedisSource(source, prefix);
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

function validateRedisSource(source: SourceConfig, prefix: string): void {
  if (source.dsn !== undefined) {
    try {
      parseRedisDsn(source.dsn);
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
  if (source.database !== undefined && !/^\d+$/.test(String(source.database))) {
    throw new Error(`${prefix} has database '${source.database}' but a Redis database is a number (e.g. "0").`);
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
  const modes = ["disable", "require", "verify-ca", "verify-full"];
  if (!modes.includes(sslmode)) {
    throw new Error(`${prefix} has invalid sslmode '${sslmode}'. Valid values: ${modes.join(", ")}`);
  }
  if (sslmode === "disable" || sslmode === "require") return;
  if (type === "postgres" || type === "mysql" || type === "mariadb") return;
  const fullOnly = type === "sqlserver" || type === "oracle" || type === "clickhouse";
  if (fullOnly && sslmode === "verify-full") return;
  const supported = fullOnly ? "disable, require, verify-full" : "disable, require";
  throw new Error(`${prefix} has sslmode '${sslmode}' which is not supported for ${type}. Valid values for ${type}: ${supported}`);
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

function validatePostgresCertificates(source: SourceConfig, prefix: string): void {
  if (source.sslrootcert !== undefined) {
    // Only the PostgreSQL connector consumes sslrootcert. Rejecting it
    // elsewhere keeps a trust anchor from being silently ignored (Oracle
    // verify-full validates against the system trust store / wallet).
    if (source.type !== "postgres") {
      throw new Error(`${prefix} has sslrootcert but it is only supported for PostgreSQL.`);
    }
    if (source.sslmode !== "verify-ca" && source.sslmode !== "verify-full") {
      throw new Error(
        `${prefix} has sslrootcert but sslmode is '${source.sslmode ?? "not set"}'. ` +
          `sslrootcert requires sslmode 'verify-ca' or 'verify-full'`
      );
    }

    validateReadableFile(prefix, "sslrootcert", source.sslrootcert);
  }

  if (source.sslcert !== undefined || source.sslkey !== undefined) {
    // Only the PostgreSQL connector presents a client certificate.
    if (source.type !== "postgres") {
      throw new Error(`${prefix} has sslcert/sslkey but they are only supported for PostgreSQL.`);
    }
    // A TLS handshake needs both the certificate and its private key.
    if (source.sslcert === undefined || source.sslkey === undefined) {
      throw new Error(
        `${prefix} has ${source.sslcert !== undefined ? "sslcert" : "sslkey"} ` +
          `without ${source.sslcert !== undefined ? "sslkey" : "sslcert"}. ` +
          `sslcert and sslkey must be set together for client certificate authentication`
      );
    }
    // libpq sends the client certificate in every SSL mode, but node-postgres
    // only negotiates TLS for these modes — on a plaintext connection the
    // certificate would be silently ignored.
    if (!CLIENT_CERT_SSL_MODES.includes(source.sslmode ?? "")) {
      throw new Error(
        `${prefix} has sslcert/sslkey but sslmode is '${source.sslmode ?? "not set"}'. ` +
          `sslcert/sslkey require sslmode 'require', 'verify-ca' or 'verify-full'`
      );
    }
    validateReadableFile(prefix, "sslcert", source.sslcert);
    validateReadableFile(prefix, "sslkey", source.sslkey);
  }
}

function validateSqlServerOptions(source: SourceConfig, prefix: string): void {
  for (const key of ["authentication", "domain", "applicationIntent"] as const) {
    if (source[key] !== undefined && source.type !== "sqlserver") {
      throw new Error(`${prefix} has ${key} but it is only supported for SQL Server.`);
    }
  }
  if (source.authentication !== undefined) {
    const validAuthMethods = ["ntlm", "azure-active-directory-access-token", "entra-service-principal"];
    if (!validAuthMethods.includes(source.authentication)) {
      throw new Error(
        `${prefix} has invalid authentication '${source.authentication}'. ` +
          `Valid values: ${validAuthMethods.join(", ")}`
      );
    }

    if (source.authentication === "ntlm" && !source.domain) {
      throw new Error(`${prefix} uses NTLM authentication but 'domain' is not specified.`);
    }
  }

  if (source.domain !== undefined) {
    if (source.authentication === undefined) {
      throw new Error(
        `${prefix} has domain but authentication is not set. ` +
          `Add authentication = "ntlm" to use Windows domain authentication.`
      );
    }
    if (source.authentication !== "ntlm") {
      throw new Error(
        `${prefix} has domain but authentication is set to '${source.authentication}'. ` +
          `Domain is only valid with authentication = "ntlm".`
      );
    }
  }

  if (source.applicationIntent !== undefined) {
    if (
      typeof source.applicationIntent !== "string" ||
      !["readonly", "readwrite"].includes(source.applicationIntent.toLowerCase())
    ) {
      throw new Error(
        `${prefix} has invalid applicationIntent '${source.applicationIntent}'. ` +
          `Valid values: ReadOnly, ReadWrite`
      );
    }
  }
}

function validateOracleWallet(source: SourceConfig, prefix: string): void {
  const walletFields = ORACLE_WALLET_FIELDS.filter((field) => source[field] !== undefined);
  if (!walletFields.length) return;
  if (source.type !== "oracle") {
    throw new Error(
      `${prefix} has ${walletFields.join(", ")} but ` +
        `${walletFields.length > 1 ? "they are" : "it is"} only supported for Oracle.`
    );
  }
  for (const field of walletFields) {
    if (!nonEmpty(source[field])) {
      throw new Error(`${prefix} has invalid ${field}. Must be a non-empty string.`);
    }
  }
  if (source.sslmode !== "require" && source.sslmode !== "verify-full") {
    throw new Error(
      `${prefix} has ${walletFields.join(", ")} but sslmode is ` +
        `'${source.sslmode ?? "not set"}'. Oracle wallet/TLS options require sslmode 'require' or 'verify-full'`
    );
  }
  if (source.wallet_password !== undefined && source.wallet_location === undefined) {
    throw new Error(`${prefix} has wallet_password but no wallet_location.`);
  }
  if (source.wallet_location !== undefined) {
    const walletDir = expandHomeDir(source.wallet_location);
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(walletDir).isDirectory();
    } catch {
      // reported below
    }
    if (!isDirectory) {
      throw new Error(`${prefix} wallet_location is not an accessible directory: '${walletDir}'`);
    }
  }
}

function validateSessionOptions(source: SourceConfig, prefix: string): void {
  if (source.search_path !== undefined) {
    if (source.type !== "postgres") {
      throw new Error(`${prefix} has 'search_path' but it is only supported for PostgreSQL sources.`);
    }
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
    if (source.type !== "mysql" && source.type !== "mariadb") {
      throw new Error(`${prefix} has '${field}' but it is only supported for MySQL and MariaDB sources.`);
    }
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
    if (!supportsSessionSettings(source.type)) {
      throw new Error(`${prefix} has [sources.session] but it is only supported for MySQL, PostgreSQL and ClickHouse sources.`);
    }
    const problem = validateSessionSettings(source.session, source.type);
    if (problem !== undefined) {
      throw new Error(`${prefix} [sources.session] ${problem}`);
    }
  }
}
