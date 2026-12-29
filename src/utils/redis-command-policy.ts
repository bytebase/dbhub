/**
 * What a Redis command is, for the access policy.
 *
 * execute_command takes the argument list redis-cli would send. The command
 * name is its first element, which is what the server dispatches on, so the
 * class read here is the class of what the server will run.
 *
 * A Redis source has no write mode. Only the commands listed here run, and
 * every other command is `unknown`, which the policy denies. Nothing in the
 * engine backs this up: Redis has no session-level read-only switch, and the
 * server's own `readonly` flag covers KEYS, blocking reads and module
 * commands with side effects. The list is therefore written by hand, and
 * redis.integration.test.ts checks it against a live server's command table.
 *
 * Nothing on the list subscribes, blocks, or changes the connection's state,
 * which is what lets one connection serve every call.
 *
 * This module must not import the `@redis/client` package.
 */

import { CommandInputError } from "../connectors/interface.js";
import type { StatementClass } from "./statement-class.js";

/** Commands whose subcommand is part of the name: SLOWLOG GET reads, SLOWLOG RESET does not. */
const CONTAINER_COMMANDS: ReadonlySet<string> = new Set(["XINFO", "OBJECT", "MEMORY", "SLOWLOG"]);

/**
 * Every command a Redis source runs. redis-command-policy.test.ts has a row
 * per entry, typed so that one added here without a row fails typecheck.
 */
export const REDIS_READ_COMMANDS = [
  // Keyspace
  "SCAN", "TYPE", "TTL", "PTTL", "EXISTS", "DBSIZE",
  // Strings
  "GET", "MGET", "STRLEN", "GETRANGE",
  // Hashes
  "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS", "HSCAN",
  // Lists
  "LRANGE", "LLEN", "LINDEX",
  // Sets
  "SMEMBERS", "SCARD", "SISMEMBER", "SSCAN",
  // Sorted sets
  "ZRANGE", "ZCARD", "ZSCORE", "ZRANK", "ZCOUNT", "ZSCAN",
  // Streams
  "XRANGE", "XREVRANGE", "XLEN", "XPENDING", "XINFO STREAM", "XINFO GROUPS", "XINFO CONSUMERS",
  // JSON documents
  "JSON.GET", "JSON.MGET", "JSON.TYPE", "JSON.OBJKEYS", "JSON.OBJLEN", "JSON.ARRLEN", "JSON.STRLEN",
  // One key's cost
  "MEMORY USAGE", "OBJECT ENCODING", "OBJECT IDLETIME", "OBJECT FREQ",
  // Server
  "INFO", "SLOWLOG GET", "SLOWLOG LEN",
] as const;

export type RedisReadCommand = (typeof REDIS_READ_COMMANDS)[number];

const READ_COMMANDS: ReadonlySet<string> = new Set(REDIS_READ_COMMANDS);

/**
 * The commands max_rows applies to: their reply is one list of elements, or
 * one map. The scan commands are left out on purpose. Their reply is a cursor
 * and a batch, and a caller that advances the cursor after a trimmed batch
 * would skip entries without knowing it.
 */
export const REDIS_ROW_CAPPED_COMMANDS: ReadonlySet<string> = new Set<RedisReadCommand>([
  "HGETALL",
  "HKEYS",
  "HVALS",
  "LRANGE",
  "SMEMBERS",
  "ZRANGE",
  "XRANGE",
  "XREVRANGE",
  "SLOWLOG GET",
]);

/** An argument list as the tool's schema delivers it. */
export type RedisArguments = ReadonlyArray<string | number>;

/**
 * Refuse an argument list that cannot be sent as written. A number other than
 * a safe integer has already been rounded by JSON parsing (9007199254740993
 * arrives as ...992, 1.10 as 1.1), and its text would name another key.
 */
function assertRedisArguments(args: readonly unknown[]): asserts args is RedisArguments {
  if (args.length === 0) {
    throw new CommandInputError('The command is empty. Pass the command name and its arguments, e.g. ["GET", "user:1"].');
  }
  if (typeof args[0] !== "string" || args[0] === "") {
    throw new CommandInputError('The first element must be the command name as a string, e.g. ["GET", "user:1"].');
  }
  args.forEach((arg, index) => {
    if (typeof arg === "string" || (typeof arg === "number" && Number.isSafeInteger(arg))) {
      return;
    }
    throw new CommandInputError(
      `Argument ${index + 1} is not a string or an integer within ±2^53. ` +
        `Pass it as a string (e.g. "1.5", "9007199254740993") so it reaches Redis exactly as written.`
    );
  });
}

/**
 * The command's name as the read list spells it: upper case, with the
 * subcommand for the four commands that hold subcommands. A bare `SLOWLOG`
 * is its own name, which is not on the list.
 */
export function redisCommandName(args: RedisArguments): string {
  const name = String(args[0] ?? "").toUpperCase();
  if (CONTAINER_COMMANDS.has(name) && typeof args[1] === "string") {
    return `${name} ${args[1].toUpperCase()}`;
  }
  return name;
}

export function classifyRedisCommand(args: readonly unknown[]): StatementClass {
  assertRedisArguments(args);
  return READ_COMMANDS.has(redisCommandName(args)) ? "read" : "unknown";
}

/**
 * The command as the request trace records it: its name and, for a command
 * on the read list, its first argument (a key, a cursor, a section). A
 * refused command is recorded by name only: an attempted AUTH carries a
 * password and a SET a value.
 */
export function describeRedisCommand(args: readonly unknown[]): string {
  if (typeof args[0] !== "string") {
    return "(invalid command)";
  }
  const safeArgs = args.filter((arg): arg is string | number => typeof arg === "string" || typeof arg === "number");
  const name = redisCommandName(safeArgs);
  if (!READ_COMMANDS.has(name) || safeArgs.length !== args.length) {
    // An unknown name is the caller's text; keep it to a word
    return name.split(/\s/)[0].slice(0, 64);
  }
  const first = args[name.includes(" ") ? 2 : 1];
  return first === undefined ? name : `${name} ${first}`;
}

/**
 * A failure as the request trace records it: the reply's error prefix
 * (WRONGTYPE, NOPERM, ERR), because the server's message can quote the
 * arguments. The caller's response still carries the full message.
 */
export function redisTraceError(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "Command failed";
  }
  const { name, message } = error as { name?: unknown; message?: unknown };
  const prefix = typeof message === "string" ? /^[A-Z]{3,}(?=\s|$)/.exec(message)?.[0] : undefined;
  return prefix ?? (typeof name === "string" && name ? name : "Error");
}

/** What a caller is told when a command is not on the read list. */
export function redisDenyMessage(): string {
  return (
    "A Redis source is read-only and has no write mode. Only these commands are allowed: " +
    `${REDIS_READ_COMMANDS.join(", ")}.`
  );
}
