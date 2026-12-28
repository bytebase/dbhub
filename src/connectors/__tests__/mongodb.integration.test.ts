import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MongoDBContainer, type StartedMongoDBContainer } from "@testcontainers/mongodb";
import { Decimal128, Long, MongoClient, ObjectId } from "mongodb";
import { ConnectorManager } from "../manager.js";
import { MongoDBConnector } from "../mongodb/index.js";
import type { SourceConfig, ToolConfig } from "../../types/config.js";
import { prepareConfig } from "../../config/prepare.js";
import { liveToolHandler } from "../../__fixtures__/helpers.js";
import { getToolsForSource } from "../../utils/tool-metadata.js";
import { requestStore } from "../../requests/index.js";
import { MONGODB_COMMAND_CLASSES } from "../../utils/mongodb-command-policy.js";
import { describeConnectStall } from "./shared/connect-stall.js";

/**
 * The shared integration-test-base builds its fixtures in SQL, so this suite
 * seeds through the driver. It goes through the tool handlers wherever a
 * behavior belongs to the tool (read-only, max_rows, the request trace) and
 * through the connector for introspection.
 */
describe("MongoDB connector", () => {
  let container: StartedMongoDBContainer;
  let seed: MongoClient;
  let manager: ConnectorManager;
  let baseUrl: string;

  const dsnFor = (database: string): string => `${baseUrl}/${database}?directConnection=true`;

  // rw: writable, capped at 3 documents. ro: read-only. slow: a 1 s
  // query_timeout, for the timeout tests.
  const sources = (): SourceConfig[] => [
    { id: "rw", type: "mongodb", dsn: dsnFor("shop"), database: "shop" },
    { id: "ro", type: "mongodb", dsn: dsnFor("shop"), database: "shop" },
    { id: "slow", type: "mongodb", dsn: dsnFor("shop"), database: "shop", query_timeout: 1 },
  ];
  const tools: ToolConfig[] = [
    { name: "execute_command", source: "rw", max_rows: 3 },
    { name: "search_objects", source: "rw" },
    { name: "execute_command", source: "ro", readonly: true },
    { name: "search_objects", source: "ro" },
    { name: "health_check", source: "ro" },
    { name: "execute_command", source: "slow" },
    { name: "search_objects", source: "slow" },
  ];

  const parse = (response: any) => JSON.parse(response.content[0].text);
  const run = async (sourceId: string, command: Record<string, unknown>, database?: string) =>
    parse(await liveToolHandler(manager, sourceId, "execute_command")({ command, ...(database ? { database } : {}) }, null));
  const search = async (sourceId: string, args: Record<string, unknown>) =>
    parse(
      await liveToolHandler(manager, sourceId, "search_objects")(
        { pattern: "%", detail_level: "names", limit: 100, ...args },
        null
      )
    );

  const ORDER_ID = "65f0c0ffee0000000000abcd";

  beforeAll(async () => {
    container = await new MongoDBContainer("mongo:8").start();
    baseUrl = container.getConnectionString();
    seed = new MongoClient(dsnFor("shop"));
    await seed.connect();

    const shop = seed.db("shop");
    await shop.collection("orders").insertMany([
      {
        _id: new ObjectId(ORDER_ID),
        status: "open",
        total: 120,
        amount: Decimal128.fromString("12.50"),
        created: new Date("2024-03-01T12:34:56.123Z"),
        customer: { name: "Ada", address: { city: "London", geo: { lat: 51.5, point: { deep: 1 } } } },
        items: [{ sku: "A1", qty: 2 }, { sku: "B2", qty: 1 }],
        tags: ["rush", 7],
      },
      { status: "open", total: 80.5, customer: { name: "Bo" }, items: [], note: null },
      { status: "closed", total: 15, customer: { name: "Cy" }, note: "gift" },
      { status: "closed", total: 42, customer: { name: "Di" } },
      { status: "open", total: 7, customer: { name: "Ed" } },
    ]);
    await shop.collection("orders").createIndex({ status: 1, total: -1 }, { name: "status_total" });
    await shop.collection("companies").insertMany([
      { name: "acme corp" },
      { name: "acme inc" },
      { name: "Acme" },
      { name: "Beta" },
    ]);
    await shop.collection("companies").createIndex({ name: 1 }, { unique: true, name: "name_unique" });
    await shop.createCollection("open_orders", { viewOn: "orders", pipeline: [{ $match: { status: "open" } }] });

    manager = new ConnectorManager();
    await manager.start({ sources: sources(), tools });
  }, 180_000);

  afterAll(async () => {
    await manager?.disconnect();
    await seed?.close();
    await container?.stop();
  });

  beforeEach(() => {
    requestStore.clear();
  });

  describe("tool list", () => {
    it("gives a MongoDB source execute_command and search_objects by default", () => {
      const defaults = prepareConfig({ sources: sources(), tools: tools.filter((tool) => tool.source !== "rw") }, manager);
      expect(getToolsForSource("rw", defaults).map((tool) => tool.name)).toEqual([
        "execute_command_rw",
        "search_objects_rw",
      ]);
    });

    it("describes the command shapes and the read-only and max_rows settings", () => {
      const [rw] = getToolsForSource("rw", manager.config);
      expect(rw.description).toContain('"updates": [{"q"');
      expect(rw.description).toContain("limited to 3 documents");
      expect(rw.max_rows).toBe(3);
      expect(rw.parameters).toEqual([
        expect.objectContaining({ name: "command", type: "object", required: true }),
        expect.objectContaining({ name: "database", type: "string", required: false }),
      ]);
      const [ro] = getToolsForSource("ro", manager.config);
      expect(ro.description).toContain("[READ-ONLY MODE]");
      expect(ro.readonly).toBe(true);
    });
  });

  describe("search_objects", () => {
    const connector = () => manager.getConnector("ro");

    it("lists databases as schemas, defaulting to the one in the DSN", async () => {
      expect(await connector().getSchemas()).toContain("shop");
      expect(await connector().getDefaultSchema!()).toBe("shop");
      expect((await search("ro", { object_type: "schema" })).data.results).toEqual([{ name: "shop" }]);
    });

    it("lists collections as tables and views apart from them", async () => {
      expect(await connector().getTables("shop")).toEqual(["companies", "orders"]);
      expect(await connector().getViews("shop")).toEqual(["open_orders"]);
      expect((await search("ro", { object_type: "view" })).data.results).toEqual([
        { name: "open_orders", schema: "shop" },
      ]);
    });

    it("infers field paths and types from a sample of differing documents", async () => {
      const columns = await connector().getTableSchema("orders", "shop");
      const byName = Object.fromEntries(columns.map((column) => [column.column_name, column]));

      expect(byName._id).toMatchObject({ data_type: "objectId", is_nullable: "NO" });
      expect(byName.status).toMatchObject({ data_type: "string", is_nullable: "NO" });
      // Int32 and Double are told apart, which a promoted JavaScript number cannot be
      expect(byName.total.data_type.split(" | ").sort()).toEqual(["double", "int"]);
      expect(byName.amount).toMatchObject({ data_type: "decimal", is_nullable: "YES" });
      expect(byName.created).toMatchObject({ data_type: "date", is_nullable: "YES" });
      // Missing in some documents and null in one
      expect(byName.note).toMatchObject({ data_type: "string | null", is_nullable: "YES" });
      expect(byName["customer.name"]).toMatchObject({ data_type: "string", is_nullable: "NO" });
      expect(byName["customer.address.geo.lat"]).toMatchObject({ data_type: "double" });
      // Four levels deep is reported; what lies below it is not descended into
      expect(byName["customer.address.geo.point"]).toMatchObject({ data_type: "object" });
      expect(byName["customer.address.geo.point.deep"]).toBeUndefined();
      // An array gives its element types and the paths inside its elements
      // One document holds an empty array, which adds no element type
      expect(byName.items.data_type).toBe("array<object>");
      expect(byName["items.sku"]).toMatchObject({ data_type: "string" });
      expect(byName["items.0"]).toBeUndefined();
      expect(byName.tags.data_type).toBe("array<string | int>");
    });

    it("searches fields across collections and views", async () => {
      const result = await search("ro", { object_type: "column", pattern: "customer.%", detail_level: "summary" });
      expect(result.data.results).toContainEqual({
        name: "customer.name",
        table: "orders",
        schema: "shop",
        type: "string",
        nullable: false,
        default: null,
      });
      expect(result.data.results.some((row: any) => row.table === "open_orders")).toBe(true);
      // The response says the fields are inferred, and not when it lists none
      expect(result.data.note).toMatch(/inferred from a sample of up to 100 documents/);
      expect((await search("ro", { object_type: "table" })).data.note).toBeUndefined();
      expect((await search("ro", { object_type: "index" })).data.note).toBeUndefined();
    });

    it("reports indexes with their key pattern, and _id_ as primary", async () => {
      expect(await connector().getTableIndexes("orders", "shop")).toEqual([
        { index_name: "_id_", column_names: ["_id"], is_unique: true, is_primary: true },
        { index_name: "status_total", column_names: ["status", "total"], is_unique: false, is_primary: false },
      ]);
      expect((await connector().getTableIndexes("companies", "shop"))[1]).toMatchObject({
        index_name: "name_unique",
        is_unique: true,
        is_primary: false,
      });
    });

    it("counts rows from collection metadata and has no procedures", async () => {
      const summary = await search("ro", { object_type: "table", pattern: "orders", detail_level: "summary" });
      expect(summary.data.results).toEqual([
        { name: "orders", schema: "shop", column_count: expect.any(Number), row_count: 5 },
      ]);
      expect((await search("ro", { object_type: "procedure" })).data.results).toEqual([]);
      expect((await search("ro", { object_type: "function" })).data.results).toEqual([]);
    });

    it("refuses SQL", async () => {
      await expect(connector().executeSQL("SELECT 1", {})).rejects.toThrow(/does not run SQL/);
    });
  });

  describe("execute_command", () => {
    it("runs find with a filter, a sort and a projection", async () => {
      const result = await run("ro", {
        find: "orders",
        filter: { status: "closed" },
        sort: { total: 1 },
        projection: { _id: 0, total: 1 },
      });
      expect(result.data).toEqual({ rows: [{ total: 15 }, { total: 42 }], count: 2, source_id: "ro" });
    });

    it("runs an aggregate that names no cursor", async () => {
      const result = await run("ro", {
        aggregate: "orders",
        pipeline: [{ $group: { _id: "$status", n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
      });
      expect(result.data.rows).toEqual([
        { _id: "closed", n: 2 },
        { _id: "open", n: 3 },
      ]);
    });

    it("returns a plain command's reply as one row, without the reply envelope", async () => {
      const count = await run("ro", { count: "orders", query: { status: "open" } });
      expect(count.data).toEqual({ rows: [{ n: 3 }], count: 1, source_id: "ro" });

      const distinct = await run("ro", { distinct: "orders", key: "status" });
      expect(distinct.data.rows).toEqual([{ values: ["closed", "open"] }]);
    });

    it("reads the listing cursors", async () => {
      // The raw command is the server's own answer, system collections included
      const collections = await run("ro", { listCollections: 1, nameOnly: true });
      expect(collections.data.rows.map((row: any) => row.name).sort()).toEqual([
        "companies",
        "open_orders",
        "orders",
        "system.views",
      ]);

      const indexes = await run("ro", { listIndexes: "orders" });
      expect(indexes.data.rows.map((row: any) => row.name)).toEqual(["_id_", "status_total"]);
    });

    it("runs a server-wide command against the database the call names", async () => {
      const result = await run("ro", { listDatabases: 1, nameOnly: true }, "admin");
      expect(result.data.rows[0].databases.map((db: any) => db.name)).toContain("shop");
    });

    it("explains a command, and an aggregate with explain set", async () => {
      const explained = await run("ro", { explain: { find: "orders", filter: { status: "open" } }, verbosity: "queryPlanner" });
      expect(explained.data.rows[0].queryPlanner).toBeDefined();

      const aggregate = await run("ro", { aggregate: "orders", pipeline: [{ $match: { status: "open" } }], explain: true });
      expect(aggregate.success).toBe(true);
      expect(aggregate.data.count).toBe(1);
    });

    it("requires a database when neither the call nor the DSN names one", async () => {
      const connector = new MongoDBConnector();
      await connector.connect(`${baseUrl}/?directConnection=true`);
      try {
        await expect(connector.executeCommand({ find: "orders" }, {})).rejects.toThrow(/'database' argument/);
        const result = await connector.executeCommand({ count: "orders" }, { database: "shop" });
        expect(result.rows).toEqual([{ n: 5 }]);
        expect(await connector.getDefaultSchema()).toBeNull();
      } finally {
        await connector.disconnect();
      }
    });
  });

  describe("max_rows", () => {
    it("cuts a longer result off and says so", async () => {
      const result = await run("rw", { find: "orders", sort: { total: 1 }, projection: { _id: 0, total: 1 } });
      expect(result.data).toEqual({
        rows: [{ total: 7 }, { total: 15 }, { total: 42 }],
        count: 3,
        truncated: true,
        source_id: "rw",
      });
    });

    it("does not flag a result of exactly max_rows documents", async () => {
      const result = await run("rw", { find: "orders", limit: 3 });
      expect(result.data.count).toBe(3);
      expect(result.data.truncated).toBeUndefined();
    });
  });

  describe("write commands", () => {
    it("inserts, updates and deletes", async () => {
      expect((await run("rw", { insert: "scratch", documents: [{ k: 1 }, { k: 2 }] })).data.rows).toEqual([{ n: 2 }]);
      const updated = await run("rw", { update: "scratch", updates: [{ q: { k: 1 }, u: { $set: { seen: true } } }] });
      expect(updated.data.rows[0]).toMatchObject({ n: 1, nModified: 1 });
      expect((await run("rw", { delete: "scratch", deletes: [{ q: {}, limit: 0 }] })).data.rows).toEqual([{ n: 2 }]);
    });

    it("raises a reply that carries writeErrors, which the server sends with ok: 1", async () => {
      const result = await run("rw", { insert: "companies", documents: [{ name: "Gamma" }, { name: "Beta" }] });
      expect(result.success).toBe(false);
      expect(result.code).toBe("EXECUTION_ERROR");
      expect(result.error).toMatch(/insert failed at operation 1 \(code 11000\)/);
      expect(result.error).toContain("Documents inserted by the operations that succeeded: 1.");
      await seed.db("shop").collection("companies").deleteOne({ name: "Gamma" });
    });

    it("says what an update's count counts, and which operation failed", async () => {
      await seed.db("shop").collection("batch").insertMany([{ g: 1, v: 1 }, { g: 1, v: 1 }, { g: 1, v: 2 }, { g: 1, v: 2 }]);
      const result = await run("rw", {
        update: "batch",
        updates: [
          // Matches four documents and changes two of them
          { q: { g: 1 }, u: { $set: { v: 2 } }, multi: true },
          { q: { g: 1 }, u: { $badOperator: {} } },
          { q: { g: 1 }, u: { $set: { v: 3 } }, multi: true },
        ],
      });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/update failed at operation 1 \(code \d+\)/);
      expect(result.error).toContain("the operations after it were not attempted");
      expect(result.error).toContain("Documents affected by the operations that succeeded: 4 matched, 2 modified.");
      expect(await seed.db("shop").collection("batch").countDocuments({ v: 3 })).toBe(0);

      // Unordered: the server goes on past the failure, and the message does not say otherwise
      const unordered = await run("rw", {
        update: "batch",
        ordered: false,
        updates: [{ q: { g: 1 }, u: { $badOperator: {} } }, { q: { g: 1 }, u: { $set: { v: 3 } }, multi: true }],
      });
      expect(unordered.error).toMatch(/update failed at operation 0/);
      expect(unordered.error).not.toContain("not attempted");
      expect(unordered.error).toContain("Documents affected by the operations that succeeded: 4 matched, 4 modified.");
      await seed.db("shop").collection("batch").drop();
    });

    it("reports an upsert as an upsert, not as a match", async () => {
      await seed.db("shop").collection("batch").insertOne({ _id: "existing" as any, v: 1 });
      const result = await run("rw", {
        update: "batch",
        updates: [
          { q: { _id: "existing" }, u: { $set: { v: 2 } } },
          // Matches nothing and inserts a document; the reply's n counts it all the same
          { q: { _id: "missing" }, u: { $set: { v: 1 } }, upsert: true },
          { q: { _id: "existing" }, u: { $badOperator: {} } },
        ],
      });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/update failed at operation 2/);
      expect(result.error).toContain(
        "Documents affected by the operations that succeeded: 1 matched, 1 modified, 1 upserted (operation 1)."
      );
      expect(await seed.db("shop").collection("batch").countDocuments()).toBe(2);
      await seed.db("shop").collection("batch").drop();
    });

    it("stores a date at the end of the Date range and refuses one past it", async () => {
      const past = await run("rw", { insert: "dates", documents: [{ at: { $date: { $numberLong: "8640000000000001" } } }] });
      expect(past).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(past.error).toContain("documents[0].at");
      // Nothing was written: the invalid date would have been stored as the epoch
      expect(await seed.db("shop").collection("dates").countDocuments()).toBe(0);

      const end = { _id: "end", at: { $date: { $numberLong: "8640000000000000" } } };
      expect((await run("rw", { insert: "dates", documents: [end] })).success).toBe(true);
      expect((await run("rw", { find: "dates", filter: { _id: "end" } })).data.rows).toEqual([end]);
      await seed.db("shop").collection("dates").drop();
    });

    it("filters on a multi-megabyte binary value it read back", async () => {
      await seed.db("shop").collection("blobs").insertOne({ _id: "big" as any, blob: Buffer.alloc(4 * 1024 * 1024, 4) });
      const read = await run("rw", { find: "blobs", filter: { _id: "big" } });
      expect(read.data.rows[0].blob.$binary.base64.length).toBeGreaterThan(5_000_000);

      const found = await run("rw", { find: "blobs", filter: { blob: read.data.rows[0].blob }, projection: { _id: 1 } });
      expect(found.data.rows).toEqual([{ _id: "big" }]);
      await seed.db("shop").collection("blobs").drop();
    });

    it.each([
      ["February 29 in a common year", "2025-02-29"],
      ["April 31", "2025-04-31T12:00:00Z"],
    ])("refuses %s, which would be stored as the day after", async (_label, date) => {
      const result = await run("rw", { insert: "dates", documents: [{ at: { $date: date } }] });
      expect(result).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(await seed.db("shop").collection("dates").countDocuments()).toBe(0);
    });

    it("stores leap day in a leap year", async () => {
      await run("rw", { insert: "dates", documents: [{ _id: "leap", at: { $date: "2024-02-29" } }] });
      expect((await run("rw", { find: "dates", filter: { _id: "leap" } })).data.rows).toEqual([
        { _id: "leap", at: { $date: "2024-02-29T00:00:00Z" } },
      ]);
      await seed.db("shop").collection("dates").drop();
    });

    it.each([
      ["base64 that is not base64", { $binary: { base64: "!", subType: "00" } }],
      ["a double in hexadecimal", { $numberDouble: "0x1a" }],
    ])("refuses %s, which the decoder would change silently", async (_label, value) => {
      const result = await run("rw", { insert: "dates", documents: [{ value }] });
      expect(result).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(await seed.db("shop").collection("dates").countDocuments()).toBe(0);
    });

    it.each([
      ["a plain 0", 0],
      ["a 0 written as $numberInt", { $numberInt: "0" }],
      ["a 0 written as $numberLong", { $numberLong: "0" }],
      ["a 0 written as $numberDouble", { $numberDouble: "0.0" }],
    ])("refuses an unacknowledged write: writeConcern w of %s", async (_label, w) => {
      // With w: 0 the server replies with no result and no error, so this
      // duplicate would otherwise be reported as a successful insert.
      const result = await run("rw", { insert: "companies", documents: [{ name: "Beta" }], writeConcern: { w } });
      expect(result).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(result.error).toContain("w: 0");
    });

    it("accepts an acknowledged write concern", async () => {
      for (const w of [1, "majority"]) {
        const result = await run("rw", { insert: "scratch", documents: [{ k: 9 }], writeConcern: { w } });
        expect(result.data.rows, String(w)).toEqual([{ n: 1 }]);
      }
      await seed.db("shop").collection("scratch").deleteMany({});
    });
  });

  describe("read-only mode", () => {
    const writes: Record<string, Record<string, unknown>> = {
      insert: { insert: "orders", documents: [{ status: "x" }] },
      update: { update: "orders", updates: [{ q: {}, u: { $set: { status: "x" } }, multi: true }] },
      delete: { delete: "orders", deletes: [{ q: {}, limit: 0 }] },
      findAndModify: { findAndModify: "orders", query: {}, remove: true },
      create: { create: "made_by_readonly" },
      drop: { drop: "orders" },
      dropDatabase: { dropDatabase: 1 },
      createIndexes: { createIndexes: "orders", indexes: [{ key: { x: 1 }, name: "x_1" }] },
      dropIndexes: { dropIndexes: "orders", index: "status_total" },
      collMod: { collMod: "orders", validationLevel: "off" },
      renameCollection: { renameCollection: "shop.orders", to: "shop.renamed" },
      "an unknown command": { compact: "orders" },
      "$out in a pipeline": { aggregate: "orders", pipeline: [{ $match: {} }, { $out: "copied" }] },
      "$merge in a pipeline": { aggregate: "orders", pipeline: [{ $merge: { into: "copied" } }] },
      "explain around a write": { explain: { delete: "orders", deletes: [{ q: {}, limit: 0 }] } },
      "$where": { find: "orders", filter: { $where: "true" } },
    };

    it("covers every write command the policy names", () => {
      const named = Object.entries(MONGODB_COMMAND_CLASSES)
        .filter(([, cls]) => cls !== "read")
        .map(([name]) => name);
      expect(Object.keys(writes)).toEqual(expect.arrayContaining(named));
    });

    it.each(Object.entries(writes))("refuses %s", async (_label, command) => {
      const result = await run("ro", command);
      expect(result).toMatchObject({ success: false, code: "READONLY_VIOLATION" });
      expect(result.error).toContain("find, aggregate, count, distinct");
    });

    it("left the data as it was", async () => {
      const shop = seed.db("shop");
      expect(await shop.collection("orders").countDocuments()).toBe(5);
      expect((await shop.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort()).toEqual([
        "companies",
        "open_orders",
        "orders",
        "scratch",
        "system.views",
      ]);
      expect((await shop.collection("orders").indexes()).map((index) => index.name)).toContain("status_total");
    });
  });

  describe("refused input", () => {
    const refused: Record<string, Record<string, unknown>> = {
      $changeStream: { aggregate: "orders", pipeline: [{ $changeStream: {} }] },
      tailable: { find: "orders", tailable: true },
      awaitData: { find: "orders", awaitData: true },
      bulkWrite: { bulkWrite: 1, ops: [], nsInfo: [] },
      "an $_internal stage": { aggregate: "orders", pipeline: [{ $_internalInhibitOptimization: {} }] },
    };

    it.each(
      Object.entries(refused).flatMap(([label, command]) => [
        [label, "ro", command] as const,
        [label, "rw", command] as const,
      ])
    )("refuses %s on the %s source", async (_label, sourceId, command) => {
      expect(await run(sourceId, command)).toMatchObject({ success: false, code: "INVALID_INPUT" });
    });

    it("refuses an empty command", async () => {
      expect(await run("rw", {})).toMatchObject({ success: false, code: "INVALID_INPUT" });
    });
  });

  describe("values", () => {
    it("returns each BSON type in relaxed Extended JSON", async () => {
      const result = await run("ro", {
        find: "orders",
        filter: { _id: { $oid: ORDER_ID } },
        projection: { amount: 1, created: 1, total: 1 },
      });
      expect(result.data.rows).toEqual([
        {
          _id: { $oid: ORDER_ID },
          total: 120,
          amount: { $numberDecimal: "12.50" },
          created: { $date: "2024-03-01T12:34:56.123Z" },
        },
      ]);
    });

    it("round-trips what it returns: write it, read it, and filter on it", async () => {
      const id = "65f0c0ffee0000000000beef";
      const document = {
        _id: { $oid: id },
        when: { $date: "2024-03-01T12:34:56.123Z" },
        // Outside 1970 through 9999, a date is milliseconds since the epoch
        before: { $date: { $numberLong: "-86400000" } },
        // One past 2^53: a JavaScript number cannot hold it
        big: { $numberLong: "9007199254740993" },
        small: { $numberLong: "5" },
        decimal: { $numberDecimal: "12.50" },
        bytes: { $binary: { base64: "AAEC", subType: "00" } },
        nested: [{ at: { $date: "2020-01-01T00:00:00Z" } }],
      };
      expect((await run("rw", { insert: "values", documents: [document] })).success).toBe(true);

      const read = await run("rw", { find: "values", filter: { _id: { $oid: id } } });
      expect(read.data.rows).toEqual([
        {
          ...document,
          // An Int64 a number holds exactly comes back as a number
          small: 5,
          nested: [{ at: { $date: "2020-01-01T00:00:00Z" } }],
        },
      ]);

      // Stored with their types, every digit kept
      const stored = await seed.db("shop").collection("values").findOne({ _id: new ObjectId(id) }, { promoteValues: false });
      expect(stored!.big).toBeInstanceOf(Long);
      expect(stored!.big.toString()).toBe("9007199254740993");
      expect(stored!.small).toBeInstanceOf(Long);
      expect(stored!.when).toEqual(new Date("2024-03-01T12:34:56.123Z"));
      expect(stored!.before).toEqual(new Date(-86400000));

      // What was read works as a filter
      for (const [field, value] of Object.entries(read.data.rows[0])) {
        if (field === "nested") continue;
        const found = await run("rw", { count: "values", query: { [field]: value } });
        expect(found.data.rows, field).toEqual([{ n: 1 }]);
      }
      const byBig = await run("rw", { count: "values", query: { big: { $gt: { $numberLong: "9007199254740992" } } } });
      expect(byBig.data.rows).toEqual([{ n: 1 }]);
    });

    it("round-trips a timestamp and regular expressions with every option", async () => {
      const document = {
        _id: "special",
        // A Timestamp extends Long in the driver, and must not come back as an integer
        ts: { $timestamp: { t: 1700000000, i: 2 } },
        // Converted to a JavaScript RegExp, `x` is lost and `s` fails the read
        extended: { $regularExpression: { pattern: "^a b", options: "x" } },
        dotAll: { $regularExpression: { pattern: "a.b", options: "s" } },
        all: { $regularExpression: { pattern: "^a", options: "imsx" } },
      };
      expect((await run("rw", { insert: "values", documents: [document] })).success).toBe(true);

      const read = await run("rw", { find: "values", filter: { _id: "special" } });
      expect(read.data.rows).toEqual([document]);

      for (const field of ["ts", "extended", "dotAll", "all"] as const) {
        const found = await run("rw", { count: "values", query: { _id: "special", [field]: read.data.rows[0][field] } });
        expect(found.data.rows, field).toEqual([{ n: 1 }]);
      }

      // And the field sample reads a collection that holds them
      const columns = await manager.getConnector("rw").getTableSchema("values", "shop");
      const types = Object.fromEntries(columns.map((column) => [column.column_name, column.data_type]));
      expect(types).toMatchObject({ ts: "timestamp", dotAll: "regex" });
    });

    it("round-trips a reference with an Int64 id, and the largest timestamp", async () => {
      const document = {
        _id: "reference",
        owner: { $ref: "users", $id: { $numberLong: "9007199254740993" }, $db: "crm", tenant: { $numberLong: "9007199254740993" } },
        // An Int64 of 0 was left as a bigint, which failed the whole read
        none: { $ref: "users", $id: { $numberLong: "0" } },
        end: { $timestamp: { t: 4294967295, i: 4294967295 } },
      };
      expect(await run("rw", { insert: "values", documents: [document] })).toMatchObject({ success: true });

      const read = await run("rw", { find: "values", filter: { _id: "reference" } });
      expect(read.data.rows).toEqual([{ ...document, none: { $ref: "users", $id: 0 } }]);

      for (const field of ["owner", "none", "end"] as const) {
        const found = await run("rw", { count: "values", query: { _id: "reference", [field]: read.data.rows[0][field] } });
        expect(found.data.rows, field).toEqual([{ n: 1 }]);
      }
    });

    it("names field types so that $type finds them, in a reference and in nested arrays", async () => {
      const document = {
        _id: "shape",
        owner: { $ref: "users", $id: { $oid: "65f0c0ffee0000000000abcd" } },
        line: { type: "LineString", coordinates: [[1.5, 2.5], [3.5, 4.5]] },
      };
      expect(await run("rw", { insert: "shapes", documents: [document] })).toMatchObject({ success: true });

      const columns = await manager.getConnector("rw").getTableSchema("shapes", "shop");
      const types = Object.fromEntries(columns.map((column) => [column.column_name, column.data_type]));
      expect(types).toEqual({
        _id: "string",
        owner: "object",
        "owner.$ref": "string",
        "owner.$id": "objectId",
        line: "object",
        "line.type": "string",
        "line.coordinates": "array<array<double>>",
      });
      for (const [field, type] of Object.entries({ ...types, "line.coordinates": "array" })) {
        const found = await run("rw", { count: "shapes", query: { [field]: { $type: type } } });
        expect(found.data.rows, field).toEqual([{ n: 1 }]);
      }
      // No number sits in the outer array itself
      const numbers = await run("rw", { count: "shapes", query: { "line.coordinates": { $type: "double" } } });
      expect(numbers.data.rows).toEqual([{ n: 0 }]);
    });

    it.each([
      ["one past the largest Int64", "9223372036854775808"],
      ["one past the smallest Int64", "-9223372036854775809"],
      ["2^64", "18446744073709551616"],
    ])("refuses a $numberLong of %s, which would wrap to another value", async (_label, value) => {
      const result = await run("rw", { insert: "values", documents: [{ wrapped: { $numberLong: value } }] });
      expect(result).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(await seed.db("shop").collection("values").countDocuments({ wrapped: { $exists: true } })).toBe(0);
    });

    it("stores both ends of the Int64 range exactly", async () => {
      const ends = { _id: "ends", max: { $numberLong: "9223372036854775807" }, min: { $numberLong: "-9223372036854775808" } };
      await run("rw", { insert: "values", documents: [ends] });
      expect((await run("rw", { find: "values", filter: { _id: "ends" } })).data.rows).toEqual([ends]);
    });
  });

  describe("Extended JSON decoding", () => {
    // `EJSON.deserialize` over the whole command reads `{$regex, $nin}` as a
    // regular expression and drops the $nin, so the filter matches more than
    // it says. In a delete that removes the wrong documents.
    const filter = { name: { $regex: "^acme", $nin: ["acme inc"] } };

    it("keeps $nin beside $regex in a find", async () => {
      const result = await run("ro", { find: "companies", filter, projection: { _id: 0 } });
      expect(result.data.rows).toEqual([{ name: "acme corp" }]);
    });

    it("keeps $nin beside $regex in a delete", async () => {
      const result = await run("rw", { delete: "companies", deletes: [{ q: filter, limit: 0 }] });
      expect(result.data.rows).toEqual([{ n: 1 }]);
      const left = await seed.db("shop").collection("companies").find().project({ _id: 0 }).sort({ name: 1 }).toArray();
      expect(left).toEqual([{ name: "Acme" }, { name: "Beta" }, { name: "acme inc" }]);
      await seed.db("shop").collection("companies").insertOne({ name: "acme corp" });
    });

    it("leaves a wrapper key beside another key undecoded, for the server to judge", async () => {
      // `{"$oid": ..., "$exists": true}` is not an ObjectId; the server rejects $oid as an operator
      const result = await run("ro", { find: "orders", filter: { _id: { $oid: ORDER_ID, $exists: true } } });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/\$oid/);
    });

    it("decodes wrappers at depth and inside arrays", async () => {
      const result = await run("ro", {
        find: "orders",
        filter: { $or: [{ _id: { $in: [{ $oid: ORDER_ID }] } }, { created: { $gt: { $date: "2999-01-01T00:00:00Z" } } }] },
        projection: { _id: 1 },
      });
      expect(result.data.rows).toEqual([{ _id: { $oid: ORDER_ID } }]);
    });

    it("refuses a wrapper that does not parse, naming its path", async () => {
      const result = await run("ro", { find: "orders", filter: { _id: { $oid: "not-an-id" } } });
      expect(result).toMatchObject({ success: false, code: "INVALID_INPUT" });
      expect(result.error).toContain("filter._id");
    });
  });

  describe("timeouts", () => {
    // Server-side JavaScript that outlasts the 1 s query_timeout of `slow`.
    const sleepy = (extra: Record<string, unknown> = {}) => ({
      find: "orders",
      filter: { $where: "sleep(3000) || true" },
      limit: 1,
      ...extra,
    });

    it("stops a command on the server when query_timeout expires", async () => {
      const started = Date.now();
      const result = await run("slow", sleepy());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/time limit|MaxTimeMSExpired/i);
      expect(Date.now() - started).toBeLessThan(2900);
    });

    it.each([
      ["0, which asks for no limit", 0],
      ["a value larger than the limit", 60_000],
    ])("replaces a caller's maxTimeMS of %s", async (_label, maxTimeMS) => {
      const started = Date.now();
      const result = await run("slow", sleepy({ maxTimeMS }));
      expect(result.success).toBe(false);
      expect(Date.now() - started).toBeLessThan(2900);
    });

    it("sets no maxTimeMS on a source without query_timeout", async () => {
      const result = await run("rw", { find: "orders", filter: { $where: "sleep(1200) || true" }, limit: 1 });
      expect(result.success).toBe(true);
    });

    describe("a view that outlasts the field sample", () => {
      // Sampling a view runs it. This one joins 2000 documents with
      // themselves twice over, which takes far longer than either limit.
      // (A view that sleeps in $function would not do: the server does not
      // interrupt server-side JavaScript when maxTimeMS expires.)
      beforeAll(async () => {
        const shop = seed.db("shop");
        await shop.collection("numbers").insertMany(Array.from({ length: 2000 }, (_, n) => ({ n })));
        await shop.createCollection("slow_view", {
          viewOn: "numbers",
          pipeline: [
            { $lookup: { from: "numbers", pipeline: [], as: "x" } },
            { $unwind: "$x" },
            { $lookup: { from: "numbers", pipeline: [{ $limit: 100 }], as: "y" } },
            { $unwind: "$y" },
            { $addFields: { status: "slow" } },
          ],
        });
      });

      afterAll(async () => {
        await seed.db("shop").collection("slow_view").drop();
        await seed.db("shop").collection("numbers").drop();
      });

      it("is skipped at query_timeout when that is shorter, and the other fields are returned", async () => {
        const started = Date.now();
        const result = await search("slow", { object_type: "column", pattern: "status" });
        expect(Date.now() - started).toBeLessThan(4000);
        const tables = result.data.results.map((row: any) => row.table);
        expect(tables).toEqual(expect.arrayContaining(["orders", "open_orders"]));
        expect(tables).not.toContain("slow_view");
      });

      it("is skipped at the sample's own limit on a source without query_timeout", async () => {
        const started = Date.now();
        const result = await search("ro", { object_type: "column", pattern: "status" });
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThan(4500);
        expect(elapsed).toBeLessThan(7500);
        const tables = result.data.results.map((row: any) => row.table);
        expect(tables).toEqual(expect.arrayContaining(["orders", "open_orders"]));
        expect(tables).not.toContain("slow_view");
      }, 20_000);
    });
  });

  describe("health_check", () => {
    const health = async () => parse(await liveToolHandler(manager, "ro", "health_check")({}, null));

    it("is listed for the source that enables it", () => {
      expect(getToolsForSource("ro", manager.config).map((tool) => tool.name)).toEqual([
        "execute_command_ro",
        "search_objects_ro",
        "health_check_ro",
      ]);
      expect(getToolsForSource("rw", manager.config).map((tool) => tool.name)).not.toContain("health_check_rw");
    });

    it("reports connections and the WiredTiger cache from serverStatus", async () => {
      const result = await health();

      expect(result.success).toBe(true);
      expect(result.data.source_id).toBe("ro");
      const { connections, buffer_cache: cache } = result.data;
      // The three sources and the seeding client, each with pooled and
      // monitoring connections.
      expect(connections.total).toBeGreaterThanOrEqual(4);
      expect(connections.total).toBe(connections.active + connections.idle);
      expect(connections.max_connections).toBeGreaterThan(connections.total);
      expect(connections.idle_in_transaction).toBe(0);
      expect(connections.longest_active_query_seconds).toBeNull();
      expect(connections.longest_idle_in_transaction_seconds).toBeNull();
      expect(cache.blocks_hit).toBeGreaterThan(0);
      expect(cache.blocks_read).toBeGreaterThanOrEqual(0);
      expect(cache.hit_ratio_pct).toBeGreaterThan(0);
      expect(cache.hit_ratio_pct).toBeLessThanOrEqual(100);
      expect(result.data.notes).toEqual([expect.stringContaining("are not measured")]);
    });

    it("does not count a client that is only connected as active", async () => {
      // Every client keeps a monitoring connection waiting on the server,
      // which the server reports as active: four here before any is left out.
      // A client starts waiting a moment after it connects, so this test on
      // its own would read the counters before the four have.
      await vi.waitFor(
        async () => {
          const raw = (await seed.db("admin").command({ serverStatus: 1, metrics: 0 })).connections;
          expect(Number(raw.awaitingTopologyChanges)).toBeGreaterThanOrEqual(4);
          expect(raw.active).toBeGreaterThanOrEqual(4);
        },
        { timeout: 5000, interval: 100 }
      );

      expect((await health()).data.connections.active).toBeLessThan(4);
    });

    it("counts an open transaction with no command running as idle in transaction", async () => {
      const session = seed.startSession();
      try {
        session.startTransaction();
        await seed.db("shop").collection("orders").findOne({}, { session });

        expect((await health()).data.connections.idle_in_transaction).toBe(1);
      } finally {
        await session.abortTransaction();
        await session.endSession();
      }
      expect((await health()).data.connections.idle_in_transaction).toBe(0);
    });

    it("records the request without a statement", async () => {
      await health();
      expect(requestStore.getAll("ro")).toEqual([
        expect.objectContaining({ toolName: "health_check_ro", sql: "", success: true }),
      ]);
    });
  });

  describe("request trace", () => {
    it("records the command name and target, never the document", async () => {
      await run("rw", { find: "orders", filter: { status: "open-secret-filter" } });
      await run("rw", { createUser: "trace_user", pwd: "s3cret-password", roles: [] });
      await run("rw", { explain: { find: "orders", filter: { status: "open-secret-filter" } } });
      await run("rw", { listDatabases: 1 }, "admin");

      const requests = requestStore.getAll("rw");
      expect(requests.map((request) => request.sql).reverse()).toEqual([
        "find shop.orders",
        "createUser shop.trace_user",
        "explain find shop.orders",
        "listDatabases admin",
      ]);
      expect(requests.every((request) => request.toolName === "execute_command_rw")).toBe(true);
      const recorded = JSON.stringify(requests);
      expect(recorded).not.toContain("s3cret-password");
      expect(recorded).not.toContain("open-secret-filter");

      await seed.db("shop").command({ dropUser: "trace_user" });
    });

    it("keeps document values out of a failed request's entry too", async () => {
      // The server's own messages quote the document: a duplicate key's
      // value, and the value a conversion failed on.
      const duplicate = await run("rw", { insert: "companies", documents: [{ name: "Beta", _id: "sentinel-duplicate-id" }] });
      await seed.db("shop").collection("trace").insertOne({ raw: "sentinel-not-a-number" });
      const conversion = await run("rw", {
        aggregate: "trace",
        pipeline: [{ $project: { n: { $toInt: "$raw" } } }],
      });
      const again = await run("rw", { insert: "trace", documents: [{ _id: "sentinel-second-id" }, { _id: "sentinel-second-id" }] });

      // The caller still gets the diagnostic
      expect(duplicate.error).toContain("Beta");
      expect(conversion.error).toContain("sentinel-not-a-number");
      expect(again.error).toContain("sentinel-second-id");

      const requests = requestStore.getAll("rw");
      expect(requests).toHaveLength(3);
      expect(requests.every((request) => request.success === false)).toBe(true);
      expect(JSON.stringify(requests)).not.toContain("sentinel");
      expect(JSON.stringify(requests)).not.toContain("Beta");
      expect(requests.map((request) => request.error).reverse()).toEqual([
        "insert write error (code 11000)",
        "ConversionFailure (code 241)",
        "insert write error (code 11000)",
      ]);
      await seed.db("shop").collection("trace").drop();
    });
  });

  // Cut at the command connect() sends to prove the deployment answers. The
  // driver has no timer on it, so this one ends at the manager's limit.
  describeConnectStall({
    config: { type: "mongodb", stallAt: ["ping"] },
    dsn: () => dsnFor("shop"),
    createConnector: () => new MongoDBConnector(),
  });

  describe("connection", () => {
    it("identifies itself by appName", async () => {
      const ops = await seed
        .db("admin")
        .aggregate([{ $currentOp: { allUsers: true, idleConnections: true } }, { $match: { appName: /^dbhub/ } }])
        .toArray();
      expect(ops.length).toBeGreaterThan(0);
    });

    it("rejects sslmode with a pointer to the TLS options", async () => {
      const connector = new MongoDBConnector();
      await expect(connector.connect(`${baseUrl}/shop?sslmode=require`)).rejects.toThrow(/tls=true/);
    });

    it("reports an unreachable server as a connection failure", async () => {
      const connector = new MongoDBConnector();
      await expect(
        connector.connect("mongodb://127.0.0.1:1/shop?directConnection=true", undefined, { connectionTimeoutSeconds: 1 })
      ).rejects.toMatchObject({ name: "MongoServerSelectionError" });
    });
  });
});
