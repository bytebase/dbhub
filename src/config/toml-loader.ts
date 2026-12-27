import fs from "fs";
import path from "path";
import toml from "@iarna/toml";
import type { AccessConfig, SourceConfig, TomlConfig, UnvalidatedToolConfig } from "../types/config.js";
import { parseCommandLineArgs, requireFlagValue } from "./env.js";
import { validateAccessConfig } from "./access-config.js";
import { parseConnectionInfoFromDSN, getDefaultPortForType, type ParsedConnectionInfo } from "../utils/dsn-obfuscate.js";
import { SafeURL, bracketIPv6 } from "../utils/safe-url.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";
import {
  SQLITE_DSN_PREFIX,
  SQLITE_MEMORY_PATH,
  buildSqliteDSN,
  normalizeSqliteDsn,
  parseSqliteDsnPath,
  resolveSqliteFilePath,
} from "../utils/sqlite-dsn.js";
import {
  DUCKDB_DSN_PREFIX,
  DUCKDB_MEMORY_PATH,
  buildDuckdbDSN,
  isDuckdbRemoteTarget,
  normalizeDuckdbDsn,
  parseDuckdbDsn,
  redactDuckdbTarget,
} from "../utils/duckdb-dsn.js";
import { MAX_CONNECTION_TIMEOUT_SECONDS } from "../utils/connect-timeout.js";
import { MAX_QUERY_TIMEOUT_SECONDS } from "../utils/query-timeout.js";
import { supportsSessionSettings, validateSessionSettings } from "../utils/session-settings.js";
import {
  BUILTIN_TOOL_EXECUTE_COMMAND,
  BUILTIN_TOOL_EXECUTE_SQL,
  BUILTIN_TOOL_EXPLAIN_SQL,
  BUILTIN_TOOL_HEALTH_CHECK,
  BUILTIN_TOOL_SEARCH_OBJECTS,
  isBuiltinToolName,
  isExecuteTool,
  toolsAreReadOnly,
} from "../tools/builtin-tools.js";
import { buildMongodbDSN, isMongodbDsn, parseMongodbDsn } from "../utils/mongodb-dsn.js";
import { buildRedisDSN, isRedisDsn, parseRedisDsn } from "../utils/redis-dsn.js";

/**
 * Load and parse TOML configuration file
 * Returns the parsed sources array, tools array, the access sections when the
 * file has principals, and the source of the config file
 */
export function loadTomlConfig(): {
  sources: SourceConfig[];
  tools?: TomlConfig['tools'];
  access?: AccessConfig;
  source: string;
  configPath: string;
} | null {
  const configPath = resolveTomlConfigPath();
  if (!configPath) {
    return null;
  }

  try {
    // Some Windows tools write a BOM, which the TOML parser rejects
    const fileContent = fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
    const rawToml = parseToml(fileContent);

    // An unresolved placeholder would reach the driver verbatim (e.g. as the
    // password), failing every login and eventually locking the account. Check
    // before interpolating so that a resolved value containing "${...}" is not
    // mistaken for a missing variable.
    if (Array.isArray(rawToml.sources)) {
      rawToml.sources.forEach((source, index) => {
        const missing = findUnresolvedEnvVars(source);
        if (missing.length > 0) {
          const name = typeof source?.id === "string" ? `'${source.id}'` : `#${index + 1}`;
          throw new Error(
            `source ${name} references unset environment variable(s): ${missing.join(", ")}`
          );
        }
      });
    }

    // The same for a principal: an unset ${ALICE_TOKEN} would otherwise make
    // that literal text a working token. Named by its place in the file, like
    // every entry of the access sections (see access-config.ts).
    if (Array.isArray(rawToml.principals)) {
      rawToml.principals.forEach((principal, index) => {
        const missing = findUnresolvedEnvVars(principal);
        if (missing.length > 0) {
          throw new Error(
            `[[principals]] entry ${index + 1} references unset environment variable(s): ${missing.join(", ")}`
          );
        }
      });
    }

    // Interpolate environment variables (e.g., ${DB_PASSWORD}) in all string values
    const parsedToml = interpolateEnvVars(rawToml) as TomlConfig;

    // Basic structure check before processing
    if (!Array.isArray(parsedToml.sources)) {
      throw new Error(
        `Configuration file ${configPath}: must contain a [[sources]] array. ` +
          `Use [[sources]] syntax for array of tables in TOML.`
      );
    }

    // Process first to populate fields from DSN (like type), then validate
    const sources = processSourceConfigs(parsedToml.sources, configPath);
    validateTomlConfig({ ...parsedToml, sources }, configPath);
    const access = validateAccessConfig(parsedToml, sources);

    // Not set for `:memory:`: the marker changes the source config, and a
    // config reload reconnects a changed source, discarding in-memory data.
    for (const source of sources) {
      if (
        source.type === "sqlite" &&
        parseSqliteDsnPath(buildDSNFromSource(source)) !== SQLITE_MEMORY_PATH &&
        toolsAreReadOnly(source.id, parsedToml.tools)
      ) {
        source.tools_read_only = true;
      }
      // DuckDB also uses the marker to open (or attach) the database READ_ONLY
      // and lock the engine down (see DuckDBConnector). An in-memory source
      // gets it too, so a macro from its init_script cannot read files for a
      // read-only tool; a reload ignores the marker on such a source rather
      // than reconnect and drop its data (see sourceConfigEquals).
      if (source.type === "duckdb" && toolsAreReadOnly(source.id, parsedToml.tools)) {
        source.tools_read_only = true;
      }
    }

    return {
      sources,
      tools: parsedToml.tools,
      ...(access ? { access } : {}),
      source: path.basename(configPath),
      configPath,
    };
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(
        `Failed to load TOML configuration from ${configPath}: ${error.message}`
      );
    }
    throw error;
  }
}

/**
 * Parse the file. A syntax error is reported by the parser's own first line:
 * what it expected, and the row and column. The parser follows that with the
 * offending line and its neighbours as they are in the file, which is left
 * out, so a mistyped `token = ...` or `password = ...` line does not reach
 * the log.
 */
function parseToml(fileContent: string): TomlConfig {
  try {
    return toml.parse(fileContent) as unknown as TomlConfig;
  } catch (error) {
    if (error instanceof Error && (error as { fromTOML?: boolean }).fromTOML === true) {
      throw new Error(error.message.split("\n")[0].replace(/:$/, ""));
    }
    throw error;
  }
}

/**
 * Resolve the path to the TOML configuration file.
 *
 * TOML config is loaded only when --config names it. Keep it that way: TOML
 * selects the database outright and cannot be combined with a DSN, so
 * discovering a file implicitly (from the working directory, say) would let
 * DBHub silently connect somewhere the user never named, and make an
 * explicitly supplied DSN look ignored for no visible reason.
 */
export function resolveTomlConfigPath(): string | null {
  const args = parseCommandLineArgs();

  // A bare `--config`, or `--config=`, otherwise resolves to the sentinel
  // "true" and surfaces as `not found: true`.
  const configValue = requireFlagValue("config", args, "./dbhub.toml");

  if (configValue) {
    const configPath = expandHomeDir(configValue);
    if (!fs.existsSync(configPath)) {
      throw new Error(
        `Configuration file specified by --config flag not found: ${configPath}`
      );
    }
    return configPath;
  }

  return null;
}

/**
 * Validate the structure of the parsed TOML configuration
 */
function validateTomlConfig(config: TomlConfig, configPath: string): void {
  // Check if sources array exists
  if (!config.sources) {
    throw new Error(
      `Configuration file ${configPath} must contain a [[sources]] array. ` +
        `Example:\n\n[[sources]]\nid = "my_db"\ndsn = "postgres://..."`
    );
  }

  // Check if sources array is not empty
  // Note: Array check is done in loadTomlConfig before processing
  if (config.sources.length === 0) {
    throw new Error(
      `Configuration file ${configPath}: sources array cannot be empty. ` +
        `Please define at least one source with [[sources]].`
    );
  }

  // Check for duplicate IDs
  const ids = new Set<string>();
  const duplicates: string[] = [];

  for (const source of config.sources) {
    if (!source.id) {
      throw new Error(
        `Configuration file ${configPath}: each source must have an 'id' field. ` +
          `Example: [[sources]]\nid = "my_db"`
      );
    }

    if (ids.has(source.id)) {
      duplicates.push(source.id);
    } else {
      ids.add(source.id);
    }
  }

  if (duplicates.length > 0) {
    throw new Error(
      `Configuration file ${configPath}: duplicate source IDs found: ${duplicates.join(", ")}. ` +
        `Each source must have a unique 'id' field.`
    );
  }

  // Validate each source has either DSN or sufficient connection parameters
  for (const source of config.sources) {
    validateSourceConfig(source, configPath);
  }

  // Validate tools configuration
  if (config.tools) {
    validateToolsConfig(config.tools, config.sources, configPath);
  }
}

/**
 * Validate tools configuration
 */
function validateToolsConfig(
  tools: UnvalidatedToolConfig[],
  sources: SourceConfig[],
  configPath: string
): void {
  // Check for duplicate tool+source combinations
  const toolSourcePairs = new Set<string>();

  for (const tool of tools) {
    if (!tool.name) {
      throw new Error(
        `Configuration file ${configPath}: all tools must have a 'name' field`
      );
    }

    if (!tool.source) {
      throw new Error(
        `Configuration file ${configPath}: tool '${tool.name}' must have a 'source' field`
      );
    }

    if ((tool as { members?: unknown }).members !== undefined) {
      throw new Error(
        `Configuration file ${configPath}: tool '${tool.name}' cannot have a 'members' field. ` +
          `Grant a tool to callers with an [[iam]] rule.`
      );
    }

    // Check for duplicate tool+source combination
    const pairKey = `${tool.name}:${tool.source}`;
    if (toolSourcePairs.has(pairKey)) {
      throw new Error(
        `Configuration file ${configPath}: duplicate tool configuration found for '${tool.name}' on source '${tool.source}'`
      );
    }
    toolSourcePairs.add(pairKey);

    // Validate source reference exists
    if (!sources.some((s) => s.id === tool.source)) {
      throw new Error(
        `Configuration file ${configPath}: tool '${tool.name}' references unknown source '${tool.source}'`
      );
    }

    // A MongoDB source runs commands, not SQL; the tools are not interchangeable.
    const source = sources.find((s) => s.id === tool.source)!;
    validateToolFitsSource(tool, source, configPath);

    if (tool.description !== undefined && typeof tool.description !== "string") {
      throw new Error(
        `Configuration file ${configPath}: tool '${tool.name}' has invalid description. Must be a string.`
      );
    }

    // Validate based on tool type (built-in vs custom)
    const isBuiltin = isBuiltinToolName(tool.name);

    if (isBuiltin) {
      // Built-in tools should NOT have custom tool fields
      if (tool.description || tool.statement || tool.parameters) {
        throw new Error(
          `Configuration file ${configPath}: built-in tool '${tool.name}' cannot have description, statement, or parameters fields`
        );
      }

      // Only execute_sql and execute_command can have readonly and max_rows
      if (!isExecuteTool(tool.name) && (tool.readonly !== undefined || tool.max_rows !== undefined)) {
        throw new Error(
          `Configuration file ${configPath}: tool '${tool.name}' cannot have readonly or max_rows fields ` +
            `(these are only valid for the ${BUILTIN_TOOL_EXECUTE_SQL} and ${BUILTIN_TOOL_EXECUTE_COMMAND} tools)`
        );
      }
    } else {
      // Custom tools MUST have description and statement
      if (!tool.description || !tool.statement) {
        throw new Error(
          `Configuration file ${configPath}: custom tool '${tool.name}' must have 'description' and 'statement' fields`
        );
      }
    }

    // Validate max_rows if provided
    if (tool.max_rows !== undefined) {
      if (typeof tool.max_rows !== "number" || tool.max_rows <= 0) {
        throw new Error(
          `Configuration file ${configPath}: tool '${tool.name}' has invalid max_rows. Must be a positive integer.`
        );
      }
    }

    // Validate readonly if provided
    if (tool.readonly !== undefined && typeof tool.readonly !== "boolean") {
      throw new Error(
        `Configuration file ${configPath}: tool '${tool.name}' has invalid readonly. Must be a boolean (true or false).`
      );
    }
  }
}

/** Where a user who gave a SQL-configured DBHub a MongoDB connection string should go. */
const MONGODB_DOCS_URL = "https://dbhub.ai/docs/supported-databases#mongodb";
const REDIS_DOCS_URL = "https://dbhub.ai/docs/supported-databases#redis";

/**
 * Reject a tool on a source of the wrong kind: SQL tools on a MongoDB source,
 * and execute_command on a SQL source. There is no alias between execute_sql
 * and execute_command, so each message names the tool to use instead.
 */
function validateToolFitsSource(tool: UnvalidatedToolConfig, source: SourceConfig, configPath: string): void {
  if (source.type === "redis") {
    validateToolFitsRedisSource(tool, source, configPath);
    return;
  }
  if (source.type !== "mongodb") {
    if (tool.name === BUILTIN_TOOL_EXECUTE_COMMAND) {
      throw new Error(
        `Configuration file ${configPath}: Source "${source.id}" is ${source.type}, which has no ${BUILTIN_TOOL_EXECUTE_COMMAND} tool. ` +
          `Use ${BUILTIN_TOOL_EXECUTE_SQL}.`
      );
    }
    return;
  }

  const prefix = `Configuration file ${configPath}: Source "${source.id}" is MongoDB, which has no`;
  if (tool.name === BUILTIN_TOOL_EXECUTE_SQL) {
    // The bundle and plugin ship a fixed TOML with execute_sql, so this is
    // what a user who gave one of them a MongoDB connection string reads.
    throw new Error(
      `${prefix} ${BUILTIN_TOOL_EXECUTE_SQL} tool. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.\n` +
        `The DBHub bundle and plugin are configured for SQL databases. To use MongoDB, run DBHub with your own configuration: ${MONGODB_DOCS_URL}`
    );
  }
  if (tool.name === BUILTIN_TOOL_EXPLAIN_SQL) {
    throw new Error(
      `${prefix} ${BUILTIN_TOOL_EXPLAIN_SQL} tool. Explain is itself a command: ` +
        `run {"explain": {"find": ...}} through ${BUILTIN_TOOL_EXECUTE_COMMAND}.`
    );
  }
  if (!isBuiltinToolName(tool.name)) {
    throw new Error(
      `${prefix} custom tools: tool '${tool.name}' is a SQL statement. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.`
    );
  }
}

/** A Redis source takes execute_command and search_objects, and nothing that runs SQL. */
function validateToolFitsRedisSource(tool: UnvalidatedToolConfig, source: SourceConfig, configPath: string): void {
  if (tool.name === BUILTIN_TOOL_EXECUTE_COMMAND || tool.name === BUILTIN_TOOL_SEARCH_OBJECTS) {
    return;
  }
  const prefix = `Configuration file ${configPath}: Source "${source.id}" is Redis, which has no`;
  if (tool.name === BUILTIN_TOOL_EXECUTE_SQL) {
    throw new Error(
      `${prefix} ${BUILTIN_TOOL_EXECUTE_SQL} tool. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.\n` +
        `The DBHub bundle and plugin are configured for SQL databases. To use Redis, run DBHub with your own configuration: ${REDIS_DOCS_URL}`
    );
  }
  if (tool.name === BUILTIN_TOOL_EXPLAIN_SQL) {
    throw new Error(`${prefix} ${BUILTIN_TOOL_EXPLAIN_SQL} tool: Redis has no query plans. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.`);
  }
  if (tool.name === BUILTIN_TOOL_HEALTH_CHECK) {
    throw new Error(
      `${prefix} ${BUILTIN_TOOL_HEALTH_CHECK} tool. Run ["INFO"] through ${BUILTIN_TOOL_EXECUTE_COMMAND} for memory, clients and keyspace statistics.`
    );
  }
  throw new Error(
    `${prefix} custom tools: tool '${tool.name}' is a SQL statement. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.`
  );
}

/**
 * Read a query parameter's value from a DSN's raw query string, distinguishing
 * "absent" (returns null) from "present but empty" (returns "").
 *
 * SafeURL drops params whose value is empty (e.g. `?sslmode=`), which would make
 * an empty-but-present param look absent — causing conflict checks to be skipped
 * and the merge step to append a duplicate param. Scanning the raw query string
 * here avoids that.
 */
/** Raw (undecoded) keys of a DSN's query string, in order, duplicates included. */
function rawDSNQueryKeys(dsn: string): string[] {
  const queryStart = dsn.indexOf("?");
  if (queryStart === -1) {
    return [];
  }
  return dsn
    .substring(queryStart + 1)
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const eq = pair.indexOf("=");
      return eq === -1 ? pair : pair.substring(0, eq);
    });
}

/** How many times `key` appears in the DSN's query string. */
function countRawDSNQueryParam(dsn: string, key: string): number {
  return rawDSNQueryKeys(dsn).filter((rawKey) => rawKey === key).length;
}

function getRawDSNQueryParam(dsn: string, key: string): string | null {
  const queryStart = dsn.indexOf("?");
  if (queryStart === -1) {
    return null;
  }
  // Match SQL Server's decoded sslmode keys so merging cannot invent a duplicate.
  if (key === "sslmode" && dsn.startsWith("sqlserver://")) {
    return new URLSearchParams(dsn.substring(queryStart + 1)).get(key);
  }
  // SQL Server's applicationIntent key is also matched case-insensitively.
  if (key === "applicationIntent" && dsn.startsWith("sqlserver://")) {
    for (const [rawKey, value] of new URLSearchParams(dsn.substring(queryStart + 1))) {
      if (rawKey.toLowerCase() === "applicationintent") {
        return value;
      }
    }
    return null;
  }
  for (const pair of dsn.substring(queryStart + 1).split("&")) {
    if (pair === "") {
      continue;
    }
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.substring(0, eq);
    if (rawKey === key) {
      const rawValue = eq === -1 ? "" : pair.substring(eq + 1);
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
}

/** Oracle wallet / mutual TLS fields, also accepted as DSN query parameters of the same name. */
const ORACLE_WALLET_FIELDS = ["wallet_location", "wallet_password", "ssl_server_cert_dn"] as const;

/** SSL modes in which a PostgreSQL client certificate (sslcert/sslkey) is presented. */
const CLIENT_CERT_SSL_MODES: ReadonlyArray<string> = ["require", "verify-ca", "verify-full"];

/**
 * Ensure a file referenced by a source field exists, is a regular file and is
 * readable, so a bad path fails at config load rather than at first connect.
 */
function validateReadableFile(
  source: SourceConfig,
  field: string,
  filePath: string,
  configPath: string
): void {
  const expandedPath = expandHomeDir(filePath);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(expandedPath);
  } catch {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' ${field} file not found or not accessible: '${expandedPath}'`
    );
  }
  if (!stats.isFile()) {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' ${field} path is not a regular file: '${expandedPath}'`
    );
  }
  try {
    fs.accessSync(expandedPath, fs.constants.R_OK);
  } catch {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' ${field} file is not readable: '${expandedPath}'`
    );
  }
}

/**
 * Reject standalone fields that contradict a DSN.
 *
 * A DSN already encodes the connection identity (type/host/port/database/user/
 * password) and may carry query parameters (sslmode/sslrootcert/sslcert/sslkey plus the SQL
 * Server instanceName/authentication/domain/applicationIntent). When the user also sets one of
 * those as a standalone field with a different value, the DSN wins at connection
 * time (buildDSNFromSource returns the DSN), so the field would be silently
 * ignored — we fail fast here instead.
 *
 * A field left unset never trips this check: processSourceConfigs() copies a
 * subset of these (type/host/port/database/user + sslmode/sslrootcert/sslcert/sslkey) from the
 * DSN into the source when the field is unset, so they end up matching.
 */
function validateDSNFieldConflicts(source: SourceConfig, configPath: string): void {
  const conflict = (field: string, fieldValue: string, dsnValue: string): never => {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has conflicting ${field}: ` +
        `the DSN specifies '${dsnValue}' but the ${field} field is '${fieldValue}'. ` +
        `Set ${field} in only one place, or make the two values match.`
    );
  };

  const info = parseConnectionInfoFromDSN(source.dsn!);

  // Reject a type field that disagrees with the DSN protocol. Checked before the
  // SQLite short-circuit below, and keyed off the DSN's parsed type rather than
  // source.type, so a `type = "sqlite"` paired with a non-SQLite DSN (or the
  // reverse) is still caught instead of silently skipped.
  if (source.type && info?.type && source.type !== info.type) {
    conflict("type", source.type, info.type);
  }

  if (info?.type === "duckdb") {
    // Only an explicit field is an assertion about the target. A redacted
    // display name cannot identify a database uniquely, so fill it in last.
    if (source.database !== undefined) {
      const target = parseDuckdbDsn(source.dsn!);
      const database = target.kind === "file" ? duckdbFilePath(target.path)
        : target.kind === "remote" ? target.target : DUCKDB_MEMORY_PATH;
      if (source.database !== database) {
        conflict("database", redactDuckdbTarget(source.database), redactDuckdbTarget(database));
      }
    }
    source.database = info.database;
    return;
  }

  // A SQLite DSN only carries a database path — no host/credentials or
  // query-string fields to cross-check.
  if (info?.type === "sqlite") {
    return;
  }

  // A MongoDB connection string can list several hosts, which SafeURL cannot
  // read, and has none of the dual-home query fields.
  if (isMongodbDsn(source.dsn!)) {
    validateMongodbDSNFieldConflicts(source, info, conflict, configPath);
    return;
  }

  let url: SafeURL;
  try {
    url = new SafeURL(source.dsn!);
  } catch {
    // DSN parse failures are surfaced by the connector; skip the conflict check
    return;
  }

  // Identity fields embedded in the DSN
  if (info) {
    // Hostnames are case-insensitive, so compare them normalized
    if (source.host && info.host && source.host.toLowerCase() !== info.host.toLowerCase()) {
      conflict("host", source.host, info.host);
    }
    if (source.port !== undefined && info.port !== undefined && source.port !== info.port) {
      conflict("port", String(source.port), String(info.port));
    }
    if (source.database && info.database && source.database !== info.database) {
      conflict("database", source.database, info.database);
    }
    // A `database` field is never injected into the DSN, so pairing one with a
    // DSN that names no database would silently connect without a default
    // database. Fail loudly instead, mirroring the password check below.
    if (source.database && !info.database) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has a 'database' field but the DSN names no database. ` +
          `The field is ignored at connection time — add the database to the DSN, or use individual connection parameters instead of a DSN.`
      );
    }
    if (source.user && info.user && source.user !== info.user) {
      conflict("user", source.user, info.user);
    }
  }

  // Password is never introspected into a field (omitted from API responses),
  // so compare against the DSN directly. Never echo the values.
  if (source.password && source.password !== url.password) {
    if (!url.password) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has a 'password' field but the DSN has no password. ` +
          `The field is ignored at connection time — add the password to the DSN, or use individual connection parameters instead of a DSN.`
      );
    }
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has a 'password' field that conflicts ` +
        `with the password in the DSN. Set the password in only one place.`
    );
  }

  // Dual-home query-string fields. Use the raw query string (not SafeURL, which
  // drops empty-valued params) so a present-but-empty param like `?sslmode=` is
  // still treated as present and a conflicting field is rejected.
  const dsnSslmode = getRawDSNQueryParam(source.dsn!, "sslmode");
  if (source.sslmode && dsnSslmode !== null && dsnSslmode !== source.sslmode) {
    if (source.type === "sqlserver") {
      throw new Error("Conflicting SQL Server sslmode. Set sslmode in only one place, or make the two values match.");
    }
    conflict("sslmode", source.sslmode, dsnSslmode);
  }

  const dsnSslrootcert = getRawDSNQueryParam(source.dsn!, "sslrootcert");
  if (
    source.sslrootcert &&
    dsnSslrootcert !== null &&
    expandHomeDir(source.sslrootcert) !== expandHomeDir(dsnSslrootcert)
  ) {
    conflict("sslrootcert", expandHomeDir(source.sslrootcert), expandHomeDir(dsnSslrootcert));
  }

  // sslcert/sslkey are compared the same way as sslrootcert: as expanded paths.
  for (const field of ["sslcert", "sslkey"] as const) {
    const fieldValue = source[field];
    const dsnValue = getRawDSNQueryParam(source.dsn!, field);
    if (fieldValue && dsnValue !== null && expandHomeDir(fieldValue) !== expandHomeDir(dsnValue)) {
      conflict(field, expandHomeDir(fieldValue), expandHomeDir(dsnValue));
    }
  }

  const dsnInstanceName = getRawDSNQueryParam(source.dsn!, "instanceName");
  if (source.instanceName && dsnInstanceName !== null && dsnInstanceName !== source.instanceName) {
    conflict("instanceName", source.instanceName, dsnInstanceName);
  }

  const dsnAuthentication = getRawDSNQueryParam(source.dsn!, "authentication");
  if (source.authentication && dsnAuthentication !== null && dsnAuthentication !== source.authentication) {
    conflict("authentication", source.authentication, dsnAuthentication);
  }

  const dsnDomain = getRawDSNQueryParam(source.dsn!, "domain");
  if (source.domain && dsnDomain !== null && dsnDomain !== source.domain) {
    conflict("domain", source.domain, dsnDomain);
  }

  // Case-insensitive, like the SQL Server DSN parser.
  const dsnApplicationIntent = getRawDSNQueryParam(source.dsn!, "applicationIntent");
  if (
    source.applicationIntent &&
    dsnApplicationIntent !== null &&
    dsnApplicationIntent.toLowerCase() !== String(source.applicationIntent).toLowerCase()
  ) {
    conflict("applicationIntent", source.applicationIntent, dsnApplicationIntent);
  }

  // A repeated wallet parameter is ambiguous: this loader reads the first
  // occurrence and SafeURL (hence the connector) the last, so the directory
  // checked here could differ from the one used at connection time.
  for (const field of ORACLE_WALLET_FIELDS) {
    if (countRawDSNQueryParam(source.dsn!, field) > 1) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has ${field} more than once in the DSN. Set it once.`
      );
    }
  }

  const dsnWalletLocation = getRawDSNQueryParam(source.dsn!, "wallet_location");
  if (
    source.wallet_location &&
    dsnWalletLocation !== null &&
    expandHomeDir(source.wallet_location) !== expandHomeDir(dsnWalletLocation)
  ) {
    conflict("wallet_location", expandHomeDir(source.wallet_location), expandHomeDir(dsnWalletLocation));
  }

  const dsnCertDN = getRawDSNQueryParam(source.dsn!, "ssl_server_cert_dn");
  if (source.ssl_server_cert_dn && dsnCertDN !== null && dsnCertDN !== source.ssl_server_cert_dn) {
    conflict("ssl_server_cert_dn", source.ssl_server_cert_dn, dsnCertDN);
  }

  // Same check, but never echo the secret values.
  const dsnWalletPassword = getRawDSNQueryParam(source.dsn!, "wallet_password");
  if (source.wallet_password && dsnWalletPassword !== null && dsnWalletPassword !== source.wallet_password) {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has conflicting wallet_password: ` +
        `the DSN and the wallet_password field differ. Set wallet_password in only one place.`
    );
  }
}

/** The identity fields of a MongoDB source against its connection string. */
function validateMongodbDSNFieldConflicts(
  source: SourceConfig,
  info: ParsedConnectionInfo | null,
  conflict: (field: string, fieldValue: string, dsnValue: string) => never,
  configPath: string
): void {
  let dsnPassword: string | undefined;
  try {
    dsnPassword = parseMongodbDsn(source.dsn!).password;
  } catch {
    // The connector reports a connection string it cannot read
    return;
  }
  if (info) {
    if (source.host && info.host && source.host.toLowerCase() !== info.host.toLowerCase()) {
      conflict("host", source.host, info.host);
    }
    if (source.port !== undefined && info.port !== undefined && source.port !== info.port) {
      conflict("port", String(source.port), String(info.port));
    }
    if (source.database && info.database && source.database !== info.database) {
      conflict("database", source.database, info.database);
    }
    if (source.database && !info.database) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has a 'database' field but the DSN names no database. ` +
          `The field is ignored at connection time — add the database to the DSN, or use individual connection parameters instead of a DSN.`
      );
    }
    if (source.user && info.user && source.user !== info.user) {
      conflict("user", source.user, info.user);
    }
  }
  if (source.password && source.password !== dsnPassword) {
    throw new Error(
      dsnPassword
        ? `Configuration file ${configPath}: source '${source.id}' has a 'password' field that conflicts ` +
            `with the password in the DSN. Set the password in only one place.`
        : `Configuration file ${configPath}: source '${source.id}' has a 'password' field but the DSN has no password. ` +
            `The field is ignored at connection time — add the password to the DSN, or use individual connection parameters instead of a DSN.`
    );
  }
}

/**
 * Validate a single source configuration
 */
function validateSourceConfig(source: SourceConfig, configPath: string): void {
  // Read into every tool description of the source.
  if (source.description !== undefined && typeof source.description !== "string") {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has invalid description. Must be a string.`
    );
  }

  const hasConnectionParams =
    source.type &&
    (source.type === "sqlite" || source.type === "duckdb" ? source.database : source.host);

  if (!source.dsn && !hasConnectionParams) {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' must have either:\n` +
        `  - 'dsn' field (e.g., dsn = "postgres://user:pass@host:5432/dbname")\n` +
        `  - OR connection parameters (type, host, database, user, password)\n` +
        `  - For SQLite: type = "sqlite" and database path\n` +
        `  - For DuckDB: type = "duckdb" and database (a path, ":memory:", or a target such as "quack:host:9494")`
    );
  }

  // Validate type if provided
  if (source.type) {
    const validTypes = ["postgres", "mysql", "mariadb", "sqlserver", "sqlite", "oracle", "clickhouse", "duckdb", "mongodb", "redis"];
    if (!validTypes.includes(source.type)) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid type '${source.type}'. ` +
          `Valid types: ${validTypes.join(", ")}`
      );
    }
  }

  // Validate AWS IAM auth fields
  if (
    source.aws_iam_auth !== undefined &&
    typeof source.aws_iam_auth !== "boolean"
  ) {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has invalid aws_iam_auth. ` +
        `Must be a boolean (true or false).`
    );
  }

  if (source.aws_region !== undefined) {
    if (
      typeof source.aws_region !== "string" ||
      source.aws_region.trim().length === 0
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid aws_region. ` +
          `Must be a non-empty string (e.g., "eu-west-1").`
      );
    }
  }

  if (source.aws_profile !== undefined) {
    if (
      typeof source.aws_profile !== "string" ||
      source.aws_profile.trim().length === 0
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid aws_profile. ` +
          `Must be a non-empty string.`
      );
    }
    if (source.aws_iam_auth !== true) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' aws_profile requires ` +
          `aws_iam_auth = true.`
      );
    }
  }

  if (source.aws_iam_auth === true) {
    const validIamTypes = ["postgres", "mysql", "mariadb"];
    if (!source.type || !validIamTypes.includes(source.type)) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has aws_iam_auth enabled, ` +
          `but this is only supported for postgres, mysql, and mariadb sources.`
      );
    }
    if (!source.aws_region) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has aws_iam_auth enabled ` +
          `but aws_region is not specified.`
      );
    }
  }

  // Validate connection_timeout if provided. Bounded for the reason
  // query_timeout is, below: a delay no timer holds (TOML's `inf` included)
  // fires after 1 ms, which would fail every connect at once.
  if (source.connection_timeout !== undefined) {
    if (
      typeof source.connection_timeout !== "number" ||
      !Number.isFinite(source.connection_timeout) ||
      source.connection_timeout <= 0 ||
      source.connection_timeout > MAX_CONNECTION_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid connection_timeout. ` +
          `Must be a positive number of seconds, at most ${MAX_CONNECTION_TIMEOUT_SECONDS}.`
      );
    }
  }

  // Validate query_timeout if provided. TOML accepts `inf`, and Node timers
  // cannot represent delays above ~24.8 days (see utils/query-timeout.ts), so
  // the value is bounded here instead of silently clamping to an immediate
  // client-side timeout.
  if (source.query_timeout !== undefined) {
    if (
      !Number.isFinite(source.query_timeout) ||
      source.query_timeout <= 0 ||
      source.query_timeout > MAX_QUERY_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid query_timeout. ` +
          `Must be a positive number of seconds, at most ${MAX_QUERY_TIMEOUT_SECONDS}.`
      );
    }
  }

  if (source.pool_max_connections !== undefined) {
    if (source.type !== "postgres" && source.type !== "mysql") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has 'pool_max_connections' but it is only supported for PostgreSQL and MySQL sources.`
      );
    }
    if (
      !Number.isInteger(source.pool_max_connections) ||
      source.pool_max_connections < 1 ||
      source.pool_max_connections > 1000
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid pool_max_connections. ` +
          `Must be an integer between 1 and 1000.`
      );
    }
  }

  // Validate SSH port if provided
  if (source.ssh_port !== undefined) {
    if (
      typeof source.ssh_port !== "number" ||
      source.ssh_port <= 0 ||
      source.ssh_port > 65535
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid ssh_port. ` +
          `Must be between 1 and 65535.`
      );
    }
  }

  // Validate SSH agent socket path if provided
  if (source.ssh_agent !== undefined) {
    if (typeof source.ssh_agent !== "string" || source.ssh_agent.trim() === "") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid ssh_agent. ` +
          `Must be a path to an SSH agent socket.`
      );
    }
  }

  // Validate SSH host key fingerprints if provided. A malformed entry must stop
  // startup: silently skipping it would leave the tunnel unverified.
  if (source.ssh_host_key_fingerprint !== undefined) {
    if (typeof source.ssh_host_key_fingerprint !== "string") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid ssh_host_key_fingerprint. ` +
          `Must be a string of one or more comma-separated SHA256 fingerprints.`
      );
    }
    try {
      parseHostKeyFingerprints(source.ssh_host_key_fingerprint);
    } catch (error) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid ssh_host_key_fingerprint. ` +
          (error instanceof Error ? error.message : String(error))
      );
    }
  }

  if (source.type === "mongodb") {
    validateMongodbSource(source, configPath);
  }
  if (source.type === "redis") {
    validateRedisSource(source, configPath);
  }

  // Validate sslmode if provided
  if (source.sslmode !== undefined) {
    // SQLite doesn't support SSL (local file-based database)
    if (source.type === "sqlite") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslmode but SQLite does not support SSL. ` +
          `Remove the sslmode field for SQLite sources.`
      );
    }
    // DuckDB is embedded; a remote target's transport is chosen by its scheme
    if (source.type === "duckdb") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslmode but DuckDB does not use it. ` +
          `Remove the sslmode field for DuckDB sources; a remote target's transport follows its scheme (e.g. https://, quack:).`
      );
    }

    const validSslModes = ["disable", "require", "verify-ca", "verify-full"];
    if (!validSslModes.includes(source.sslmode)) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid sslmode '${source.sslmode}'. ` +
          `Valid values: ${validSslModes.join(", ")}`
      );
    }

    // verify-ca (chain only) is PostgreSQL, MySQL and MariaDB; SQL Server,
    // Oracle and ClickHouse only offer verify-full (server certificate and hostname).
    const verifyModesByType: Record<string, string[]> = {
      postgres: ["verify-ca", "verify-full"],
      mysql: ["verify-ca", "verify-full"],
      mariadb: ["verify-ca", "verify-full"],
      sqlserver: ["verify-full"],
      oracle: ["verify-full"],
      clickhouse: ["verify-full"],
    };
    if (
      (source.sslmode === "verify-ca" || source.sslmode === "verify-full") &&
      !(verifyModesByType[source.type] ?? []).includes(source.sslmode)
    ) {
      const supported = ["disable", "require", ...(verifyModesByType[source.type] ?? [])];
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslmode '${source.sslmode}' which is not supported for ${source.type}. ` +
          `Valid values for ${source.type}: ${supported.join(", ")}`
      );
    }
  }

  // Reject fields that contradict the DSN. A DSN already encodes the connection
  // identity (type/host/port/database/user/password) and may carry query params
  // (sslmode/sslrootcert/sslcert/sslkey/instanceName/authentication/domain/applicationIntent). When the same value
  // is also set as a standalone field with a different value, the field is
  // silently ignored at connection time, so we fail fast instead.
  if (source.dsn) {
    validateDSNFieldConflicts(source, configPath);
  }

  // Validate sslrootcert if provided
  if (source.sslrootcert !== undefined) {
    // Only the PostgreSQL connector consumes sslrootcert. Rejecting it
    // elsewhere keeps a trust anchor from being silently ignored (Oracle
    // verify-full validates against the system trust store / wallet).
    if (source.type !== "postgres") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslrootcert but it is only supported for PostgreSQL.`
      );
    }
    if (source.sslmode !== "verify-ca" && source.sslmode !== "verify-full") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslrootcert but sslmode is '${source.sslmode ?? "not set"}'. ` +
          `sslrootcert requires sslmode 'verify-ca' or 'verify-full'`
      );
    }

    validateReadableFile(source, "sslrootcert", source.sslrootcert, configPath);
  }

  // Validate client certificate authentication (sslcert + sslkey)
  if (source.sslcert !== undefined || source.sslkey !== undefined) {
    // Only the PostgreSQL connector presents a client certificate.
    if (source.type !== "postgres") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslcert/sslkey but they are only supported for PostgreSQL.`
      );
    }
    // A TLS handshake needs both the certificate and its private key.
    if (source.sslcert === undefined || source.sslkey === undefined) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has ${source.sslcert !== undefined ? "sslcert" : "sslkey"} ` +
          `without ${source.sslcert !== undefined ? "sslkey" : "sslcert"}. ` +
          `sslcert and sslkey must be set together for client certificate authentication`
      );
    }
    // libpq sends the client certificate in every SSL mode, but node-postgres
    // only negotiates TLS for these modes — on a plaintext connection the
    // certificate would be silently ignored.
    if (!CLIENT_CERT_SSL_MODES.includes(source.sslmode ?? "")) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has sslcert/sslkey but sslmode is '${source.sslmode ?? "not set"}'. ` +
          `sslcert/sslkey require sslmode 'require', 'verify-ca' or 'verify-full'`
      );
    }
    validateReadableFile(source, "sslcert", source.sslcert, configPath);
    validateReadableFile(source, "sslkey", source.sslkey, configPath);
  }

  // Validate SQL Server authentication options
  // Note: source.type is already populated from DSN by processSourceConfigs
  if (source.authentication !== undefined) {
    // authentication is only valid for SQL Server
    if (source.type !== "sqlserver") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has authentication but it is only supported for SQL Server.`
      );
    }

    const validAuthMethods = ["ntlm", "azure-active-directory-access-token", "entra-service-principal"];
    if (!validAuthMethods.includes(source.authentication)) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid authentication '${source.authentication}'. ` +
          `Valid values: ${validAuthMethods.join(", ")}`
      );
    }

    // NTLM requires domain
    if (source.authentication === "ntlm" && !source.domain) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' uses NTLM authentication but 'domain' is not specified.`
      );
    }
  }

  // Validate domain field
  if (source.domain !== undefined) {
    // domain is only valid for SQL Server
    if (source.type !== "sqlserver") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has domain but it is only supported for SQL Server.`
      );
    }

    // domain requires authentication=ntlm
    if (source.authentication === undefined) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has domain but authentication is not set. ` +
          `Add authentication = "ntlm" to use Windows domain authentication.`
      );
    }
    if (source.authentication !== "ntlm") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has domain but authentication is set to '${source.authentication}'. ` +
          `Domain is only valid with authentication = "ntlm".`
      );
    }
  }

  // Validate applicationIntent field
  if (source.applicationIntent !== undefined) {
    if (source.type !== "sqlserver") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has applicationIntent but it is only supported for SQL Server.`
      );
    }
    if (
      typeof source.applicationIntent !== "string" ||
      !["readonly", "readwrite"].includes(source.applicationIntent.toLowerCase())
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid applicationIntent '${source.applicationIntent}'. ` +
          `Valid values: ReadOnly, ReadWrite`
      );
    }
  }

  // Validate Oracle wallet / mutual TLS options
  const walletFields = ORACLE_WALLET_FIELDS.filter((field) => source[field] !== undefined);
  if (walletFields.length > 0) {
    if (source.type !== "oracle") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has ${walletFields.join(", ")} but ` +
          `${walletFields.length > 1 ? "they are" : "it is"} only supported for Oracle.`
      );
    }
    for (const field of walletFields) {
      if (typeof source[field] !== "string" || source[field]!.trim().length === 0) {
        throw new Error(
          `Configuration file ${configPath}: source '${source.id}' has invalid ${field}. Must be a non-empty string.`
        );
      }
    }
    if (source.sslmode !== "require" && source.sslmode !== "verify-full") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has ${walletFields.join(", ")} but sslmode is ` +
          `'${source.sslmode ?? "not set"}'. Oracle wallet/TLS options require sslmode 'require' or 'verify-full'`
      );
    }
    if (source.wallet_password !== undefined && source.wallet_location === undefined) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has wallet_password but no wallet_location.`
      );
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
        throw new Error(
          `Configuration file ${configPath}: source '${source.id}' wallet_location is not an accessible directory: '${walletDir}'`
        );
      }
    }
  }

  // Validate search_path (PostgreSQL only)
  if (source.search_path !== undefined) {
    if (source.type !== "postgres") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has 'search_path' but it is only supported for PostgreSQL sources.`
      );
    }
    if (typeof source.search_path !== "string" || source.search_path.trim().length === 0) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid search_path. ` +
          `Must be a non-empty string of comma-separated schema names (e.g., "myschema,public").`
      );
    }

  }

  // Validate timezone (MySQL/MariaDB only)
  if (source.timezone !== undefined) {
    if (source.type !== "mysql" && source.type !== "mariadb") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has 'timezone' but it is only supported for MySQL and MariaDB sources.`
      );
    }
    // Accepted by mysql2/mariadb drivers: "local", "Z", or "±HH:MM" (e.g., "+09:00").
    // The typeof guard is required: TOML can yield non-strings (e.g. arrays), and
    // RegExp.test() would coerce a single-element array like ["local"] to a passing
    // string before it reaches the driver as a non-string value.
    if (
      typeof source.timezone !== "string" ||
      !/^(?:local|Z|[+-]\d\d:\d\d)$/.test(source.timezone)
    ) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid timezone '${source.timezone}'. ` +
          `Must be "local", "Z" (UTC), or an offset like "+09:00".`
      );
    }
  }

  // Validate charset (MySQL/MariaDB only)
  if (source.charset !== undefined) {
    if (source.type !== "mysql" && source.type !== "mariadb") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has 'charset' but it is only supported for MySQL and MariaDB sources.`
      );
    }
    // The set of valid character sets is large and server-version dependent, so we
    // only require a non-empty string here; the driver rejects unknown names at
    // connect time. The typeof guard also rejects non-strings (e.g. a TOML array
    // like ["utf8mb4"]) before they reach the driver.
    if (typeof source.charset !== "string" || source.charset.trim() === "") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid charset '${source.charset}'. ` +
          `Must be a non-empty string naming a character set (e.g. "utf8mb4").`
      );
    }
  }

  // Validate collation (MySQL/MariaDB only)
  if (source.collation !== undefined) {
    if (source.type !== "mysql" && source.type !== "mariadb") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has 'collation' but it is only supported for MySQL and MariaDB sources.`
      );
    }
    // As with charset, the set of valid collations is large and server-version
    // dependent, so we only require a non-empty string; the driver validates the name.
    if (typeof source.collation !== "string" || source.collation.trim() === "") {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has invalid collation '${source.collation}'. ` +
          `Must be a non-empty string naming a collation (e.g. "utf8mb4_0900_ai_ci").`
      );
    }
  }

  // Validate [sources.session] (MySQL/PostgreSQL/ClickHouse only)
  if (source.session !== undefined) {
    if (!supportsSessionSettings(source.type)) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' has [sources.session] but it is only supported for MySQL, PostgreSQL and ClickHouse sources.`
      );
    }
    const problem = validateSessionSettings(source.session, source.type);
    if (problem !== undefined) {
      throw new Error(
        `Configuration file ${configPath}: source '${source.id}' [sources.session] ${problem}`
      );
    }
  }

  // Reject readonly and max_rows at source level (they should be set on tools instead)
  if ((source as any).readonly !== undefined) {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has 'readonly' field, but readonly must be configured per-tool, not per-source. ` +
        `Move 'readonly' to [[tools]] configuration instead.`
    );
  }
  if ((source as any).max_rows !== undefined) {
    throw new Error(
      `Configuration file ${configPath}: source '${source.id}' has 'max_rows' field, but max_rows must be configured per-tool, not per-source. ` +
        `Move 'max_rows' to [[tools]] configuration instead.`
    );
  }
}

/**
 * What a Redis source cannot carry: DBHub's sslmode (the rediss:// scheme is
 * TLS), a query_timeout DBHub could not keep, a SQL init_script, and an SSH
 * tunnel. Options that belong to one SQL engine (search_path, timezone,
 * charset, collation, [sources.session]) are rejected by their own checks.
 */
function validateRedisSource(source: SourceConfig, configPath: string): void {
  const prefix = `Configuration file ${configPath}: source '${source.id}'`;
  if (source.dsn !== undefined) {
    try {
      parseRedisDsn(source.dsn);
    } catch (error) {
      // sslmode in the DSN is reported below, in the same words as the field
      if (getRawDSNQueryParam(source.dsn, "sslmode") === null) {
        throw new Error(`${prefix} has an invalid Redis DSN: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const dsnHasSslmode = source.dsn !== undefined && getRawDSNQueryParam(source.dsn, "sslmode") !== null;
  if (source.sslmode !== undefined || dsnHasSslmode) {
    throw new Error(`${prefix} has sslmode but it is not a Redis option. Remove it and use a rediss:// DSN for TLS.`);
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
  if (source.init_script !== undefined) {
    throw new Error(`${prefix} has init_script but it is a SQL script and is not supported for Redis sources.`);
  }
  const sshFields = Object.keys(source).filter((key) => key.startsWith("ssh_"));
  if (sshFields.length > 0) {
    throw new Error(
      `${prefix} has ${sshFields.join(", ")} but SSH tunnels are not supported for Redis sources. ` +
        `Remove the SSH settings and connect to the server directly.`
    );
  }
}

/**
 * What a MongoDB source cannot carry: DBHub's sslmode (the connection string
 * has TLS options of its own), a SQL init_script, and an SSH tunnel. Options
 * that belong to one SQL engine (search_path, timezone, charset, collation,
 * [sources.session], ...) are rejected by their own checks.
 */
function validateMongodbSource(source: SourceConfig, configPath: string): void {
  const prefix = `Configuration file ${configPath}: source '${source.id}'`;
  const dsnHasSslmode = source.dsn !== undefined && getRawDSNQueryParam(source.dsn, "sslmode") !== null;
  if (source.sslmode !== undefined || dsnHasSslmode) {
    throw new Error(
      `${prefix} has sslmode but it is not a MongoDB option. ` +
        `Remove it and use the connection string's own TLS options (e.g. tls=true, tlsCAFile=...).`
    );
  }
  if (source.init_script !== undefined) {
    throw new Error(`${prefix} has init_script but it is a SQL script and is not supported for MongoDB sources.`);
  }
  const sshFields = Object.keys(source).filter((key) => key.startsWith("ssh_"));
  if (sshFields.length > 0) {
    // A tunnel forwards one port; a replica-set client dials the members'
    // advertised addresses around it.
    throw new Error(
      `${prefix} has ${sshFields.join(", ")} but SSH tunnels are not supported for MongoDB sources. ` +
        `Remove the SSH settings and connect to the deployment directly.`
    );
  }
}

/**
 * Resolve a SQLite source's `database` field to a concrete absolute path.
 *
 * A relative path is resolved against the directory holding the config file
 * rather than process.cwd(), so a config names the same database no matter
 * where the server was launched from.
 *
 * Separators are normalised to forward slashes, so a Windows path reads the
 * same in the DSN, the startup table and API responses.
 *
 * `:memory:` is a sentinel rather than a path and is passed through untouched.
 */
function resolveSqliteDatabasePath(database: string, configPath: string): string {
  return resolveSqliteFilePath(database, path.dirname(configPath)).replace(/\\/g, "/");
}

// Drive-letter paths follow Windows separator rules on every host, just as
// in resolveSqliteFilePath. A backslash in a POSIX filename is literal.
function duckdbFilePath(file: string): string {
  return process.platform === "win32" || /^[a-z]:[\\/]/i.test(file) ? file.replace(/\\/g, "/") : file;
}

/**
 * Process source configurations (expand paths, populate fields from DSN)
 */
function processSourceConfigs(
  sources: SourceConfig[],
  configPath: string
): SourceConfig[] {
  return sources.map((source) => {
    const processed = { ...source };

    // Expand ~ in SSH key path
    if (processed.ssh_key) {
      processed.ssh_key = expandHomeDir(processed.ssh_key);
    }

    // Internal markers; never taken from TOML
    delete processed.ssh_key_discovered;
    delete processed.tools_read_only;

    // Expand ~ in SSH agent socket path (other types are rejected by validation)
    if (typeof processed.ssh_agent === "string" && processed.ssh_agent) {
      processed.ssh_agent = expandHomeDir(processed.ssh_agent);
    }

    // Expand ~ in SSL file paths
    for (const field of ["sslrootcert", "sslcert", "sslkey"] as const) {
      if (processed[field]) {
        processed[field] = expandHomeDir(processed[field]!);
      }
    }

    // Expand ~ and resolve a relative SQLite database path
    if (processed.type === "sqlite" && processed.database) {
      processed.database = resolveSqliteDatabasePath(processed.database, configPath);
    }

    // Same for a local DuckDB database path; a remote target is left as written.
    // A DuckDB DSN marks the source as DuckDB before `type` is inferred from it.
    const isDuckdb = processed.type === "duckdb" || !!processed.dsn?.startsWith(DUCKDB_DSN_PREFIX);
    if (isDuckdb && processed.database && !isDuckdbRemoteTarget(processed.database)) {
      processed.database = duckdbFilePath(resolveSqliteFilePath(processed.database, path.dirname(configPath)));
    }
    if (processed.type === "duckdb" && processed.database && !processed.dsn) {
      try {
        parseDuckdbDsn(buildDuckdbDSN(processed.database));
      } catch (error) {
        throw new Error(
          `Configuration file ${configPath}: source '${source.id}' has an invalid DuckDB database: ` +
            `${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (processed.dsn && processed.dsn.startsWith(DUCKDB_DSN_PREFIX)) {
      try {
        processed.dsn = normalizeDuckdbDsn(processed.dsn, path.dirname(configPath));
      } catch (error) {
        throw new Error(
          `Configuration file ${configPath}: source '${source.id}' has an invalid DuckDB DSN: ` +
            `${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    // Expand ~ and resolve a relative path in a SQLite DSN, against the config
    // file's directory like the `database` field above
    if (processed.dsn && processed.dsn.startsWith(SQLITE_DSN_PREFIX)) {
      try {
        processed.dsn = normalizeSqliteDsn(processed.dsn, path.dirname(configPath));
      } catch (error) {
        throw new Error(
          `Configuration file ${configPath}: source '${source.id}' has an invalid SQLite DSN: ` +
            `${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    // Parse DSN to populate connection info fields (if not already set)
    // This ensures API responses include host/port/database/user even when DSN is used
    if (processed.dsn) {
      const connectionInfo = parseConnectionInfoFromDSN(processed.dsn);
      if (connectionInfo) {
        // Only set fields that aren't already explicitly configured
        if (!processed.type && connectionInfo.type) {
          processed.type = connectionInfo.type;
        }
        if (!processed.host && connectionInfo.host) {
          processed.host = connectionInfo.host;
        }
        if (processed.port === undefined && connectionInfo.port !== undefined) {
          processed.port = connectionInfo.port;
        }
        // DuckDB display names can be redacted. Defer them until the raw
        // database field has been checked in validateDSNFieldConflicts.
        if (!processed.database && connectionInfo.database && connectionInfo.type !== "duckdb") {
          processed.database = connectionInfo.database;
        }
        if (!processed.user && connectionInfo.user) {
          processed.user = connectionInfo.user;
        }
      }

      // A MongoDB connection string has none of these parameters; one that
      // carries sslmode is rejected by validation.
      if (!isMongodbDsn(processed.dsn) && !isRedisDsn(processed.dsn)) {
        try {
          const url = new SafeURL(processed.dsn);
          const dsnSslmode = url.getSearchParam("sslmode");
          if (processed.sslmode === undefined && dsnSslmode) {
            processed.sslmode = dsnSslmode as SourceConfig["sslmode"];
          }
          for (const field of ["sslrootcert", "sslcert", "sslkey"] as const) {
            const dsnValue = url.getSearchParam(field);
            if (!processed[field] && dsnValue) {
              processed[field] = dsnValue;
            }
          }
        } catch {
          // DSN parsing for query params is best-effort; connector will handle errors
        }
      }

      // Oracle wallet options given only in the DSN go through the same checks
      // as the TOML fields (Oracle only, sslmode, wallet directory exists) and
      // can be completed by a field: wallet_location in the DSN with
      // wallet_password = "${WALLET_PASSWORD}" beside it is a valid split.
      // Explicit fields are kept as they are, so conflicts are still detected.
      // Raw lookup rather than SafeURL: a wallet password may contain '=', and
      // a present-but-empty value (`?ssl_server_cert_dn=`) must reach
      // validation to be rejected like an empty field, not be ignored.
      if (processed.type === "oracle") {
        for (const field of ORACLE_WALLET_FIELDS) {
          const dsnValue = getRawDSNQueryParam(processed.dsn, field);
          if (processed[field] === undefined && dsnValue !== null) {
            processed[field] = dsnValue;
          }
        }
      }
    }

    return processed;
  });
}

/**
 * Interpolate environment variables in configuration values.
 * Supports ${VAR_NAME} syntax, resolved from process.env at load time.
 * Unresolved variables are left as-is; loadTomlConfig rejects sources that
 * contain any (see findUnresolvedEnvVars).
 */
const ENV_VAR_PATTERN = /\$\{([^}]+)\}/g;

/**
 * Names of the ${VAR_NAME} placeholders in a value whose environment variable
 * is not set, in order of first appearance.
 */
export function findUnresolvedEnvVars(value: unknown): string[] {
  const missing = new Set<string>();
  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      for (const [, varName] of item.matchAll(ENV_VAR_PATTERN)) {
        if (process.env[varName] === undefined) {
          missing.add(varName);
        }
      }
    } else if (Array.isArray(item)) {
      item.forEach(visit);
    } else if (item !== null && typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      Object.values(item).forEach(visit);
    }
  };
  visit(value);
  return [...missing];
}
export function interpolateEnvVars(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_VAR_PATTERN, (match, varName) => {
      const envValue = process.env[varName];
      return envValue !== undefined ? envValue : match;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvVars(item));
  }
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = interpolateEnvVars(val);
    }
    return result;
  }
  return value;
}

/**
 * Merge "dual-home" fields (those that can be expressed either as a TOML field
 * or as a DSN query parameter) into an existing DSN. Only appends a param when
 * the DSN does not already specify it; conflicting values are rejected earlier
 * by validateSourceConfig, so any param already present is guaranteed to match.
 */
function mergeSourceFieldsIntoDSN(dsn: string, source: SourceConfig): string {
  try {
    // Parse only to validate the DSN; if it can't be parsed, leave it untouched
    // and let the connector surface the error.
    new SafeURL(dsn);
  } catch {
    return dsn;
  }

  // Use raw key presence (not SafeURL, which drops empty-valued params) so we
  // never append a duplicate of a param the DSN already specifies, even as
  // `?sslmode=`. Such empty-but-present params are rejected by validation when a
  // conflicting field is set.
  const hasParam = (key: string): boolean => getRawDSNQueryParam(dsn, key) !== null;

  const additions = dualHomeQueryParams(source)
    .filter(({ key }) => !hasParam(key))
    .map(({ param }) => param);

  if (additions.length === 0) {
    return dsn;
  }

  // Pick the right join character: "?" when no query string exists yet, nothing
  // when the DSN already ends with "?" or "&" (an empty/trailing query string),
  // otherwise "&".
  let separator: string;
  if (!dsn.includes("?")) {
    separator = "?";
  } else if (dsn.endsWith("?") || dsn.endsWith("&")) {
    separator = "";
  } else {
    separator = "&";
  }
  return `${dsn}${separator}${additions.join("&")}`;
}

/** A DSN query parameter derived from a TOML source field: its key and the encoded `key=value` pair. */
type SourceQueryParam = { key: string; param: string };

/** SQL Server fields that are passed through as DSN query parameters of the same name. */
const SQLSERVER_QUERY_FIELDS = ["instanceName", "authentication", "domain", "applicationIntent"] as const;

/**
 * Every "dual-home" field of a source (settable as a TOML field or as a DSN
 * query parameter) rendered as a DSN query parameter, in emission order. The
 * single source for both DSN paths of buildDSNFromSource: building a DSN from
 * connection parameters uses all of them, merging into a user-supplied DSN
 * skips the ones that DSN already carries.
 */
function dualHomeQueryParams(source: SourceConfig): SourceQueryParam[] {
  // SQLite, DuckDB and MongoDB DSNs never carry these parameters
  if (source.type === "sqlite" || source.type === "duckdb" || source.type === "mongodb" || source.type === "redis") {
    return [];
  }
  const params: SourceQueryParam[] = [];
  if (source.type === "sqlserver") {
    for (const key of SQLSERVER_QUERY_FIELDS) {
      const value = source[key];
      if (value) {
        params.push({ key, param: `${key}=${encodeURIComponent(value)}` });
      }
    }
  }
  if (source.sslmode) {
    params.push({ key: "sslmode", param: `sslmode=${source.sslmode}` });
  }
  params.push(...postgresSslFileParams(source), ...oracleWalletParams(source));
  return params;
}

/**
 * PostgreSQL SSL file parameters (sslrootcert/sslcert/sslkey) to append to a
 * DSN query string, with `~/` expanded and the path percent-encoded. Only the
 * parameters the connector would actually honour are emitted: sslrootcert for
 * verify-* modes, sslcert/sslkey for require/verify-ca/verify-full
 * (disable or an unset sslmode is rejected by validation).
 */
function postgresSslFileParams(source: SourceConfig): SourceQueryParam[] {
  if (source.type !== "postgres") {
    return [];
  }
  const params: SourceQueryParam[] = [];
  const push = (key: "sslrootcert" | "sslcert" | "sslkey"): void => {
    params.push({ key, param: `${key}=${encodeURIComponent(expandHomeDir(source[key]!))}` });
  };
  if (source.sslrootcert && (source.sslmode === "verify-ca" || source.sslmode === "verify-full")) {
    push("sslrootcert");
  }
  if (source.sslcert && source.sslkey && CLIENT_CERT_SSL_MODES.includes(source.sslmode ?? "")) {
    push("sslcert");
    push("sslkey");
  }
  return params;
}

/**
 * Oracle wallet / mutual TLS parameters (wallet_location/wallet_password/
 * ssl_server_cert_dn) to append to a DSN query string, percent-encoded, with
 * `~/` expanded in wallet_location. Validation already restricts them to Oracle
 * sources with sslmode require or verify-full.
 */
function oracleWalletParams(source: SourceConfig): SourceQueryParam[] {
  if (source.type !== "oracle") {
    return [];
  }
  const params: SourceQueryParam[] = [];
  for (const key of ORACLE_WALLET_FIELDS) {
    const value = source[key];
    if (value) {
      const resolved = key === "wallet_location" ? expandHomeDir(value) : value;
      params.push({ key, param: `${key}=${encodeURIComponent(resolved)}` });
    }
  }
  return params;
}

/**
 * Build DSN from source connection parameters
 * Similar to buildDSNFromEnvParams in env.ts but for TOML sources
 */
export function buildDSNFromSource(source: SourceConfig): string {
  // If DSN is already provided, use it — but merge in dual-home fields
  // (sslmode/sslrootcert/sslcert/sslkey/instanceName/authentication/domain/applicationIntent) so they actually
  // affect the connection. Conflicts between the DSN query string and these
  // fields are rejected at validation time, so any param already present in the
  // DSN is guaranteed to match.
  if (source.dsn) {
    return mergeSourceFieldsIntoDSN(source.dsn, source);
  }

  // Validate required fields
  if (!source.type) {
    throw new Error(
      `Source '${source.id}': 'type' field is required when 'dsn' is not provided`
    );
  }

  // Handle SQLite
  if (source.type === "sqlite") {
    if (!source.database) {
      throw new Error(
        `Source '${source.id}': 'database' field is required for SQLite`
      );
    }
    return buildSqliteDSN(source.database);
  }

  // Handle DuckDB: a local path, ":memory:", or a remote target (quack:..., s3://..., ...)
  if (source.type === "duckdb") {
    if (!source.database) {
      throw new Error(
        `Source '${source.id}': 'database' field is required for DuckDB`
      );
    }
    return buildDuckdbDSN(source.database);
  }

  // MongoDB: one host. Credentials and the database are optional, as they
  // are in a connection string; anything more (a replica set, options) is
  // written as a DSN.
  if (source.type === "mongodb") {
    if (!source.host) {
      throw new Error(`Source '${source.id}': 'host' field is required for MongoDB`);
    }
    return buildMongodbDSN(source as SourceConfig & { host: string });
  }

  // Redis: one host. Credentials and the logical database are optional.
  if (source.type === "redis") {
    if (!source.host) {
      throw new Error(`Source '${source.id}': 'host' field is required for Redis`);
    }
    return buildRedisDSN(source as SourceConfig & { host: string });
  }

  // For other databases, require host, user, database
  // Password is optional for passwordless authentication methods and AWS IAM auth
  const isAwsIamPasswordless =
    source.aws_iam_auth === true &&
    ["postgres", "mysql", "mariadb"].includes(source.type);
  // ClickHouse's `default` user has no password out of the box.
  const passwordRequired =
    source.authentication !== "azure-active-directory-access-token" &&
    source.authentication !== "entra-service-principal" &&
    !isAwsIamPasswordless &&
    source.type !== "clickhouse";
  if (!source.host || !source.user || !source.database) {
    throw new Error(
      `Source '${source.id}': missing required connection parameters. ` +
        `Required: type, host, user, database`
    );
  }
  if (passwordRequired && !source.password) {
    throw new Error(
      `Source '${source.id}': password is required. ` +
        `(Password is optional for azure-active-directory-access-token or entra-service-principal authentication, ` +
        `when aws_iam_auth=true, or for ClickHouse)`
    );
  }

  // Determine default port if not specified
  const port = source.port || getDefaultPortForType(source.type, source.sslmode);

  if (!port) {
    throw new Error(`Source '${source.id}': unable to determine port`);
  }

  // Encode credentials
  const encodedUser = encodeURIComponent(source.user);
  const encodedPassword = source.password ? encodeURIComponent(source.password) : "";
  const encodedDatabase = encodeURIComponent(source.database);

  // Build base DSN
  let dsn = `${source.type}://${encodedUser}:${encodedPassword}@${bracketIPv6(source.host)}:${port}/${encodedDatabase}`;

  const queryParams = dualHomeQueryParams(source).map(({ param }) => param);

  // Append query string if any params exist
  if (queryParams.length > 0) {
    dsn += `?${queryParams.join("&")}`;
  }

  return dsn;
}
