/**
 * MongoDB connector: DBHub's first connector that does not speak SQL.
 *
 * execute_command hands it the document MongoDB's own `runCommand` takes, and
 * search_objects reaches it through the Connector introspection methods
 * (database = schema, collection = table, sampled field path = column).
 *
 * - One MongoClient per source; the connection string goes to the driver as
 *   written.
 * - Values cross the tool boundary as Extended JSON (extended-json.ts).
 * - `query_timeout` becomes `maxTimeMS` on every command, so the server stops
 *   the work. There is no client-side deadline behind it.
 * - Read-only is decided before a command reaches this class
 *   (utils/mongodb-command-policy.ts). MongoDB has no session-level read-only
 *   switch, so nothing here backs that decision up.
 */

import { MongoClient, MongoServerError, type Db, type Document } from "mongodb";
import {
  ConnectorRegistry,
  type CommandResult,
  type Connector,
  type ConnectorConfig,
  type CommandConnector,
  type DSNParser,
  type ExecuteCommandOptions,
  type HealthCheckResult,
  type SQLResult,
  type StoredProcedure,
  type TableColumn,
  type TableIndex,
} from "../interface.js";
import { getApplicationName } from "../../utils/app-identity.js";
import { DEFAULT_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import { isClientSideTimeout, withClientQueryDeadline } from "../../utils/query-timeout.js";
import {
  CommandInputError,
  commandName,
  isCursorCommand,
  MongoWriteError,
} from "../../utils/mongodb-command-policy.js";
import { isMongodbDsn, parseMongodbDsn, type ParsedMongodbDsn } from "../../utils/mongodb-dsn.js";
import { decodeCommand, serializeDocument } from "./extended-json.js";
import { inferFields } from "./field-sample.js";
import {
  healthFromServerStatus,
  SERVER_STATUS_COMMAND,
  UNAUTHORIZED_CODE,
  UNAUTHORIZED_NOTE,
} from "./health-check.js";

/** Documents sampled per collection or view to infer its fields. */
export const FIELD_SAMPLE_SIZE = 100;

/**
 * Time limit of one field sample, or `query_timeout` when that is shorter.
 * Sampling a collection takes milliseconds at any size, but sampling a view
 * runs the view, and a field search samples every collection and view in the
 * database. Without the limit one slow view holds the whole search.
 */
export const FIELD_SAMPLE_MAX_TIME_MS = 5000;

// Reply fields that describe the exchange, not the command's result. The last
// two are what a replica set adds to every write reply.
const REPLY_ENVELOPE_FIELDS = ["ok", "$clusterTime", "operationTime", "electionId", "opTime"];

// The driver does not apply the client's BSON options to a raw command, so
// they are given with each one. bsonRegExp keeps a stored regular expression
// as it is: converted to a JavaScript RegExp it loses the `x` option, and one
// with `s` fails the whole read.
const COMMAND_BSON_OPTIONS = { useBigInt64: true, bsonRegExp: true } as const;

class MongoDBDSNParser implements DSNParser {
  async parse(dsn: string): Promise<ParsedMongodbDsn> {
    if (!this.isValidDSN(dsn)) {
      throw new Error(`Invalid MongoDB DSN. Expected format: ${this.getSampleDSN()}`);
    }
    let parsed: ParsedMongodbDsn;
    try {
      parsed = parseMongodbDsn(dsn);
    } catch (error) {
      throw new Error(`Invalid MongoDB DSN: ${error instanceof Error ? error.message : String(error)}`);
    }
    // DBHub's sslmode is not a MongoDB option. Passing it on would have the
    // driver reject it by a message that does not say what to use instead.
    const hasSslmode = parsed.query.split("&").some((pair) => pair.split("=")[0].toLowerCase() === "sslmode");
    if (hasSslmode) {
      throw new Error(
        "Invalid MongoDB DSN: sslmode is not a MongoDB option. Use the connection string's own TLS options (tls=true, tlsCAFile=...)."
      );
    }
    return parsed;
  }

  getSampleDSN(): string {
    return "mongodb://user:password@localhost:27017/dbname";
  }

  isValidDSN(dsn: string): boolean {
    return isMongodbDsn(dsn);
  }
}

/**
 * The client for `dsn`, with the driver's two limits on a connect set:
 * server selection, and each socket's connect and handshake.
 *
 * `connectionTimeoutMs`, the source's `connection_timeout`, sets both.
 * Without one the connection string decides, within `defaultMs`: it can turn
 * a limit off (`0`) or set it longer, and the driver then never gives up.
 * Nothing else can end that connect, since the client is not the connector's
 * until it has connected, so each retry left another one trying.
 *
 * A socket's limit is also kept within server selection's. When selection
 * gives up first, closing the client leaves a handshake under way to run out
 * its own time: a socket per retry, each for as long as the longer limit.
 */
export function createMongoClient(
  dsn: string,
  connectionTimeoutMs: number | undefined,
  defaultMs: number
): MongoClient {
  const options = {
    appName: getApplicationName(),
    // Int64 as bigint: the driver's default turns it into a JavaScript
    // number and rounds anything beyond 2^53.
    useBigInt64: true,
  };
  // What the driver makes of the connection string, by its own reading: the
  // option names percent-decoded, `0.5` taken for 0. Building a client opens
  // nothing.
  const fromDsn = new MongoClient(dsn, options).options;
  const within = (ms: number, limitMs: number): number => (ms === 0 || ms > limitMs ? limitMs : ms);
  const serverSelectionTimeoutMS = connectionTimeoutMs ?? within(fromDsn.serverSelectionTimeoutMS, defaultMs);
  const connectTimeoutMS = connectionTimeoutMs ?? within(fromDsn.connectTimeoutMS, serverSelectionTimeoutMS);
  return new MongoClient(dsn, { ...options, serverSelectionTimeoutMS, connectTimeoutMS });
}

export class MongoDBConnector implements CommandConnector {
  id = "mongodb" as const;
  name = "MongoDB";
  dsnParser = new MongoDBDSNParser();

  private client: MongoClient | null = null;
  private defaultDatabase: string | undefined;
  private queryTimeoutMs: number | undefined;

  private sourceId = "default";

  getId(): string {
    return this.sourceId;
  }

  clone(): Connector {
    return new MongoDBConnector();
  }

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    if (initScript) {
      throw new Error("init_script is a SQL script and is not supported for MongoDB sources.");
    }
    const parsed = await this.dsnParser.parse(dsn);
    const timeoutMs =
      config?.connectionTimeoutSeconds !== undefined ? config.connectionTimeoutSeconds * 1000 : undefined;
    const defaultTimeoutMs = DEFAULT_CONNECTION_TIMEOUT_SECONDS * 1000;

    const client = createMongoClient(dsn, timeoutMs, defaultTimeoutMs);
    // The driver times server selection and each socket's connect, and puts
    // no timer on a command: a deployment that answered the handshake and not
    // the ping held connect() for good, with the client (its monitor still
    // sending heartbeats) known only to this call, where nothing could close
    // it.
    const pingTimeoutMs = timeoutMs ?? defaultTimeoutMs;
    try {
      await client.connect();
      // connect() only selects a server; a command is what proves the
      // credentials work.
      await withClientQueryDeadline(client.db(parsed.database ?? "admin").command({ ping: 1 }), pingTimeoutMs);
    } catch (error) {
      // Closing the client ends the connection the ping is waiting on.
      await client.close().catch(() => undefined);
      if (isClientSideTimeout(error)) {
        // ETIMEDOUT: the deployment is there and is not answering, which a
        // caller reports as it does a connect that timed out.
        throw Object.assign(
          new Error(`Connected, but the server did not answer the first command within ${pingTimeoutMs}ms`),
          { code: "ETIMEDOUT" }
        );
      }
      throw error;
    }

    this.client = client;
    this.defaultDatabase = parsed.database;
    this.queryTimeoutMs =
      config?.queryTimeoutSeconds !== undefined ? Math.ceil(config.queryTimeoutSeconds * 1000) : undefined;
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client) {
      await client.close();
    }
  }

  private requireClient(): MongoClient {
    if (!this.client) {
      throw new Error("Not connected to MongoDB database");
    }
    return this.client;
  }

  /** The database a call addresses: the one it names, else the DSN's. */
  private db(database?: string): Db {
    const name = database ?? this.defaultDatabase;
    if (!name) {
      throw new CommandInputError(
        "The connection string names no database, so pass one in the 'database' argument " +
          '("admin" for server-wide commands such as listDatabases).'
      );
    }
    return this.requireClient().db(name);
  }

  /** `maxTimeMS` for the driver's own helpers, when the source has a query_timeout. */
  private get timeoutOptions(): { maxTimeMS?: number } {
    return this.queryTimeoutMs !== undefined ? { maxTimeMS: this.queryTimeoutMs } : {};
  }

  async getSchemas(): Promise<string[]> {
    let names: string[] = [];
    try {
      const reply = await this.requireClient()
        .db("admin")
        .command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true, ...this.timeoutOptions });
      names = (reply.databases as { name: string }[]).map(({ name }) => name);
    } catch (error) {
      // A user limited to one database may not be allowed to list them.
      if (!this.defaultDatabase) {
        throw error;
      }
    }
    // listDatabases leaves out a database that holds nothing yet.
    if (this.defaultDatabase && !names.includes(this.defaultDatabase)) {
      names.push(this.defaultDatabase);
    }
    return names.sort();
  }

  async getDefaultSchema(): Promise<string | null> {
    return this.defaultDatabase ?? null;
  }

  private async listCollections(schema: string | undefined): Promise<{ name: string; type?: string }[]> {
    const collections = await this.db(schema)
      .listCollections({}, { nameOnly: true, authorizedCollections: true, ...this.timeoutOptions })
      .toArray();
    return collections
      .filter(({ name }) => !name.startsWith("system."))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Collections, time-series collections included. */
  async getTables(schema?: string): Promise<string[]> {
    return (await this.listCollections(schema)).filter(({ type }) => type !== "view").map(({ name }) => name);
  }

  async getViews(schema?: string): Promise<string[]> {
    return (await this.listCollections(schema)).filter(({ type }) => type === "view").map(({ name }) => name);
  }

  /**
   * The collection's field paths, inferred from a sample (see field-sample.ts).
   * Throws when the sample outlasts its time limit; search_objects skips a
   * table it cannot read.
   */
  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    const maxTimeMS =
      this.queryTimeoutMs !== undefined
        ? Math.min(FIELD_SAMPLE_MAX_TIME_MS, this.queryTimeoutMs)
        : FIELD_SAMPLE_MAX_TIME_MS;
    const documents = await this.db(schema)
      .collection(tableName)
      // Unpromoted values keep their BSON type: an Int32 and a Double would
      // otherwise both arrive as a JavaScript number.
      .aggregate([{ $sample: { size: FIELD_SAMPLE_SIZE } }], {
        maxTimeMS,
        promoteValues: false,
        useBigInt64: false,
        bsonRegExp: true,
      })
      .toArray();
    return inferFields(documents);
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    const indexes = await this.db(schema).collection(tableName).listIndexes(this.timeoutOptions).toArray();
    return indexes.map((index) => ({
      index_name: index.name as string,
      column_names: Object.keys(index.key as Document),
      // The _id index is unique without saying so.
      is_unique: index.unique === true || index.name === "_id_",
      is_primary: index.name === "_id_",
    }));
  }

  async getStoredProcedures(): Promise<string[]> {
    return [];
  }

  async getStoredProcedureDetail(procedureName: string): Promise<StoredProcedure> {
    throw new Error(`MongoDB has no stored procedures or functions ('${procedureName}')`);
  }

  /** From collection metadata, not a scan. */
  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    return this.db(schema).collection(tableName).estimatedDocumentCount(this.timeoutOptions);
  }

  async executeSQL(): Promise<SQLResult> {
    throw new Error("MongoDB does not run SQL. Use the execute_command tool.");
  }

  /**
   * Connections and the WiredTiger cache, from one `serverStatus` (see
   * health-check.ts for how its counters are read). The command needs a
   * privilege that the roles which read data do not carry, so a user without
   * it gets a note naming the role to grant, as on the SQL engines.
   */
  async getHealthCheck(): Promise<HealthCheckResult> {
    let status: Document;
    try {
      status = await this.requireClient()
        .db("admin")
        .command({ ...SERVER_STATUS_COMMAND, ...this.timeoutOptions });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === UNAUTHORIZED_CODE) {
        return { notes: [UNAUTHORIZED_NOTE] };
      }
      throw error;
    }
    return healthFromServerStatus(status);
  }

  /**
   * The command as it is sent: wrappers decoded, `maxTimeMS` bounded by the
   * source's query_timeout, and `cursor` filled in on an aggregate.
   */
  private prepareCommand(command: Record<string, unknown>): Record<string, unknown> {
    const prepared = decodeCommand(command);
    if (this.queryTimeoutMs !== undefined) {
      // The caller's own value stands only when it is a positive number within
      // the limit. `0` asks for no limit, so leaving it would let any caller
      // switch the timeout off.
      const requested = prepared.maxTimeMS;
      const keepsRequested = typeof requested === "number" && requested > 0 && requested <= this.queryTimeoutMs;
      if (!keepsRequested) {
        prepared.maxTimeMS = this.queryTimeoutMs;
      }
    }
    assertAcknowledged(prepared);
    // The server rejects an aggregate without `cursor`, except with `explain`.
    if (commandName(prepared) === "aggregate" && isCursorCommand(prepared) && prepared.cursor === undefined) {
      prepared.cursor = {};
    }
    return prepared;
  }

  async executeCommand(command: Record<string, unknown>, options: ExecuteCommandOptions): Promise<CommandResult> {
    const db = this.db(options.database);
    const prepared = this.prepareCommand(command);

    if (isCursorCommand(prepared)) {
      return this.readCursor(db, prepared, options.maxRows);
    }

    const reply = await db.command(prepared, COMMAND_BSON_OPTIONS);
    assertWriteSucceeded(prepared, reply);
    for (const field of REPLY_ENVELOPE_FIELDS) {
      delete reply[field];
    }
    return { rows: [serializeDocument(reply)], rowCount: 1 };
  }

  /**
   * Read up to `maxRows` documents and close the cursor. One more is read as
   * a probe, so `truncated` is exact and the command is not rewritten.
   */
  private async readCursor(db: Db, command: Record<string, unknown>, maxRows: number | undefined): Promise<CommandResult> {
    const cursor = db.runCursorCommand(command, COMMAND_BSON_OPTIONS);
    const rows: unknown[] = [];
    let truncated = false;
    try {
      for await (const document of cursor) {
        if (maxRows !== undefined && rows.length >= maxRows) {
          truncated = true;
          break;
        }
        rows.push(serializeDocument(document));
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }
    return { rows, rowCount: rows.length, ...(truncated ? { truncated: true } : {}) };
  }
}

/**
 * Refuse a write the server would not acknowledge. With `writeConcern.w` of 0
 * the reply carries no result and no error, so a failed write would be
 * reported as a success. The value is read after decoding, so a zero written
 * as `{"$numberInt": "0"}` is caught too.
 */
function assertAcknowledged(command: Record<string, unknown>): void {
  const writeConcern = command.writeConcern;
  if (typeof writeConcern !== "object" || writeConcern === null) {
    return;
  }
  const w = (writeConcern as Record<string, unknown>).w;
  // A number, a bigint, or a BSON Int32, Double or Long; never a string such as "majority".
  const isNumeric = typeof w === "number" || typeof w === "bigint" || (typeof w === "object" && w !== null);
  if (isNumeric && Number(w) === 0) {
    throw new CommandInputError(
      "writeConcern { w: 0 } is not supported: the server does not acknowledge the write, so a failure could not be reported."
    );
  }
}

/** What `n` counts in each write command's reply. */
const WRITE_COUNT_LABELS: Record<string, string> = {
  insert: "inserted",
  update: "matched",
  delete: "deleted",
};

function describeAppliedWrites(name: string, reply: Document): string {
  const label = WRITE_COUNT_LABELS[name];
  const count = typeof reply.n === "bigint" ? Number(reply.n) : reply.n;
  if (label === undefined || typeof count !== "number") {
    return "";
  }
  if (name !== "update") {
    return ` Documents ${label} by the operations that succeeded: ${count}.`;
  }
  // An update's `n` counts documents matched, changed or not, plus one for
  // each upsert, which matched nothing and inserted a document. nModified
  // says how many matched documents changed.
  const upserted = Array.isArray(reply.upserted) ? (reply.upserted as { index?: number }[]) : [];
  const parts = [`${count - upserted.length} matched`];
  if (typeof reply.nModified === "number" || typeof reply.nModified === "bigint") {
    parts.push(`${reply.nModified} modified`);
  }
  if (upserted.length > 0) {
    const operations = upserted.map(({ index }) => index ?? "?").join(", ");
    parts.push(`${upserted.length} upserted (operation ${operations})`);
  }
  return ` Documents affected by the operations that succeeded: ${parts.join(", ")}.`;
}

/**
 * A write command can reply `ok: 1` and still have failed: insert, update and
 * delete report it in `writeErrors` or `writeConcernError`. Raise either, so
 * a failed write is not read as a successful one. The message names each
 * failed operation by its index, so a caller can tell what to retry.
 */
function assertWriteSucceeded(command: Record<string, unknown>, reply: Document): void {
  const name = commandName(command);
  const writeErrors = reply.writeErrors as { index?: number; code?: number; errmsg?: string }[] | undefined;
  if (Array.isArray(writeErrors) && writeErrors.length > 0) {
    const failed = writeErrors
      .map((error) => `operation ${error.index ?? "?"} (code ${error.code ?? "unknown"}): ${error.errmsg ?? "no message"}`)
      .join("; ");
    // Ordered is the default: the server stops at the first failure.
    const unattempted =
      command.ordered === false ? "" : " The command is ordered, so the operations after it were not attempted.";
    throw new MongoWriteError(
      `${name} failed at ${failed}.${unattempted}${describeAppliedWrites(name, reply)}`,
      `${name} write error (code ${writeErrors.map((error) => error.code ?? "unknown").join(", ")})`
    );
  }
  const concernError = reply.writeConcernError as { code?: number; errmsg?: string } | undefined;
  if (concernError) {
    throw new MongoWriteError(
      `${name} was applied but its write concern was not met ` +
        `(code ${concernError.code ?? "unknown"}): ${concernError.errmsg ?? "no message"}`,
      `${name} write concern error (code ${concernError.code ?? "unknown"})`
    );
  }
}

const mongodbConnector = new MongoDBConnector();
ConnectorRegistry.register(mongodbConnector);
