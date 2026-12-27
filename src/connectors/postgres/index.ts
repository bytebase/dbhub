import pg from "pg";
const { Pool } = pg;
import {
  Connector,
  ConnectorType,
  ConnectorRegistry,
  DSNParser,
  SQLResult,
  SQLResultSet,
  TableColumn,
  TableIndex,
  StoredProcedure,
  ExecuteOptions,
  ConnectorConfig,
  HealthCheckResult,
} from "../interface.js";
import { toNullableNumber } from "../health-check-utils.js";
import { SafeURL, rawQueryParamValues } from "../../utils/safe-url.js";
import { obfuscateDSNPassword } from "../../utils/dsn-obfuscate.js";
import { SQLRowLimiter } from "../../utils/sql-row-limiter.js";
import { quoteIdentifier } from "../../utils/identifier-quoter.js";
import { appendSqlComment, prepareSqlBatch } from "../../utils/sql-comment.js";
import { dropCommentOnlyStatements } from "../../utils/sql-parser.js";
import { getApplicationName } from "../../utils/app-identity.js";
import { objectRows } from "../../utils/result-columns.js";
import { FailedToReadCertificate } from "./failed-to-read-certificate.js";
import { postgresTypeParsers } from "./type-parsers.js";
import {
  CLIENT_CERT_SSL_MODES,
  SUPPORTED_SSL_MODES,
  SSL_ROOT_CERT_LABEL,
  SSL_CLIENT_CERT_LABEL,
  SSL_CLIENT_KEY_LABEL,
  readPemFile,
  isEncryptedPemKey,
  encryptedKeyMessage,
  rotatingPemClient,
} from "./ssl-pems.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { DEFAULT_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import {
  CANCEL_QUERY_TIMEOUT_MS,
  clientQueryTimeoutMs,
  isClientSideTimeout,
} from "../../utils/query-timeout.js";
import { buildPostgresSessionOptions } from "../../utils/session-settings.js";

/**
 * A client class that gives each new connection the default time to connect,
 * for a source that sets no `connection_timeout`. pg has no limit of its own,
 * so a server that accepted the connection and never answered held the
 * connect, and its socket, for good.
 *
 * Set on the client, not as the pool's `connectionTimeoutMillis`: the pool
 * uses that same option for how long a query waits for a free connection,
 * and that wait stays without a limit unless `connection_timeout` is set.
 *
 * The pool hands each client its own options, where it keeps `password` as a
 * property that is not enumerable. The copy is made by descriptor so that it
 * keeps it; a spread would drop the password.
 */
function withDefaultConnectTimeout(Base: typeof pg.Client): typeof pg.Client {
  return class extends Base {
    constructor(config?: string | pg.ClientConfig) {
      super(
        typeof config === "object"
          ? Object.defineProperties({} as pg.ClientConfig, {
              ...Object.getOwnPropertyDescriptors(config),
              connectionTimeoutMillis: {
                value: DEFAULT_CONNECTION_TIMEOUT_SECONDS * 1000,
                enumerable: true,
                writable: true,
                configurable: true,
              },
            })
          : config
      );
    }
  };
}

/**
 * PostgreSQL DSN Parser
 * Handles DSN strings like: postgres://user:password@localhost:5432/dbname?sslmode=disable
 * Supported SSL modes:
 * - sslmode=disable: No SSL
 * - sslmode=require: SSL connection without certificate verification
 * - sslmode=verify-ca: SSL with CA certificate verification, no hostname check
 * - sslmode=verify-full: SSL with CA certificate and hostname verification
 * - Any other value is rejected (libpq's allow/prefer have no node-postgres equivalent)
 *
 * Optional parameter for verify-ca/verify-full:
 * - sslrootcert=/path/to/ca.pem: Path to CA certificate bundle (supports ~/ expansion).
 *   Rejected with any other sslmode rather than silently ignored.
 *
 * Optional parameters for client certificate authentication (require/verify-ca/verify-full):
 * - sslcert=/path/to/client.crt: PEM client certificate (supports ~/ expansion)
 * - sslkey=/path/to/client.key: PEM private key for sslcert (unencrypted; supports ~/ expansion)
 * Both must be set together, and only take effect when TLS is enabled.
 */
class PostgresDSNParser implements DSNParser {
  async parse(dsn: string, config?: ConnectorConfig): Promise<pg.PoolConfig> {
    const connectionTimeoutSeconds = config?.connectionTimeoutSeconds;
    const queryTimeoutSeconds = config?.queryTimeoutSeconds;
    const poolMaxConnections = config?.poolMaxConnections;
    // Basic validation
    if (!this.isValidDSN(dsn)) {
      const obfuscatedDSN = obfuscateDSNPassword(dsn);
      const expectedFormat = this.getSampleDSN();
      throw new Error(
        `Invalid PostgreSQL DSN format.\nProvided: ${obfuscatedDSN}\nExpected: ${expectedFormat}`
      );
    }

    try {
      // Use the SafeURL helper instead of the built-in URL
      // This will handle special characters in passwords, etc.
      const url = new SafeURL(dsn);

      const poolConfig: pg.PoolConfig = {
        host: url.hostname,
        port: url.port ? parseInt(url.port) : 5432,
        database: url.database,
        user: url.username,
        password: config?.password ?? url.password,
        // Identifies DBHub in pg_stat_activity and log_line_prefix %a. A
        // fallback, so PGAPPNAME wins; connect() drops it when
        // [sources.session] sets application_name.
        fallback_application_name: getApplicationName(),
      };

      let sslrootcert: string | undefined;
      let sslcert: string | undefined;
      let sslkey: string | undefined;

      // Handle query parameters (sslrootcert, sslcert, sslkey)
      url.forEachSearchParam((value, key) => {
        if (key === "sslrootcert") {
          sslrootcert = value;
        } else if (key === "sslcert") {
          sslcert = value;
        } else if (key === "sslkey") {
          sslkey = value;
        }
        // Add other parameters as needed
      });

      // An unrecognised mode (libpq's allow/prefer, or a typo) used to fall
      // through to `ssl: true`, which verifies against the system CA store and
      // never falls back to plaintext — the opposite of what allow/prefer ask
      // for. Reject it instead of guessing.
      //
      // sslmode is read from the raw query rather than SafeURL's parameters:
      // SafeURL drops a parameter with no value, so `?sslmode=` and a bare
      // `?sslmode` would otherwise look like no sslmode at all and connect
      // unencrypted. Every occurrence must be valid; the last one applies.
      const sslmodes = rawQueryParamValues(dsn, "sslmode");
      for (const mode of sslmodes) {
        if (!SUPPORTED_SSL_MODES.includes(mode)) {
          throw new Error(
            `Unsupported sslmode '${mode}'. Valid values: ${SUPPORTED_SSL_MODES.join(", ")}`
          );
        }
      }
      const sslmode = sslmodes.at(-1);

      // sslrootcert is only read for verify-ca/verify-full. libpq treats
      // require + a root CA as verify-ca, so a DSN copied from psql would
      // otherwise connect unverified without any warning. Fail fast and let
      // the user pick the mode explicitly (matches TOML validation).
      if (sslrootcert !== undefined && sslmode !== "verify-ca" && sslmode !== "verify-full") {
        throw new FailedToReadCertificate(
          `sslrootcert requires sslmode 'verify-ca' or 'verify-full' (got '${sslmode ?? "not set"}'). ` +
            `Use sslmode=verify-ca to verify the server certificate against it, or remove sslrootcert.`
        );
      }

      // Client certificate authentication: both halves are needed for a TLS
      // handshake, and node-postgres only speaks TLS in the modes below, so a
      // cert on a plaintext connection would be silently dropped. Fail fast.
      if ((sslcert === undefined) !== (sslkey === undefined)) {
        throw new FailedToReadCertificate(
          "sslcert and sslkey must be set together for client certificate authentication"
        );
      }
      if (sslcert !== undefined && !CLIENT_CERT_SSL_MODES.includes(sslmode ?? "")) {
        throw new FailedToReadCertificate(
          `sslcert/sslkey require sslmode to be one of ${CLIENT_CERT_SSL_MODES.join(", ")} ` +
            `(got '${sslmode ?? "not set"}')`
        );
      }

      if (sslmode === "disable") {
        poolConfig.ssl = false;
      } else if (sslmode === "require") {
        poolConfig.ssl = { rejectUnauthorized: false };
      } else if (sslmode === "verify-ca" || sslmode === "verify-full") {
        const sslConfig: pg.PoolConfig["ssl"] & object = { rejectUnauthorized: true };
        // verify-ca checks the certificate chain but does not verify the server hostname,
        // matching libpq behavior. verify-full (the default with rejectUnauthorized: true)
        // verifies both the certificate chain and the hostname.
        if (sslmode === "verify-ca") {
          sslConfig.checkServerIdentity = () => undefined;
        }
        if (sslrootcert) {
          sslConfig.ca = await readPemFile(sslrootcert, SSL_ROOT_CERT_LABEL);
        }
        poolConfig.ssl = sslConfig;
      }

      if (sslcert !== undefined && sslkey !== undefined) {
        const key = await readPemFile(sslkey, SSL_CLIENT_KEY_LABEL);
        if (isEncryptedPemKey(key)) {
          throw new FailedToReadCertificate(encryptedKeyMessage(sslkey));
        }
        // sslmode is validated above, so poolConfig.ssl is an object here
        Object.assign(poolConfig.ssl as object, {
          cert: await readPemFile(sslcert, SSL_CLIENT_CERT_LABEL),
          key,
        });
      }

      // The reads above validate the configuration at startup. After that,
      // every new pool connection re-reads the files so short-lived
      // certificates rotated on disk are picked up without a restart.
      if (sslrootcert !== undefined || sslcert !== undefined) {
        poolConfig.Client = rotatingPemClient({ sslrootcert, sslcert, sslkey }) as unknown as pg.PoolConfig["Client"];
      }

      // Apply connection timeout if specified
      if (connectionTimeoutSeconds !== undefined) {
        // pg library expects timeout in milliseconds
        poolConfig.connectionTimeoutMillis = connectionTimeoutSeconds * 1000;
      } else {
        poolConfig.Client = withDefaultConnectTimeout(
          (poolConfig.Client as typeof pg.Client | undefined) ?? pg.Client
        ) as unknown as pg.PoolConfig["Client"];
      }

      // Apply the configured limit on the server so a timed-out statement does
      // not keep running after DBHub stops waiting for it. Retain the client-side
      // timeout as a fallback, with enough grace for PostgreSQL's cancellation
      // response to arrive first (see query-timeout.ts).
      if (queryTimeoutSeconds !== undefined) {
        const queryTimeoutMs = queryTimeoutSeconds * 1000;
        poolConfig.statement_timeout = queryTimeoutMs;
        poolConfig.query_timeout = clientQueryTimeoutMs(queryTimeoutMs);
      }

      if (poolMaxConnections !== undefined) {
        poolConfig.max = poolMaxConnections;
      }

      return poolConfig;
    } catch (error) {
      if (error instanceof FailedToReadCertificate) {
        throw error;
      }
      const originalError = error instanceof Error ? error : new Error(String(error));
      throw new Error(
        `Failed to parse PostgreSQL DSN: ${originalError.message}`,
        { cause: originalError }
      );
    }
  }

  getSampleDSN(): string {
    return "postgres://postgres:password@localhost:5432/postgres?sslmode=require";
  }

  isValidDSN(dsn: string): boolean {
    try {
      return dsn.startsWith('postgres://') || dsn.startsWith('postgresql://');
    } catch (error) {
      return false;
    }
  }
}

/**
 * PostgreSQL Connector Implementation
 */
export class PostgresConnector implements Connector {
  id: ConnectorType = "postgres";
  name = "PostgreSQL";
  dsnParser = new PostgresDSNParser();

  private pool: pg.Pool | null = null;

  // Source ID is set by ConnectorManager after cloning
  private sourceId: string = "default";

  // Default schema for discovery methods (first entry from search_path, or "public")
  private defaultSchema: string = "public";

  getId(): string {
    return this.sourceId;
  }

  clone(): Connector {
    return new PostgresConnector();
  }

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    // Reset default schema in case this connector instance is re-used across connect() calls
    this.defaultSchema = "public";

    try {
      const poolConfig = await this.dsnParser.parse(dsn, config);

      // Return date/timestamp and interval values as the server's verbatim text
      // instead of host-local Dates and interval objects (see type-parsers.ts).
      poolConfig.types = postgresTypeParsers;

      // Set search_path if configured
      if (config?.searchPath) {
        const schemas = config.searchPath.split(',').map(s => s.trim()).filter(s => s.length > 0);
        if (schemas.length > 0) {
          this.defaultSchema = schemas[0];
          const quotedSchemas = schemas.map(s => quoteIdentifier(s, 'postgres'));
          // Escape backslashes then spaces for PostgreSQL options string parser
          const optionsValue = quotedSchemas.join(',').replace(/\\/g, '\\\\').replace(/ /g, '\\ ');
          poolConfig.options = (poolConfig.options || '') + ` -c search_path=${optionsValue}`;
        }
      }

      // Per-source [sources.session] settings, sent as startup options like
      // search_path, so the server rejects a bad one when the connection opens.
      if (config?.sessionSettings !== undefined) {
        const sessionOptions = buildPostgresSessionOptions(config.sessionSettings);
        if (sessionOptions !== '') {
          poolConfig.options = (poolConfig.options || '') + sessionOptions;
        }
        // The server applies the startup packet's application_name after these
        // options, so DBHub's own name would override one configured here.
        // Setting names are case-insensitive.
        const namesApplication = Object.keys(config.sessionSettings).some(
          (name) => name.toLowerCase() === "application_name"
        );
        if (namesApplication) {
          delete poolConfig.fallback_application_name;
        }
      }

      // SDK-level readonly enforcement: set default_transaction_read_only for the
      // entire connection. Appended last on purpose: the server applies startup
      // options in order, so the enforced value wins over a conflicting
      // `default_transaction_read_only = false` in [sources.session].
      if (config?.readonly) {
        poolConfig.options = (poolConfig.options || '') + ' -c default_transaction_read_only=on';
      }

      this.pool = new Pool(poolConfig);

      // pg-pool re-emits an idle client's error (server restart, failover,
      // idle-timeout close) as an 'error' event on the pool. Without a listener
      // Node treats it as unhandled and exits the whole process. The client has
      // already been purged from the pool by the time this fires, so logging is
      // all that is needed; the next query checks out a fresh connection.
      this.pool.on("error", (err: Error) => {
        console.error(
          `PostgreSQL pool (source "${this.sourceId}"): idle connection dropped, will reconnect on next query:`,
          err.message
        );
      });

      // Test the connection
      const client = await this.acquireClient();
      client.release();
    } catch (err) {
      // Tear down the pool if it was created before the failure, otherwise it
      // strands sockets and keeps the event loop alive (see closeQuietly).
      if (this.pool) {
        const pool = this.pool;
        this.pool = null;
        await closeQuietly(() => pool.end());
      }
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  async getSchemas(): Promise<string[]> {
    const client = await this.acquireClient();
    try {
      const result = await client.query(`
        SELECT schema_name
        FROM information_schema.schemata
        WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          -- Every backend that has used a temporary table leaves a pg_temp_N /
          -- pg_toast_temp_N pair behind; they are never dropped.
          AND schema_name !~ '^pg_(toast_)?temp_[0-9]+$'
        ORDER BY schema_name
      `);

      return result.rows.map((row) => row.schema_name);
    } finally {
      client.release();
    }
  }

  async getTables(schema?: string): Promise<string[]> {
    const client = await this.acquireClient();
    try {
      // Use the configured default schema (from search_path config, defaults to 'public')
      const schemaToUse = schema || this.defaultSchema;

      // 'FOREIGN' covers foreign tables (postgres_fdw, file_fdw, ...). They are
      // queryable like base tables and information_schema.columns already
      // describes them, so they must be discoverable here too (#418).
      const result = await client.query(
        `
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = $1
        AND table_type IN ('BASE TABLE', 'FOREIGN')
        ORDER BY table_name
      `,
        [schemaToUse]
      );

      return result.rows.map((row) => row.table_name);
    } finally {
      client.release();
    }
  }

  async getViews(schema?: string): Promise<string[]> {
    const client = await this.acquireClient();
    try {
      const schemaToUse = schema || this.defaultSchema;

      // information_schema leaves materialized views out, so they are read from
      // pg_class. Like information_schema, a grant on a single column is enough
      // to list one: has_any_column_privilege also holds for a grant on the
      // whole relation.
      const result = await client.query(
        `
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = $1
        AND table_type = 'VIEW'
        UNION ALL
        SELECT c.relname
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1
        AND c.relkind = 'm'
        AND has_any_column_privilege(c.oid, 'SELECT')
        ORDER BY table_name
      `,
        [schemaToUse]
      );

      return result.rows.map((row) => row.table_name);
    } finally {
      client.release();
    }
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    const client = await this.acquireClient();
    try {
      // Use the configured default schema (from search_path config, defaults to 'public')
      const schemaToUse = schema || this.defaultSchema;

      // Walk indkey positionally: INCLUDE columns follow indnkeyatts, and
      // expression keys have attnum 0 (no matching pg_attribute row).
      const result = await client.query(
        `
        SELECT
          i.relname as index_name,
          array_agg(
            COALESCE(a.attname::text, pg_get_indexdef(i.oid, k.position::int, true))
            ORDER BY k.position
          ) FILTER (WHERE k.position <= ix.indnkeyatts) as column_names,
          array_agg(a.attname::text ORDER BY k.position)
            FILTER (WHERE k.position > ix.indnkeyatts) as included_columns,
          ix.indisunique as is_unique,
          ix.indisprimary as is_primary
        FROM pg_class t
        JOIN pg_namespace ns ON ns.oid = t.relnamespace
        JOIN pg_index ix ON ix.indrelid = t.oid
        JOIN pg_class i ON i.oid = ix.indexrelid
        CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, position)
        LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE t.relkind IN ('r','p','m')
          AND t.relname = $1
          AND ns.nspname = $2
        GROUP BY i.oid, i.relname, ix.indisunique, ix.indisprimary
        ORDER BY i.relname
      `,
        [tableName, schemaToUse]
      );

      return result.rows.map((row) => ({
        index_name: row.index_name,
        column_names: row.column_names,
        ...(row.included_columns?.length ? { included_columns: row.included_columns } : {}),
        is_unique: row.is_unique,
        is_primary: row.is_primary,
      }));
    } finally {
      client.release();
    }
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    const client = await this.acquireClient();
    try {
      // information_schema supplies defaults, nullability and column visibility,
      // but omits materialized views. Only those get an explicit SELECT check.
      const result = await client.query(
        `
        SELECT
          a.attname AS column_name,
          CASE
            WHEN col.data_type IN ('ARRAY', 'USER-DEFINED') THEN format_type(a.atttypid, a.atttypmod)
            ELSE COALESCE(col.data_type, format_type(a.atttypid, NULL))
          END AS data_type,
          COALESCE(col.is_nullable, CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END) AS is_nullable,
          col.column_default,
          col_description(c.oid, a.attnum) AS description
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        LEFT JOIN information_schema.columns col
          ON col.table_schema = n.nspname
          AND col.table_name = c.relname
          AND col.ordinal_position = a.attnum
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
          AND (col.column_name IS NOT NULL
            OR (c.relkind = 'm' AND has_column_privilege(c.oid, a.attnum, 'SELECT')))
        ORDER BY a.attnum
      `,
        [schema || this.defaultSchema, tableName]
      );
      return result.rows;
    } finally {
      client.release();
    }
  }

  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    const client = await this.acquireClient();
    try {
      // Use the configured default schema (from search_path config, defaults to 'public')
      const schemaToUse = schema || this.defaultSchema;

      // Autovacuum never analyzes a partitioned table itself, only its
      // partitions, so the parent's reltuples stays -1 unless someone runs
      // ANALYZE on it by hand. Add up the leaf partitions instead, walking
      // pg_inherits rather than pg_partition_tree(), which needs PostgreSQL 12.
      const result = await client.query(
        `
        SELECT (CASE WHEN c.relkind = 'p' THEN (
            WITH RECURSIVE tree AS (
              SELECT c.oid
              UNION ALL
              SELECT i.inhrelid FROM pg_inherits i JOIN tree t ON i.inhparent = t.oid
            )
            SELECT sum(p.reltuples::float8) FILTER (WHERE p.reltuples >= 0)
            FROM tree JOIN pg_class p ON p.oid = tree.oid
            WHERE p.relkind <> 'p'
          ) ELSE c.reltuples END)::bigint as count
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = $1
        AND n.nspname = $2
        AND c.relkind IN ('r','p','m','f')
      `,
        [tableName, schemaToUse]
      );

      if (result.rows.length > 0 && result.rows[0].count !== null) {
        const count = Number(result.rows[0].count);
        return count >= 0 ? count : null;
      }
      return null;
    } finally {
      client.release();
    }
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    const client = await this.acquireClient();
    try {
      const schemaToUse = schema || this.defaultSchema;

      const result = await client.query(
        `
        SELECT obj_description(c.oid) as table_comment
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = $1
        AND n.nspname = $2
        AND c.relkind IN ('r','p','m','f','v')
      `,
        [tableName, schemaToUse]
      );

      if (result.rows.length > 0) {
        return result.rows[0].table_comment || null;
      }
      return null;
    } finally {
      client.release();
    }
  }

  async getHealthCheck(): Promise<HealthCheckResult> {
    const client = await this.acquireClient();
    try {
      const [connectionsResult, maxConnectionsResult, bufferCacheResult] = await Promise.all([
        client.query(`
          SELECT
            count(*) AS total,
            count(*) FILTER (WHERE state = 'active') AS active,
            count(*) FILTER (WHERE state = 'idle') AS idle,
            count(*) FILTER (WHERE state = 'idle in transaction') AS idle_in_transaction,
            count(*) FILTER (WHERE state = 'idle in transaction (aborted)') AS idle_in_transaction_aborted,
            max(EXTRACT(EPOCH FROM (now() - state_change)))
              FILTER (WHERE state = 'idle in transaction') AS longest_idle_in_transaction_seconds,
            max(EXTRACT(EPOCH FROM (now() - query_start)))
              FILTER (WHERE state = 'active') AS longest_active_query_seconds
          FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
        `),
        client.query(`SHOW max_connections`),
        client.query(
          `
          SELECT
            blks_hit,
            blks_read,
            CASE WHEN (blks_hit + blks_read) = 0 THEN NULL
                 ELSE round(100.0 * blks_hit / (blks_hit + blks_read), 2)
            END AS hit_ratio_pct
          FROM pg_stat_database
          WHERE datname = current_database()
        `
        ),
      ]);

      const conn = connectionsResult.rows[0];
      const cache = bufferCacheResult.rows[0];

      return {
        connections: {
          total: Number(conn.total),
          active: Number(conn.active),
          idle: Number(conn.idle),
          idleInTransaction: Number(conn.idle_in_transaction),
          idleInTransactionAborted: Number(conn.idle_in_transaction_aborted),
          maxConnections: Number(maxConnectionsResult.rows[0].max_connections),
          longestIdleInTransactionSeconds: toNullableNumber(conn.longest_idle_in_transaction_seconds),
          longestActiveQuerySeconds: toNullableNumber(conn.longest_active_query_seconds),
        },
        bufferCache: {
          hitRatioPct: toNullableNumber(cache.hit_ratio_pct),
          blocksHit: Number(cache.blks_hit),
          blocksRead: Number(cache.blks_read),
        },
      };
    } finally {
      client.release();
    }
  }

  async getStoredProcedures(schema?: string, routineType?: "procedure" | "function"): Promise<string[]> {
    const client = await this.acquireClient();
    try {
      // Use the configured default schema (from search_path config, defaults to 'public')
      const schemaToUse = schema || this.defaultSchema;

      // Build query with optional routine type filter
      const params: string[] = [schemaToUse];
      let typeFilter = "";
      if (routineType === "function") {
        typeFilter = " AND routine_type = 'FUNCTION'";
      } else if (routineType === "procedure") {
        typeFilter = " AND routine_type = 'PROCEDURE'";
      }

      // Get stored procedures and/or functions from PostgreSQL
      const result = await client.query(
        `
        SELECT
          routine_name
        FROM information_schema.routines
        WHERE routine_schema = $1${typeFilter}
        ORDER BY routine_name
      `,
        params
      );

      return result.rows.map((row) => row.routine_name);
    } finally {
      client.release();
    }
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string): Promise<StoredProcedure> {
    const client = await this.acquireClient();
    try {
      // Use the configured default schema (from search_path config, defaults to 'public')
      const schemaToUse = schema || this.defaultSchema;

      // Match the visible overload using PostgreSQL's own specific_name builder.
      // proallargtypes includes OUT parameters and starts at 1. The input-only
      // proargtypes starts at 0. format_type names arrays and user-defined types.
      const result = await client.query(
        `
        SELECT
          r.routine_name AS procedure_name,
          CASE WHEN r.routine_type = 'PROCEDURE' THEN 'procedure' ELSE 'function' END AS procedure_type,
          r.external_language AS language,
          CASE WHEN r.data_type IN ('ARRAY', 'USER-DEFINED')
            THEN format_type(f.prorettype, NULL) ELSE r.data_type END AS return_type,
          r.routine_definition AS definition,
          f.oid,
          (
            SELECT string_agg(
              concat_ws(' ', p.parameter_name, p.parameter_mode,
                format_type(COALESCE(f.proallargtypes[p.ordinal_position],
                                     f.proargtypes[p.ordinal_position - 1]), NULL)),
              ', ' ORDER BY p.ordinal_position
            )
            FROM information_schema.parameters p
            WHERE p.specific_schema = r.specific_schema
              AND p.specific_name = r.specific_name
          ) AS parameter_list
        FROM information_schema.routines r
        JOIN pg_catalog.pg_proc f ON f.proname = r.routine_name
          AND pg_catalog.nameconcatoid(f.proname, f.oid) = r.specific_name
        WHERE r.routine_schema = $1 AND r.routine_name = $2
        ORDER BY f.oid
        LIMIT 1
      `,
        [schemaToUse, procedureName]
      );

      if (result.rows.length === 0) {
        throw new Error(`Stored procedure '${procedureName}' not found in schema '${schemaToUse}'`);
      }

      const procedure = result.rows[0];

      // routine_definition is NULL for a role that does not own the routine. Look
      // the definition up by OID: by name it could be that of another overload.
      let definition = procedure.definition;

      if (!definition) {
        try {
          const defResult = await client.query(`SELECT pg_get_functiondef($1)`, [procedure.oid]);
          definition = defResult.rows[0]?.pg_get_functiondef;
        } catch (err) {
          // Ignore errors trying to get definition - it's optional
          console.error(`Error getting procedure definition: ${err}`);
        }
      }

      return {
        procedure_name: procedure.procedure_name,
        procedure_type: procedure.procedure_type,
        language: procedure.language || "sql",
        parameter_list: procedure.parameter_list || "",
        return_type: procedure.return_type !== "void" ? procedure.return_type : undefined,
        definition: definition || undefined,
      };
    } finally {
      client.release();
    }
  }


  /**
   * Runs one statement of execute_sql and returns its rows as objects.
   *
   * node-postgres's default row objects are keyed by column name, so a result
   * with a repeated name (`SELECT count(*), count(*) FILTER (...)`) keeps only
   * the last value (bytebase/dbhub#484). The rows are fetched positionally
   * (`rowMode: 'array'`) and rebuilt from `result.fields`, which lists every
   * column, with repeated names suffixed `_1`, `_2`, ... (see result-columns.ts).
   * A result without field metadata (a test double) is passed through as is.
   */
  private static async queryRows(
    client: pg.PoolClient,
    text: string,
    parameters?: any[]
  ): Promise<{ rows: any[]; rowCount: number }> {
    const result = await client.query({
      text,
      values: parameters && parameters.length > 0 ? parameters : undefined,
      rowMode: "array",
    });
    const positional = result.rows ?? [];
    const rows = Array.isArray(result.fields)
      ? objectRows(
          result.fields.map((field) => field.name),
          positional
        )
      : positional;
    return { rows, rowCount: result.rowCount ?? rows.length };
  }

  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    const client = await this.acquireClient();
    // Captured up front, before a timeout can lead to the client being discarded.
    const backendPid = (client as unknown as { processID: number | null }).processID;
    let isClientDiscarded = false;
    try {
      const { statements: allStatements, sqlComment } = prepareSqlBatch(sql, "postgres", options.sqlComment);
      // A trailing comment left in would make a single statement look like a
      // batch: wrapped in BEGIN (which VACUUM and CREATE INDEX CONCURRENTLY
      // refuse), refused its bound parameters, and given an empty result set.
      const statements = dropCommentOnlyStatements(allStatements, "postgres");
      const isSingleStatement = statements.length === 1;

      // Parameters are not supported for multi-statement queries
      if (!isSingleStatement && parameters && parameters.length > 0) {
        throw new Error("Parameters are not supported for multi-statement queries in PostgreSQL");
      }

      // A batch runs in one transaction, for session consistency across its
      // statements. A single statement runs in autocommit, as written — some
      // statements (VACUUM, CREATE INDEX CONCURRENTLY) refuse to run inside a
      // transaction — unless the tool is read-only.
      //
      // Engine-level read-only enforcement: when the tool is read-only, the
      // transaction is opened READ ONLY so the database itself rejects any
      // write, even one the AST classifier cannot establish (e.g. SELECT
      // setval()). Defense in depth, not a parser.
      const inTransaction = !isSingleStatement || options.readonly === true;

      const resultSets: SQLResultSet[] = [];

      if (inTransaction) {
        await client.query(options.readonly ? 'BEGIN READ ONLY' : 'BEGIN');
      }
      try {
        if (options.readonly) {
          // Match libpg-query even if a prior writable request changed the session.
          await client.query("SET LOCAL standard_conforming_strings = on");
        }
        for (const statement of statements) {
          // Apply maxRows limit (with a truncation probe row) to SELECT queries if specified
          const { sql: processedStatement, probeApplied } = SQLRowLimiter.applyMaxRowsWithTruncationProbe(
            statement,
            options.maxRows,
            "postgres"
          );

          const { rows, rowCount } = await PostgresConnector.queryRows(
            client,
            appendSqlComment(processedStatement, sqlComment),
            isSingleStatement ? parameters : undefined
          );
          const resultSet: SQLResultSet = { sql: statement, rows, rowCount };
          SQLRowLimiter.flagTruncation(resultSet, options.maxRows, probeApplied);
          resultSets.push(resultSet);
        }
        if (inTransaction) {
          await client.query('COMMIT');
        }
      } catch (error) {
        // Read-only violations are expected under BEGIN READ ONLY.
        if (inTransaction && !(await this.rollbackQuietly(client, error))) {
          // The ROLLBACK failed, so the transaction may still be open on this
          // client, or (after its own client-side timeout) the client may still
          // be waiting on it. Either way it must not go back to the pool.
          isClientDiscarded = true;
          client.release(true);
        }
        throw error;
      }

      return { resultSets };
    } catch (error) {
      if (isClientSideTimeout(error)) {
        // node-postgres's query_timeout only aborts client-side: the statement
        // keeps running on the server and this client is still waiting for its
        // response, so returning it to the pool would block whichever caller
        // draws it next. Discard it first (release with a truthy argument
        // closes the socket and frees the pool slot, which the cancel below
        // needs when the pool is at its limit), then best-effort cancel the
        // server-side statement.
        isClientDiscarded = true;
        client.release(true);
        await this.cancelBackend(backendPid);
      }
      throw error;
    } finally {
      if (!isClientDiscarded) {
        client.release();
      }
    }
  }

  /**
   * Checks a client out of the pool with an 'error' listener attached for the
   * whole checkout, and releases it with that error so the pool discards it.
   *
   * pg-pool only listens for a client's 'error' while the client is idle: the
   * listener is removed on checkout and re-attached on release. If the server
   * ends the connection while a query is in flight (pg_terminate_backend, a
   * failover, idle_in_transaction_session_timeout, a proxy reset), pg emits
   * 'error' on the Client itself, and with nobody listening Node exits the
   * whole process (#479). The pool-level listener in connect() cannot help:
   * it only covers idle clients. pool.query() attaches exactly this kind of
   * per-checkout listener; this does the same for the pool.connect() path.
   */
  private async acquireClient(): Promise<pg.PoolClient> {
    if (!this.pool) {
      throw new Error("Not connected to database");
    }
    const client = await this.pool.connect();
    let connectionError: Error | undefined;
    const onError = (err: Error) => {
      connectionError = err;
    };
    client.on("error", onError);
    const release = client.release;
    client.release = (err?: Error | boolean) => {
      client.removeListener("error", onError);
      // Releasing with a truthy argument makes the pool close and drop the
      // client instead of handing the dead connection to the next caller.
      const reason = err ?? connectionError;
      if (reason === undefined) {
        release();
      } else {
        release(reason);
      }
    };
    return client;
  }

  /**
   * Best-effort rollback after a failed statement, so a failed ROLLBACK (e.g.
   * a dropped connection) cannot mask the original error. Skipped for a
   * client-side timeout: the client is still busy with the abandoned
   * statement, so the ROLLBACK would queue behind it (see isClientSideTimeout).
   * executeSQL discards that client instead.
   *
   * Returns false when the ROLLBACK itself failed: the caller must then
   * discard the client rather than return it to the pool.
   */
  private async rollbackQuietly(client: pg.PoolClient, error: unknown): Promise<boolean> {
    if (isClientSideTimeout(error)) {
      return true;
    }
    try {
      await client.query('ROLLBACK');
      return true;
    } catch {
      // ignore; the original error is more useful
      return false;
    }
  }

  /**
   * Best-effort server-side cancel for a statement abandoned by the
   * client-side timeout, sent over a separate pooled connection. Closing the
   * abandoned client's socket is not enough: PostgreSQL only notices a
   * vanished client when it next writes to it, so a statement that is
   * sleeping or computing would run to completion.
   *
   * Bounded by its own short timeout (CANCEL_QUERY_TIMEOUT_MS), independent
   * of the user's query_timeout. pool.query discards its client on error, so
   * a cancel that itself times out does not leak a stuck client.
   */
  private async cancelBackend(backendPid: number | null): Promise<void> {
    if (!this.pool || backendPid === null) return;
    try {
      // node-postgres reads a per-query `query_timeout` from the query config;
      // its typings only declare the pool-level option.
      const cancel: pg.QueryConfig & { query_timeout: number } = {
        text: 'SELECT pg_cancel_backend($1)',
        values: [backendPid],
        query_timeout: CANCEL_QUERY_TIMEOUT_MS,
      };
      await this.pool.query(cancel);
    } catch {
      // Unconfirmed cancellation: the statement may still be running on the
      // server. Nothing more to do from here; the caller already sees the
      // timeout error.
    }
  }
}

// Create and register the connector
const postgresConnector = new PostgresConnector();
ConnectorRegistry.register(postgresConnector);
