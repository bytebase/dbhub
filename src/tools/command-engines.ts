import { z } from "zod";
import { isCommandConnectorType, type CommandConnector, type CommandConnectorType } from "../connectors/interface.js";
import {
  assertRunnableCommand,
  classifyCommand,
  commandName,
  describeCommand,
  MONGODB_READ_COMMANDS,
  traceSafeErrorMessage,
} from "../utils/mongodb-command-policy.js";
import {
  assertRedisArguments,
  classifyRedisCommand,
  describeRedisCommand,
  REDIS_READ_COMMANDS,
  REDIS_ROW_CAPPED_COMMANDS,
  redisDenyMessage,
  redisTraceError,
} from "../utils/redis-command-policy.js";
import type { StatementClass } from "../utils/sql-access-policy.js";

/**
 * What execute_command does differently per engine. The handler
 * (execute-command.ts) and the tool's metadata (tool-metadata.ts) read
 * everything engine-specific from here.
 */
export interface CommandEngine {
  /** The tool's input schema for a source of this engine. */
  inputSchema: z.ZodObject<any>;
  /** How to write a command, appended to the tool description. */
  usage: string;
  /**
   * False when the engine only ever runs its read commands: the tool is then
   * read-only whatever its `readonly` setting says.
   */
  hasWriteMode: boolean;
  /** What the description says about a configured max_rows. */
  maxRowsNote(maxRows: number): string;
  /** Throws CommandInputError for input refused in every mode. Runs before connecting. */
  assertRunnable(args: any): void;
  /** The statement class the access policy decides on. */
  classify(args: any): StatementClass;
  /** What a caller is told when the policy denies the command. */
  denyMessage(args: any): string;
  /** The command as the request trace records it: never its values. */
  describe(args: any, sourceDatabase: string | undefined): string;
  /** A failure as the request trace records it. */
  traceError(error: unknown): string;
  /** Run the command and return the tool's payload, less source_id. */
  run(connector: CommandConnector, args: any, options: { maxRows?: number }): Promise<Record<string, unknown>>;
}

// The raw shape stays exported for consumers that iterate fields
// (zodToParameters); see execute-sql.ts.
export const mongodbCommandSchema = {
  command: z
    .record(z.string(), z.unknown())
    .describe(
      'One MongoDB database command, as the document runCommand takes. Its first key names the command, e.g. {"find": "orders", "filter": {"status": "open"}, "limit": 20}'
    ),
  database: z
    .string()
    .optional()
    .describe('Database to run the command against. Defaults to the one in the connection string; "admin" for server-wide commands'),
};

export const mongodbCommandInputSchema = z.object(mongodbCommandSchema);

type MongodbArgs = z.infer<typeof mongodbCommandInputSchema>;

const MONGODB_USAGE = [
  "Takes one command document; its first key names the command. Values are Extended JSON, in and out " +
    '({"$oid": "..."} for an ObjectId, {"$date": "..."} for a date, {"$numberLong": "..."} for a 64-bit integer). ' +
    "Project the fields you need: documents can be large.",
  'find: {"find": "<collection>", "filter": {...}, "projection": {...}, "sort": {...}, "limit": 20}',
  'aggregate: {"aggregate": "<collection>", "pipeline": [{...}]}',
  'count: {"count": "<collection>", "query": {...}}',
  'distinct: {"distinct": "<collection>", "key": "<field>", "query": {...}}',
  'insert: {"insert": "<collection>", "documents": [{...}]}',
  'update: {"update": "<collection>", "updates": [{"q": {...}, "u": {"$set": {...}}, "multi": false}]}',
  'delete: {"delete": "<collection>", "deletes": [{"q": {...}, "limit": 1}]} (limit 0 deletes every match)',
  'explain: {"explain": {"find": "<collection>", "filter": {...}}, "verbosity": "queryPlanner"}',
].join("\n");

const mongodbEngine: CommandEngine = {
  inputSchema: mongodbCommandInputSchema,
  usage: MONGODB_USAGE,
  hasWriteMode: true,
  maxRowsNote: (maxRows) => ` (limited to ${maxRows} documents; capped results carry "truncated": true)`,
  assertRunnable: ({ command }: MongodbArgs) => assertRunnableCommand(command),
  classify: ({ command }: MongodbArgs) => classifyCommand(command),
  denyMessage: ({ command }: MongodbArgs) => {
    // A read command is refused for what it carries, so say what.
    const carriesWrite = MONGODB_READ_COMMANDS.includes(commandName(command));
    return (
      `Read-only mode is enabled. Only these commands are allowed: ${MONGODB_READ_COMMANDS.join(", ")}` +
      (carriesWrite
        ? ". They may not write ($out, $merge), run server-side JavaScript ($where, $function, $accumulator), or explain a command that is not on the list."
        : ".")
    );
  },
  // Name and target only, never the document: a createUser carries a
  // password and an insert the documents themselves.
  describe: ({ command, database }: MongodbArgs, sourceDatabase) => describeCommand(command, database ?? sourceDatabase),
  // The caller gets the server's message; the trace gets its code only,
  // because the message can quote the request: a duplicate key's value,
  // or, in an authorization failure (code 13), the whole command.
  traceError: traceSafeErrorMessage,
  run: async (connector, { command, database }: MongodbArgs, { maxRows }) => {
    const result = await connector.executeCommand(command, { maxRows, database });
    // One command, so one result: the payload is flat, as explain_sql's is.
    return {
      rows: result.rows,
      count: result.rowCount,
      ...(result.truncated ? { truncated: true } : {}),
    };
  },
};

// A Redis source's command is the argument list redis-cli would send.
export const redisCommandSchema = {
  command: z
    .array(z.union([z.string(), z.number()]))
    .min(1)
    .describe(
      'One Redis command as its argument list: the command name, then each argument as a string, e.g. ["HGETALL", "user:1"] or ["SCAN", "0", "MATCH", "session:*", "COUNT", "200"]'
    ),
};

export const redisCommandInputSchema = z.object(redisCommandSchema);

type RedisArgs = z.infer<typeof redisCommandInputSchema>;

const REDIS_USAGE = [
  "Takes one command as a list of arguments, sent as written; nothing is parsed or quoted. Read-only: a Redis source has no write mode.",
  `Allowed: ${REDIS_READ_COMMANDS.join(", ")}.`,
  "Pass numbers as strings. An integer within ±2^53 is also accepted; any other number is refused, because JSON has already rounded it.",
  "Replies: a string that is not valid UTF-8 comes back as 0x-prefixed hex, an integer beyond ±2^53 as a string with every digit, " +
    "a missing value as null, HGETALL as an object.",
  'Find keys with SCAN (["SCAN", "0", "MATCH", "user:*", "COUNT", "200"]; repeat with the returned cursor until it is "0"), never KEYS. ' +
    "COUNT is a hint, not a limit: a reply can hold more or fewer entries.",
  'Read a large key in parts: ["HSCAN", key, "0"], ["LRANGE", key, "0", "99"], ["ZRANGE", key, "0", "99", "WITHSCORES"], ["XRANGE", key, "-", "+", "COUNT", "100"].',
  'Before reading a key: ["TYPE", key], ["TTL", key] (-1 no expiry, -2 no such key), ["MEMORY", "USAGE", key].',
  'Server: ["INFO", "memory"], ["SLOWLOG", "GET", "10"] (server-wide: it shows the arguments of slow commands from every database).',
].join("\n");

const redisEngine: CommandEngine = {
  inputSchema: redisCommandInputSchema,
  usage: REDIS_USAGE,
  hasWriteMode: false,
  maxRowsNote: (maxRows) =>
    ` (${[...REDIS_ROW_CAPPED_COMMANDS].join(", ")} limited to ${maxRows} elements or fields; capped results carry "truncated": true)`,
  assertRunnable: ({ command }: RedisArgs) => assertRedisArguments(command),
  classify: ({ command }: RedisArgs) => classifyRedisCommand(command),
  denyMessage: redisDenyMessage,
  describe: (args: Partial<RedisArgs>) => describeRedisCommand(Array.isArray(args?.command) ? args.command : []),
  traceError: redisTraceError,
  run: async (connector, { command }: RedisArgs, { maxRows }) => {
    // One command, so one reply: the connector returns it as a single row.
    const { rows, truncated } = await connector.executeCommand(command, { maxRows });
    return { result: rows[0], ...(truncated ? { truncated: true } : {}) };
  },
};

/** One entry per command engine; a new CommandConnectorType fails typecheck until it has one. */
export const COMMAND_ENGINES: Record<CommandConnectorType, CommandEngine> = {
  mongodb: mongodbEngine,
  redis: redisEngine,
};

/**
 * The engine whose wording and schema describe execute_command on a source.
 * The loader rejects the tool on a SQL source and the handler refuses to run
 * there; describing one anyway (a registry built by hand, as in
 * builtin-tool-table.integration.test.ts) uses the first engine's.
 */
export function commandEngineFor(sourceType: string | undefined): CommandEngine {
  return COMMAND_ENGINES[isCommandConnectorType(sourceType) ? sourceType : "mongodb"];
}
