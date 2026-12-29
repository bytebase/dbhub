import { z } from "zod";
import { isCommandConnectorType, type CommandConnectorType, type CommandResult } from "../connectors/interface.js";
import {
  classifyCommand,
  describeCommand,
  mongodbDenyMessage,
  traceSafeErrorMessage,
} from "../utils/mongodb-command-policy.js";
import {
  classifyRedisCommand,
  describeRedisCommand,
  REDIS_READ_COMMANDS,
  REDIS_ROW_CAPPED_COMMANDS,
  redisDenyMessage,
  redisTraceError,
} from "../utils/redis-command-policy.js";
import { policyFromReadonly, type StatementClass } from "../utils/sql-access-policy.js";

export const mongodbCommandInputSchema = z.object({
  command: z
    .record(z.string(), z.unknown())
    .describe(
      'One MongoDB database command, as the document runCommand takes. Its first key names the command, e.g. {"find": "orders", "filter": {"status": "open"}, "limit": 20}'
    ),
  database: z
    .string()
    .optional()
    .describe('Database to run the command against. Defaults to the one in the connection string; "admin" for server-wide commands'),
});

const redisCommandInputSchema = z.object({
  command: z
    .array(z.union([z.string(), z.number()]))
    .min(1)
    .describe(
      'One Redis command as its argument list: the command name, then each argument as a string, e.g. ["HGETALL", "user:1"] or ["SCAN", "0", "MATCH", "session:*", "COUNT", "200"]'
    ),
});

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

export type Command = Record<string, unknown> | readonly unknown[];

interface CommandEngine {
  inputSchema: z.ZodObject;
  usage: string;
  hasWriteMode: boolean;
  maxRowsNote(maxRows: number): string;
  /** Throws CommandInputError for inputs refused in every mode. */
  classify(command: Command): StatementClass;
  denyMessage(command: Command): string;
  describe(command: Command, database?: string): string;
  traceError(error: unknown): string;
  payload(result: CommandResult): Record<string, unknown>;
}

export const COMMAND_ENGINES: Record<CommandConnectorType, CommandEngine> = {
  mongodb: {
    inputSchema: mongodbCommandInputSchema,
    usage: MONGODB_USAGE,
    hasWriteMode: true,
    maxRowsNote: (maxRows) => ` (limited to ${maxRows} documents; capped results carry "truncated": true)`,
    classify: classifyCommand,
    denyMessage: mongodbDenyMessage,
    describe: describeCommand,
    traceError: traceSafeErrorMessage,
    payload: ({ rows, rowCount }) => ({ rows, count: rowCount }),
  },
  redis: {
    inputSchema: redisCommandInputSchema,
    usage: REDIS_USAGE,
    hasWriteMode: false,
    maxRowsNote: (maxRows) =>
      ` (${[...REDIS_ROW_CAPPED_COMMANDS].join(", ")} limited to ${maxRows} elements or fields; capped results carry "truncated": true)`,
    classify: classifyRedisCommand,
    denyMessage: redisDenyMessage,
    describe: (command) => describeRedisCommand(Array.isArray(command) ? command : []),
    traceError: redisTraceError,
    // Redis returns one reply as a single row, even when the reply is a list.
    payload: ({ rows }) => ({ result: rows[0] }),
  },
};

export function commandEngineFor(db: string): CommandEngine {
  if (!isCommandConnectorType(db)) throw new Error(`No command engine for ${db}`);
  return COMMAND_ENGINES[db];
}

/** The handler and the advertised read-only hint must agree, including on Redis. */
export function commandPolicy(engine: CommandEngine, readonly?: boolean) {
  return policyFromReadonly(!engine.hasWriteMode || readonly);
}
