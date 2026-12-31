import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { DuckDBConnector, parseIndexExpressions } from "../duckdb/index.js";
import {
  IntegrationTestBase,
  type TestContainer,
  type DatabaseTestConfig,
} from "./shared/integration-test-base.js";
import type { Connector } from "../interface.js";
import { ConnectorManager } from "../manager.js";
import { liveToolHandler } from "../../__fixtures__/helpers.js";
import { createToolSuccessResponse } from "../../utils/response-formatter.js";

/** A temporary DuckDB file; DuckDB is embedded, so no container is started. */
class DuckDBTestFile implements TestContainer {
  constructor(private dbPath: string) {}

  getConnectionUri(): string {
    return `duckdb://${this.dbPath}`;
  }

  async stop(): Promise<void> {
    for (const file of [this.dbPath, `${this.dbPath}.wal`]) {
      fs.rmSync(file, { force: true });
    }
  }
}

function tempDbPath(): string {
  return path.join(
    os.tmpdir(),
    `dbhub_duckdb_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.duckdb`
  );
}

class DuckDBIntegrationTest extends IntegrationTestBase<DuckDBTestFile> {
  constructor() {
    const config: DatabaseTestConfig = {
      expectedSchemas: ["main"],
      expectedTables: ["users", "orders"],
      supportsStoredProcedures: false,
      supportsComments: true,
      beginTransaction: "BEGIN TRANSACTION",
      readonlyWriteError: /read-only mode/i,
      connectStall: null,
      valueFormat: {
        expressions: {
          date: "DATE '2024-03-01'",
          timestamp: "TIMESTAMP '2024-03-01 12:34:56'",
          timestampMicros: "TIMESTAMP '2024-03-01 12:34:56.123456'",
          instant: "TIMESTAMPTZ '2024-03-01 12:34:56+09'",
          time: "TIME '12:34:56'",
          bigInteger: "9007199254740993::BIGINT",
          binary: "from_hex('48656c6c6f')",
          nullDate: "NULL::DATE",
        },
      },
      // The catalog is searched by the stored spelling, so no other one finds a table.
      catalog: { schema: "main", table: "users", view: "name_list" },
      sessionState: [
        {
          state: "a setting",
          change: "SET default_null_order = 'NULLS_FIRST'",
          read: "SELECT current_setting('default_null_order') AS v",
          changed: "NULLS_FIRST",
          leftByWritableTool: true,
        },
        {
          state: "a variable",
          change: "SET VARIABLE dbhub_session_probe = 42",
          read: "SELECT getvariable('dbhub_session_probe') AS v",
          changed: "42",
          leftByWritableTool: true,
        },
        {
          state: "a temporary table",
          change: "CREATE TEMP TABLE dbhub_session_probe (id INTEGER)",
          read: "SELECT count(*) AS v FROM duckdb_tables() WHERE table_name = 'dbhub_session_probe'",
          changed: "1",
          leftByWritableTool: true,
        },
      ],
    };
    super(config);
  }

  async createContainer(): Promise<DuckDBTestFile> {
    return new DuckDBTestFile(tempDbPath());
  }

  createConnector(): Connector {
    return new DuckDBConnector();
  }

  async setupTestData(connector: Connector): Promise<void> {
    await connector.executeSQL(
      `
      CREATE SEQUENCE IF NOT EXISTS users_seq;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY DEFAULT nextval('users_seq'),
        name VARCHAR(100) NOT NULL,
        email VARCHAR(100) UNIQUE NOT NULL,
        age INTEGER
      );
      COMMENT ON TABLE users IS 'Application users';
      COMMENT ON COLUMN users.name IS 'Full name of the user';
      COMMENT ON COLUMN users.email IS 'Unique email address';
      CREATE SEQUENCE IF NOT EXISTS orders_seq;
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY DEFAULT nextval('orders_seq'),
        user_id INTEGER REFERENCES users(id),
        total DECIMAL(10,2),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE VIEW IF NOT EXISTS name_list AS SELECT id, name FROM users;
      `,
      {}
    );
    await connector.executeSQL(
      `INSERT INTO users (name, email, age) VALUES
        ('John Doe', 'john@example.com', 30),
        ('Jane Smith', 'jane@example.com', 25),
        ('Bob Johnson', 'bob@example.com', 35)`,
      {}
    );
    await connector.executeSQL(
      `INSERT INTO orders (user_id, total) VALUES (1, 99.99), (1, 149.50), (2, 75.25)`,
      {}
    );
  }
}

const duckdbTest = new DuckDBIntegrationTest();

describe("DuckDB Connector Integration Tests", () => {
  duckdbTest.registerLifecycle();
  duckdbTest.createCommonTests();
  duckdbTest.createRandomSeedTest();
  // No createOffsetCountLimitTests: DuckDB has no MySQL-style `LIMIT offset, count`.

  describe("DuckDB-specific features", () => {
    const opened: DuckDBConnector[] = [];
    const files: string[] = [];

    afterEach(async () => {
      while (opened.length) await opened.pop()!.disconnect();
      for (const file of files.splice(0)) {
        fs.rmSync(file, { force: true });
        fs.rmSync(`${file}.wal`, { force: true });
      }
    });

    async function open(dsn: string, init?: string, readonly = false): Promise<DuckDBConnector> {
      const connector = new DuckDBConnector();
      await connector.connect(dsn, init, readonly ? { readonly: true } : undefined);
      opened.push(connector);
      return connector;
    }

    it("runs FROM-first, SUMMARIZE and DESCRIBE as read-only queries", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t AS SELECT range AS x FROM range(3)");
      const from = await c.executeSQL("FROM t SELECT count(*) AS n", { readonly: true });
      expect(Number(from.resultSets[0].rows[0].n)).toBe(3);
      const summarize = await c.executeSQL("SUMMARIZE t", { readonly: true });
      expect(summarize.resultSets[0].rows[0].column_name).toBe("x");
      const describe = await c.executeSQL("DESCRIBE t", { readonly: true });
      expect(describe.resultSets[0].rows[0].column_name).toBe("x");
    });

    it("refuses COPY, SET and ATTACH under options.readonly by the statement type DuckDB reports", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t(x INT)");
      for (const sql of [
        `COPY t TO '${path.join(os.tmpdir(), "dbhub_duckdb_copy.csv")}'`,
        "SET threads = 1",
        "ATTACH ':memory:' AS other",
      ]) {
        await expect(c.executeSQL(sql, { readonly: true })).rejects.toThrow(/not allowed in read-only mode/);
      }
      // The connection stays usable and writable afterwards.
      const insert = await c.executeSQL("INSERT INTO t VALUES (1)", {});
      expect(insert.resultSets[0].rowCount).toBe(1);
    });

    it("keeps 64-bit integers and decimals exact", async () => {
      const c = await open("duckdb:///:memory:");
      const result = await c.executeSQL(
        "SELECT 9007199254740993::BIGINT AS big, 170141183460469231731687303715884105727::HUGEINT AS huge, 1.10::DECIMAL(10,2) AS d",
        {}
      );
      expect(result.resultSets[0].rows[0]).toEqual({
        big: "9007199254740993",
        huge: "170141183460469231731687303715884105727",
        d: "1.10",
      });
    });

    it("returns the bytes of a BLOB, nested ones included, with and without max_rows", async () => {
      const c = await open("duckdb:///:memory:");
      const blob = "from_hex('00ff48')";
      const sql = `SELECT ${blob} AS b, ''::BLOB AS empty, NULL::BLOB AS missing, [${blob}, NULL] AS list,
        {'k': ${blob}} AS struct, MAP {'k': ${blob}} AS map, '\\x00\\xFFH' AS text FROM range(2)`;
      for (const maxRows of [undefined, 1]) {
        const { rows } = (await c.executeSQL(sql, { maxRows })).resultSets[0];
        expect(JSON.parse(createToolSuccessResponse(rows[0]).content[0].text).data).toEqual({
          b: "0x00ff48",
          empty: "0x",
          missing: null,
          list: ["0x00ff48", null],
          struct: { k: "0x00ff48" },
          map: [{ key: "k", value: "0x00ff48" }],
          text: "\\x00\\xFFH",
        });
      }
    });

    it("returns an INTERVAL as DuckDB's text, nested ones included", async () => {
      const manager = new ConnectorManager();
      await manager.start({ sources: [{ id: "duck", type: "duckdb", dsn: "duckdb:///:memory:" }] });
      try {
        const response = await liveToolHandler(manager, "duck", "execute_sql")(
          {
            sql: `SELECT INTERVAL '1 day 2 hours' AS span, INTERVAL '1 year 2 months' AS months,
              INTERVAL '0 seconds' AS zero, NULL::INTERVAL AS missing, [INTERVAL '90 minutes', NULL] AS list,
              {'k': INTERVAL '-3 days'} AS struct`,
          },
          null
        );
        expect(JSON.parse(response.content[0].text).data.statements[0].rows).toEqual([
          {
            span: "1 day 02:00:00",
            months: "1 year 2 months",
            zero: "00:00:00",
            missing: null,
            list: ["01:30:00", null],
            struct: { k: "-3 days" },
          },
        ]);
      } finally {
        await manager.disconnect();
      }
    });

    it("returns a FLOAT without the digits of its 64-bit form, nested ones included", async () => {
      const c = await open("duckdb:///:memory:");
      const result = await c.executeSQL(
        `SELECT 0.1::FLOAT AS tenth, 19.99::FLOAT AS price, -1234.5678::FLOAT AS negative, 16777216::FLOAT AS whole,
           1e30::FLOAT AS large, 1e-45::FLOAT AS smallest, 'nan'::FLOAT AS nan, NULL::FLOAT AS missing,
           [0.1::FLOAT, NULL] AS list, {'k': 0.7::FLOAT} AS struct, 0.1::FLOAT::DOUBLE AS wide,
           [0.1::FLOAT, NULL]::VARIANT AS variant_list,
           {'f': 0.1::FLOAT, 'd': 0.1::FLOAT::DOUBLE, 'm': MAP {'k': 0.7::FLOAT}}::VARIANT AS variant_struct`,
        {}
      );
      expect(result.resultSets[0].rows).toEqual([
        {
          tenth: 0.1,
          price: 19.99,
          negative: -1234.5677,
          whole: 16777216,
          large: 1e30,
          smallest: 1e-45,
          nan: "NaN",
          missing: null,
          list: [0.1, null],
          struct: { k: 0.7 },
          wide: 0.10000000149011612,
          variant_list: [0.1, null],
          variant_struct: { f: 0.1, d: 0.10000000149011612, m: [{ key: "k", value: 0.7 }] },
        },
      ]);
    });

    it("binds positional parameters", async () => {
      const c = await open("duckdb:///:memory:");
      const result = await c.executeSQL("SELECT ? + 1 AS v, ? AS s", {}, [41, "x"]);
      expect(result.resultSets[0].rows[0]).toEqual({ v: 42, s: "x" });
    });

    it("binds an array parameter as a list", async () => {
      const c = await open(
        "duckdb:///:memory:",
        "CREATE TABLE t(id INT, name VARCHAR); INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c')"
      );
      const byName = await c.executeSQL("SELECT id FROM t WHERE name = ANY(?) ORDER BY id", {}, [["a", "c"]]);
      expect(byName.resultSets[0].rows).toEqual([{ id: 1 }, { id: 3 }]);
      const byId = await c.executeSQL("SELECT name FROM t WHERE id IN (SELECT unnest(?)) AND name <> ?", {}, [[1, 2], "a"]);
      expect(byId.resultSets[0].rows).toEqual([{ name: "b" }]);
      const none = await c.executeSQL("SELECT id FROM t WHERE id = ANY(?)", {}, [[]]);
      expect(none.resultSets[0].rows).toEqual([]);
    });

    it.each([
      [[1, 2.5], "DOUBLE[]", [1, 2.5]],
      [[null, 1, 3000000000], "BIGINT[]", [null, "1", "3000000000"]],
      [[true, false], "BOOLEAN[]", [true, false]],
      [[["a"], []], "VARCHAR[][]", [["a"], []]],
    ])("types the list for the array parameter %j by all its elements", async (value, type, read) => {
      const c = await open("duckdb:///:memory:");
      const result = await c.executeSQL("SELECT v, typeof(v) AS type FROM (SELECT ? AS v)", {}, [value]);
      expect(result.resultSets[0].rows).toEqual([{ v: read, type }]);
    });

    it("rejects an array parameter of mixed types", async () => {
      const c = await open("duckdb:///:memory:");
      await expect(c.executeSQL("SELECT ? AS v", {}, [[1, "a"]])).rejects.toThrow(/array parameter must all be/);
    });

    it("rolls back a transaction a failed batch opened, so the connection stays usable", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t(id INT PRIMARY KEY); INSERT INTO t VALUES (1)");
      await expect(
        c.executeSQL("BEGIN TRANSACTION; INSERT INTO t VALUES (2); INSERT INTO t VALUES (1); COMMIT;", {})
      ).rejects.toThrow(/Duplicate key/);
      const count = await c.executeSQL("SELECT count(*) AS n FROM t", {});
      expect(Number(count.resultSets[0].rows[0].n)).toBe(1);
    });

    it("reports CREATE INDEX indexes, including expression keys, next to PRIMARY KEY and UNIQUE", async () => {
      const c = await open(
        "duckdb:///:memory:",
        `CREATE TABLE k(id INT PRIMARY KEY, email VARCHAR UNIQUE, "two words" INT);
         CREATE INDEX ix_expr ON k(lower(email), "two words")`
      );
      const { DuckDBConnection } = await import("@duckdb/node-api");
      const query = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
      let indexes;
      try {
        indexes = await c.getTableIndexes("k");
        expect(query).toHaveBeenCalledOnce();
      } finally {
        query.mockRestore();
      }
      await c.executeSQL("CREATE TABLE other (id INT UNIQUE); CREATE TABLE omitted (id INT UNIQUE)", {});
      expect(await c.getIndexNames("main", ["k", "other"])).toEqual(new Map([
        ["k", indexes.map(index => index.index_name)],
        ["other", ["other_id_key"]],
      ]));
      expect(indexes).toEqual([
        { index_name: "k_id_pkey", column_names: ["id"], is_unique: true, is_primary: true },
        { index_name: "k_email_key", column_names: ["email"], is_unique: true, is_primary: false },
        { index_name: "ix_expr", column_names: ["lower(email)", "two words"], is_unique: false, is_primary: false },
      ]);
    });

    it("reads column names in ordinal order for selected tables and views in one query", async () => {
      const c = await open("duckdb:///:memory:", `
        CREATE TABLE "a'b" (z INT, a VARCHAR);
        CREATE TABLE omitted (a INT);
        CREATE VIEW v AS SELECT a, z FROM "a'b";
      `);
      const { DuckDBConnection } = await import("@duckdb/node-api");
      const query = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
      try {
        expect(await c.getColumnNames("main", [])).toEqual(new Map());
        expect(await c.getColumnNames("main", ["a'b", "v"])).toEqual(new Map([
          ["a'b", ["z", "a"]], ["v", ["a", "z"]],
        ]));
        expect(query).toHaveBeenCalledOnce();
      } finally {
        query.mockRestore();
      }
    });

    it("reads column details for selected tables and views in one query, as it reads each alone", async () => {
      const c = await open("duckdb:///:memory:", `
        CREATE TABLE "a'b" (z INT NOT NULL DEFAULT 7, a VARCHAR);
        COMMENT ON COLUMN "a'b".a IS 'Note';
        CREATE TABLE omitted (a INT);
        CREATE VIEW v AS SELECT a, z FROM "a'b";
      `);
      const alone = { "a'b": await c.getTableSchema("a'b", "main"), v: await c.getTableSchema("v", "main") };
      expect(alone["a'b"]).toEqual([
        { column_name: "z", data_type: "INTEGER", is_nullable: "NO", column_default: "7", description: null },
        { column_name: "a", data_type: "VARCHAR", is_nullable: "YES", column_default: null, description: "Note" },
      ]);
      const { DuckDBConnection } = await import("@duckdb/node-api");
      const query = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
      try {
        expect(await c.getColumns("main", [])).toEqual(new Map());
        expect(await c.getColumns("main", ["a'b", "missing", "v"])).toEqual(new Map(Object.entries(alone)));
        expect(query).toHaveBeenCalledOnce();
      } finally {
        query.mockRestore();
      }
    });

    it("reports macros as functions", async () => {
      const c = await open("duckdb:///:memory:", "CREATE MACRO add1(a) AS a + 1; CREATE MACRO two_rows() AS TABLE SELECT 1 UNION ALL SELECT 2");
      expect(await c.getStoredProcedures(undefined, "function")).toEqual(["add1", "two_rows"]);
      expect(await c.getStoredProcedures(undefined, "procedure")).toEqual([]);
      expect(await c.getRoutineSummaries("main", "procedure")).toEqual([]);
      expect(await c.getRoutineSummaries("main", "function")).toEqual([
        { name: "add1", type: "function", language: "sql" },
        { name: "two_rows", type: "function", language: "sql", return_type: "TABLE" },
      ]);
      const detail = await c.getStoredProcedureDetail("add1");
      expect(detail).toMatchObject({ procedure_type: "function", parameter_list: "a", definition: "(a + 1)" });
      expect((await c.getStoredProcedureDetail("two_rows")).return_type).toBe("TABLE");
    });

    it("counts only tables in the selected schemas of the current database", async () => {
      const c = await open("duckdb:///:memory:", `
        CREATE SCHEMA "a'b"; CREATE TABLE "a'b".one(i INT); CREATE TABLE "a'b".two(i INT);
        CREATE VIEW "a'b".v AS SELECT 1; CREATE TABLE other(i INT);
        ATTACH ':memory:' AS aux; CREATE TABLE aux.extra(i INT)
      `);
      expect(await c.getTableCounts(["a'b"])).toEqual(new Map([["a'b", 2]]));
      expect(await c.getTableCounts(["main", "a'b"])).toEqual(new Map([["main", 1], ["a'b", 2]]));
    });

    it("lists schemas of the current database and scopes tables to them", async () => {
      const c = await open("duckdb:///:memory:", "CREATE SCHEMA s2; CREATE TABLE s2.inner_t(x INT); CREATE TABLE top_t(x INT)");
      expect(await c.getSchemas()).toEqual(["main", "s2"]);
      expect(await c.getTables()).toEqual(["top_t"]);
      expect(await c.getTables("s2")).toEqual(["inner_t"]);
    });

    it.each([
      ["an explicit schema", "app", "main"],
      ["the current schema", undefined, "app"],
      ["an empty schema", "", "app"],
    ] as const)("uses %s for catalog lookups", async (_label, schema, current) => {
      const c = await open(
        "duckdb:///:memory:",
        `CREATE SCHEMA app;
         CREATE TABLE app.items(code INTEGER PRIMARY KEY);
         INSERT INTO app.items VALUES (1), (2);
         COMMENT ON TABLE app.items IS 'Stock';
         CREATE VIEW app.stock AS SELECT * FROM app.items;
         CREATE MACRO app.twice(n) AS n * 2;
         SET schema = '${current}'`
      );

      expect(await c.getTables(schema)).toEqual(["items"]);
      expect(await c.getViews(schema)).toEqual(["stock"]);
      expect(await c.getTablesAndViews(schema)).toEqual({ tables: ["items"], views: ["stock"] });
      expect((await c.getTableSchema("items", schema)).map((col) => col.column_name)).toEqual(["code"]);
      expect(await c.getTableIndexes("items", schema)).toMatchObject([{ column_names: ["code"], is_primary: true }]);
      expect(await c.getTableComment("items", schema)).toBe("Stock");
      expect(await c.getTableRowCount("items", schema)).toBe(2);
      expect(await c.getStoredProcedures(schema)).toEqual(["twice"]);
      expect(await c.getStoredProcedureDetail("twice", schema)).toMatchObject({ parameter_list: "n" });
    });

    it("resolves the current schema in the table lookup itself", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE items(id INT)");
      const { DuckDBConnection } = await import("@duckdb/node-api");
      const query = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
      try {
        expect(await c.getTables()).toEqual(["items"]);
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        query.mockRestore();
      }
    });

    it("lists tables and views in name order with one catalog query", async () => {
      const c = await open("duckdb:///:memory:", `
        CREATE TABLE z(id INT); CREATE TABLE b(id INT);
        CREATE VIEW c AS SELECT * FROM z; CREATE VIEW a AS SELECT * FROM b
      `);
      const { DuckDBConnection } = await import("@duckdb/node-api");
      const query = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
      try {
        expect(await c.getTablesAndViews()).toEqual({ tables: ["b", "z"], views: ["a", "c"] });
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        query.mockRestore();
      }
    });

    it("reads an estimate and comment together and adds indexes only for full details", async () => {
      const c = await open("duckdb:///:memory:", `
        CREATE TABLE items(id INTEGER PRIMARY KEY, copy INTEGER GENERATED ALWAYS AS (id));
        COMMENT ON TABLE items IS 'Stock';
        CREATE VIEW inventory AS SELECT * FROM items;
        COMMENT ON VIEW inventory IS 'Inventory'
      `);
      const { DuckDBConnection } = await import("@duckdb/node-api");
      const query = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
      try {
        const summary = await c.getTableMetadata("items", "main", false);
        expect(summary).toEqual({ columnCount: 2, rowCount: 0, comment: "Stock", indexes: [] });
        expect(query).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0][0]).not.toContain("duckdb_views");
        query.mockClear();
        expect(await c.getRelationSummaries("main", "table")).toEqual([
          { name: "items", column_count: 2, row_count: 0, comment: "Stock" },
        ]);
        expect(await c.getRelationSummaries("main", "view")).toEqual([
          { name: "inventory", column_count: 2, comment: "Inventory" },
        ]);
        expect(query).toHaveBeenCalledTimes(2);
        expect(await c.getTableMetadata("items", "main", true)).toEqual({
          ...summary, indexes: await c.getTableIndexes("items"),
        });
        expect(await c.getTableMetadata("missing", "main", false)).toEqual({ rowCount: null, comment: null, indexes: [] });
        expect(await c.getTableComment("inventory")).toBe("Inventory");
      } finally {
        query.mockRestore();
      }
    });

    it("queues schema resolution and both index reads together with SQL calls", async () => {
      const c = await open(
        "duckdb:///:memory:",
        `CREATE TABLE items(id INT PRIMARY KEY, amount INT);
         CREATE INDEX by_amount ON items(amount);
         CREATE SCHEMA app;
         CREATE TABLE app.items(code INT PRIMARY KEY, price INT);
         CREATE INDEX by_price ON app.items(price)`
      );

      const [before, , app, , after] = await Promise.all([
        c.getTableIndexes("items"),
        c.executeSQL("DROP INDEX by_amount; SET schema = 'app'", {}),
        c.getTableIndexes("items"),
        c.executeSQL("SET schema = 'main'", {}),
        c.getTableIndexes("items"),
      ]);
      expect(before.map((index) => index.column_names)).toEqual([["id"], ["amount"]]);
      expect(app.map((index) => index.column_names)).toEqual([["code"], ["price"]]);
      expect(after.map((index) => index.column_names)).toEqual([["id"]]);
    });

    it("masks a failed macro lookup and continues the queue", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE items(id INT)");
      const missing = c.getStoredProcedureDetail("https://user:s3cret@h/missing");
      const tables = c.getTables();
      await expect(missing).rejects.toThrow(/Macro .* not found/);
      await expect(missing).rejects.not.toThrow(/s3cret/);
      expect(await tables).toEqual(["items"]);
    });

    it("returns the comment of a view", async () => {
      const connector = await open("duckdb:///:memory:");
      await connector.executeSQL(
        `CREATE SCHEMA app;
         CREATE VIEW app.adults AS SELECT 1 AS id;
         COMMENT ON VIEW app.adults IS 'Users aged 18 or older';
         CREATE VIEW app.minors AS SELECT 2 AS id;`,
        {}
      );
      expect(await connector.getTableComment("adults", "app")).toBe("Users aged 18 or older");
      expect(await connector.getTableComment("minors", "app")).toBeNull();
      expect(await connector.getTableComment("adults", "main")).toBeNull();
    });

    it("searches every schema of the database when none is given", async () => {
      const manager = new ConnectorManager();
      await manager.start({
        sources: [
          {
            id: "duck",
            type: "duckdb",
            dsn: "duckdb:///:memory:",
            init_script:
              "CREATE TABLE users(id INT); CREATE SCHEMA staging; CREATE TABLE staging.stg_users(raw_id INT); " +
              "CREATE VIEW staging.latest AS SELECT raw_id FROM staging.stg_users",
          },
        ],
      });
      try {
        const search = async (args: Record<string, string>) => {
          const response = await liveToolHandler(manager, "duck", "search_objects")(
            { pattern: "%", detail_level: "names", ...args },
            null
          );
          return JSON.parse(response.content[0].text).data.results;
        };

        expect(await search({ object_type: "schema" })).toEqual([{ name: "main" }, { name: "staging" }]);
        expect(await search({ object_type: "table" })).toEqual([
          { name: "users", schema: "main" },
          { name: "stg_users", schema: "staging" },
        ]);
        expect(await search({ object_type: "view" })).toEqual([{ name: "latest", schema: "staging" }]);
        expect(await search({ object_type: "column", pattern: "raw%" })).toEqual([
          { name: "raw_id", table: "stg_users", schema: "staging" },
          { name: "raw_id", table: "latest", schema: "staging" },
        ]);
        expect(await search({ object_type: "table", schema: "main" })).toEqual([{ name: "users", schema: "main" }]);
      } finally {
        await manager.disconnect();
      }
    });

    it("caps every query form at max_rows without materializing the rest", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t AS FROM range(10)");
      for (const sql of ["FROM range(100000000)", "TABLE t", "VALUES (1), (2), (3)", "SELECT * FROM t"]) {
        const result = await c.executeSQL(sql, { maxRows: 2 });
        expect(result.resultSets[0].rows).toHaveLength(2);
        expect(result.resultSets[0].truncated).toBe(true);
      }
      const exact = await c.executeSQL("FROM range(2)", { maxRows: 2 });
      expect(exact.resultSets[0].rows).toHaveLength(2);
      expect(exact.resultSets[0].truncated).toBeUndefined();
      const write = await c.executeSQL("INSERT INTO t FROM range(5)", { maxRows: 2 });
      expect(write.resultSets[0].rowCount).toBe(5);
    });

    it("never leaves a transaction open between calls", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t(x INT)");
      // Client A opens a transaction and leaves it open.
      await expect(c.executeSQL("BEGIN TRANSACTION; INSERT INTO t VALUES (1)", {})).rejects.toThrow(
        /left a transaction open/
      );
      await expect(c.executeSQL("START TRANSACTION; INSERT INTO t VALUES (2)", {})).rejects.toThrow(
        /left a transaction open/
      );
      // Client B's write is its own, and survives a later ROLLBACK by A.
      await c.executeSQL("INSERT INTO t VALUES (3)", {});
      await expect(c.executeSQL("ROLLBACK", {})).rejects.toThrow(/no transaction is active/);
      const rows = await c.executeSQL("SELECT x FROM t", { readonly: true });
      expect(rows.resultSets[0].rows).toEqual([{ x: 3 }]);
      // A complete transaction in one call commits.
      await c.executeSQL("BEGIN; INSERT INTO t VALUES (4); COMMIT", {});
      const count = await c.executeSQL("SELECT count(*) AS n FROM t", {});
      expect(Number(count.resultSets[0].rows[0].n)).toBe(2);
    });

    it("rolls back a failed START TRANSACTION batch", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t(id INT PRIMARY KEY); INSERT INTO t VALUES (1)");
      await expect(
        c.executeSQL("START TRANSACTION; INSERT INTO t VALUES (2); INSERT INTO t VALUES (1); COMMIT;", {})
      ).rejects.toThrow(/Duplicate key/);
      const count = await c.executeSQL("SELECT count(*) AS n FROM t", {});
      expect(Number(count.resultSets[0].rows[0].n)).toBe(1);
    });

    // The scripts below fail in DuckDB's parser, on a missing comma. A parser
    // error quotes the line back, literals included, which is what must be
    // masked. A script that parses and fails later (an unknown parameter, say)
    // is reported without its text, and to get that far DuckDB first downloads
    // the httpfs extension that owns `TYPE s3`, which took this test past its
    // timeout on a runner with an empty extension cache.
    it("masks the SQL literals of a failed init_script", async () => {
      const error = await open(
        "duckdb:///:memory:",
        "CREATE SECRET s (TYPE s3, KEY_ID 'AKIAEXAMPLE', SECRET 'sup3rs3cret' BOGUS 'x')"
      ).catch((e: Error) => e);
      expect(String(error)).toMatch(/init_script failed: Parser Error.*SECRET '\*+'/s);
      expect(String(error)).not.toMatch(/sup3rs3cret|AKIAEXAMPLE/);
      expect((error as Error).cause).toBeUndefined();
    });

    it("lets a running call finish before disconnect closes the connection", async () => {
      const c = new DuckDBConnector();
      await c.connect("duckdb:///:memory:");
      const query = c.executeSQL("SELECT count(*) AS n FROM range(20000000) a", {});
      const closed = c.disconnect();
      const result = await query;
      await closed;
      expect(Number(result.resultSets[0].rows[0].n)).toBe(20000000);
      await expect(c.executeSQL("SELECT 1", {})).rejects.toThrow(/Not connected/);
    });

    it("masks dollar-quoted, E'' and unterminated literals of a failed init_script", async () => {
      for (const script of [
        "CREATE SECRET s (TYPE s3, SECRET $$sup3rs3cret$$ BOGUS 1)",
        "CREATE SECRET s (TYPE s3, SECRET E'sup3rs3cret' BOGUS 1)",
        "CREATE SECRET s (TYPE s3, SECRET 'sup3rs3cret",
      ]) {
        const error = await open("duckdb:///:memory:", script).catch((e: Error) => e);
        expect(String(error)).toMatch(/init_script failed: Parser Error.*SECRET '\*+'/s);
        expect(String(error)).not.toMatch(/sup3rs3cret/);
      }
    });

    it.each([true, false])("masks a malformed remote URL in local path errors (readonly=%s)", async (readonly) => {
      const error = await open("duckdb:///https://user:s3cret@host/db.duckdb", undefined, readonly)
        .catch((e: Error) => e);
      expect(String(error)).toMatch(/does not exist/);
      expect(String(error)).not.toContain("s3cret");
      expect((error as Error).cause).toBeUndefined();
    });

    it("masks userinfo when resolving a relative path collapses URL slashes", async () => {
      const error = await open("duckdb:///./https://user:s3cret@host/db.duckdb", undefined, true)
        .catch((e: Error) => e);
      expect(String(error)).toMatch(/does not exist/);
      expect(String(error)).not.toContain("s3cret");
    });

    it("masks local paths in creation warnings and native open errors, without a raw cause", async () => {
      const file = tempDbPath() + ";password=s3cret";
      files.push(file);
      const warn = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const c = await open(`duckdb://${file}`);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("created a new"));
        expect(warn.mock.calls.flat().join(" ")).not.toContain("s3cret");
        await c.disconnect();
        opened.pop();
      } finally {
        warn.mockRestore();
      }
      fs.writeFileSync(file, "invalid database");
      const error = await open(`duckdb://${file}`).catch((e: Error) => e);
      expect(String(error)).toMatch(/Unable to open DuckDB database file/);
      expect(String(error)).not.toContain("s3cret");
      expect((error as Error).cause).toBeUndefined();
    });

    it("masks credentials in errors on a local source too", async () => {
      const c = await open("duckdb:///:memory:");
      const error = await c
        .executeSQL("SELECT error('GET https://user:s3cret@h/x.duckdb failed')", {})
        .catch((e: Error) => e);
      expect(String(error)).toMatch(/failed/);
      expect(String(error)).not.toMatch(/s3cret/);
      expect((error as Error).cause).toBeUndefined();
    });

    it("masks the SQL-escaped form of a remote target in errors", async () => {
      const c = await open("duckdb:///:memory:");
      (c as any).target = {
        kind: "remote", target: "postgres:password='sentinel secret'", scheme: "postgres", alias: "remote", readOnlyOnly: true,
      };
      const error = await c
        .executeSQL("SELECT error('ATTACH ''postgres:password=''''sentinel secret'''''' failed')", {})
        .catch((e: Error) => e);
      expect(String(error)).toMatch(/failed/);
      expect(String(error)).not.toMatch(/sentinel/);
      (c as any).target = { kind: "memory" };
    });

    it("masks credentials in query errors on a remote source, without the original as cause", async () => {
      const c = await open("duckdb:///:memory:");
      // Stand in for an attached remote target whose URL a failing read echoes.
      (c as any).target = {
        kind: "remote", target: "https://h/x.duckdb?sig=s3cret", scheme: "https", alias: "remote", readOnlyOnly: true,
      };
      const error = await c
        .executeSQL("SELECT error('GET https://h/x.duckdb?sig=s3cret failed')", {})
        .catch((e: Error) => e);
      expect(String(error)).toMatch(/sig=\*{8}/);
      expect(String(error)).not.toMatch(/s3cret/);
      expect((error as Error).cause).toBeUndefined();
      (c as any).target = { kind: "memory" };
    });

    it("refuses an init_script that leaves a transaction open", async () => {
      await expect(open("duckdb:///:memory:", "BEGIN; CREATE TABLE t(x INT)")).rejects.toThrow(
        /init_script left a transaction open/
      );
    });

    it("reports an init_script error as such on a file source, not as a failure to open it", async () => {
      const file = tempDbPath();
      files.push(file);
      const error = await open(`duckdb://${file}`, "SELEC 1").catch((e: Error) => e);
      expect(String(error)).toMatch(/syntax error/i);
      expect(String(error)).not.toMatch(/Unable to open DuckDB database file/);
    });

    it("classifies read-only calls before DuckDB binds them, EXPLAIN included", async () => {
      const c = await open("duckdb:///:memory:", "CREATE TABLE t(x INT)");
      for (const sql of ["EXPLAIN SELECT * FROM read_text('/etc/hosts')", "EXPLAIN SELECT * FROM '/etc/hosts'"]) {
        await expect(c.executeSQL(sql, { readonly: true })).rejects.toThrow(/not allowed in read-only mode/);
      }
      const plan = await c.executeSQL("EXPLAIN SELECT * FROM t", { readonly: true });
      expect(plan.resultSets[0].rows.length).toBeGreaterThan(0);
    });

    it("masks credentials in an attach error", async () => {
      const c = await open("duckdb:///:memory:");
      const error = await (c as any)
        .attachRemote(
          { kind: "remote", target: "/nonexistent/dir/x.duckdb?sig=s3cret", scheme: "file", alias: "remote", readOnlyOnly: true },
          false
        )
        .catch((e: Error) => e);
      // attachRemote itself rethrows; connect() is what sanitizes, so sanitize as it does.
      expect(String(error)).toMatch(/s3cret/);
      const { sanitizeRemoteError } = await import("../duckdb/index.js");
      const message = sanitizeRemoteError(error, {
        kind: "remote", target: "/nonexistent/dir/x.duckdb?sig=s3cret", scheme: "file", alias: "remote", readOnlyOnly: true,
      });
      expect(message).not.toMatch(/s3cret/);
      expect(message).toMatch(/sig=\*{8}/);
    });

    it("checks for views and macros before binding read-only queries on a mixed source", async () => {
      const file = tempDbPath();
      files.push(file);
      fs.writeFileSync(file, "fixture");
      const c = await open("duckdb:///:memory:", "ATTACH ':memory:' AS other");
      const readonly = { readonly: true };
      await c.executeSQL("SELECT 1", readonly);
      await c.executeSQL(`
        CREATE MACRO peek() AS TABLE SELECT * FROM read_text('${file}');
        CREATE TEMP MACRO get_content() AS (SELECT content FROM peek());
        CREATE VIEW other.main."File""View" AS SELECT * FROM read_text('${file}');
        CREATE TEMP VIEW wrapped AS SELECT * FROM peek()
      `, {});
      for (const sql of [
        "FROM peek()",
        "SELECT\u00a0$$x $$, content FROM peek()",
        'EXPLAIN SELECT * FROM main."Peek"()',
        "SELECT get_content()",
        'TABLE other.main."file""view"',
        "SELECT * FROM (FROM wrapped)",
      ]) {
        await expect(c.executeSQL(sql, readonly)).rejects.toThrow(/not allowed in read-only mode/);
      }
      const allowed = await c.executeSQL("SELECT 'peek' AS label FROM range(1) -- wrapped", readonly);
      expect(allowed.resultSets[0].rows).toEqual([{ label: "peek" }]);
      const writable = await c.executeSQL("SELECT content FROM peek()", {});
      expect(writable.resultSets[0].rows).toEqual([{ content: "fixture" }]);
      await c.executeSQL("DROP VIEW wrapped; CREATE TEMP TABLE wrapped AS SELECT 1 AS x", {});
      expect((await c.executeSQL("FROM wrapped", readonly)).resultSets[0].rows).toEqual([{ x: 1 }]);
    });

    it("keeps the original text and statement boundaries around Unicode whitespace", async () => {
      const c = await open("duckdb:///:memory:");
      const result = await c.executeSQL("SELECT\u00a0$$a;\u00a0b$$ AS x; SELECT 2 AS y", { readonly: true });
      expect(result.resultSets.map((set) => set.rows)).toEqual([[{ x: "a;\u00a0b" }], [{ y: 2 }]]);
    });

    it("distinguishes SQL keywords from quoted and qualified view names", async () => {
      const c = await open("duckdb:///:memory:", 'CREATE VIEW "select" AS SELECT 1; CREATE VIEW "from" AS SELECT 2');
      const readonly = { readonly: true };
      const rows = await c.executeSQL("SELECT 1 AS x FROM range(1)", readonly);
      expect(rows.resultSets[0].rows).toEqual([{ x: 1 }]);
      for (const sql of ['FROM "select"', 'FROM "from"', "FROM main.select", "SELECT * FROM main. /* comment */ from"]) {
        await expect(c.executeSQL(sql, readonly)).rejects.toThrow(/not allowed in read-only mode/);
      }
    });

    it("allows local views and macros when the engine disables external access", async () => {
      const c = await open("duckdb:///:memory:", "CREATE MACRO f() AS 42; CREATE VIEW v AS SELECT f() AS x", true);
      expect((await c.executeSQL("FROM v", { readonly: true })).resultSets[0].rows).toEqual([{ x: 42 }]);
    });

    it("locks down an in-memory source whose tools are all read-only", async () => {
      const c = await open(
        "duckdb:///:memory:",
        "CREATE MACRO peek() AS TABLE SELECT * FROM read_text('/etc/hosts')",
        true
      );
      await expect(c.executeSQL("FROM peek()", { readonly: true })).rejects.toThrow(/disabled by configuration/);
      await expect(c.executeSQL("SET threads = 1", {})).rejects.toThrow(/locked/);
    });

    describe("source-wide read-only (ConnectorConfig.readonly)", () => {
      it("opens the file READ_ONLY and cuts off filesystem access", async () => {
        const file = tempDbPath();
        files.push(file);
        const writer = await open(`duckdb://${file}`, "CREATE TABLE t AS SELECT 1 AS x");
        await writer.disconnect();
        opened.pop();

        const c = await open(`duckdb://${file}`, undefined, true);
        await expect(c.executeSQL("INSERT INTO t VALUES (2)", {})).rejects.toThrow(/read-only/);
        await expect(c.executeSQL("SELECT * FROM read_text('/etc/hosts')", {})).rejects.toThrow(
          /disabled by configuration/
        );
        await expect(c.executeSQL("SET threads = 1", {})).rejects.toThrow(/locked/);
        const rows = await c.executeSQL("SELECT x FROM t", {});
        expect(rows.resultSets[0].rows).toEqual([{ x: 1 }]);
      });

      it("refuses to create a missing file", async () => {
        const file = tempDbPath();
        await expect(open(`duckdb://${file}`, undefined, true)).rejects.toThrow(/does not exist/);
        expect(fs.existsSync(file)).toBe(false);
      });
    });

    it("attaches a remote-style target through DuckDB's ATTACH and makes it current", async () => {
      // A local file stands in for a remote target: the attach path is the
      // same code that serves quack:, s3:// and ducklake: targets.
      const file = tempDbPath();
      files.push(file);
      const writer = await open(
        `duckdb://${file}`,
        "CREATE TABLE remote_t AS SELECT 42 AS answer; CREATE VIEW remote_v AS SELECT * FROM remote_t"
      );
      await writer.disconnect();
      opened.pop();

      const c = await open(
        `duckdb://${pathToFileURL(file)}`,
        "CREATE TEMP MACRO peek() AS TABLE SELECT * FROM read_text('unavailable.txt')",
        true
      );
      expect(await c.getTables()).toEqual(["remote_t"]);
      const rows = await c.executeSQL("SELECT answer FROM remote_t", { readonly: true });
      expect(rows.resultSets[0].rows).toEqual([{ answer: 42 }]);
      await expect(c.executeSQL("FROM remote_v", { readonly: true })).rejects.toThrow(/not allowed in read-only mode/);
      await expect(c.executeSQL("FROM peek()", { readonly: true })).rejects.toThrow(/not allowed in read-only mode/);
      await expect(c.executeSQL("INSERT INTO remote_t VALUES (1)", {})).rejects.toThrow(/read-only/);
    });
  });
});

describe("parseIndexExpressions", () => {
  it("splits top-level keys and unquotes names and expressions", () => {
    expect(parseIndexExpressions("[a, \"b c\", '(lower(d))', '(coalesce(e, 0))']")).toEqual([
      "a",
      "b c",
      "lower(d)",
      "coalesce(e, 0)",
    ]);
    expect(parseIndexExpressions(null)).toEqual([]);
  });
});
