/**
 * Configuration types for TOML-based multi-database setup
 */

import type { SessionSettings } from "../utils/session-settings.js";

/**
 * SSH tunnel configuration (inline per-source)
 */
export interface SSHConfig {
  ssh_host?: string;
  ssh_port?: number;
  ssh_user?: string;
  ssh_password?: string;
  ssh_key?: string;
  ssh_passphrase?: string;
  /**
   * Internal, not a TOML option: set when `ssh_key` was picked up from `~/.ssh/config`
   * while resolving `--ssh-host`, so it is not mistaken for an explicitly configured key.
   */
  ssh_key_discovered?: boolean;
  /** Path to an SSH agent socket (overrides SSH_AUTH_SOCK for this source) */
  ssh_agent?: string;
  /**
   * ProxyJump configuration for multi-hop SSH connections.
   * Comma-separated list of jump hosts: "jump1.example.com,user@jump2.example.com:2222"
   */
  ssh_proxy_jump?: string;
  /** Interval in seconds between keepalive packets (default: 0 = disabled) */
  ssh_keepalive_interval?: number;
  /** Maximum number of missed keepalive responses before disconnecting (default: 3) */
  ssh_keepalive_count_max?: number;
  /**
   * Expected SHA256 fingerprint(s) of the SSH host key, comma-separated, as printed by
   * `ssh-keygen -lf`: "SHA256:...". When set, the tunnel is refused unless `ssh_host`
   * presents a matching key. Jump hosts in `ssh_proxy_jump` are not checked.
   */
  ssh_host_key_fingerprint?: string;
}

/**
 * Database connection parameters (alternative to DSN)
 */
export interface ConnectionParams {
  type: "postgres" | "mysql" | "mariadb" | "sqlserver" | "sqlite" | "oracle" | "clickhouse" | "duckdb" | "mongodb" | "redis";
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  aws_iam_auth?: boolean; // Enable AWS IAM auth token generation for RDS
  aws_region?: string; // AWS region required when aws_iam_auth is enabled
  aws_profile?: string; // Named AWS shared-config profile for RDS IAM auth
  instanceName?: string; // SQL Server named instance support
  sslmode?: "disable" | "require" | "verify-ca" | "verify-full"; // SSL mode for network databases (not SQLite; verify-ca: PostgreSQL, MySQL, MariaDB; verify-full: all but SQLite)
  sslrootcert?: string; // CA certificate path (PostgreSQL only; requires verify-ca or verify-full)
  sslcert?: string; // PEM client certificate path for client certificate authentication (PostgreSQL only; requires sslkey and sslmode require/verify-ca/verify-full)
  sslkey?: string; // PEM private key path for sslcert (PostgreSQL only; unencrypted)
  // Oracle wallet / mutual TLS options (Oracle only; require sslmode require or verify-full)
  wallet_location?: string; // Directory containing the PEM wallet (ewallet.pem)
  wallet_password?: string; // Password of an encrypted ewallet.pem
  ssl_server_cert_dn?: string; // Expected server certificate DN, for hosts whose name does not match the certificate
  // SQL Server authentication options
  authentication?: "ntlm" | "azure-active-directory-access-token" | "entra-service-principal";
  domain?: string; // Required for NTLM authentication
  applicationIntent?: string; // SQL Server only: "ReadOnly" or "ReadWrite", case-insensitive; ReadOnly routes to a readable secondary
}

/**
 * Source configuration from [[sources]] array in TOML
 */
export interface SourceConfig extends ConnectionParams, SSHConfig {
  id: string;
  description?: string; // Human-readable description of this data source
  dsn?: string;
  connection_timeout?: number; // Connection timeout in seconds
  query_timeout?: number; // Query timeout in seconds (all but SQLite). PostgreSQL/MySQL/MariaDB enforce it on the server, with a client-side fallback (see utils/query-timeout.ts)
  pool_max_connections?: number; // Maximum connections per source (PostgreSQL, MySQL; 1-1000)
  init_script?: string; // Optional SQL script to run on connection (for demo mode or initialization)
  lazy?: boolean; // Defer connection until first query (default: false)
  search_path?: string; // Comma-separated list of schemas for PostgreSQL search_path (e.g., "myschema,public")
  timezone?: string; // MySQL/MariaDB: how the driver interprets DATETIME values. "Z" (UTC), "local", or "±HH:MM" (e.g., "+09:00")
  charset?: string; // MySQL/MariaDB: connection character set (e.g., "utf8mb4"). May be combined with collation; when both are set, collation takes precedence (it implies its character set).
  collation?: string; // MySQL/MariaDB: connection collation (e.g., "utf8mb4_0900_ai_ci"). Takes precedence over charset when both are set.
  session?: SessionSettings; // MySQL/PostgreSQL: [sources.session] settings applied to every new connection (e.g., lock_timeout = "5s"); ClickHouse: sent with every request (e.g., max_rows_to_read = 1000000000)
  /**
   * Internal, not a TOML option: no tool on this SQLite source can write, so
   * its database file must already exist.
   */
  tools_read_only?: boolean;
}

/**
 * Custom tool parameter the caller supplies
 */
export interface CallerParameterConfig {
  name: string;
  type: "string" | "integer" | "float" | "boolean" | "array";
  description: string;
  required?: boolean; // Defaults to true
  default?: any; // Makes parameter optional if set
  allowed_values?: any[]; // Enum constraint
  from?: undefined; // Set on a bound parameter only
}

/**
 * Custom tool parameter DBHub fills in from the principal making the call.
 * The caller neither sees nor supplies it.
 */
export interface BoundParameterConfig {
  name: string;
  type: "string" | "integer";
  from: "principal.id" | `principal.claims.${string}`;
}

/**
 * Custom tool parameter configuration
 */
export type ParameterConfig = CallerParameterConfig | BoundParameterConfig;

/**
 * Built-in tool configuration for execute_sql
 */
export interface ExecuteSqlToolConfig {
  name: "execute_sql"; // Must match BUILTIN_TOOL_EXECUTE_SQL from builtin-tools.ts
  source: string;
  readonly?: boolean;
  max_rows?: number;
}

/**
 * Built-in tool configuration for execute_command (MongoDB sources)
 */
export interface ExecuteCommandToolConfig {
  name: "execute_command"; // Must match BUILTIN_TOOL_EXECUTE_COMMAND from builtin-tools.ts
  source: string;
  readonly?: boolean;
  max_rows?: number;
}

/**
 * Built-in tool configuration for search_objects
 */
export interface SearchObjectsToolConfig {
  name: "search_objects"; // Must match BUILTIN_TOOL_SEARCH_OBJECTS from builtin-tools.ts
  source: string;
}

/**
 * Built-in tool configuration for explain_sql
 */
export interface ExplainSqlToolConfig {
  name: "explain_sql"; // Must match BUILTIN_TOOL_EXPLAIN_SQL from builtin-tools.ts
  source: string;
}

/**
 * Built-in tool configuration for health_check
 */
export interface HealthCheckToolConfig {
  name: "health_check"; // Must match BUILTIN_TOOL_HEALTH_CHECK from builtin-tools.ts
  source: string;
}

/**
 * Custom tool configuration
 */
export interface CustomToolConfig {
  name: string; // Must not be, or start with, a built-in tool name (see ALL_BUILTIN_TOOL_NAMES)
  source: string;
  description: string;
  statement: string;
  parameters?: ParameterConfig[];
  readonly?: boolean;
  max_rows?: number;
}

/**
 * Unified tool configuration (discriminated union)
 */
export type ToolConfig =
  | ExecuteSqlToolConfig
  | ExecuteCommandToolConfig
  | SearchObjectsToolConfig
  | ExplainSqlToolConfig
  | HealthCheckToolConfig
  | CustomToolConfig;

/**
 * A `[[tools]]` entry as read from the config file, before validation has
 * established what kind of tool it is: any tool-specific field may or may not
 * be present. Validation reads this view. Once a tool is known to be custom
 * (isCustomToolConfig in tools/builtin-tools.ts) or a particular built-in
 * (ToolRegistry.getBuiltinToolConfig), use the precise type instead.
 */
export type UnvalidatedToolConfig = Pick<CustomToolConfig, "name" | "source"> &
  Partial<Omit<CustomToolConfig, "name" | "source">>;

/**
 * A `[[principals]]` entry: a person, AI agent or service that authenticates
 * to DBHub over HTTP with its own bearer token.
 */
export interface PrincipalConfig {
  id: string;
  token: string;
  description?: string;
  /** What other systems know this principal by, for parameters with `from`. Grants nothing. */
  claims?: Record<string, string | number>;
}

/** A `[[groups]]` entry: a flat list of principal ids. */
export interface GroupConfig {
  id: string;
  members: string[];
}

/**
 * An `[[iam]]` entry: the listed principals and groups (`group:<id>`) may
 * call the listed tools of one source.
 */
export interface IamRuleConfig {
  source: string;
  tools: string[];
  members: string[];
}

/** The access sections of a file that has principals, checked by the loader. */
export interface AccessConfig {
  principals: PrincipalConfig[];
  groups: GroupConfig[];
  iam: IamRuleConfig[];
}

/**
 * Complete TOML configuration file structure
 */
export interface TomlConfig {
  sources: SourceConfig[];
  tools?: ToolConfig[];
  principals?: PrincipalConfig[];
  groups?: GroupConfig[];
  iam?: IamRuleConfig[];
}

/**
 * What a configuration is prepared from: the sections of the file, and the
 * operator tokens, which come from the command line or the environment.
 */
export interface ConfigInput {
  sources: SourceConfig[];
  tools?: ToolConfig[];
  /** Absent when the file has no principal. */
  access?: AccessConfig;
  /** A principal's token must not be one of these. */
  operatorTokens?: string[];
}
