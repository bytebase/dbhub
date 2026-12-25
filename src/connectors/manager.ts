import { Connector, ConnectorRegistry, ConnectorConfig } from "./interface.js";
import { SSHTunnel } from "../utils/ssh-tunnel.js";
import type { SSHTunnelConfig, SSHTunnelInfo } from "../types/ssh.js";
import type { SourceConfig } from "../types/config.js";
import { buildDSNFromSource } from "../config/toml-loader.js";
import {
  getDatabaseTypeFromDSN,
  getDefaultPortForType,
  obfuscateDSNPassword,
} from "../utils/dsn-obfuscate.js";
import { SafeURL, bracketIPv6, rawQueryParamValues, replaceDSNHostPort } from "../utils/safe-url.js";
import { generateRdsAuthToken } from "../utils/aws-rds-signer.js";
import { parseSSHConfig, looksLikeSSHAlias, getDefaultSSHConfigPath, resolveJumpHosts } from "../utils/ssh-config-parser.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";
import { TUNNEL_ERROR_MARKER } from "../utils/error-classifier.js";
import { getMissingDriverHint } from "../utils/module-loader.js";
import { isMongodbDsn } from "../utils/mongodb-dsn.js";
import { isRedisDsn } from "../utils/redis-dsn.js";
import { assertPostgresParserLoaded } from "../utils/postgres-sql.js";

// Singleton instance for global access
let managerInstance: ConnectorManager | null = null;
const AWS_IAM_TOKEN_REFRESH_MS = 14 * 60 * 1000; // refresh before 15-minute token expiry
// How long a pool replaced by an IAM refresh gets to close before it is abandoned.
const REPLACED_CONNECTION_CLOSE_TIMEOUT_MS = 30 * 1000;

/**
 * Everything the manager holds for one source. An object is the unit: it is
 * created when the source is registered and dropped when it is removed or
 * replaced, so an operation that started on one can tell by identity whether
 * its source is still the registered one.
 */
export interface Source {
  config: SourceConfig;
  /** Present while the source is connected. */
  connection?: { connector: Connector; tunnel?: SSHTunnel };
  /** The connect under way, if any, shared by every caller waiting on it. */
  connecting?: Promise<void>;
  /** The next AWS IAM token refresh (MySQL and MariaDB). */
  refreshTimer?: NodeJS.Timeout;
}

/**
 * Manages database connectors and provides a unified interface to work with them
 * Now supports multiple database connections with unique IDs
 */
export class ConnectorManager {
  // In source order; the first is the default. A source without a connection
  // connects on first use, whether it is `lazy` or lost its connection.
  private sources: Map<string, Source> = new Map();
  private isDisconnecting = false;
  // A socket timeout does not cancel a credential helper. Share its in-flight
  // attempt across retries of the same config, but never across changed profiles.
  private pendingIamTokens = new WeakMap<SourceConfig, Promise<string>>();

  constructor() {
    if (!managerInstance) {
      managerInstance = this;
    }
  }

  /**
   * Initialize and connect to multiple databases using source configurations
   * This is the new multi-source connection method
   */
  async connectWithSources(sources: SourceConfig[]): Promise<void> {
    if (sources.length === 0) {
      throw new Error("No sources provided");
    }
    this.assertPostgresParserFor(sources);

    const eagerCount = sources.filter(s => !s.lazy).length;
    if (eagerCount > 0) {
      console.error(`Connecting to ${eagerCount} database source(s)...`);
    }

    // Registered in the order given, so the first source is the default
    // whether or not it is lazy.
    for (const config of sources) {
      await this.register(config);
    }
  }

  /**
   * A PostgreSQL source needs the SQL parser its read-only classifier runs on.
   * Checked when sources are registered, lazy ones included and before any of
   * them connects, so a parser that failed to load stops startup (or the
   * reload adding the source) instead of failing that source's first query.
   */
  private assertPostgresParserFor(sources: SourceConfig[]): void {
    const hasPostgres = sources.some(
      (source) => getDatabaseTypeFromDSN(buildDSNFromSource(source)) === "postgres"
    );
    if (hasPostgres) {
      assertPostgresParserLoaded();
    }
  }

  /**
   * Register a source: a lazy one connects on first use, any other connects
   * now and is registered only once that succeeds.
   */
  private async register(config: SourceConfig): Promise<void> {
    const source: Source = { config };
    if (config.lazy) {
      const dsn = buildDSNFromSource(config);
      console.error(`  - ${config.id}: ${obfuscateDSNPassword(dsn)} (lazy, will connect on first use)`);
      this.sources.set(config.id, source);
      return;
    }

    // Connected before it is registered. While a reload replaces a source the
    // old tools are still the ones being served, and a call to one of them
    // must not find the new source and run its old statement there.
    await this.connect(source);
    this.sources.set(config.id, source);
  }

  /** Whether a source is registered and has neither connected nor started to. */
  isLazyPending(sourceId: string): boolean {
    // A first connection under way counts as connected: it may already hold data.
    const source = this.sources.get(sourceId);
    return source !== undefined && !source.connection && !source.connecting;
  }

  /**
   * Wait for a source's connection if one is under way (its outcome is
   * ignored), so a caller then sees whether the source connected.
   */
  async settleConnection(sourceId: string): Promise<void> {
    await this.sources.get(sourceId)?.connecting?.catch(() => undefined);
  }

  /**
   * Ensure a source is connected (handles lazy connection on demand)
   * Safe to call multiple times - concurrent calls share the same connection attempt
   */
  async ensureConnected(sourceId?: string): Promise<void> {
    const source = sourceId ? this.sources.get(sourceId) : this.defaultSource();
    if (!source) {
      if (sourceId) {
        throw new Error(
          `Source '${sourceId}' not found. Available sources: ${this.getSourceIds().join(", ")}`
        );
      } else {
        throw new Error("No sources configured. Call connectWithSources() first.");
      }
    }

    if (source.connection) {
      return;
    }
    if (!source.connecting) {
      console.error(`Lazy connecting to source '${source.config.id}'...`);
    }
    return this.connect(source);
  }

  /** Connect a source, sharing one attempt between concurrent callers. */
  private connect(source: Source): Promise<void> {
    if (!source.connecting) {
      const attempt: Promise<void> = this.connectSource(source).finally(() => {
        if (source.connecting === attempt) {
          source.connecting = undefined;
        }
      });
      source.connecting = attempt;
    }
    return source.connecting;
  }

  private defaultSource(): Source | undefined {
    return this.sources.values().next().value;
  }

  /**
   * Static method to ensure a source is connected (for tool handlers)
   */
  static async ensureConnected(sourceId?: string): Promise<void> {
    if (!managerInstance) {
      throw new Error("ConnectorManager not initialized");
    }
    return managerInstance.ensureConnected(sourceId);
  }

  /**
   * Open a source's connection (and tunnel) and store it on the source. Until
   * that last step the source is untouched, so a failed attempt leaves any
   * connection it already has in place.
   */
  private async connectSource(entry: Source): Promise<void> {
    const source = entry.config;
    const sourceId = source.id;
    const config: ConnectorConfig = {};
    // Build DSN from source config
    const dsn = await this.buildConnectionDSN(source, config);
    console.error(`  - ${sourceId}: ${obfuscateDSNPassword(dsn)}`);

    // Setup SSH tunnel if needed
    let actualDSN = dsn;
    let tunnel: SSHTunnel | undefined;
    if (source.ssh_host && dsn.startsWith("duckdb://")) {
      // DuckDB is embedded: there is no host:port to forward, and a remote
      // target (quack:, s3://, ducklake:, ...) is dialed by DuckDB's own extension.
      throw new Error(
        `Source '${sourceId}': SSH tunnels are not supported for DuckDB sources. ` +
          "Remove the SSH settings; reach a remote DuckDB target directly by its scheme."
      );
    }
    if (source.ssh_host && isMongodbDsn(dsn)) {
      // A tunnel forwards one port, and a replica-set client dials the
      // members' advertised addresses around it.
      throw new Error(
        `Source '${sourceId}': SSH tunnels are not supported for MongoDB sources. ` +
          "Remove the SSH settings and connect to the deployment directly."
      );
    }
    if (source.ssh_host && isRedisDsn(dsn)) {
      throw new Error(
        `Source '${sourceId}': SSH tunnels are not supported for Redis sources. ` +
          "Remove the SSH settings and connect to the server directly."
      );
    }
    if (source.ssh_host) {
      const sshConfigPath = getDefaultSSHConfigPath();
      // If ssh_host looks like an SSH config alias, resolve from ~/.ssh/config
      let resolvedSSHConfig: SSHTunnelConfig | null = null;
      if (looksLikeSSHAlias(source.ssh_host)) {
        console.error(`  Resolving SSH config for host '${source.ssh_host}' from: ${sshConfigPath}`);
        resolvedSSHConfig = parseSSHConfig(source.ssh_host, sshConfigPath);
      }

      // Build SSH config: explicit TOML fields override SSH config values
      const username = source.ssh_user || resolvedSSHConfig?.username;
      const proxyJump = source.ssh_proxy_jump || resolvedSSHConfig?.proxyJump;

      // Resolve the jump-host chain so alias hops (and nested ProxyJump) carry their own
      // host/user/port/key from ~/.ssh/config, matching `ssh`. This can throw (e.g. a
      // cyclic ProxyJump or invalid token); tag such failures as tunnel errors so they're
      // classified consistently with tunnel.establish() failures.
      let resolvedJumpHosts: SSHTunnelConfig["resolvedJumpHosts"];
      try {
        resolvedJumpHosts = proxyJump ? resolveJumpHosts(proxyJump, sshConfigPath) : undefined;
      } catch (error) {
        if (error && typeof error === "object") {
          (error as Record<string, unknown>)[TUNNEL_ERROR_MARKER] = true;
        }
        throw error;
      }

      const sshConfig: SSHTunnelConfig = {
        host: resolvedSSHConfig?.host || source.ssh_host,
        port: source.ssh_port || resolvedSSHConfig?.port || 22,
        username: username || '',
        password: source.ssh_password,
        privateKey: source.ssh_key || resolvedSSHConfig?.privateKey,
        privateKeyDiscovered: source.ssh_key
          ? source.ssh_key_discovered
          : resolvedSSHConfig?.privateKeyDiscovered,
        passphrase: source.ssh_passphrase,
        agent: source.ssh_agent,
        proxyJump,
        resolvedJumpHosts,
        keepaliveInterval: source.ssh_keepalive_interval,
        keepaliveCountMax: source.ssh_keepalive_count_max,
        hostKeyFingerprints: source.ssh_host_key_fingerprint !== undefined
          ? parseHostKeyFingerprints(source.ssh_host_key_fingerprint)
          : undefined,
      };

      // Validate required SSH fields
      if (!username) {
        throw new Error(
          `Source '${sourceId}': SSH tunnel requires ssh_user (or a matching Host entry in ~/.ssh/config with User)`
        );
      }

      // Validate SSH auth
      if (!sshConfig.password && !sshConfig.privateKey && !sshConfig.agent && !process.env.SSH_AUTH_SOCK) {
        throw new Error(
          `Source '${sourceId}': SSH tunnel requires either ssh_password or ssh_key (or a matching Host entry in ~/.ssh/config with IdentityFile, or an SSH agent via ssh_agent or SSH_AUTH_SOCK)`
        );
      }

      // Parse DSN to get target host and port
      // SafeURL, like every other DSN consumer: the WHATWG URL parser rejects
      // DSNs whose password carries raw special characters (e.g. '#'), so a DSN
      // that connects directly would otherwise fail only once a tunnel is added.
      const url = new SafeURL(dsn);
      const targetHost = url.hostname;
      const targetPort = parseInt(url.port, 10) || this.getDefaultPort(dsn);

      // Create and establish SSH tunnel
      tunnel = new SSHTunnel();
      let tunnelInfo: SSHTunnelInfo;
      try {
        tunnelInfo = await tunnel.establish(sshConfig, {
          targetHost,
          targetPort,
        });
      } catch (error) {
        if (error && typeof error === "object") {
          (error as Record<string, unknown>)[TUNNEL_ERROR_MARKER] = true;
        }
        throw error;
      }

      // Update DSN to use local tunnel endpoint
      actualDSN = replaceDSNHostPort(dsn, "127.0.0.1", tunnelInfo.localPort);

      console.error(
        `  SSH tunnel established through localhost:${tunnelInfo.localPort}`
      );
    }

    // Everything from here until the connection is stored can fail (no connector for
    // the DSN, connect rejected). If it does, close the tunnel established for this
    // attempt: the source may be retried (lazy connection, failed IAM refresh, next
    // config reload), and each retry would otherwise open a new tunnel and orphan this
    // one's SSH clients and local listener.
    let connector: Connector;
    try {
      // Find connector prototype for this DSN
      const connectorPrototype = ConnectorRegistry.getConnectorForDSN(actualDSN);
      if (!connectorPrototype) {
        const hint = getMissingDriverHint(actualDSN);
        throw new Error(
          `Source '${sourceId}': No connector found for DSN: ${obfuscateDSNPassword(actualDSN)}` +
            (hint ? `. ${hint}` : "")
        );
      }

      // Create a new instance of the connector (clone) to avoid sharing state between sources
      // All connectors support cloning for multi-source configurations
      connector = connectorPrototype.clone();

      // Attach source ID to connector instance for tool handlers
      (connector as any).sourceId = sourceId;

      // Build config for database-specific options
      if (source.connection_timeout !== undefined) {
        config.connectionTimeoutSeconds = source.connection_timeout;
      }
      // Query timeout is supported by every network database (not SQLite)
      if (source.query_timeout !== undefined && connector.id !== 'sqlite') {
        config.queryTimeoutSeconds = source.query_timeout;
      }
      if (source.pool_max_connections !== undefined) {
        config.poolMaxConnections = source.pool_max_connections;
      }
      // Note: read-only enforcement is per-tool, not per-source. It is applied at
      // execution time via ExecuteOptions.readonly. Some connectors also add an
      // engine-level backstop in executeSQL (e.g. READ ONLY transactions or SQLite PRAGMA query_only),
      // because a single source connection may be shared by both read-only and
      // writable tools. ConnectorConfig.readonly (connection-level) remains supported
      // for direct connector use but is intentionally not wired from source config.
      // A SQLite file that no tool can write to must already exist.
      if (source.tools_read_only) {
        config.requireExistingFile = true;
        // DuckDB: opens (or attaches) the database READ_ONLY and locks the
        // engine down. Safe here because no tool on the source can write.
        if (connector.id === "duckdb") {
          config.readonly = true;
        }
      }
      // Pass search_path for PostgreSQL
      if (source.search_path) {
        config.searchPath = source.search_path;
      }
      // Pass timezone for MySQL/MariaDB
      if (source.timezone) {
        config.timezone = source.timezone;
      }
      // Pass charset / collation for MySQL/MariaDB (either, or both together)
      if (source.charset) {
        config.charset = source.charset;
      }
      if (source.collation) {
        config.collation = source.collation;
      }
      // Pass [sources.session] settings for MySQL/PostgreSQL/ClickHouse
      if (source.session) {
        config.sessionSettings = source.session;
      }

      // Connect to the database with config and optional init script
      await connector.connect(actualDSN, source.init_script, config);
    } catch (error) {
      if (tunnel) {
        try {
          await tunnel.close();
        } catch (closeError) {
          console.error(`Error closing SSH tunnel for source '${sourceId}':`, closeError);
        }
      }
      throw error;
    }

    entry.connection = { connector, tunnel };

    // MySQL/MariaDB still rotate pools; PostgreSQL authenticates on demand.
    this.scheduleIamRefresh(entry);
  }

  /**
   * Add a single source without touching the others. Eager sources connect now;
   * lazy ones are registered and connect on first use. Used by the TOML hot reload
   * to apply only the entries that changed.
   */
  async addSource(source: SourceConfig): Promise<void> {
    if (this.sources.has(source.id)) {
      throw new Error(`Source '${source.id}' already exists`);
    }
    this.assertPostgresParserFor([source]);
    await this.register(source);
  }

  /**
   * Disconnect and forget a single source, leaving every other source's pool and
   * tunnel untouched. Resolves silently for an unknown id.
   */
  async removeSource(sourceId: string): Promise<void> {
    const source = this.sources.get(sourceId);
    if (!source) {
      return;
    }
    // Forgotten in the step this is called in, before anything is awaited: a
    // call that arrives while the source closes finds no such source, where it
    // would otherwise start a connection on it that nothing would close.
    this.sources.delete(sourceId);
    clearTimeout(source.refreshTimer);

    // Let an in-flight connection or IAM refresh settle, so the connection we
    // tear down is the one that ends up on the source, not a stale one that an
    // outstanding reconnect would otherwise leave open after we return.
    if (source.connecting) {
      await source.connecting.catch(() => undefined);
    }
    // A connect that finished meanwhile armed the timer again.
    clearTimeout(source.refreshTimer);
    source.refreshTimer = undefined;

    const connection = source.connection;
    source.connection = undefined;
    if (connection) {
      try {
        await connection.connector.disconnect();
        console.error(`Disconnected from source '${sourceId}'`);
      } catch (error) {
        console.error(`Error disconnecting from source '${sourceId}':`, error);
      }
      if (connection.tunnel) {
        try {
          await connection.tunnel.close();
        } catch (error) {
          console.error(`Error closing SSH tunnel for source '${sourceId}':`, error);
        }
      }
    }
  }

  /**
   * Reorder known sources to match `orderedIds` (the first entry is the default
   * source). Unknown ids are ignored; known ids missing from the list keep their
   * relative order after the listed ones.
   */
  reorderSources(orderedIds: string[]): void {
    const ordered = orderedIds.filter(id => this.sources.has(id));
    const listed = new Set(ordered);
    const ids = [...ordered, ...this.getSourceIds().filter(id => !listed.has(id))];
    this.sources = new Map(ids.map(id => [id, this.sources.get(id)!]));
  }

  /**
   * Close all database connections
   */
  async disconnect(): Promise<void> {
    // Set shutdown flag first to prevent IAM refresh timers from firing during teardown
    this.isDisconnecting = true;

    // Stop all IAM refresh timers before disconnecting connectors
    const sources = [...this.sources.values()];
    for (const source of sources) {
      clearTimeout(source.refreshTimer);
      source.refreshTimer = undefined;
    }

    // Disconnect multi-source connections
    for (const source of sources) {
      const sourceId = source.config.id;
      try {
        if (source.connection) {
          await source.connection.connector.disconnect();
          console.error(`Disconnected from source '${sourceId || "(default)"}'`);
        }
      } catch (error) {
        console.error(`Error disconnecting from source '${sourceId}':`, error);
      }
    }

    // Close all SSH tunnels
    for (const source of sources) {
      try {
        await source.connection?.tunnel?.close();
      } catch (error) {
        console.error(`Error closing SSH tunnel for source '${source.config.id}':`, error);
      }
    }

    for (const source of sources) {
      source.connection = undefined;
    }
    this.sources.clear();
    this.isDisconnecting = false;
  }

  /**
   * Get a connector by source ID
   * If sourceId is not provided, returns the default (first) connector
   */
  getConnector(sourceId?: string): Connector {
    const source = sourceId ? this.sources.get(sourceId) : this.defaultSource();
    const connector = source?.connection?.connector;

    if (!connector) {
      if (sourceId) {
        throw new Error(
          `Source '${sourceId}' not found. Available sources: ${this.getSourceIds().join(", ")}`
        );
      } else {
        throw new Error("No sources connected. Call connectWithSources() first.");
      }
    }

    return connector;
  }

  /**
   * Get the current active connector instance
   * This is used by resource and tool handlers
   * @param sourceId - Optional source ID. If not provided, returns default (first) connector
   */
  static getCurrentConnector(sourceId?: string): Connector {
    if (!managerInstance) {
      throw new Error("ConnectorManager not initialized");
    }
    return managerInstance.getConnector(sourceId);
  }


  /**
   * Get all available source IDs
   */
  getSourceIds(): string[] {
    return [...this.sources.keys()];
  }

  /** Get all available source IDs */
  static getAvailableSourceIds(): string[] {
    if (!managerInstance) {
      throw new Error("ConnectorManager not initialized");
    }
    return managerInstance.getSourceIds();
  }

  /**
   * Get source configuration by ID
   * @param sourceId - Source ID. If not provided, returns default (first) source config
   */
  getSourceConfig(sourceId?: string): SourceConfig | null {
    const source = sourceId ? this.sources.get(sourceId) : this.defaultSource();
    return source?.config ?? null;
  }

  /**
   * Get all source configurations
   */
  getAllSourceConfigs(): SourceConfig[] {
    return [...this.sources.values()].map(source => source.config);
  }

  /**
   * Get source configuration by ID (static method for external access)
   */
  static getSourceConfig(sourceId?: string): SourceConfig | null {
    if (!managerInstance) {
      throw new Error("ConnectorManager not initialized");
    }
    return managerInstance.getSourceConfig(sourceId);
  }

  /**
   * Get all source configurations (static method for external access)
   */
  static getAllSourceConfigs(): SourceConfig[] {
    if (!managerInstance) {
      throw new Error("ConnectorManager not initialized");
    }
    return managerInstance.getAllSourceConfigs();
  }

  /**
   * Get default port for a database based on DSN protocol
   */
  private getDefaultPort(dsn: string): number {
    const type = getDatabaseTypeFromDSN(dsn);
    if (!type) {
      return 0;
    }
    // ClickHouse's default port depends on whether the DSN asks for TLS.
    const sslmode = type === "clickhouse" ? rawQueryParamValues(dsn, "sslmode").at(-1) : undefined;
    return getDefaultPortForType(type, sslmode) ?? 0;
  }

  private scheduleIamRefresh(source: Source): void {
    if (this.isDisconnecting) {
      return;
    }

    clearTimeout(source.refreshTimer);
    source.refreshTimer = undefined;
    const { config } = source;
    if (!config.aws_iam_auth || config.type === "postgres") {
      return;
    }

    const timer = setTimeout(() => {
      if (this.isDisconnecting) {
        return;
      }
      // Failure handling and cleanup run in the step the refresh ends in, so no
      // caller sees the source with neither a connection nor a way to get one.
      const run = (async () => {
        try {
          await this.refreshIamSourceConnection(source);
        } catch (error) {
          console.error(
            `Error refreshing AWS IAM auth token for source '${config.id}':`,
            error
          );
        } finally {
          source.connecting = undefined;
          // Continue rotating only while this exact source is still registered and
          // connected, and we are not shutting down. A source whose refresh failed
          // has no connection, and its next successful connectSource() re-arms the
          // timer. A source removed or replaced mid-refresh must not re-arm.
          if (!this.isDisconnecting && this.isLive(source) && source.connection) {
            this.scheduleIamRefresh(source);
          }
        }
      })();
      // The connect under way, so removeSource() waits for the refresh instead of
      // racing it. It never rejects.
      source.connecting = run;
    }, AWS_IAM_TOKEN_REFRESH_MS);
    timer.unref?.();
    source.refreshTimer = timer;
  }

  /**
   * Replace a source's pool with one authenticated by a fresh IAM token.
   *
   * The replacement is connected before the old pool is touched, and the old pool is
   * then closed in the background. Closing first left the source unusable for as long
   * as the close took, and lost it for good when the close threw: the closed connector
   * stayed registered and every later refresh failed on it again.
   */
  private async refreshIamSourceConnection(source: Source): Promise<void> {
    const sourceId = source.config.id;
    const existing = source.connection;
    if (this.isDisconnecting || !source.config.aws_iam_auth || !existing || !this.isLive(source)) {
      return;
    }

    console.error(`Refreshing AWS IAM auth connection for source '${sourceId}'...`);

    try {
      // Stores the new connection on the source when it succeeds.
      await this.connectSource(source);
    } catch (error) {
      // The old pool's token is about to expire, so do not keep serving from it.
      // Without a connection the next tool call reconnects (e.g. after the user
      // re-authenticates) and reports the real cause.
      if (source.connection === existing) {
        source.connection = undefined;
      }
      this.closeReplacedConnection(sourceId, existing.connector, existing.tunnel);
      throw error;
    }

    this.closeReplacedConnection(sourceId, existing.connector, existing.tunnel);
  }

  /**
   * Close a connector (and its tunnel) that is no longer registered, without making
   * the caller wait. A pool can take hours to close when one of its connections is
   * stuck, so the close is abandoned after a time limit; a failure is only logged.
   */
  private closeReplacedConnection(sourceId: string, connector: Connector, tunnel?: SSHTunnel): void {
    void (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeLimit = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`timed out after ${REPLACED_CONNECTION_CLOSE_TIMEOUT_MS / 1000} s`)),
            REPLACED_CONNECTION_CLOSE_TIMEOUT_MS
          );
          timer.unref?.();
        });
        await Promise.race([connector.disconnect(), timeLimit]);
      } catch (error) {
        console.error(`Error closing the replaced connection for source '${sourceId}':`, error);
      } finally {
        clearTimeout(timer);
      }

      // Closed after the pool, which was connected through it.
      if (tunnel) {
        try {
          await tunnel.close();
        } catch (error) {
          console.error(`Error closing the replaced SSH tunnel for source '${sourceId}':`, error);
        }
      }
    })();
  }

  /**
   * True while `source` is the object registered under its id. Identity tells
   * an in-flight operation whether its source was removed or replaced
   * underneath it.
   */
  private isLive(source: Source): boolean {
    return this.sources.get(source.config.id) === source;
  }

  /**
   * Build a connection DSN, optionally replacing password with
   * an AWS RDS IAM auth token when aws_iam_auth is enabled.
   */
  private async buildConnectionDSN(source: SourceConfig, config: ConnectorConfig = {}): Promise<string> {
    const dsn = buildDSNFromSource(source);

    if (!source.aws_iam_auth) {
      return dsn;
    }

    const supportedIamTypes = ["postgres", "mysql", "mariadb"];
    if (!source.type || !supportedIamTypes.includes(source.type)) {
      throw new Error(
        `Source '${source.id}': aws_iam_auth is only supported for postgres, mysql, and mariadb`
      );
    }
    if (!source.aws_region) {
      throw new Error(
        `Source '${source.id}': aws_region is required when aws_iam_auth is enabled`
      );
    }

    const parsed = new SafeURL(dsn);
    const hostname = parsed.hostname;
    const username = source.user || parsed.username;
    const defaultPort = getDefaultPortForType(source.type);
    const port = parsed.port ? parseInt(parsed.port) : defaultPort;

    if (!hostname || !username || !port) {
      throw new Error(
        `Source '${source.id}': unable to resolve host, username, or port for AWS IAM authentication`
      );
    }

    // Share concurrent authentication attempts, never retain a failed promise or
    // cache a token's lifetime ourselves. The AWS provider owns credential refresh.
    const password = () => {
      let pending = this.pendingIamTokens.get(source);
      if (!pending) {
        pending = generateRdsAuthToken({
          hostname, port, username, region: source.aws_region!, profile: source.aws_profile,
        }).finally(() => { this.pendingIamTokens.delete(source); });
        this.pendingIamTokens.set(source, pending);
      }
      return pending;
    };
    if (source.type === "postgres") {
      config.password = password;
    }
    const token = source.type === "postgres" ? "" : await password();

    const queryParams = new Map(parsed.searchParams);
    const currentSslMode = queryParams.get("sslmode");
    if (currentSslMode !== "verify-ca" && currentSslMode !== "verify-full") {
      queryParams.set("sslmode", "require");
    }

    const protocol = parsed.protocol.endsWith(":")
      ? parsed.protocol.slice(0, -1)
      : parsed.protocol;
    const encodedUser = encodeURIComponent(username);
    const encodedToken = encodeURIComponent(token);
    const path = parsed.pathname || "/";
    const query = Array.from(queryParams.entries())
      .map(
        ([key, value]) =>
          `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
      )
      .join("&");

    return `${protocol}://${encodedUser}:${encodedToken}@${bracketIPv6(hostname)}:${port}${path}${query ? `?${query}` : ""}`;
  }
}
