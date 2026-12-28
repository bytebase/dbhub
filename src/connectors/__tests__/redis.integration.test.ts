import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { createClient } from "@redis/client";
import { ConnectorManager } from "../manager.js";
import { RedisConnector } from "../redis/index.js";
import type { SourceConfig, ToolConfig } from "../../types/config.js";
import { prepareConfig } from "../../config/prepare.js";
import { liveToolHandler } from "../../__fixtures__/helpers.js";
import { getExecuteCommandMetadata, getToolsForSource } from "../../utils/tool-metadata.js";
import { requestStore } from "../../requests/index.js";
import { REDIS_READ_COMMANDS } from "../../utils/redis-command-policy.js";
import { classifyConnectionError } from "../../utils/error-classifier.js";
import { describeConnectStall } from "./shared/connect-stall.js";

const REDIS_IMAGE = "redis:8";

/**
 * Seeded through the client, as the MongoDB suite is through its driver. It
 * goes through the tool handlers wherever a behavior belongs to the tool
 * (the read list, max_rows, the request trace) and through the connector for
 * connecting.
 */
describe("Redis connector", () => {
  let container: StartedTestContainer;
  let seed: ReturnType<typeof createClient>;
  let manager: ConnectorManager;
  let host: string;
  let port: number;

  const dsnFor = (database: number, credentials = ""): string =>
    `redis://${credentials ? `${credentials}@` : ""}${host}:${port}/${database}`;

  // Database 0 holds the fixtures, 1 is empty, 2 holds more keys than a sample reads.
  const sources = (): SourceConfig[] => [
    { id: "cache", type: "redis", dsn: dsnFor(0) },
    { id: "ro", type: "redis", dsn: dsnFor(0) },
    { id: "rw", type: "redis", dsn: dsnFor(0) },
    { id: "capped", type: "redis", dsn: dsnFor(0) },
    { id: "acl", type: "redis", dsn: dsnFor(0, "inspector:s3cret") },
    { id: "noscan", type: "redis", dsn: dsnFor(0, "noscan:s3cret") },
    { id: "nohscan", type: "redis", dsn: dsnFor(0, "nohscan:s3cret") },
    { id: "empty", type: "redis", dsn: dsnFor(1) },
    { id: "churn", type: "redis", dsn: dsnFor(3) },
    { id: "churn2", type: "redis", dsn: dsnFor(4) },
    { id: "big", type: "redis", dsn: dsnFor(2) },
  ];
  const tools: ToolConfig[] = [
    { name: "execute_command", source: "cache" },
    { name: "search_objects", source: "cache" },
    { name: "execute_command", source: "ro", readonly: true },
    { name: "execute_command", source: "rw", readonly: false },
    { name: "execute_command", source: "capped", max_rows: 2 },
    { name: "execute_command", source: "acl" },
    { name: "search_objects", source: "acl" },
    { name: "execute_command", source: "noscan" },
    { name: "search_objects", source: "noscan" },
    { name: "search_objects", source: "nohscan" },
    { name: "search_objects", source: "empty" },
    { name: "search_objects", source: "churn" },
    { name: "search_objects", source: "churn2" },
    { name: "search_objects", source: "big" },
  ];

  const parse = (response: any) => JSON.parse(response.content[0].text);
  const run = async (sourceId: string, command: unknown[]) =>
    parse(await liveToolHandler(manager, sourceId, "execute_command")({ command }, null));
  const search = async (sourceId: string, args: Record<string, unknown>) =>
    parse(
      await liveToolHandler(manager, sourceId, "search_objects")(
        { pattern: "%", detail_level: "names", limit: 100, ...args },
        null
      )
    );
  const send = (...args: Array<string | Buffer>) => seed.sendCommand(args);

  const BIG = "9007199254740993";

  beforeAll(async () => {
    container = await new GenericContainer(REDIS_IMAGE)
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start();
    host = container.getHost();
    port = container.getMappedPort(6379);
    seed = createClient({ url: dsnFor(0) });
    seed.on("error", () => undefined);
    await seed.connect();

    // The rule the docs give operators, with the two additions it names
    await send("ACL", "SETUSER", "inspector", "on", ">s3cret", "~*", "+@read", "-@dangerous", "+info", "+hello",
      "+select", "+slowlog|get", "+slowlog|len");
    await send("ACL", "SETUSER", "noselect", "on", ">s3cret", "~*", "+@read", "-@dangerous", "+info", "+hello");
    await send("ACL", "SETUSER", "noscan", "on", ">s3cret", "~*", "+@read", "-@dangerous", "-scan");
    await send("ACL", "SETUSER", "nohscan", "on", ">s3cret", "~*", "+@read", "-@dangerous", "-hscan");
    await send("ACL", "SETUSER", "nopass", "on", "nopass", "~*", "+@read", "-@dangerous");

    for (let i = 1; i <= 30; i++) {
      await send("HSET", `user:${i}`, "name", `user${i}`, "age", String(20 + i));
    }
    await send("HSET", "user:1", "email", "ada@example.com");
    await send("HSET", "user:settings", "theme", "dark");
    await send("HSET", "user:1:events", "last", "login");
    await send("SET", "greeting", "hello");
    await send("SET", "counter", BIG);
    await send("SET", "binary", Buffer.from([0xff, 0x00, 0x48]));
    await send("RPUSH", "queue", "a", "b", "c", "d");
    await send("SADD", "tags", "x", "y", "z");
    await send("ZADD", "board", "1.5", "ada", "2", "bo");
    await send("XADD", "events", "1-1", "kind", "signup");
    await send("XADD", "events", "2-1", "kind", "login");
    await send("XGROUP", "CREATE", "events", "workers", "0");
    await send("JSON.SET", "doc:1", "$", `{"name":"ada","big":${BIG},"items":[1,2]}`);
    await send("HSET", "bytes", Buffer.from([0xfe]), "a", Buffer.from([0xff]), "b", "0xff", "c");
    // A key that is one byte, and the key that byte is shown as
    await send("HSET", Buffer.from([0xff]), "only", "field");
    await send("SET", "0xff", "text");

    await send("SELECT", "2");
    for (let start = 0; start < 30_000; start += 5000) {
      await Promise.all(
        Array.from({ length: 5000 }, (_, i) => {
          const n = start + i;
          // Five in six are sessions
          return send("SET", n % 6 === 0 ? `job:${n}` : `session:${n}`, "v");
        })
      );
    }
    await send("SELECT", "0");

    manager = new ConnectorManager();
    await manager.start({ sources: sources(), tools });
  }, 180_000);

  afterAll(async () => {
    await manager?.disconnect();
    seed?.destroy();
    await container?.stop();
  });

  beforeEach(() => {
    requestStore.clear();
  });

  describe("tool list", () => {
    it("gives a Redis source execute_command and search_objects by default", () => {
      const defaults = prepareConfig({ sources: sources(), tools: tools.filter((tool) => tool.source !== "cache") }, manager);
      expect(getToolsForSource("cache", defaults).map((tool) => tool.name)).toEqual([
        "execute_command_cache",
        "search_objects_cache",
      ]);
    });

    it.each(["cache", "ro", "rw"])("advertises execute_command on '%s' as read-only, whatever readonly says", (id) => {
      const { annotations, description } = getExecuteCommandMetadata(id, manager.config);
      expect(annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(description).toContain("[READ-ONLY MODE]");
      expect(getToolsForSource(id, manager.config).find((tool) => tool.name === `execute_command_${id}`)?.readonly).toBe(true);
    });

    it("takes the command as a list, and says which commands max_rows trims", () => {
      const [capped] = getToolsForSource("capped", manager.config);
      expect(capped.parameters).toEqual([expect.objectContaining({ name: "command", type: "array", required: true })]);
      expect(capped.description).toContain("limited to 2 elements or fields");
      expect(capped.description).toContain("never KEYS");
    });
  });

  describe("reads", () => {
    it.each<[string, unknown[], unknown]>([
      ["keyspace", ["TYPE", "user:1"], "hash"],
      ["keyspace: no expiry", ["TTL", "greeting"], -1],
      ["strings", ["GET", "greeting"], "hello"],
      ["hashes", ["HGET", "user:1", "name"], "user1"],
      ["lists", ["LRANGE", "queue", 0, 1], ["a", "b"]],
      ["sets", ["SISMEMBER", "tags", "x"], 1],
      ["sorted sets", ["ZRANGE", "board", "0", "-1", "WITHSCORES"], [["ada", 1.5], ["bo", 2]]],
      ["streams", ["XRANGE", "events", "-", "+", "COUNT", 1], [["1-1", ["kind", "signup"]]]],
      ["streams: groups", ["XLEN", "events"], 2],
      ["JSON documents", ["JSON.OBJKEYS", "doc:1", "$"], [["name", "big", "items"]]],
      ["one key's cost", ["OBJECT", "ENCODING", "greeting"], "embstr"],
      ["mixed case", ["hGetAll", "user:settings"], { theme: "dark" }],
    ])("reads %s", async (_label, command, expected) => {
      expect(await run("cache", command)).toEqual({ success: true, data: { result: expected, source_id: "cache" } });
    });

    it("reads server information", async () => {
      const info = await run("cache", ["INFO", "memory"]);
      expect(info.data.result).toContain("used_memory:");
      expect((await run("cache", ["MEMORY", "USAGE", "user:1"])).data.result).toBeGreaterThan(0);
      expect(Array.isArray((await run("cache", ["SLOWLOG", "GET", "1"])).data.result)).toBe(true);
      expect((await run("cache", ["XINFO", "GROUPS", "events"])).data.result[0]).toMatchObject({ name: "workers" });
      expect((await run("cache", ["XINFO", "STREAM", "events"])).data.result).toMatchObject({ length: 2 });
    });
  });

  describe("read-only", () => {
    it.each(["cache", "ro", "rw"])("refuses a write on '%s', whatever readonly says", async (id) => {
      const result = await run(id, ["SET", "greeting", "changed"]);
      expect(result).toMatchObject({ success: false, code: "READONLY_VIOLATION" });
      expect(result.error).toContain("no write mode");
      expect(await send("GET", "greeting")).toBe("hello");
    });

    it("refuses an unknown command and one that deletes by expiry", async () => {
      expect(await run("cache", ["FROBNICATE"])).toMatchObject({ code: "READONLY_VIOLATION" });
      expect(await run("cache", ["EXPIRE", "greeting", 0])).toMatchObject({ code: "READONLY_VIOLATION" });
      expect(await send("EXISTS", "greeting")).toBe(1);
    });

    it("refuses UNSUBSCRIBE, and the connection still answers the next command", async () => {
      expect(await run("cache", ["UNSUBSCRIBE", "test"])).toMatchObject({ code: "READONLY_VIOLATION" });
      expect((await run("cache", ["GET", "greeting"])).data.result).toBe("hello");
    });

    // The read list is written by hand; the server's own table is the check on it.
    it("lists only commands this server knows and flags as neither writing, blocking nor pub/sub", async () => {
      // Flagged neither readonly nor write (INFO) or admin (the slow log); see the design
      const withoutReadonlyFlag = new Set(["INFO", "SLOWLOG GET", "SLOWLOG LEN"]);
      const problems: string[] = [];

      for (const name of REDIS_READ_COMMANDS) {
        const [top, sub] = name.toLowerCase().split(" ");
        const [entry] = (await send("COMMAND", "INFO", top)) as unknown as any[];
        if (!entry) {
          problems.push(`${name}: unknown to the server`);
          continue;
        }
        let flags: string[] = entry[2];
        if (sub) {
          const subEntry = (entry[9] as any[]).find((candidate) => String(candidate[0]).toLowerCase() === `${top}|${sub}`);
          if (!subEntry) {
            problems.push(`${name}: unknown subcommand`);
            continue;
          }
          flags = subEntry[2];
        }
        const set = new Set(flags.map((flag) => String(flag).toLowerCase()));
        for (const forbidden of ["write", "blocking", "pubsub"]) {
          if (set.has(forbidden)) {
            problems.push(`${name}: flagged ${forbidden}`);
          }
        }
        if (!set.has("readonly") && !withoutReadonlyFlag.has(name)) {
          problems.push(`${name}: not flagged readonly`);
        }
      }

      expect(problems).toEqual([]);
    });
  });

  describe("max_rows", () => {
    it("trims a list and a map, and says so", async () => {
      expect((await run("capped", ["LRANGE", "queue", "0", "-1"])).data).toEqual({
        result: ["a", "b"],
        truncated: true,
        source_id: "capped",
      });
      const hash = (await run("capped", ["HGETALL", "user:1"])).data;
      expect(Object.keys(hash.result)).toHaveLength(2);
      expect(hash.truncated).toBe(true);
    });

    it("leaves a reply that fits unflagged", async () => {
      expect((await run("capped", ["LRANGE", "queue", "0", "1"])).data).toEqual({ result: ["a", "b"], source_id: "capped" });
    });

    it("leaves a scan reply whole, cursor and batch both", async () => {
      const { data } = await run("capped", ["HSCAN", "user:1", "0", "COUNT", "1"]);
      // COUNT is a hint: a small hash comes back in one batch
      expect(data.result).toEqual(["0", ["name", "user1", "age", "21", "email", "ada@example.com"]]);
      expect(data.truncated).toBeUndefined();
    });
  });

  describe("values", () => {
    it("returns an integer beyond 2^53 with every digit, as a reply and inside a JSON document", async () => {
      // No read command replies with so large an integer, so ask the connector
      // for one directly: INCRBY 0 returns the stored number as an integer reply.
      const connector = manager.getConnector("cache") as RedisConnector;
      expect((await connector.executeCommand(["INCRBY", "counter", "0"], {})).rows).toEqual([BIG]);
      expect((await run("cache", ["STRLEN", "greeting"])).data.result).toBe(5);
      // The stored text of a number is a string reply, and stays text
      expect((await run("cache", ["GET", "counter"])).data.result).toBe(BIG);
      expect((await run("cache", ["JSON.GET", "doc:1", "$.big"])).data.result).toBe(`[${BIG}]`);
    });

    it("returns a value that is not UTF-8 as hex", async () => {
      expect((await run("cache", ["GET", "binary"])).data.result).toBe("0xff0048");
    });

    it("returns a missing key as null, in place", async () => {
      expect((await run("cache", ["MGET", "greeting", "missing", "counter"])).data.result).toEqual(["hello", null, BIG]);
      expect((await run("cache", ["GET", "missing"])).data.result).toBeNull();
    });

    it("returns a hash as an object, and as a list when a field name is not UTF-8", async () => {
      expect((await run("cache", ["HGETALL", "user:2"])).data.result).toEqual({ name: "user2", age: "22" });
      const { result } = (await run("cache", ["HGETALL", "bytes"])).data;
      expect(result).toHaveLength(6);
      // The byte ff and the text "0xff" are two fields
      expect(result.filter((item: string) => item === "0xff")).toHaveLength(2);
      expect(result).toEqual(expect.arrayContaining(["0xfe", "a", "b", "c"]));
    });
  });

  describe("arguments", () => {
    it("refuses a number JSON has already rounded, and one that is not an integer", async () => {
      // 9007199254740993 in a JSON request arrives as ...992
      const rounded = await run("cache", ["GET", 9007199254740992]);
      expect(rounded).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(rounded.error).toContain("Pass it as a string");
      expect(await run("cache", ["ZCOUNT", "board", 1.5, 2])).toMatchObject({ code: "INVALID_INPUT" });
    });

    it("accepts the same values as strings", async () => {
      expect((await run("cache", ["GET", BIG])).data.result).toBeNull();
      expect((await run("cache", ["ZCOUNT", "board", "1.5", "2"])).data.result).toBe(2);
    });
  });

  describe("ACL user", () => {
    it("reads through the documented rule", async () => {
      expect((await run("acl", ["HGET", "user:1", "name"])).data.result).toBe("user1");
      expect((await run("acl", ["JSON.GET", "doc:1", "$.name"])).data.result).toBe('["ada"]');
      expect((await run("acl", ["INFO", "keyspace"])).data.result).toContain("db0:");
      expect((await run("acl", ["SLOWLOG", "LEN"])).success).toBe(true);
      expect((await search("acl", { object_type: "table" })).data.results.map((r: any) => r.name)).toContain("user:{id}");
    });

    it("is refused a write by the server itself", async () => {
      const direct = createClient({ url: dsnFor(0, "inspector:s3cret") });
      direct.on("error", () => undefined);
      await direct.connect();
      try {
        await expect(direct.sendCommand(["SET", "greeting", "changed"])).rejects.toThrow(/NOPERM/);
        await expect(direct.sendCommand(["KEYS", "*"])).rejects.toThrow(/NOPERM/);
      } finally {
        direct.destroy();
      }
    });

    it("needs +select for a database other than 0", async () => {
      const allowed = new RedisConnector();
      await allowed.connect(dsnFor(1, "inspector:s3cret"));
      await allowed.disconnect();

      const refused = new RedisConnector();
      await expect(refused.connect(dsnFor(0, "noselect:s3cret"))).resolves.toBeUndefined();
      await refused.disconnect();
      await expect(new RedisConnector().connect(dsnFor(1, "noselect:s3cret"))).rejects.toThrow(/NOPERM/);
    });
  });

  // Cut after the client's own handshake: the connector's HELLO is not answered.
  describeConnectStall({
    config: { type: "redis", stallAt: [1] },
    dsn: () => dsnFor(0),
    createConnector: () => new RedisConnector(),
  });

  describe("connecting", () => {
    const failure = async (dsn: string, timeoutSeconds = 1) => {
      const connector = new RedisConnector();
      const startedAt = Date.now();
      const error = await connector.connect(dsn, undefined, { connectionTimeoutSeconds: timeoutSeconds }).then(
        () => null,
        (caught: Error) => caught
      );
      await connector.disconnect();
      return { error, elapsedMs: Date.now() - startedAt };
    };

    it("reports a wrong password once, at once, as an authentication failure", async () => {
      const { error, elapsedMs } = await failure(dsnFor(0, "inspector:wrong"), 5);
      expect(error?.message).toMatch(/^WRONGPASS/);
      expect(elapsedMs).toBeLessThan(2000);
      expect(classifyConnectionError(error, "redis", "x")?.code).toBe("AUTH_FAILED");
    });

    it("reports a user who may not SELECT the database, without retrying", async () => {
      const { error, elapsedMs } = await failure(dsnFor(1, "noselect:s3cret"), 5);
      expect(error?.message).toMatch(/^NOPERM/);
      expect(elapsedMs).toBeLessThan(2000);
    });

    it("reports an unreachable address as unreachable", async () => {
      const closed = net.createServer();
      await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
      const closedPort = (closed.address() as AddressInfo).port;
      await new Promise((resolve) => closed.close(resolve));

      const { error } = await failure(`redis://127.0.0.1:${closedPort}/0`);
      expect(classifyConnectionError(error, "redis", "x")?.code).toBe("SOURCE_UNREACHABLE");
    });

    it("gives up on a server that accepts the connection and never answers", async () => {
      const sockets: net.Socket[] = [];
      const silent = net.createServer((socket) => sockets.push(socket));
      await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
      try {
        const { error, elapsedMs } = await failure(`redis://127.0.0.1:${(silent.address() as AddressInfo).port}/0`);
        expect(error?.message).toContain("within 1000 ms");
        expect(elapsedMs).toBeLessThan(3000);
        expect(classifyConnectionError(error, "redis", "x")?.code).toBe("SOURCE_UNREACHABLE");
      } finally {
        sockets.forEach((socket) => socket.destroy());
        await new Promise((resolve) => silent.close(resolve));
      }
    });

    it("connects again after the connection drops, also for two calls made at once", async () => {
      const connector = new RedisConnector();
      await connector.connect(dsnFor(0));
      try {
        const kill = () => send("CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes");
        const get = () => connector.executeCommand(["GET", "greeting"], {});

        await kill();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((await get()).rows).toEqual(["hello"]);

        // A command in flight when the connection drops fails by a name the
        // classifier reads as "unreachable". No read command waits, so block
        // on the connector directly.
        const waiting = connector.executeCommand(["BLPOP", "no-such-list", "0"], {}).then(
          () => null,
          (error: Error) => error
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        await kill();
        const dropped = await waiting;
        expect(dropped?.name).toBe("SocketClosedUnexpectedlyError");
        expect(classifyConnectionError(dropped, "redis", "x")?.code).toBe("SOURCE_UNREACHABLE");

        await kill();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const both = await Promise.all([get(), get()]);
        expect(both.map((result) => result.rows[0])).toEqual(["hello", "hello"]);
      } finally {
        await connector.disconnect();
        // The kill closed the manager's connections too; they reopen on their next call
      }
    });

    it("refuses a named user with no password, which would connect as the default user", async () => {
      await expect(new RedisConnector().connect(dsnFor(0, "nopass"))).rejects.toThrow(/would run as the default user/);

      // With any password, a nopass user connects as itself
      const connector = new RedisConnector();
      await connector.connect(dsnFor(0, "nopass:anything"));
      try {
        expect(String(await send("CLIENT", "LIST"))).toContain("user=nopass");
      } finally {
        await connector.disconnect();
      }
    });

    it("closes a reconnect that finishes after disconnect()", async () => {
      const clients = async () =>
        String(await send("CLIENT", "LIST")).split("\n").filter((line) => line.includes("name=late")).length;
      const connector = new RedisConnector();
      await connector.connect(dsnFor(0));
      await connector.executeCommand(["CLIENT", "SETNAME", "late"], {});
      expect(await clients()).toBe(1);

      await send("CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes");
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The read starts a reconnect; disconnect() arrives while it is in flight
      const read = connector.executeCommand(["CLIENT", "SETNAME", "late"], {}).then(
        () => "answered",
        (error: Error) => error.message
      );
      await connector.disconnect();

      expect(await read).toContain("Not connected");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await clients()).toBe(0);
    });

    it("connects to Redis 6.0, where HELLO requires its version", async () => {
      const old = await new GenericContainer("redis:6.0")
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
        .start();
      const address = `${old.getHost()}:${old.getMappedPort(6379)}`;
      const connector = new RedisConnector();
      const documented = new RedisConnector();
      const admin = createClient({ url: `redis://${address}` });
      admin.on("error", () => undefined);
      try {
        await connector.connect(`redis://${address}/0`);
        expect((await connector.executeCommand(["DBSIZE"], {})).rows).toEqual([0]);
        expect(await connector.getTables()).toEqual([]);

        // The user the docs tell operators to create, exactly as written there
        await admin.connect();
        await admin.sendCommand(["HSET", "user:1", "name", "ada"]);
        await admin.sendCommand("ACL SETUSER inspector on >s3cret ~* +@read -@dangerous +info +hello".split(" "));
        await documented.connect(`redis://inspector:s3cret@${address}/0`);
        expect(await documented.getTables()).toEqual(["user:{id}"]);
        expect((await documented.getTableSchema("user:{id}")).map((column) => column.column_name)).toEqual(["name"]);
        expect((await documented.executeCommand(["INFO", "server"], {})).rows[0]).toContain("redis_version:6.0");
      } finally {
        admin.destroy();
        await documented.disconnect();
        await connector.disconnect();
        await old.stop();
      }
    }, 120_000);

    it("refuses a server in cluster mode, naming the mode", async () => {
      const cluster = await new GenericContainer(REDIS_IMAGE)
        .withExposedPorts(6379)
        // Redis 8 will not start a cluster node with an open bus port unless told the port is trusted
        .withCommand(["redis-server", "--cluster-enabled", "yes", "--cluster-bus-port-protected-mode", "no"])
        .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
        .start();
      try {
        const { error } = await failure(`redis://${cluster.getHost()}:${cluster.getMappedPort(6379)}`, 5);
        expect(error?.message).toContain("cluster mode");
      } finally {
        await cluster.stop();
      }
    }, 120_000);

    it("rejects sslmode and a path that is not a database number", async () => {
      await expect(new RedisConnector().connect(`${dsnFor(0)}?sslmode=require`)).rejects.toThrow(/rediss:\/\//);
      await expect(new RedisConnector().connect(`redis://${host}:${port}/shop`)).rejects.toThrow(/database number/);
    });
  });

  describe("search_objects", () => {
    it("lists the logical database as the schema", async () => {
      expect((await search("cache", { object_type: "schema" })).data.results).toEqual([{ name: "0" }]);
      expect((await search("empty", { object_type: "schema" })).data.results).toEqual([{ name: "1" }]);
    });

    it("lists key namespaces as tables, with counted totals for a database smaller than the sample", async () => {
      const { data } = await search("cache", { object_type: "table", detail_level: "summary" });
      const byName = Object.fromEntries(data.results.map((result: any) => [result.name, result]));

      expect(byName["user:{id}"]).toMatchObject({ schema: "0", row_count: 30, column_count: 3 });
      expect(byName["user:{id}"].comment).toMatch(/^hash; e\.g\. user:\d+; counted from all \d+ keys$/);
      // {id} is one segment: these are not in user:{id}, though SCAN MATCH user:* returns them
      expect(byName["user:settings"]).toMatchObject({ row_count: 1 });
      expect(byName["user:{id}:events"]).toMatchObject({ row_count: 1 });
      expect(byName["doc:{id}"].comment).toContain("ReJSON-RL");
      expect(data.note).toContain("not a SCAN pattern");
    });

    it("lists sampled hash fields as columns, every one nullable", async () => {
      const { data } = await search("cache", { object_type: "column", schema: "0", table: "user:{id}", detail_level: "full" });
      expect(data.results.map((column: any) => column.name).sort()).toEqual(["age", "email", "name"]);
      for (const column of data.results) {
        expect(column).toMatchObject({ type: "string", nullable: true });
      }
      // A namespace of another type lists no fields
      expect(await manager.getConnector("cache").getTableSchema("queue", "0")).toEqual([]);
    });

    it("estimates totals for a database larger than the sample, and says so", async () => {
      const { data } = await search("big", { object_type: "table", detail_level: "summary" });
      const byName = Object.fromEntries(data.results.map((result: any) => [result.name, result]));

      expect(Object.keys(byName).sort()).toEqual(["job:{id}", "session:{id}"]);
      expect(byName["session:{id}"].comment).toMatch(/estimated from [\d,]+ of 30,000 keys$/);
      // Seeded: 25,000 sessions and 5,000 jobs. SCAN's order follows a hash of
      // the key, so a 10,000-key sample holds each in about its true share.
      expect(byName["session:{id}"].row_count).toBeGreaterThan(25_000 * 0.9);
      expect(byName["session:{id}"].row_count).toBeLessThan(25_000 * 1.1);
      expect(byName["job:{id}"].row_count).toBeGreaterThan(5000 * 0.8);
      expect(byName["job:{id}"].row_count).toBeLessThan(5000 * 1.2);
    });

    it("reads a key that is not UTF-8 by its bytes, and counts it apart from the key it is shown as", async () => {
      const connector = manager.getConnector("cache");
      // Both are listed under the name "0xff"
      expect(await connector.getTableRowCount!("0xff", "0")).toBe(2);
      // HSCAN went to the byte ff, not to the four characters
      expect((await connector.getTableSchema("0xff", "0")).map((column) => column.column_name)).toEqual(["only"]);
    });

    it.each([
      ["column", "names"],
      ["table", "summary"],
      ["table", "full"],
    ])("returns an error when the user may SCAN but not HSCAN (%s, %s)", async (object_type, detail_level) => {
      // Listing names needs no fields, and still works
      expect((await search("nohscan", { object_type: "table" })).success).toBe(true);
      const result = await search("nohscan", { object_type, detail_level });
      expect(result).toMatchObject({ success: false, code: "AUTH_FAILED" });
    });

    it("lists fields that differ only in their bytes as separate columns", async () => {
      // The fixture's fields: the bytes fe and ff, and the text "0xff"
      const { data } = await search("cache", { object_type: "table", pattern: "bytes", detail_level: "full" });
      expect(data.results[0].column_count).toBe(3);
      expect(data.results[0].columns.map((column: any) => column.name).sort()).toEqual(["0xfe", "0xff", "0xff (bytes)"]);
      const binary = data.results[0].columns.filter((column: any) => column.description);
      expect(binary.map((column: any) => column.name).sort()).toEqual(["0xfe", "0xff (bytes)"]);
    });

    it("does not offer bytes shown as hex as a key to read", async () => {
      await send("HSET", Buffer.from([0xfd]), "f", "v");
      const connector = new RedisConnector();
      await connector.connect(dsnFor(0));
      try {
        // Only the byte fd has this shape
        expect(await connector.getTableComment!("0xfd", "0")).toContain(
          "e.g. 0xfd (bytes shown as hex; not a name to read it by)"
        );
        // "0xff" is both the byte ff and a text key: the text key is the example
        expect(await connector.getTableComment!("0xff", "0")).toMatch(/e\.g\. 0xff;/);
        expect((await run("cache", ["TYPE", "0xfd"])).data.result).toBe("none");
      } finally {
        await connector.disconnect();
      }
    });

    it("recovers when a sampled hash has become another type", async () => {
      await send("SELECT", "3");
      await send("HSET", "job:1", "state", "queued");
      await send("HSET", "job:2", "state", "done", "owner", "ada");
      // The sample records both as hashes
      expect((await search("churn", { object_type: "table" })).data.results).toEqual([{ name: "job:{id}", schema: "3" }]);
      await send("DEL", "job:1");
      await send("SET", "job:1", "now a string");
      await send("SELECT", "0");

      // The stale hash is left out; the fields of the one that still is a hash are listed
      const columns = await search("churn", { object_type: "column", schema: "3", table: "job:{id}" });
      expect(columns.success).toBe(true);
      expect(columns.data.results.map((column: any) => column.name).sort()).toEqual(["owner", "state"]);

      // And the next search reads types afresh
      const { data } = await search("churn", { object_type: "table", detail_level: "summary" });
      expect(data.results[0].comment).toMatch(/^(hash, string|string, hash);/);
    });

    describe("a sample that goes stale", () => {
      // Database 4 is this block's own: no earlier test has left a sample of it
      const seedJobs = async () => {
        await send("SELECT", "4");
        await send("FLUSHDB");
        await send("HSET", "job:1", "state", "queued");
        await send("HSET", "job:2", "state", "done");
        await send("SET", "temp:1", "v");
        await send("SELECT", "0");
      };
      // job:1 changes type, temp:1 gives way to work:1, and job:3 brings a new field
      const churn = async () => {
        await send("SELECT", "4");
        await send("DEL", "job:1", "temp:1");
        await send("SET", "job:1", "now a string");
        await send("SET", "work:1", "v");
        await send("HSET", "job:3", "state", "new", "priority", "high");
        await send("SELECT", "0");
      };

      it("is kept by the search that found it, whatever another search does meanwhile", async () => {
        await seedJobs();
        const connector = new RedisConnector();
        await connector.connect(dsnFor(4));
        try {
          const first = connector.beginSearch();
          expect((await first.getTables()).sort()).toEqual(["job:{id}", "temp:{id}"]);
          await churn();
          // Reading fields finds the stale type
          await first.getTableSchema("job:{id}", "4");

          // A second search begins and takes a new sample
          const second = connector.beginSearch();
          expect((await second.getTables()).sort()).toEqual(["job:{id}", "work:{id}"]);

          // The first still describes the namespaces it listed
          expect(await first.getTableRowCount!("temp:{id}", "4")).toBe(1);
          expect(await first.getTableComment!("temp:{id}", "4")).toContain("e.g. temp:1");
          expect(await first.getTableComment!("job:{id}", "4")).toMatch(/^hash;/);
          expect(await second.getTableComment!("job:{id}", "4")).toMatch(/^(hash, string|string, hash);/);
        } finally {
          await connector.disconnect();
        }
      });

      it("is replaced for the next search, also one that names its table and lists none", async () => {
        await seedJobs();
        const columns = async () =>
          (await search("churn2", { object_type: "column", schema: "4", table: "job:{id}" })).data.results
            .map((column: any) => column.name)
            .sort();
        // The sample is taken here, before the keys change, and no field is read yet
        expect((await search("churn2", { object_type: "table" })).data.count).toBe(2);
        await churn();

        // This search finds the stale type; the next one has job:3's field
        expect(await columns()).toEqual(["state"]);
        expect(await columns()).toEqual(["priority", "state"]);
      });
    });

    it("gives every field its own name, whatever text names are taken", async () => {
      await send("HSET", "labels", Buffer.from([0xff]), "a", "0xff", "b", "0xff (bytes)", "c");
      const connector = new RedisConnector();
      await connector.connect(dsnFor(0));
      try {
        const names = (await connector.getTableSchema("labels", "0")).map((column) => column.column_name);
        expect(names.sort()).toEqual(["0xff", "0xff (bytes 2)", "0xff (bytes)"]);
      } finally {
        await connector.disconnect();
      }
    });

    it("returns no results for an empty database", async () => {
      expect((await search("empty", { object_type: "table" })).data).toMatchObject({ count: 0, results: [] });
    });

    it.each([
      ["table", "names"],
      ["table", "summary"],
      ["table", "full"],
      ["column", "names"],
      ["schema", "summary"],
    ])("returns an error, not an empty result, when the user may not SCAN (%s, %s)", async (object_type, detail_level) => {
      const result = await search("noscan", { object_type, detail_level });
      expect(result.success).toBe(false);
      expect(result.code).toBe("AUTH_FAILED");
    });

    it("has no views, indexes, procedures or functions", async () => {
      for (const object_type of ["view", "index", "procedure", "function"]) {
        expect((await search("cache", { object_type })).data.results).toEqual([]);
      }
    });
  });

  describe("request trace", () => {
    const SENTINEL = "sentinel-card-4111";

    it("records a read by its name and first argument", async () => {
      await run("cache", ["HGET", "user:1", "name"]);
      expect(requestStore.getAll("cache")).toEqual([
        expect.objectContaining({ sql: "HGET user:1", success: true, toolName: "execute_command_cache" }),
      ]);
    });

    it("records a refused write by name only", async () => {
      await run("cache", ["SET", "card", SENTINEL]);
      await run("cache", ["AUTH", "default", SENTINEL]);
      const entries = requestStore.getAll("cache");
      expect(entries.map((entry) => entry.sql).sort()).toEqual(["AUTH", "SET"]);
      expect(JSON.stringify(entries)).not.toContain(SENTINEL);
    });

    it("records a failed read by its error prefix, not the server's message", async () => {
      // A list read as a hash
      const result = await run("cache", ["HGET", "queue", SENTINEL]);
      expect(result).toMatchObject({ success: false, code: "EXECUTION_ERROR" });
      expect(result.error).toMatch(/^WRONGTYPE/);

      const [entry] = requestStore.getAll("cache");
      expect(entry).toMatchObject({ sql: "HGET queue", success: false, error: "WRONGTYPE" });
      expect(JSON.stringify(entry)).not.toContain(SENTINEL);
    });
  });
});
