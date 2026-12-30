import { createClient, RESP_TYPES } from "@redis/client";
import type {
  CommandConnector,
  CommandResult,
  Connector,
  ConnectorConfig,
  ExecuteCommandOptions,
  SQLResult,
  StoredProcedure,
  TableColumn,
  TableIndex,
} from "../interface.js";
import { DATABASES } from "../databases.js";
import { SEARCH_SAMPLING } from "../search-sampling.js";
import { toTimeoutMs } from "../../utils/timeout.js";
import { hexBytes } from "../../utils/binary.js";
import { getApplicationName } from "../../utils/app-identity.js";
import { redisCommandName, type RedisArguments } from "../../utils/redis-command-policy.js";
import { parseRedisDsn, type ParsedRedisDsn } from "../../utils/redis-dsn.js";
import { freshKeys, groupKeyNamespaces, type KeyNamespace, type SampledKey } from "./namespace-sample.js";
import { convertMap, convertReply, shapeReply, utf8 } from "./reply.js";

/** The client's default for the socket, used for the whole attempt when no connection_timeout is set. */
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;

// What a namespace overview reads. SCAN's COUNT is a hint, so the key limit
// is checked between replies.
const SAMPLE_MAX_KEYS = SEARCH_SAMPLING.redis.keyTarget;
const SAMPLE_SCAN_COUNT = 1000;
const SAMPLE_MAX_MS = 5000;
const SAMPLE_TTL_MS = 30_000;
/** Hash keys read per namespace to list its fields. */
const FIELD_SAMPLE_KEYS = SEARCH_SAMPLING.redis.hashesPerNamespace;

/**
 * How replies are read, so that reply.ts receives them exact: every string
 * as its bytes, every integer as its decimal text, and a map as a flat list.
 * The client's defaults round an integer beyond 2^53, replace bytes that are
 * not UTF-8, and decode map names the same way, so two hash fields collide.
 */
const REPLY_TYPE_MAPPING = {
  [RESP_TYPES.BLOB_STRING]: Buffer,
  [RESP_TYPES.SIMPLE_STRING]: Buffer,
  [RESP_TYPES.VERBATIM_STRING]: Buffer,
  [RESP_TYPES.NUMBER]: String,
  [RESP_TYPES.BIG_NUMBER]: String,
  [RESP_TYPES.MAP]: Array,
} as const;

function newClient(target: ParsedRedisDsn, connectTimeoutMs: number) {
  return createClient({
    RESP: 3,
    name: getApplicationName(),
    username: target.user,
    password: target.password,
    database: target.database,
    socket: {
      host: target.host,
      port: target.port,
      // rediss:// verifies against the system trust store
      ...(target.tls ? { tls: true as const } : {}),
      // The TCP connect only; the connector's own timer covers the handshake too.
      connectTimeout: connectTimeoutMs,
      // One attempt. The default strategy retries a permanent failure
      // (NOPERM on SELECT) without connect() ever settling.
      reconnectStrategy: false,
    },
  });
}

type RedisClient = ReturnType<typeof newClient>;

/** The latest namespace sample of a source. */
interface KeySample {
  takenAt: number;
  namespaces: ReadonlyMap<string, SampledNamespace>;
  sampledKeys: number;
  /** Shared by estimates for an incomplete scan. */
  totalKeys?: Promise<number>;
  /** The scan reached its end, so every key present throughout it was seen. */
  complete: boolean;
  /** A sampled key was found to have changed type; searches that begin from now on take a new sample. */
  stale: boolean;
}

interface SampledNamespace extends KeyNamespace {
  details?: Promise<{ types: string[]; hashes: SampledKey[] }>;
  fields?: Promise<SampledField[]>;
}

/** A hash field as search_objects lists it. */
interface SampledField {
  name: string;
  /** The field's name is not valid UTF-8, so `name` is its bytes in hex. */
  binary: boolean;
}

function redisTarget(dsn: string): ParsedRedisDsn {
  try {
    return parseRedisDsn(dsn);
  } catch (error) {
    throw new Error(
      `Invalid Redis DSN: ${error instanceof Error ? error.message : String(error)}. Expected format: ${DATABASES.redis.sampleDSN}`
    );
  }
}

/**
 * The client's error classes all report the name "Error". Give a failure its
 * class name, which is what error-classifier.ts and the request trace read.
 */
function named(error: unknown): unknown {
  if (error instanceof Error && error.name === "Error" && error.constructor.name !== "Error") {
    error.name = error.constructor.name;
  }
  return error;
}

function connectTimeoutError(timeoutMs: number): Error {
  const error = new Error(`The server did not complete the connection handshake within ${timeoutMs} ms`);
  // The name error-classifier.ts reads as "could not reach the source"
  error.name = "ConnectionTimeoutError";
  return error;
}

/**
 * Redis connector. A source is one logical database on a standalone server,
 * reached over one connection that only ever runs commands from the read
 * list (redis-command-policy.ts), so nothing changes its state.
 */
export class RedisConnector implements CommandConnector {
  readonly id = "redis";

  private target: ParsedRedisDsn | null = null;
  private connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS;
  private client: RedisClient | null = null;
  /** The attempt in flight, shared by every call that arrives meanwhile. */
  private connecting: Promise<RedisClient> | null = null;
  private sample: Promise<KeySample> | null = null;
  /** Counts disconnects, so an attempt that outlives one can tell. */
  private generation = 0;

  constructor(readonly sourceId = "default") {}

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    if (initScript) {
      throw new Error("init_script is a SQL script and is not supported for Redis sources.");
    }
    this.target = redisTarget(dsn);
    if (config?.connectionTimeoutSeconds !== undefined) {
      this.connectTimeoutMs = toTimeoutMs(config.connectionTimeoutSeconds);
    }
    await this.ready();
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.generation++;
    this.client = null;
    this.target = null;
    this.sample = null;
    client?.destroy();
  }

  /**
   * The open client. A connection that dropped left the client closed
   * (reconnection is off), so this opens a new one: once, with the same
   * deadline, shared by every call waiting on it.
   */
  private ready(): Promise<RedisClient> {
    if (this.client?.isReady) {
      return Promise.resolve(this.client);
    }
    if (!this.connecting) {
      this.connecting = this.open().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async open(): Promise<RedisClient> {
    const target = this.target;
    if (!target) {
      throw new Error("Not connected to Redis database");
    }
    this.client?.destroy();
    this.client = null;

    const generation = this.generation;
    const timeoutMs = this.connectTimeoutMs;
    const client = newClient(target, timeoutMs);
    // Failures reach the caller through the rejected command; an 'error'
    // event with no listener would end the process.
    client.on("error", () => undefined);

    let timer: NodeJS.Timeout | undefined;
    try {
      const mode = await Promise.race([
        (async () => {
          await client.connect();
          return this.serverMode(client);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(connectTimeoutError(timeoutMs)), timeoutMs);
        }),
      ]);
      if (mode === "cluster" || mode === "sentinel") {
        // A cluster node would answer search_objects with its own share of
        // the keys and present it as the whole.
        throw new Error(
          // "Redis source" is the source type; the server may be Valkey
          `The server is running in ${mode} mode, which DBHub does not support for Redis sources yet. ` +
            `Connect to a standalone server.`
        );
      }
    } catch (error) {
      if (client.isOpen) {
        client.destroy();
      }
      if (error instanceof Error && /unknown command .?HELLO/i.test(error.message)) {
        throw new Error("DBHub speaks RESP3, which needs Redis 6 or later, or Valkey. This server does not know HELLO.");
      }
      throw named(error);
    } finally {
      clearTimeout(timer);
    }

    // disconnect() ran while this attempt was in flight: it had no client to
    // close, so close this one instead of handing the source a live connection.
    if (generation !== this.generation) {
      client.destroy();
      throw new Error("Not connected to Redis database");
    }

    this.client = client;
    return client;
  }

  /**
   * The `mode` field of HELLO: standalone, cluster or sentinel. An ACL user
   * may not run INFO. The version is given because Redis 6.0 requires it.
   */
  private async serverMode(client: RedisClient): Promise<string | undefined> {
    const hello = convertMap(await client.withTypeMapping(REPLY_TYPE_MAPPING).sendCommand(["HELLO", "3"]));
    const mode = (hello as { mode?: unknown } | null)?.mode;
    return typeof mode === "string" ? mode : undefined;
  }

  /** Send one command and return its reply as the type mapping delivers it. */
  private async send(args: ReadonlyArray<string | number | Buffer>): Promise<unknown> {
    const client = await this.ready();
    try {
      return await client
        .withTypeMapping(REPLY_TYPE_MAPPING)
        .sendCommand(args.map((arg) => (Buffer.isBuffer(arg) ? arg : String(arg))));
    } catch (error) {
      throw named(error);
    }
  }

  /**
   * Run one command, given as its argument list. The caller has checked it
   * against the read list (redis-command-policy.ts); nothing here does.
   */
  async executeCommand(command: unknown, options: ExecuteCommandOptions): Promise<CommandResult> {
    const args = command as RedisArguments;
    const shaped = shapeReply(redisCommandName(args), await this.send(args), options.maxRows);
    return { rows: [shaped.result], rowCount: 1, ...(shaped.truncated ? { truncated: true } : {}) };
  }

  async executeSQL(): Promise<SQLResult> {
    throw new Error("Redis does not run SQL. Use the execute_command tool.");
  }

  // --- search_objects: key namespaces in place of tables -------------------

  /** The source's logical database, named by its number. */
  private databaseName(): string {
    return String(this.target?.database ?? 0);
  }

  async getSchemas(): Promise<string[]> {
    return [this.databaseName()];
  }

  async getDefaultSchema(): Promise<string | null> {
    return this.databaseName();
  }

  /**
   * A view of this connector for one search_objects call. The call asks for
   * names, then counts, then fields, and they must describe the same
   * namespaces. So the view takes the sample at its first lookup and keeps it
   * for every later one: a sample replaced meanwhile, by another search or by
   * its own age, only shows in searches that begin afterwards.
   */
  beginSearch(): Connector {
    let pinned: Promise<KeySample> | undefined;
    const pinnedSample = (): Promise<KeySample> => (pinned ??= this.keySample());
    // Keep a failed estimate for this search too. The next search can retry
    // without repeating the same failed command for every namespace.
    let size: Promise<number> | undefined;
    const pinnedSize = (sample: KeySample) => (size ??= this.totalKeys(sample));
    return new Proxy(this, {
      get: (target, property, receiver) => {
        if (property === "keySample") return pinnedSample;
        if (property === "totalKeys") return pinnedSize;
        return Reflect.get(target, property, receiver);
      },
    });
  }

  /**
   * The current sample: a new one when there is none, when it is older than
   * 30 seconds, or when a lookup found it stale. A failed sample is not kept.
   */
  private keySample(): Promise<KeySample> {
    const current = this.sample;
    if (current) {
      return current.then((sample) => {
        if (this.sample !== current) {
          return this.keySample();
        }
        if (Date.now() - sample.takenAt < SAMPLE_TTL_MS && !sample.stale) {
          return sample;
        }
        this.sample = null;
        return this.keySample();
      });
    }
    const taking = this.takeKeySample();
    this.sample = taking;
    taking.catch(() => {
      if (this.sample === taking) {
        this.sample = null;
      }
    });
    return taking;
  }

  /** SCAN from cursor 0 until enough distinct keys, the end of the keyspace, or the time limit. Never KEYS. */
  private async takeKeySample(): Promise<KeySample> {
    const startedAt = Date.now();
    const seen = new Set<string>();
    const sampled: SampledKey[] = [];
    let cursor = "0";
    let complete = false;

    do {
      const [next, batch] = (await this.send(["SCAN", cursor, "COUNT", SAMPLE_SCAN_COUNT])) as [Buffer, Buffer[]];
      cursor = next.toString();
      for (const raw of freshKeys(batch, seen)) {
        const key = utf8(raw);
        sampled.push(key === undefined ? { key: hexBytes(raw), raw } : { key });
      }
      complete = cursor === "0";
    } while (!complete && sampled.length < SAMPLE_MAX_KEYS && Date.now() - startedAt < SAMPLE_MAX_MS);

    return {
      takenAt: Date.now(),
      namespaces: new Map(groupKeyNamespaces(sampled).map((group) => [group.name, group])),
      sampledKeys: sampled.length,
      complete,
      stale: false,
    };
  }

  private totalKeys(sample: KeySample): Promise<number> {
    if (!sample.totalKeys) {
      sample.totalKeys = this.send(["DBSIZE"]).then((reply) => Number(convertReply(reply)));
      sample.totalKeys.catch(() => { delete sample.totalKeys; });
    }
    return sample.totalKeys;
  }

  private async namespace(name: string, schema?: string): Promise<{ sample: KeySample; namespace: SampledNamespace } | null> {
    if (schema !== undefined && schema !== this.databaseName()) {
      return null;
    }
    const sample = await this.keySample();
    const namespace = sample.namespaces.get(name);
    return namespace ? { sample, namespace } : null;
  }

  async getTables(schema?: string): Promise<string[]> {
    if (schema !== undefined && schema !== this.databaseName()) {
      return [];
    }
    return [...(await this.keySample()).namespaces.keys()];
  }

  /**
   * Keys in the namespace: counted when the scan reached its end, otherwise
   * the namespace's share of the sample scaled to DBSIZE.
   */
  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    const found = await this.namespace(tableName, schema);
    if (!found) {
      return null;
    }
    const { sample, namespace } = found;
    if (sample.complete || sample.sampledKeys === 0) {
      return namespace.keys.length;
    }
    return Math.round((namespace.keys.length / sample.sampledKeys) * await this.totalKeys(sample));
  }

  // Names and row counts only need the sampled keys. Share TYPE replies
  // between comments and field lookups for this namespace in this sample.
  private namespaceDetails(namespace: SampledNamespace) {
    if (!namespace.details) {
      namespace.details = this.readTypes(namespace.keys);
      namespace.details.catch(() => { delete namespace.details; });
    }
    return namespace.details;
  }

  private async readTypes(keys: SampledKey[]) {
    const counts = new Map<string, number>();
    const hashes: SampledKey[] = [];
    for (let start = 0; start < keys.length; start += SAMPLE_SCAN_COUNT) {
      const batch = keys.slice(start, start + SAMPLE_SCAN_COUNT);
      const replies = await Promise.all(batch.map(({ raw, key }) => this.send(["TYPE", raw ?? key])));
      replies.forEach((reply, i) => {
        const type = String(convertReply(reply));
        counts.set(type, (counts.get(type) ?? 0) + 1);
        if (type === "hash" && hashes.length < FIELD_SAMPLE_KEYS) hashes.push(batch[i]);
      });
    }
    const types = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([type]) => type);
    return { types, hashes };
  }

  /** The types seen, a key to read, and whether the count is counted or estimated. */
  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    const found = await this.namespace(tableName, schema);
    if (!found) {
      return null;
    }
    const { sample, namespace } = found;
    const { types } = await this.namespaceDetails(namespace);
    const count = sample.complete
      ? `counted from all ${sample.sampledKeys.toLocaleString("en-US")} keys`
      : `estimated from ${sample.sampledKeys.toLocaleString("en-US")} of ${(await this.totalKeys(sample)).toLocaleString("en-US")} keys`;
    // A key shown as hex cannot be read by that text, which names another key
    const example = namespace.exampleReadable
      ? `e.g. ${namespace.example}`
      : `e.g. ${namespace.example} (bytes shown as hex; not a name to read it by)`;
    return `${types.join(", ")}; ${example}; ${count}`;
  }

  /**
   * The hash fields of a namespace, from one HSCAN per sampled hash key.
   * A large hash returns part of its fields in that call, so the list
   * can miss some, and no field is required: every one is nullable.
   */
  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    const found = await this.namespace(tableName, schema);
    if (!found) {
      return [];
    }
    const { sample, namespace } = found;
    if (!namespace.fields) {
      namespace.fields = this.sampleFields(sample, namespace);
      namespace.fields.catch(() => { delete namespace.fields; });
    }
    return (await namespace.fields).map((field) => ({
      column_name: field.name,
      data_type: "string",
      is_nullable: "YES",
      column_default: null,
      description: field.binary ? "Not valid UTF-8: the name is its bytes in hex, not text to pass to HGET" : null,
    }));
  }

  private async sampleFields(sample: KeySample, namespace: SampledNamespace): Promise<SampledField[]> {
    const { hashes } = await this.namespaceDetails(namespace);
    const replies = await Promise.all(
      hashes.map(async (entry) => {
        try {
          // By the key's own bytes: the name shown for a key that is not UTF-8 is not the key
          return await this.send(["HSCAN", entry.raw ?? entry.key, "0"]);
        } catch (error) {
          // The key was a hash when sampled and holds another type now. Leave
          // it out, and mark the sample so the next search takes a new one.
          // This search keeps it (see beginSearch): a new one now would not
          // match the names already listed.
          if (error instanceof Error && error.message.startsWith("WRONGTYPE")) {
            sample.stale = true;
            return null;
          }
          throw error;
        }
      })
    );

    // Told apart by their bytes: the byte ff and the text "0xff" are two fields
    const fields = new Map<string, Buffer>();
    for (const reply of replies) {
      const pairs = reply === null ? [] : (reply as [Buffer, Buffer[]])[1];
      for (let i = 0; i < pairs.length; i += 2) {
        fields.set(pairs[i].toString("hex"), pairs[i]);
      }
    }
    // Reserve text names first, including names like "0xff" and "0xff (bytes)".
    const used = new Set<string>();
    const names = [...fields.values()].map((raw) => {
      const text = utf8(raw);
      if (text !== undefined) used.add(text);
      return { name: text ?? hexBytes(raw), binary: text === undefined };
    });
    for (const field of names) {
      if (!field.binary) continue;
      const hex = field.name;
      for (let n = 1; used.has(field.name); n++) {
        field.name = n === 1 ? `${hex} (bytes)` : `${hex} (bytes ${n})`;
      }
    }
    return names;
  }

  async getViews(): Promise<string[]> {
    return [];
  }

  async getTableIndexes(): Promise<TableIndex[]> {
    return [];
  }

  async getStoredProcedures(): Promise<string[]> {
    return [];
  }

  async getStoredProcedureDetail(procedureName: string): Promise<StoredProcedure> {
    throw new Error(`Redis has no stored procedures: '${procedureName}' not found.`);
  }
}
