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
import { errorLine } from "../utils/error-text.js";
import { connectWithinLimit } from "../utils/connect-timeout.js";
import { getMissingDriverHint } from "../utils/module-loader.js";
import { isMongodbDsn } from "../utils/mongodb-dsn.js";
import { isRedisDsn } from "../utils/redis-dsn.js";
import {
  findLiveConfig,
  getLiveConfig,
  isLiveSource,
  runPublishHook,
  setLiveConfig,
  type Config,
  type Source,
} from "../config/live.js";

export type { Source } from "../config/live.js";

// The manager the static methods use: the one created last.
let managerInstance: ConnectorManager | null = null;
const AWS_IAM_TOKEN_REFRESH_MS = 14 * 60 * 1000; // refresh before 15-minute token expiry
// How long a replaced connection gets to close before it is abandoned.
const REPLACED_CONNECTION_CLOSE_TIMEOUT_MS = 30 * 1000;
// How long a close or a connect waits for the one queued before it on the same source.
const SOURCE_QUEUE_WAIT_MS = 30 * 1000;

const NO_SOURCES: ReadonlyMap<string, Source> = new Map();

/** Thrown by a connect whose source a reload replaced or removed before it finished. */
function detachedSourceError(sourceId: string): Error {
  return new Error(`Source '${sourceId}' was replaced or removed by a configuration reload`);
}

/** Resolves when `promise` (which never rejects) does, or after `ms`, whichever is first. */
function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    void promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Opens and closes the connections of the live configuration's sources, and
 * publishes a new configuration in their place.
 *
 * The sources themselves belong to the live configuration (config/live.ts);
 * the manager holds only what outlives a source object.
 */
export class ConnectorManager {
  private isDisconnecting = false;
  // A socket timeout does not cancel a credential helper. Share its in-flight
  // attempt across retries of the same config, but never across changed profiles.
  private pendingIamTokens = new WeakMap<SourceConfig, Promise<string>>();
  // The last close or connect queued for each source id. It orders them across
  // replacements of the source, so it is keyed by id and outlives the objects:
  // a new connection opens after the one it replaces has closed.
  private queues = new Map<string, Promise<void>>();

  constructor() {
    managerInstance = this;
  }

  /** The live sources, in order; the first is the default. */
  private get sources(): ReadonlyMap<string, Source> {
    return findLiveConfig()?.sources ?? NO_SOURCES;
  }

  /**
   * Publish the first configuration and connect its sources. One that is not
   * `lazy` connects before this returns, in file order, and a failure rejects:
   * the server does not start without a database it was told to connect to.
   * The failure is logged before this rejects, so the caller has nothing to
   * report.
   */
  async start(config: Config): Promise<void> {
    const { fresh } = this.publish(config);
    const eagerCount = fresh.filter((source) => !source.config.lazy).length;
    if (eagerCount > 0) {
      console.error(`Connecting to ${eagerCount} database source(s)...`);
    }

    for (const source of fresh) {
      if (source.config.lazy) {
        const dsn = buildDSNFromSource(source.config);
        console.error(`  - ${source.config.id}: ${obfuscateDSNPassword(dsn)} (lazy, will connect on first use)`);
      } else {
        try {
          await this.connect(source);
        } catch (error) {
          // The failure is already logged, as every failed connect is. What
          // startup adds is that it stops here.
          console.error(`Startup: source '${source.config.id}' could not connect, so DBHub will not start.`);
          throw error;
        }
      }
    }
  }

  /**
   * Make a prepared configuration the live one. Synchronous, and it cannot
   * fail: everything that can throw was done when the configuration was
   * prepared. From the next statement on, every call is answered from `next`.
   *
   * A source that is the same object in both configurations is untouched.
   * Every other source of the old one loses its connection, which is closed
   * in the background, and every new one that is not `lazy` starts to connect.
   * A source that cannot connect is logged and tried again by its next call:
   * that is the source's problem, not a failed reload.
   */
  publishConfig(next: Config): void {
    const { fresh, changed, removed } = this.publish(next);
    for (const source of fresh) {
      if (!source.config.lazy) {
        this.connectInBackground(source);
      }
    }
    console.error(
      `Configuration reloaded: ${fresh.length - changed} sources added, ${changed} changed, ${removed} removed.`
    );
  }

  /** Swap the live configuration, and return the sources that are new in it. */
  private publish(next: Config): { fresh: Source[]; changed: number; removed: number } {
    const previous = findLiveConfig();
    setLiveConfig(next);

    let changed = 0;
    let removed = 0;
    for (const [id, source] of previous?.sources ?? NO_SOURCES) {
      const successor = next.sources.get(id);
      if (successor === source) {
        continue;
      }
      if (successor) {
        changed++;
      } else {
        removed++;
      }
      this.detach(source);
    }

    runPublishHook();

    const fresh = [...next.sources.values()].filter((source) => previous?.sources.get(source.config.id) !== source);
    return { fresh, changed, removed };
  }

  /**
   * Take a source that is no longer live out of service: stop its token
   * refresh and close its connection, after whatever is already queued for
   * its id. A connect still under way on it closes what it opens.
   */
  private detach(source: Source): void {
    clearTimeout(source.refreshTimer);
    source.refreshTimer = undefined;

    const connection = source.connection;
    source.connection = undefined;
    if (connection) {
      const { id } = source.config;
      void this.enqueue(id, () => this.closeReplacedConnection(id, connection.connector, connection.tunnel));
    }
  }

  private connectInBackground(source: Source): void {
    const { id } = source.config;
    this.connect(source).then(
      () => console.error(`Config reload: source '${id}' connected.`),
      () => {
        // Replaced again before it connected: the newer source reports for the id.
        if (!isLiveSource(source)) {
          return;
        }
        // The failure is already logged, as every failed connect is. What a
        // reload adds is that no call was waiting for this one to hear of it.
        console.error(`Config reload: '${id}' will retry on its next call.`);
      }
    );
  }

  /**
   * Run `operation` after the one queued before it for the same source id,
   * waiting at most SOURCE_QUEUE_WAIT_MS for that one. Past the limit the two
   * overlap, which for an embedded database can mean a file-lock error from
   * the new connection; the next call tries again.
   */
  private enqueue(sourceId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sourceId);
    const run = previous ? settledWithin(previous, SOURCE_QUEUE_WAIT_MS).then(operation) : operation();
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(sourceId, settled);
    void settled.then(() => {
      if (this.queues.get(sourceId) === settled) {
        this.queues.delete(sourceId);
      }
    });
    return run;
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
        throw new Error("No sources configured.");
      }
    }
    return this.connect(source);
  }

  /**
   * Connect a source that has no connection: one that is `lazy`, one whose
   * connection failed, or one that lost it to a failed IAM refresh. Concurrent
   * callers share one attempt. Rejects when the source stops being live
   * before the attempt finishes.
   *
   * Startup, a reload and a tool call all connect through here, and a failure
   * is logged the same way for each (see connectSource).
   */
  connect(source: Source): Promise<void> {
    if (source.connection) {
      return Promise.resolve();
    }
    if (!source.connecting) {
      const { id } = source.config;
      if (isLiveSource(source) && source.config.lazy) {
        console.error(`Lazy connecting to source '${id}'...`);
      }
      const attempt: Promise<void> = this.enqueue(id, async () => {
        // Queued behind the close of the source this one replaced, and it may
        // have been replaced in turn while it waited. Not starting saves a
        // login, a tunnel and an init_script for settings already gone, and
        // the wait they would add to the connect that matters.
        if (!isLiveSource(source)) {
          throw detachedSourceError(id);
        }
        await this.connectSource(source);
      }).finally(() => {
        if (source.connecting === attempt) {
          source.connecting = undefined;
        }
      });
      source.connecting = attempt;
    }
    return source.connecting;
  }

  /** Connect a source with the manager in use (for tool handlers). */
  static connect(source: Source): Promise<void> {
    if (!managerInstance) {
      throw new Error("ConnectorManager not initialized");
    }
    return managerInstance.connect(source);
  }

  private defaultSource(): Source | undefined {
    return this.sources.values().next().value;
  }

  /**
   * Open a source's connection, and log it when that fails. Every connection
   * of every engine is opened here: at startup, by a reload, by a tool call
   * on a source that has none, and by an IAM token refresh.
   *
   * The log line is the same for all of them, one line with what the driver
   * said, and this is the only place it is written. Connectors do not log a
   * failed connect, and a tool call answers with a classified error
   * (AUTH_FAILED, SOURCE_UNREACHABLE) that leaves the driver's text out. A
   * caller adds only what is its own: startup that it stops, a reload that
   * the source is tried again by its next call.
   */
  private async connectSource(source: Source): Promise<void> {
    try {
      await this.openConnection(source);
    } catch (error) {
      // Replaced while it connected: the failure is not the live source's.
      if (isLiveSource(source)) {
        console.error(`Source '${source.config.id}' failed to connect: ${errorLine(error)}`);
      }
      throw error;
    }
  }

  /**
   * Open a source's connection (and tunnel) and store it on the source. Until
   * that last step the source is untouched, so a failed attempt leaves any
   * connection it already has in place. A connection opened for a source that
   * is no longer live is closed, and the attempt rejects.
   */
  private async openConnection(entry: Source): Promise<void> {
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
    // attempt: the source may be retried (by its next call, or by a failed IAM
    // refresh), and each retry would otherwise open a new tunnel and orphan this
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
      await connectWithinLimit(connector, actualDSN, source.init_script, config);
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

    // A reload replaced or removed the source while this was connecting.
    // Nothing will use this connection or close it, so it is closed here,
    // before whatever is queued behind this connect for the same id starts.
    if (!isLiveSource(entry)) {
      await this.closeReplacedConnection(sourceId, connector, tunnel);
      throw detachedSourceError(sourceId);
    }

    entry.connection = { connector, tunnel };

    // MySQL/MariaDB still rotate pools; PostgreSQL authenticates on demand.
    this.scheduleIamRefresh(entry);
  }

  /**
   * Close all database connections. No configuration is live afterwards.
   */
  async disconnect(): Promise<void> {
    // Set shutdown flag first to prevent IAM refresh timers from firing during teardown
    this.isDisconnecting = true;

    // Stop all IAM refresh timers before disconnecting connectors
    const config = findLiveConfig();
    const sources = [...(config?.sources.values() ?? [])];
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
    // A connect still under way finds its source no longer live and closes
    // what it opens. Left alone if another configuration was published meanwhile.
    if (findLiveConfig() === config) {
      setLiveConfig(undefined);
    }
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
        throw new Error("No sources connected.");
      }
    }

    return connector;
  }

  /**
   * Get all available source IDs
   */
  getSourceIds(): string[] {
    return [...this.sources.keys()];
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
   * The configuration of a live source (static method for external access)
   */
  static getSourceConfig(sourceId: string): SourceConfig | null {
    return getLiveConfig().sources.get(sourceId)?.config ?? null;
  }

  /**
   * The configurations of the live sources, in order (static method for external access)
   */
  static getAllSourceConfigs(): SourceConfig[] {
    return [...getLiveConfig().sources.values()].map((source) => source.config);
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
      // Queued like every other connect and close of this source id, so a
      // reload that replaces the source mid-refresh closes the old connection
      // and opens the new one after the refresh has settled.
      void this.enqueue(config.id, async () => {
        try {
          await this.refreshIamSourceConnection(source);
        } catch {
          // The failure is already logged, as every failed connect is. What a
          // refresh adds is that the source lost the connection it had.
          console.error(
            `AWS IAM token refresh: source '${config.id}' has no connection now, and reconnects on its next call.`
          );
        } finally {
          // Continue rotating only while this exact source is still live and
          // connected, and we are not shutting down. A source whose refresh failed
          // has no connection, and its next successful connectSource() re-arms the
          // timer. A source removed or replaced mid-refresh must not re-arm.
          if (!this.isDisconnecting && isLiveSource(source) && source.connection) {
            this.scheduleIamRefresh(source);
          }
        }
      });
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
    if (this.isDisconnecting || !source.config.aws_iam_auth || !existing || !isLiveSource(source)) {
      return;
    }

    console.error(`Refreshing AWS IAM auth connection for source '${sourceId}'...`);

    try {
      // Stores the new connection on the source when it succeeds.
      await this.connectSource(source);
    } catch (error) {
      // A reload replaced or removed the source mid-refresh. It took the old
      // pool off the source and closes it, and the connect closed its own.
      if (!isLiveSource(source)) {
        return;
      }
      // The old pool's token is about to expire, so do not keep serving from it.
      // Without a connection the next tool call reconnects (e.g. after the user
      // re-authenticates) and reports the real cause.
      if (source.connection === existing) {
        source.connection = undefined;
      }
      void this.closeReplacedConnection(sourceId, existing.connector, existing.tunnel);
      throw error;
    }

    void this.closeReplacedConnection(sourceId, existing.connector, existing.tunnel);
  }

  /**
   * Close a connector (and its tunnel) that no source holds any more. A pool
   * can take hours to close when one of its connections is stuck, so the close
   * is abandoned after a time limit; a failure is only logged. Never rejects.
   */
  private async closeReplacedConnection(sourceId: string, connector: Connector, tunnel?: SSHTunnel): Promise<void> {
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
