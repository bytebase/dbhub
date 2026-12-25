import { describe, expect, it } from "vitest";
import {
  assertRedisArguments,
  classifyRedisCommand,
  describeRedisCommand,
  REDIS_READ_COMMANDS,
  REDIS_ROW_CAPPED_COMMANDS,
  redisCommandName,
  redisDenyMessage,
  redisTraceError,
  type RedisArguments,
  type RedisReadCommand,
} from "../redis-command-policy.js";
import { CommandInputError } from "../mongodb-command-policy.js";
import { policyFromReadonly } from "../sql-access-policy.js";

/**
 * One example per command on the read list. Typed by RedisReadCommand, so a
 * command added to REDIS_READ_COMMANDS without a row here fails
 * `pnpm run typecheck`.
 */
const READS: Record<RedisReadCommand, RedisArguments> = {
  SCAN: ["SCAN", "0", "MATCH", "session:*", "COUNT", 200],
  TYPE: ["TYPE", "user:1"],
  TTL: ["TTL", "user:1"],
  PTTL: ["PTTL", "user:1"],
  EXISTS: ["EXISTS", "user:1"],
  DBSIZE: ["DBSIZE"],
  GET: ["GET", "greeting"],
  MGET: ["MGET", "a", "b"],
  STRLEN: ["STRLEN", "greeting"],
  GETRANGE: ["GETRANGE", "greeting", 0, 4],
  HGET: ["HGET", "user:1", "name"],
  HMGET: ["HMGET", "user:1", "name", "age"],
  HGETALL: ["HGETALL", "user:1"],
  HKEYS: ["HKEYS", "user:1"],
  HVALS: ["HVALS", "user:1"],
  HLEN: ["HLEN", "user:1"],
  HEXISTS: ["HEXISTS", "user:1", "name"],
  HSCAN: ["HSCAN", "user:1", "0"],
  LRANGE: ["LRANGE", "queue", 0, -1],
  LLEN: ["LLEN", "queue"],
  LINDEX: ["LINDEX", "queue", 0],
  SMEMBERS: ["SMEMBERS", "tags"],
  SCARD: ["SCARD", "tags"],
  SISMEMBER: ["SISMEMBER", "tags", "a"],
  SSCAN: ["SSCAN", "tags", "0"],
  ZRANGE: ["ZRANGE", "board", 0, -1, "WITHSCORES"],
  ZCARD: ["ZCARD", "board"],
  ZSCORE: ["ZSCORE", "board", "ada"],
  ZRANK: ["ZRANK", "board", "ada"],
  ZCOUNT: ["ZCOUNT", "board", "-inf", "+inf"],
  ZSCAN: ["ZSCAN", "board", "0"],
  XRANGE: ["XRANGE", "events", "-", "+", "COUNT", 10],
  XREVRANGE: ["XREVRANGE", "events", "+", "-", "COUNT", 10],
  XLEN: ["XLEN", "events"],
  XPENDING: ["XPENDING", "events", "workers"],
  "XINFO STREAM": ["XINFO", "STREAM", "events"],
  "XINFO GROUPS": ["XINFO", "GROUPS", "events"],
  "XINFO CONSUMERS": ["XINFO", "CONSUMERS", "events", "workers"],
  "JSON.GET": ["JSON.GET", "doc:1", "$"],
  "JSON.MGET": ["JSON.MGET", "doc:1", "doc:2", "$"],
  "JSON.TYPE": ["JSON.TYPE", "doc:1", "$"],
  "JSON.OBJKEYS": ["JSON.OBJKEYS", "doc:1", "$"],
  "JSON.OBJLEN": ["JSON.OBJLEN", "doc:1", "$"],
  "JSON.ARRLEN": ["JSON.ARRLEN", "doc:1", "$.items"],
  "JSON.STRLEN": ["JSON.STRLEN", "doc:1", "$.name"],
  "MEMORY USAGE": ["MEMORY", "USAGE", "user:1"],
  "OBJECT ENCODING": ["OBJECT", "ENCODING", "user:1"],
  "OBJECT IDLETIME": ["OBJECT", "IDLETIME", "user:1"],
  "OBJECT FREQ": ["OBJECT", "FREQ", "user:1"],
  INFO: ["INFO", "memory"],
  "SLOWLOG GET": ["SLOWLOG", "GET", 10],
  "SLOWLOG LEN": ["SLOWLOG", "LEN"],
};

/** Ways around the list. Every one must be `unknown`, which the policy denies. */
const WAYS_AROUND: Array<[string, RedisArguments]> = [
  ["a write", ["SET", "k", "v"]],
  ["a delete", ["DEL", "k"]],
  ["an expiry of zero, which deletes (mcp-redis#195)", ["EXPIRE", "k", 0]],
  ["a subcommand off the list: SLOWLOG RESET", ["SLOWLOG", "RESET"]],
  ["a subcommand off the list: MEMORY PURGE", ["MEMORY", "PURGE"]],
  ["a subcommand off the list: OBJECT HELP", ["OBJECT", "HELP"]],
  ["a subcommand off the list: XINFO HELP", ["XINFO", "HELP"]],
  ["a bare container command", ["SLOWLOG"]],
  ["a container command with a number for a subcommand", ["SLOWLOG", 10]],
  ["a read name carried as a subcommand", ["CONFIG", "GET", "requirepass"]],
  ["a read name with a suffix", ["GETDEL", "k"]],
  ["a read name with surrounding space", [" GET", "k"]],
  ["an unknown command", ["FROBNICATE"]],
  ["the server's read-only variant of a script", ["EVAL_RO", "return redis.call('GET', KEYS[1])", 1, "k"]],
  ["KEYS, which stalls every client", ["KEYS", "*"]],
  ["a JSON write", ["JSON.SET", "doc:1", "$", "{}"]],
  ["FLUSHALL", ["FLUSHALL"]],
  // Connection state: one connection serves every call
  ["SELECT", ["SELECT", 1]],
  ["AUTH", ["AUTH", "default", "hunter2"]],
  ["HELLO", ["HELLO", 2]],
  ["RESET", ["RESET"]],
  ["QUIT", ["QUIT"]],
  ["MULTI", ["MULTI"]],
  ["EXEC", ["EXEC"]],
  ["DISCARD", ["DISCARD"]],
  ["WATCH", ["WATCH", "k"]],
  ["CLIENT REPLY", ["CLIENT", "REPLY", "OFF"]],
  // Commands that turn the connection into a stream
  ["SUBSCRIBE", ["SUBSCRIBE", "ch"]],
  ["PSUBSCRIBE", ["PSUBSCRIBE", "ch*"]],
  ["SSUBSCRIBE", ["SSUBSCRIBE", "ch"]],
  ["UNSUBSCRIBE", ["UNSUBSCRIBE", "ch"]],
  ["PUNSUBSCRIBE", ["PUNSUBSCRIBE", "ch*"]],
  ["SUNSUBSCRIBE", ["SUNSUBSCRIBE", "ch"]],
  ["MONITOR", ["MONITOR"]],
  ["SYNC", ["SYNC"]],
  ["PSYNC", ["PSYNC", "?", -1]],
  // Blocking commands
  ["BLPOP", ["BLPOP", "q", 0]],
  ["BRPOP", ["BRPOP", "q", 0]],
  ["BLMOVE", ["BLMOVE", "a", "b", "LEFT", "RIGHT", 0]],
  ["BRPOPLPUSH", ["BRPOPLPUSH", "a", "b", 0]],
  ["BLMPOP", ["BLMPOP", 0, 1, "q", "LEFT"]],
  ["BLMOVEM", ["BLMOVEM", "a", "b"]],
  ["BZPOPMIN", ["BZPOPMIN", "z", 0]],
  ["BZPOPMAX", ["BZPOPMAX", "z", 0]],
  ["BZMPOP", ["BZMPOP", 0, 1, "z", "MIN"]],
  ["BZMOVE", ["BZMOVE", "a", "b"]],
  ["XREAD, which can block", ["XREAD", "BLOCK", 0, "STREAMS", "events", "$"]],
  ["XREADGROUP", ["XREADGROUP", "GROUP", "g", "c", "STREAMS", "events", ">"]],
  ["WAIT", ["WAIT", 1, 0]],
];

describe("Redis command policy", () => {
  it("lists 52 commands, none twice", () => {
    expect(REDIS_READ_COMMANDS).toHaveLength(52);
    expect(new Set(REDIS_READ_COMMANDS).size).toBe(52);
  });

  describe.each(Object.entries(READS))("%s", (name, args) => {
    it("is a read, by its listed name", () => {
      expect(redisCommandName(args)).toBe(name);
      expect(classifyRedisCommand(args)).toBe("read");
      expect(() => assertRedisArguments(args)).not.toThrow();
    });

    it("is a read in any letter case", () => {
      const lower = args.map((arg, index) => (index < 2 && typeof arg === "string" ? arg.toLowerCase() : arg));
      expect(classifyRedisCommand(lower)).toBe("read");
    });
  });

  // A Redis source's policy is compiled as for readonly = true, whatever the setting
  const readOnly = policyFromReadonly(true);

  describe.each(WAYS_AROUND)("%s", (_label, args) => {
    it("is unknown, which the policy denies", () => {
      expect(classifyRedisCommand(args)).toBe("unknown");
      expect(readOnly[classifyRedisCommand(args)]).toBe("deny");
      expect(readOnly[classifyRedisCommand(args.map((arg) => (typeof arg === "string" ? arg.toLowerCase() : arg)))]).toBe(
        "deny"
      );
    });
  });

  it("caps only commands that are on the read list, and no scan command", () => {
    for (const name of REDIS_ROW_CAPPED_COMMANDS) {
      expect(REDIS_READ_COMMANDS).toContain(name);
      expect(name).not.toMatch(/SCAN/);
    }
    expect(REDIS_ROW_CAPPED_COMMANDS.size).toBe(9);
  });

  describe("arguments", () => {
    it.each([
      ["an empty list", []],
      ["a number for the command name", [1, "k"]],
      ["an empty command name", ["", "k"]],
      ["an integer beyond 2^53, already rounded by JSON parsing", ["GET", 9007199254740992]],
      ["a fraction", ["ZCOUNT", "z", 1.5, 2]],
      ["NaN", ["GET", Number.NaN]],
      ["a boolean", ["GET", true]],
      ["null", ["GET", null]],
      ["an object", ["GET", { key: "k" }]],
      ["a nested list", ["MGET", ["a", "b"]]],
    ])("refuses %s", (_label, args) => {
      expect(() => assertRedisArguments(args)).toThrow(CommandInputError);
    });

    it("says to pass a number it cannot send exactly as a string", () => {
      expect(() => assertRedisArguments(["ZCOUNT", "z", 1.5, 2])).toThrow(/Argument 3 .* Pass it as a string/);
    });

    it("accepts the same values as strings, and integers within 2^53", () => {
      expect(() => assertRedisArguments(["GET", "9007199254740993"])).not.toThrow();
      expect(() => assertRedisArguments(["ZCOUNT", "z", "1.5", "2"])).not.toThrow();
      expect(() => assertRedisArguments(["LRANGE", "q", 0, -1])).not.toThrow();
      expect(() => assertRedisArguments(["GET", Number.MAX_SAFE_INTEGER])).not.toThrow();
    });
  });

  describe("request trace", () => {
    it("records a read by its name and first argument", () => {
      expect(describeRedisCommand(["hgetall", "user:1"])).toBe("HGETALL user:1");
      expect(describeRedisCommand(["SCAN", "0", "MATCH", "secret:*"])).toBe("SCAN 0");
      expect(describeRedisCommand(["XINFO", "STREAM", "events"])).toBe("XINFO STREAM events");
      expect(describeRedisCommand(["MGET", "a", "b"])).toBe("MGET a");
      expect(describeRedisCommand(["DBSIZE"])).toBe("DBSIZE");
    });

    it("records a refused command by name only", () => {
      expect(describeRedisCommand(["AUTH", "default", "hunter2"])).toBe("AUTH");
      expect(describeRedisCommand(["SET", "card", "4111"])).toBe("SET");
      expect(describeRedisCommand(["CONFIG", "SET", "requirepass", "hunter2"])).toBe("CONFIG");
      expect(describeRedisCommand(["SLOWLOG", "RESET"])).toBe("SLOWLOG");
      expect(describeRedisCommand(["hunter2 is my password"])).toBe("HUNTER2");
    });

    it("records input it cannot read without quoting it", () => {
      expect(describeRedisCommand([])).toBe("(invalid command)");
      expect(describeRedisCommand([{ secret: "hunter2" }])).toBe("(invalid command)");
      expect(describeRedisCommand(["GET", { secret: "hunter2" }])).toBe("GET");
    });

    it("records a failure as its error prefix, not its message", () => {
      expect(redisTraceError(new Error("WRONGTYPE Operation against a key holding the wrong kind of value"))).toBe(
        "WRONGTYPE"
      );
      expect(redisTraceError(new Error("NOPERM User inspector has no permissions to run the 'get' command"))).toBe(
        "NOPERM"
      );
      expect(redisTraceError(Object.assign(new Error("Socket closed unexpectedly"), { name: "SocketClosedUnexpectedlyError" }))).toBe(
        "SocketClosedUnexpectedlyError"
      );
      expect(redisTraceError("boom")).toBe("Command failed");
    });
  });

  it("tells a refused caller the list and that there is no write mode", () => {
    expect(redisDenyMessage()).toContain("no write mode");
    expect(redisDenyMessage()).toContain("SLOWLOG GET");
  });
});
