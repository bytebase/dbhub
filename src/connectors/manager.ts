import { Connector, ConnectorRegistry, ConnectorConfig } from "./interface.js";
import { openSourceTunnel, closeSourceTunnel } from "./ssh.js";
import type { ConfigInput, SourceConfig } from "../types/config.js";
import { buildDSNFromSource } from "../config/source-dsn.js";
import { getDefaultPortForType, supportsAwsIam } from "./databases.js";
import { obfuscateDSNPassword } from "../utils/dsn-obfuscate.js";
import { iamSslMode, readSslMode } from "../utils/dsn-ssl.js";
import { SafeURL, bracketIPv6, decodePart, replaceDSNHostPort } from "../utils/safe-url.js";
import { generateRdsAuthToken } from "../utils/aws-rds-signer.js";
import { errorLine } from "../utils/error-text.js";
import { connectWithinLimit, disconnectWithinLimit } from "../utils/connect-timeout.js";
import { getMissingDriverHint } from "../utils/module-loader.js";
import { prepareConfig } from "../config/prepare.js";
import type { Config, Connection, Source } from "../config/live.js";

export type { Source } from "../config/live.js";

const AWS_IAM_TOKEN_REFRESH_MS = 14 * 60 * 1000; // refresh before 15-minute token expiry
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

async function closeConnection(id: string, { connector, tunnel }: Connection): Promise<void> {
  await disconnectWithinLimit(connector, (error) => {
    console.error(`Error closing the replaced connection for source '${id}':`, error);
  });
  // Keep the tunnel up until the pool has finished using it.
  if (tunnel) await closeSourceTunnel(id, tunnel);
}

/** Owns the live configuration and orders connection changes across reloads. */
export class ConnectorManager {
  private live?: Config;
  /** Stdio replaces its registered tools on publication. HTTP has no hook. */
  onPublish?: (config: Config) => void;
  // A socket timeout does not cancel a credential helper. Share its in-flight
  // attempt across retries of the same config, but never across changed profiles.
  private pendingIamTokens = new WeakMap<SourceConfig, Promise<string>>();
  // The last close or connect queued for each source id. It orders them across
  // replacements of the source, so it is keyed by id and outlives the objects:
  // a new connection opens after the one it replaces has closed.
  private queues = new Map<string, Promise<void>>();

  /** Preparation and in-flight calls also need to handle an idle manager. */
  get configIfLive(): Config | undefined {
    return this.live;
  }

  /** Server entry points require a published configuration. */
  get config(): Config {
    if (!this.live) throw new Error("No configuration is live yet");
    return this.live;
  }

  private isLiveSource(source: Source): boolean {
    return this.live?.sources.get(source.config.id) === source;
  }

  /** The live sources, in order; the first is the default. */
  private get sources(): ReadonlyMap<string, Source> {
    return this.live?.sources ?? NO_SOURCES;
  }

  // Retry all unconnected eager sources, including any left by a failed start.
  async start(file: ConfigInput): Promise<void> {
    this.publish(prepareConfig(file, this));
    const unconnected = [...this.sources.values()].filter((source) => !source.connection);
    const eagerCount = unconnected.filter((source) => !source.config.lazy).length;
    if (eagerCount > 0) {
      console.error(`Connecting to ${eagerCount} database source(s)...`);
    }

    for (const source of unconnected) {
      if (source.config.lazy) {
        const dsn = buildDSNFromSource(source.config);
        console.error(`  - ${source.config.id}: ${obfuscateDSNPassword(dsn)} (lazy, will connect on first use)`);
      } else {
        try {
          await this.connect(source);
        } catch (error) {
          console.error(`Startup: source '${source.config.id}' could not connect, so DBHub will not start.`);
          throw error;
        }
      }
    }
  }

  // Publish synchronously. A failed background connection retries on the next call.
  reload(file: ConfigInput): void {
    if (!this.live) throw new Error("Cannot reload without a live configuration");
    const { fresh, changed, removed } = this.publish(prepareConfig(file, this));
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
    const previous = this.sources;
    this.live = next;

    let changed = 0;
    let removed = 0;
    for (const [id, source] of previous) {
      const successor = next.sources.get(id);
      if (successor === source) {
        continue;
      }
      if (successor) {
        changed++;
      } else {
        removed++;
      }
      void this.detach(source);
    }

    try {
      this.onPublish?.(next);
    } catch (error) {
      console.error("Error refreshing the registered tools after a configuration change:", error);
    }

    const fresh = [...next.sources.values()].filter((source) => previous.get(source.config.id) !== source);
    return { fresh, changed, removed };
  }

  private detach(source: Source): Promise<void> | undefined {
    clearTimeout(source.refreshTimer);
    source.refreshTimer = undefined;

    const connection = source.connection;
    source.connection = undefined;
    if (connection) {
      const { id } = source.config;
      return this.enqueue(id, () => closeConnection(id, connection));
    }
  }

  private connectInBackground(source: Source): void {
    const { id } = source.config;
    this.connect(source).then(
      () => console.error(`Config reload: source '${id}' connected.`),
      () => {
        if (this.isLiveSource(source)) {
          console.error(`Config reload: '${id}' will retry on its next call.`);
        }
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
    // Only the caller sees the failure. The next operation still runs.
    const settled = run.catch(() => {});
    this.queues.set(sourceId, settled);
    void settled.then(() => {
      if (this.queues.get(sourceId) === settled) {
        this.queues.delete(sourceId);
      }
    });
    return run;
  }

  /** Concurrent callers share the attempt, including a background connect on reload. */
  connect(source: Source): Promise<void> {
    if (source.connection) return Promise.resolve();
    if (source.connecting) return source.connecting;

    const { id, lazy } = source.config;
    if (lazy && this.isLiveSource(source)) console.error(`Lazy connecting to source '${id}'...`);
    source.connecting = this.enqueue(id, () => this.connectSource(source)).finally(() => {
      source.connecting = undefined;
    });
    return source.connecting;
  }

  /** Startup, reload, tool calls and IAM refresh all open and report failures here. */
  private async connectSource(source: Source): Promise<void> {
    const { id } = source.config;
    // A second reload can replace a source while it waits in the queue.
    if (!this.isLiveSource(source)) throw detachedSourceError(id);

    let connection: Connection;
    try {
      connection = await this.openConnection(source.config);
    } catch (error) {
      if (this.isLiveSource(source)) {
        console.error(`Source '${id}' failed to connect: ${errorLine(error)}`);
      }
      throw error;
    }

    // If replaced during login, close before the next queued operation starts.
    if (!this.isLiveSource(source)) {
      await closeConnection(id, connection);
      throw detachedSourceError(id);
    }
    source.connection = connection;
    this.scheduleIamRefresh(source);
  }

  private async openConnection(source: SourceConfig): Promise<Connection> {
    const { id } = source;
    // IAM signs the original database endpoint, even when the driver uses SSH.
    const auth = await this.connectionAuth(source);
    const { dsn } = auth;
    console.error(`  - ${id}: ${obfuscateDSNPassword(dsn)}`);
    const ssh = await openSourceTunnel(source, dsn);
    try {
      const endpoint = ssh ? replaceDSNHostPort(dsn, "127.0.0.1", ssh.localPort) : dsn;
      const prototype = ConnectorRegistry.getConnectorForDSN(endpoint);
      if (!prototype) {
        const hint = getMissingDriverHint(endpoint);
        throw new Error(
          `Source '${id}': No connector found for DSN: ${obfuscateDSNPassword(endpoint)}` + (hint ? `. ${hint}` : "")
        );
      }

      const connector = Object.assign(prototype.clone(), { sourceId: id });
      const config: ConnectorConfig = {
        password: auth.password,
        connectionTimeoutSeconds: source.connection_timeout,
        queryTimeoutSeconds: connector.id === "sqlite" ? undefined : source.query_timeout,
        poolMaxConnections: source.pool_max_connections,
        searchPath: source.search_path || undefined,
        timezone: source.timezone || undefined,
        charset: source.charset || undefined,
        collation: source.collation || undefined,
        sessionSettings: source.session,
      };
      // Read-only is per tool. Only lock down a file if no tool can write to it.
      if (source.tools_read_only) {
        config.requireExistingFile = true;
        if (connector.id === "duckdb") config.readonly = true;
      }

      await connectWithinLimit(connector, endpoint, source.init_script, config);
      return { connector, tunnel: ssh?.tunnel };
    } catch (error) {
      if (ssh) await closeSourceTunnel(id, ssh.tunnel);
      throw error;
    }
  }

  /**
   * Close all database connections. No configuration is live afterwards.
   */
  async disconnect(): Promise<void> {
    // Invalidate every binding before the first await. A late connect will
    // close what it opened, just as it does for a source removed by reload.
    const sources = this.sources;
    this.live = undefined;
    this.onPublish = undefined;
    await Promise.all(Array.from(sources.values(), (source) => this.detach(source)));
  }

  private findSource(id?: string): Source | undefined {
    return id ? this.sources.get(id) : this.sources.values().next().value;
  }

  private lookupError(id: string | undefined, action: "configured" | "connected"): Error {
    return new Error(id
      ? `Source '${id}' not found. Available sources: ${this.getSourceIds().join(", ")}`
      : `No sources ${action}.`);
  }

  async ensureConnected(id?: string): Promise<void> {
    const source = this.findSource(id);
    if (!source) throw this.lookupError(id, "configured");
    return this.connect(source);
  }

  getConnector(id?: string): Connector {
    const connection = this.findSource(id)?.connection;
    if (!connection) throw this.lookupError(id, "connected");
    return connection.connector;
  }

  getSourceIds(): string[] {
    return [...this.sources.keys()];
  }

  getSourceConfig(id?: string): Readonly<SourceConfig> | null {
    return this.findSource(id)?.config ?? null;
  }

  getAllSourceConfigs(): Readonly<SourceConfig>[] {
    return Array.from(this.sources.values(), (source) => source.config);
  }

  // PostgreSQL authenticates on demand. For MySQL/MariaDB each successful
  // connect (including a refresh) schedules exactly one rotation.
  private scheduleIamRefresh(source: Source): void {
    const { config } = source;
    if (!config.aws_iam_auth || config.type === "postgres") return;

    source.refreshTimer = setTimeout(() => {
      source.refreshTimer = undefined;
      void this.enqueue(config.id, () => this.refreshIamSourceConnection(source));
    }, AWS_IAM_TOKEN_REFRESH_MS);
    source.refreshTimer.unref?.();
  }

  private async refreshIamSourceConnection(source: Source): Promise<void> {
    const { id } = source.config;
    const existing = source.connection;
    if (!existing || !this.isLiveSource(source)) return;

    // Keep serving from the old pool until the replacement is ready.
    console.error(`Refreshing AWS IAM auth connection for source '${id}'...`);
    try {
      await this.connectSource(source);
    } catch {
      // A reload owns the old pool if it detached this source during login.
      if (!this.isLiveSource(source)) return;
      // The old token is expiring. Let the next call try fresh credentials.
      source.connection = undefined;
      console.error(`AWS IAM token refresh: source '${id}' has no connection now, and reconnects on its next call.`);
    }
    void closeConnection(id, existing);
  }

  private async connectionAuth(source: SourceConfig): Promise<{ dsn: string; password?: ConnectorConfig["password"] }> {
    const dsn = buildDSNFromSource(source);
    if (!source.aws_iam_auth) return { dsn };

    if (!supportsAwsIam(source.type)) {
      throw new Error(`Source '${source.id}': aws_iam_auth is only supported for postgres, mysql, and mariadb`);
    }
    const region = source.aws_region;
    if (!region) {
      throw new Error(
        `Source '${source.id}': aws_region is required when aws_iam_auth is enabled`
      );
    }

    const parsed = new SafeURL(dsn);
    const hostname = parsed.hostname;
    const username = source.user || parsed.username;
    const port = parsed.port ? parseInt(parsed.port, 10) : getDefaultPortForType(source.type);

    if (!hostname || !username || !port) {
      throw new Error(
        `Source '${source.id}': unable to resolve host, username, or port for AWS IAM authentication`
      );
    }

    // Validate every occurrence before rebuilding the query with a single TLS mode.
    const sslmode = iamSslMode(readSslMode(dsn, source.type));
    const queryParams = parsed.searchParams;
    for (const key of queryParams.keys()) {
      if (decodePart(key) === "sslmode") queryParams.delete(key);
    }
    queryParams.set("sslmode", sslmode);

    // Share concurrent authentication attempts, never retain a failed promise or
    // cache a token's lifetime ourselves. The AWS provider owns credential refresh.
    const password = () => {
      let pending = this.pendingIamTokens.get(source);
      if (!pending) {
        pending = generateRdsAuthToken({
          hostname, port, username, region, profile: source.aws_profile,
        }).finally(() => { this.pendingIamTokens.delete(source); });
        this.pendingIamTokens.set(source, pending);
      }
      return pending;
    };
    const onDemand = source.type === "postgres";
    const token = onDemand ? "" : await password();

    const credentials = `${encodeURIComponent(username)}:${encodeURIComponent(token)}`;
    const query = Array.from(queryParams, ([key, value]) =>
      `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
    ).join("&");
    return {
      dsn: `${parsed.protocol}//${credentials}@${bracketIPv6(hostname)}:${port}${parsed.pathname || "/"}?${query}`,
      password: onDemand ? password : undefined,
    };
  }
}
