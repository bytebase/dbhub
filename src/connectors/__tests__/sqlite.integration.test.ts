import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import { SQLiteConnector, parseSqliteDsn } from "../sqlite/index.js";
import { ConnectorManager } from "../manager.js";
import { liveToolHandler } from "../../__fixtures__/helpers.js";
import {
  IntegrationTestBase,
  type TestContainer,
  type DatabaseTestConfig,
} from "./shared/integration-test-base.js";
import type { Connector } from "../interface.js";
import fs from "fs";
import path from "path";
import os from "os";

class SQLiteTestContainer implements TestContainer {
  constructor(private dbPath: string) {}

  getConnectionUri(): string {
    return `sqlite://${this.dbPath}`;
  }

  async stop(): Promise<void> {
    // Clean up the temporary database file
    if (this.dbPath !== ":memory:" && fs.existsSync(this.dbPath)) {
      try {
        // Add a small delay to ensure any file handles are fully released
        await new Promise((resolve) => setTimeout(resolve, 10));
        fs.unlinkSync(this.dbPath);
      } catch (error) {
        // Log but don't throw - cleanup failures shouldn't break tests
        console.warn(`Failed to cleanup database file ${this.dbPath}:`, error);
      }
    }
  }
}

it("reports a disconnected SQLite database consistently", async () => {
  const connector = new SQLiteConnector();
  const message = "Not connected to SQLite database";
  await expect(connector.getSchemas()).rejects.toThrow(message);
  await expect(connector.getTableSchema("t")).rejects.toThrow(message);
  await expect(connector.getStoredProcedures()).rejects.toThrow(message);
  await expect(connector.executeSQL("SELECT 1", {})).rejects.toThrow(message);
});

class SQLiteIntegrationTest extends IntegrationTestBase<SQLiteTestContainer> {
  constructor() {
    const config: DatabaseTestConfig = {
      expectedSchemas: ["main"], // SQLite uses 'main' as the default schema name
      expectedTables: ["users", "orders"],
      supportsStoredProcedures: false, // SQLite doesn't support stored procedures
      beginTransaction: "BEGIN TRANSACTION",
      readonlyWriteError: /readonly/i,
      connectStall: null,
      valueFormat: {
        // No date or time types: such values are stored as text or numbers.
        expressions: {
          date: null,
          timestamp: null,
          timestampMicros: null,
          instant: null,
          time: null,
          bigInteger: "9007199254740993",
          binary: "x'48656c6c6f'",
          nullDate: null,
        },
      },
      sessionState: [
        {
          state: "a pragma",
          change: "PRAGMA foreign_keys = ON",
          read: "SELECT foreign_keys AS v FROM pragma_foreign_keys",
          changed: "1",
          leftByWritableTool: true,
        },
        {
          state: "a temporary table",
          change: "CREATE TEMP TABLE dbhub_session_probe (id INTEGER)",
          read: "SELECT count(*) AS v FROM sqlite_temp_master WHERE name = 'dbhub_session_probe'",
          changed: "1",
          leftByWritableTool: true,
        },
      ],
    };
    super(config);
  }

  async createContainer(): Promise<SQLiteTestContainer> {
    // Create a temporary database file
    const tempDir = os.tmpdir();
    const dbPath = path.join(
      tempDir,
      `test_${Date.now()}_${Math.random().toString(36).substr(2, 9)}.db`
    );

    return new SQLiteTestContainer(dbPath);
  }

  createConnector(): Connector {
    return new SQLiteConnector();
  }

  async setupTestData(connector: Connector): Promise<void> {
    // Create users table
    await connector.executeSQL(
      `
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name VARCHAR(100) NOT NULL,
        email VARCHAR(100) UNIQUE NOT NULL,
        age INTEGER
      )
    `,
      {}
    );

    // Create orders table
    await connector.executeSQL(
      `
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id),
        total DECIMAL(10,2),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `,
      {}
    );

    // Insert test data
    await connector.executeSQL(
      `
      INSERT INTO users (name, email, age) VALUES 
      ('John Doe', 'john@example.com', 30),
      ('Jane Smith', 'jane@example.com', 25),
      ('Bob Johnson', 'bob@example.com', 35)
    `,
      {}
    );

    await connector.executeSQL(
      `
      INSERT INTO orders (user_id, total) VALUES 
      (1, 99.99),
      (1, 149.50),
      (2, 75.25)
    `,
      {}
    );
  }
}

const sqliteTest = new SQLiteIntegrationTest();

describe("SQLite Connector Integration Tests", () => {
  sqliteTest.registerLifecycle();

  sqliteTest.createCommonTests();
  sqliteTest.createOffsetCountLimitTests();

  describe("SQLite-specific Features", () => {
    const execute = (sql: string) => sqliteTest.connector.executeSQL(sql, {});

    it("should ignore comments after the last semicolon", async () => {
      await sqliteTest.connector.executeSQL("CREATE TABLE trailing_comment (id INTEGER)", {});
      const line = await sqliteTest.connector.executeSQL(
        "SELECT 1 AS ok;\n-- generated by report",
        {}
      );
      expect(line.resultSets).toHaveLength(1);
      expect(line.resultSets![0].rows).toEqual([{ ok: 1n }]);
      const block = await sqliteTest.connector.executeSQL(
        "CREATE TABLE trailing_comment_2 (a); /* done */",
        {}
      );
      expect(block.resultSets).toHaveLength(1);
      expect(await sqliteTest.connector.getTables()).toContain("trailing_comment_2");
    });

    it("should expose ATTACHed databases as schemas", async () => {
      const auxPath = path.join(
        os.tmpdir(),
        `aux_${Date.now()}_${Math.random().toString(36).substr(2, 9)}.db`
      );
      try {
        await sqliteTest.connector.executeSQL(
          `ATTACH DATABASE '${auxPath}' AS aux;
           CREATE TABLE aux.items (id INTEGER PRIMARY KEY, label TEXT);
           CREATE INDEX aux.items_label ON items (label);
           CREATE VIEW aux.item_labels AS SELECT label FROM aux.items`,
          {}
        );

        expect(await sqliteTest.connector.getSchemas()).toEqual(["main", "aux"]);
        expect(await sqliteTest.connector.getTables("aux")).toEqual(["items"]);
        expect(await sqliteTest.connector.getViews("aux")).toEqual(["item_labels"]);
        expect(await sqliteTest.connector.getTables("main")).not.toContain("items");
        expect(await sqliteTest.connector.getTables()).not.toContain("items");

        const columns = await sqliteTest.connector.getTableSchema("items", "aux");
        expect(columns.map((column) => column.column_name)).toEqual(["id", "label"]);
        const indexes = await sqliteTest.connector.getTableIndexes("items", "aux");
        expect(indexes.map((index) => index.index_name)).toContain("items_label");
      } finally {
        await sqliteTest.connector.executeSQL("DETACH DATABASE aux", {});
        fs.rmSync(auxPath, { force: true });
      }
    });

    it("should count the columns and rows of a table in a database attached with an empty name", async () => {
      const manager = new ConnectorManager();
      await manager.start({
        sources: [
          {
            id: "lite",
            type: "sqlite",
            dsn: "sqlite:///:memory:",
            init_script:
              "CREATE TABLE users (id INTEGER); INSERT INTO users VALUES (1); " +
              "ATTACH DATABASE ':memory:' AS \"\"; " +
              'CREATE TABLE "".users (id INTEGER, name TEXT); INSERT INTO "".users VALUES (1, NULL), (2, NULL)',
          },
        ],
      });
      try {
        const search = liveToolHandler(manager, "lite", "search_objects");
        // "summary" counts the columns in one read per schema, "full" reads each table on its own.
        for (const detail_level of ["summary", "full"]) {
          const response = await search({ object_type: "table", pattern: "users", detail_level }, null);
          expect(JSON.parse(response.content[0].text).data.results, detail_level).toMatchObject([
            { name: "users", schema: "main", column_count: 1, row_count: 1 },
            { name: "users", schema: "", column_count: 2, row_count: 2 },
          ]);
        }
      } finally {
        await manager.disconnect();
      }
    });

    it("uses catalog counts except for virtual tables and invalid views", async () => {
      const manager = new ConnectorManager();
      await manager.start({
        sources: [{
          id: "lite", type: "sqlite", dsn: "sqlite:///:memory:",
          init_script: `
            CREATE TABLE items (id INTEGER, doubled INTEGER GENERATED ALWAYS AS (id * 2));
            INSERT INTO items VALUES (1);
            CREATE VIRTUAL TABLE docs USING fts5(body);
            CREATE VIEW valid AS SELECT * FROM items;
            ATTACH DATABASE ':memory:' AS aux;
            CREATE VIEW aux.broken AS SELECT * FROM absent;
          `,
        }],
      });
      const schema = vi.spyOn(SQLiteConnector.prototype, "getTableSchema");
      try {
        const run = liveToolHandler(manager, "lite", "search_objects");
        const search = async (object_type: "table" | "view", pattern = "%") => {
          const reply = await run({ object_type, detail_level: "summary", pattern }, null);
          return JSON.parse(reply.content[0].text).data.results;
        };
        expect(await search("table", "items")).toMatchObject([{ name: "items", column_count: 2, row_count: 1 }]);
        expect(await search("view", "valid")).toMatchObject([{ name: "valid", column_count: 2 }]);
        expect(schema).not.toHaveBeenCalled();
        expect(await search("table")).toMatchObject([
          { name: "docs", column_count: 1, row_count: 0 }, { name: "items", column_count: 2, row_count: 1 },
        ]);
        expect(await search("view")).toMatchObject([
          { name: "valid", column_count: 2 }, { name: "broken", column_count: null },
        ]);
        expect(schema.mock.calls).toEqual([["docs", "main"], ["broken", "aux"]]);
      } finally {
        schema.mockRestore();
        await manager.disconnect();
      }
    });

    it("should include virtual and stored generated columns in table schemas", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE "line items" (
          id INTEGER PRIMARY KEY,
          qty INTEGER NOT NULL DEFAULT 1,
          subtotal REAL GENERATED ALWAYS AS (qty * price) VIRTUAL NOT NULL,
          price REAL NOT NULL,
          stored_total REAL GENERATED ALWAYS AS (qty * price) STORED
        );
        INSERT INTO "line items" (qty, price) VALUES (3, 12.5);
      `,
        {}
      );

      try {
        const result = await sqliteTest.connector.executeSQL('SELECT * FROM "line items"', {});
        expect(result.resultSets[0].rows[0].subtotal).toBe(37.5);
        expect(result.resultSets[0].rows[0].stored_total).toBe(37.5);

        const columns = await sqliteTest.connector.getTableSchema("line items", "main");
        expect(columns.map((column) => column.column_name)).toEqual([
          "id",
          "qty",
          "subtotal",
          "price",
          "stored_total",
        ]);
        expect(columns.find((column) => column.column_name === "subtotal")).toEqual({
          column_name: "subtotal",
          data_type: "REAL",
          is_nullable: "NO",
          column_default: null,
          description: null,
        });
        expect(columns.find((column) => column.column_name === "stored_total")).toEqual({
          column_name: "stored_total",
          data_type: "REAL",
          is_nullable: "YES",
          column_default: null,
          description: null,
        });
        expect(columns.find((column) => column.column_name === "qty")?.column_default).toBe("1");
      } finally {
        await sqliteTest.connector.executeSQL('DROP TABLE "line items"', {});
      }
    });

    it("should report a primary key column as nullable unless SQLite rejects NULL in it", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE pk_text (code TEXT PRIMARY KEY);
        CREATE TABLE pk_pair (a INTEGER, b TEXT, PRIMARY KEY (a, b));
        CREATE TABLE pk_rowid (id integer, PRIMARY KEY (id));
        CREATE TABLE pk_without_rowid (code TEXT PRIMARY KEY) WITHOUT ROWID;
        INSERT INTO pk_text VALUES (NULL);
        INSERT INTO pk_pair VALUES (NULL, NULL);
      `,
        {}
      );

      try {
        const nullability = async (table: string) =>
          (await sqliteTest.connector.getTableSchema(table, "main")).map(
            (column) => `${column.column_name}:${column.is_nullable}`
          );
        expect(await nullability("pk_text")).toEqual(["code:YES"]);
        expect(await nullability("pk_pair")).toEqual(["a:YES", "b:YES"]);
        expect(await nullability("pk_rowid")).toEqual(["id:NO"]);
        expect(await nullability("pk_without_rowid")).toEqual(["code:NO"]);
      } finally {
        await sqliteTest.connector.executeSQL(
          "DROP TABLE pk_text; DROP TABLE pk_pair; DROP TABLE pk_rowid; DROP TABLE pk_without_rowid",
          {}
        );
      }
    });

    it("should report each primary key once, as an index SQLite has when it has one", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE idx_rowid (id INTEGER PRIMARY KEY, v TEXT);
        CREATE TABLE idx_text (k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE idx_pair (a INTEGER, b TEXT, PRIMARY KEY (a, b));
        CREATE TABLE idx_without_rowid (code TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE idx_mixed (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT);
        CREATE INDEX idx_mixed_name ON idx_mixed (name);
        CREATE TABLE idx_none (v TEXT);
      `,
        {}
      );

      try {
        const indexes = (table: string) => sqliteTest.connector.getTableIndexes(table, "main");

        // A rowid alias has no SQLite index: the key is reported as one synthetic entry
        expect(await indexes("idx_rowid")).toEqual([
          { index_name: "PRIMARY KEY", column_names: ["id"], is_unique: true, is_primary: true },
        ]);

        // Other keys are backed by a sqlite_autoindex_* index, reported once and as primary
        expect(await indexes("idx_text")).toEqual([
          {
            index_name: "sqlite_autoindex_idx_text_1",
            column_names: ["k"],
            is_unique: true,
            is_primary: true,
          },
        ]);
        expect(await indexes("idx_pair")).toEqual([
          {
            index_name: "sqlite_autoindex_idx_pair_1",
            column_names: ["a", "b"],
            is_unique: true,
            is_primary: true,
          },
        ]);
        // Its index is in PRAGMA index_list but has no row in sqlite_master
        expect(await indexes("idx_without_rowid")).toEqual([
          {
            index_name: "sqlite_autoindex_idx_without_rowid_1",
            column_names: ["code"],
            is_unique: true,
            is_primary: true,
          },
        ]);

        const mixed = await indexes("idx_mixed");
        expect(mixed.map((index) => [index.index_name, index.is_primary]).sort()).toEqual([
          ["PRIMARY KEY", true],
          ["idx_mixed_name", false],
          ["sqlite_autoindex_idx_mixed_1", false],
        ]);

        expect(await indexes("idx_none")).toEqual([]);

        // No fabricated MySQL-style name, and every other name is a real index
        for (const table of ["idx_rowid", "idx_text", "idx_pair", "idx_mixed"]) {
          for (const index of await indexes(table)) {
            expect(index.index_name).not.toBe("PRIMARY");
            if (index.index_name === "PRIMARY KEY") continue;
            const found = await sqliteTest.connector.executeSQL(
              `SELECT name FROM sqlite_master WHERE type = 'index' AND name = '${index.index_name}'`,
              {}
            );
            expect(found.resultSets[0].rows).toHaveLength(1);
          }
        }
      } finally {
        await sqliteTest.connector.executeSQL(
          "DROP TABLE idx_rowid; DROP TABLE idx_text; DROP TABLE idx_pair; DROP TABLE idx_without_rowid; DROP TABLE idx_mixed; DROP TABLE idx_none",
          {}
        );
      }
    });

    it("should tell a rowid primary key from one SQLite keeps an index for", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE pk_unique_first (k TEXT UNIQUE PRIMARY KEY);
        CREATE TABLE pk_desc (id INTEGER PRIMARY KEY DESC, van TEXT);
        INSERT INTO pk_desc VALUES (NULL, 'dented white Berlingo'), (NULL, 'dented white Berlingo');
        CREATE TABLE pk_plus_unique (id INTEGER PRIMARY KEY, UNIQUE (id));
        CREATE TABLE pk_without_rowid (a TEXT, b INTEGER, PRIMARY KEY (b, a)) WITHOUT ROWID;
        CREATE VIEW pk_view AS SELECT * FROM pk_desc;
      `,
        {}
      );

      try {
        const summary = async (table: string) =>
          (await sqliteTest.connector.getTableIndexes(table, "main"))
            .map((index) => [index.index_name, index.column_names, index.is_primary])
            .sort();

        // One index serves both constraints: it is the primary key, reported once
        expect(await summary("pk_unique_first")).toEqual([
          ["sqlite_autoindex_pk_unique_first_1", ["k"], true],
        ]);
        // `INTEGER PRIMARY KEY DESC` is not a rowid alias, so it has a real index
        expect(await summary("pk_desc")).toEqual([["sqlite_autoindex_pk_desc_1", ["id"], true]]);
        const stored = await sqliteTest.connector.executeSQL("SELECT id, van FROM pk_desc", {});
        expect(stored.resultSets[0].rows).toEqual([
          { id: null, van: "dented white Berlingo" },
          { id: null, van: "dented white Berlingo" },
        ]);
        const [desc] = await sqliteTest.connector.getTableSchema("pk_desc", "main");
        expect(desc.is_nullable).toBe("YES");
        // A rowid alias with its own UNIQUE index: the index is real, but not the key
        expect(await summary("pk_plus_unique")).toEqual([
          ["PRIMARY KEY", ["id"], true],
          ["sqlite_autoindex_pk_plus_unique_1", ["id"], false],
        ]);
        const [alias] = await sqliteTest.connector.getTableSchema("pk_plus_unique", "main");
        expect(alias.is_nullable).toBe("NO");
        // Key columns come in key order, not table order
        expect(await summary("pk_without_rowid")).toEqual([
          ["sqlite_autoindex_pk_without_rowid_1", ["b", "a"], true],
        ]);
        expect(await summary("pk_view")).toEqual([]);
      } finally {
        await sqliteTest.connector.executeSQL(
          "DROP VIEW pk_view; DROP TABLE pk_unique_first; DROP TABLE pk_desc; DROP TABLE pk_plus_unique; DROP TABLE pk_without_rowid",
          {}
        );
      }
    });

    it("should name every key of an index, including one that is an expression", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE idx_keys (id INTEGER PRIMARY KEY, name TEXT, n INTEGER);
        CREATE INDEX idx_keys_expr ON idx_keys (lower(name), n);
        CREATE INDEX idx_keys_alias ON idx_keys (n, id);
      `,
        {}
      );

      try {
        const indexes = await sqliteTest.connector.getTableIndexes("idx_keys", "main");
        const columnsOf = (name: string) =>
          indexes.find((index) => index.index_name === name)?.column_names;

        expect(columnsOf("idx_keys_expr")).toEqual(["<expression>", "n"]);
        // The rowid alias is an ordinary named column when it is an index key
        expect(columnsOf("idx_keys_alias")).toEqual(["n", "id"]);
      } finally {
        await sqliteTest.connector.executeSQL("DROP TABLE idx_keys", {});
      }
    });

    it("should exclude hidden virtual-table columns from table schemas", async () => {
      await sqliteTest.connector.executeSQL(
        "CREATE VIRTUAL TABLE schema_fts USING fts5(title, content)",
        {}
      );

      try {
        const columns = await sqliteTest.connector.getTableSchema("schema_fts", "main");
        expect(columns.map((column) => column.column_name)).toEqual(["title", "content"]);
      } finally {
        await sqliteTest.connector.executeSQL("DROP TABLE schema_fts", {});
      }
    });

    it("should leave the shadow tables of a virtual table out of the table list", async () => {
      await sqliteTest.connector.executeSQL(
        `
        ATTACH DATABASE ':memory:' AS Search;
        CREATE TABLE search.notes_data (id INTEGER PRIMARY KEY);
        CREATE VIRTUAL TABLE search.areas USING rtree(id, min_x, max_x);
        CREATE VIRTUAL TABLE notes USING fts5(title, body);
        CREATE TABLE notes_archive (id INTEGER PRIMARY KEY);
        CREATE TABLE pragma_table_list (id INTEGER PRIMARY KEY);
        `,
        {}
      );

      try {
        const tables = await sqliteTest.connector.getTables();
        expect(tables).toContain("pragma_table_list");
        expect(tables.filter((table) => table.startsWith("notes"))).toEqual(["notes", "notes_archive"]);
        expect(await sqliteTest.connector.getTables("main")).toEqual(tables);
        // An ordinary table that has the name of another database's shadow table
        expect(await sqliteTest.connector.getTables("Search")).toEqual(["areas", "notes_data"]);
        // SQLite does not tell the case of a database name apart
        expect(await sqliteTest.connector.getTables("search")).toEqual(["areas", "notes_data"]);
      } finally {
        await sqliteTest.connector.executeSQL(
          "DETACH DATABASE search; DROP TABLE pragma_table_list; DROP TABLE notes_archive; DROP TABLE notes",
          {}
        );
      }
    });

    it("should list an ordinary table attached after a virtual table that could own it", async () => {
      // SQLite labels Search.blog_notes_data as shadow here, although blog_notes is
      // in main. The name of the R*Tree is only the start of blog_notes.
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-sqlite-shadow-"));
      const attachedPath = path.join(workDir, "ordinary.db");
      const attached = new SQLiteConnector();
      const connector = new SQLiteConnector();
      try {
        await attached.connect(`sqlite:///${attachedPath}`);
        await attached.executeSQL(
          `
          CREATE TABLE blog_notes_data (id INTEGER PRIMARY KEY);
          CREATE VIRTUAL TABLE blog USING rtree(id, min_x, max_x);
          CREATE VIRTUAL TABLE Blog_Areas USING rtree(id, min_x, max_x);
          `,
          {}
        );
        await attached.disconnect();

        await connector.connect("sqlite:///:memory:");
        await connector.executeSQL("CREATE VIRTUAL TABLE main.blog_notes USING fts5(title, body)", {});
        await connector.executeSQL(`ATTACH DATABASE '${attachedPath}' AS Search`, {});
        expect(await connector.getTables("Search")).toEqual(["Blog_Areas", "blog", "blog_notes_data"]);
        expect(await connector.getTables("main")).toEqual(["blog_notes"]);
      } finally {
        await attached.disconnect();
        await connector.disconnect();
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("should read only the attached database when its name is empty", async () => {
      await sqliteTest.connector.executeSQL(
        `
        ATTACH DATABASE ':memory:' AS "";
        CREATE TABLE "".users (code TEXT);
        CREATE INDEX "".users_code ON users (code);
        CREATE VIEW "".codes AS SELECT code FROM users;
        CREATE VIRTUAL TABLE "".areas USING rtree(id, min_x, max_x);
        `,
        {}
      );

      try {
        const { connector } = sqliteTest;
        expect(await connector.getSchemas()).toContain("");
        expect(await connector.getTables("")).toEqual(["areas", "users"]);
        expect(await connector.getViews("")).toEqual(["codes"]);
        // main has a table named users too
        expect((await connector.getTableSchema("users", "")).map((column) => column.column_name)).toEqual(["code"]);
        expect((await connector.getTableIndexes("users", "")).map((index) => index.index_name)).toEqual(["users_code"]);
      } finally {
        await sqliteTest.connector.executeSQL('DETACH DATABASE ""', {});
      }
    });

    it("should keep SQLite's order of the table names in a UTF-16 database", async () => {
      const connector = new SQLiteConnector();
      await connector.connect("sqlite:///:memory:");
      try {
        await connector.executeSQL(
          `
          PRAGMA encoding = 'UTF-16le';
          CREATE TABLE a (id INTEGER);
          CREATE TABLE 中 (id INTEGER);
          `,
          {}
        );
        expect(await connector.getTables()).toEqual(["中", "a"]);
      } finally {
        await connector.disconnect();
      }
    });

    it("should list tables and views starting with sqlite without treating underscore as a LIKE wildcard", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE sqlitefoo (id INTEGER PRIMARY KEY);
        CREATE TABLE sqlite1_metrics (id INTEGER PRIMARY KEY);
        CREATE VIEW sqlitebar AS SELECT id FROM sqlitefoo;
        `,
        {}
      );

      try {
        const tables = await sqliteTest.connector.getTables();
        expect(tables).toContain("sqlitefoo");
        expect(tables).toContain("sqlite1_metrics");
        expect(tables).not.toContain("sqlite_sequence");

        const views = await sqliteTest.connector.getViews();
        expect(views).toContain("sqlitebar");
      } finally {
        await sqliteTest.connector.executeSQL(
          "DROP VIEW sqlitebar; DROP TABLE sqlite1_metrics; DROP TABLE sqlitefoo",
          {}
        );
      }
    });

    it("should report affected rowCount for CTE-prefixed DML while returning rows for CTE SELECT and RETURNING", async () => {
      await execute("CREATE TABLE cte_dml (a INTEGER)");
      try {
        const statements: [sql: string, rowCount: number, rows?: { a: bigint }[]][] = [
          ["WITH c AS (SELECT 2 AS a) INSERT INTO cte_dml(a) SELECT a FROM c", 1],
          [
            "WITH RECURSIVE c(x) AS (SELECT 10 UNION ALL SELECT x + 1 FROM c WHERE x < 12) " +
              "INSERT INTO cte_dml(a) SELECT x FROM c",
            3,
          ],
          [
            "WITH target AS MATERIALIZED (SELECT 10 AS v) UPDATE cte_dml SET a = 99 WHERE a IN (SELECT v FROM target)",
            1,
          ],
          ["WITH target AS (SELECT 99 AS v) DELETE FROM cte_dml WHERE a IN (SELECT v FROM target)", 1],
          ["WITH c AS (SELECT 77 AS a) INSERT INTO cte_dml(a) SELECT a FROM c RETURNING a", 1, [{ a: 77n }]],
          [
            "WITH c AS (SELECT a FROM cte_dml ORDER BY a) SELECT a FROM c",
            4,
            [{ a: 2n }, { a: 11n }, { a: 12n }, { a: 77n }],
          ],
        ];
        for (const [sql, rowCount, rows = []] of statements) {
          const { resultSets } = await execute(sql);
          expect(resultSets[0].rows, sql).toEqual(rows);
          expect(resultSets[0].rowCount, sql).toBe(rowCount);
        }
      } finally {
        await execute("DROP TABLE cte_dml");
      }
    });

    it("should report affected rowCount for CTE-prefixed DML whatever the CTE is named", async () => {
      await execute("CREATE TABLE cte_names (a INTEGER)");

      try {
        const statements = [
          `WITH "my cte" AS (SELECT 1 AS a) INSERT INTO cte_names(a) SELECT a FROM "my cte"`,
          "WITH [my cte] AS (SELECT 2 AS a) INSERT INTO cte_names(a) SELECT a FROM [my cte]",
          "WITH `my cte` AS (SELECT 3 AS a) INSERT INTO cte_names(a) SELECT a FROM `my cte`",
          "WITH données AS (SELECT 4 AS a) INSERT INTO cte_names(a) SELECT a FROM données",
          `WITH "as" AS (SELECT 5 AS a), b("x y") AS NOT MATERIALIZED (SELECT 6) INSERT INTO cte_names(a) SELECT a FROM "as" UNION ALL SELECT "x y" FROM b`,
        ];
        const counts: number[] = [];
        for (const statement of statements) {
          const result = await execute(statement);
          expect(result.resultSets[0].rows).toEqual([]);
          counts.push(result.resultSets[0].rowCount);
        }
        expect(counts).toEqual([1, 1, 1, 1, 2]);

        const del = await execute(
          `WITH "to go" AS (SELECT a FROM cte_names WHERE a > 2) DELETE FROM cte_names WHERE a IN (SELECT a FROM "to go")`
        );
        expect(del.resultSets[0].rowCount).toBe(4);
      } finally {
        await execute("DROP TABLE cte_names");
      }
    });

    it("keeps BLOB bytes distinct from text, numbers and NULL", async () => {
      const result = await sqliteTest.connector.executeSQL(
        `CREATE TEMP TABLE types_test (bytes BLOB, text_val TEXT, int_val INTEGER, real_val REAL, missing TEXT);
         INSERT INTO types_test VALUES (X'00FF48', '0x00ff48', 42, 3.14159, NULL);
         SELECT * FROM types_test`,
        {}
      );
      expect(result.resultSets.at(-1)!.rows).toEqual([{
        bytes: new Uint8Array([0, 255, 72]),
        text_val: "0x00ff48",
        int_val: 42n,
        real_val: 3.14159,
        missing: null,
      }]);
    });

    it("should return rows for value-reporting pragmas that no keyword list names", async () => {
      const version = await sqliteTest.connector.executeSQL("PRAGMA user_version", {});
      expect(version.resultSets[0].rows).toHaveLength(1);
      expect(Number(version.resultSets[0].rows[0].user_version)).toBe(0);

      // table_xinfo is what the connector's own getTableSchema reads
      const xinfo = await sqliteTest.connector.executeSQL("PRAGMA table_xinfo(users)", {});
      expect(xinfo.resultSets[0].rows.map((row) => row.name)).toContain("email");

      // ...and in a batch, alongside a pragma that reports nothing
      const batch = await sqliteTest.connector.executeSQL(
        "PRAGMA foreign_keys = ON; PRAGMA foreign_keys; PRAGMA database_list",
        {}
      );
      expect(batch.resultSets[0].rows).toEqual([]);
      expect(Number(batch.resultSets[1].rows[0].foreign_keys)).toBe(1);
      expect(batch.resultSets[2].rows[0].name).toBe("main");
    });

    describe("RETURNING clauses", () => {
      const countRows = async (where: string): Promise<number> => {
        const result = await sqliteTest.connector.executeSQL(
          `SELECT COUNT(*) AS c FROM users WHERE ${where}`,
          {}
        );
        return Number(result.resultSets[0].rows[0].c);
      };

      // Runs the assertions against whatever runtime the connector sees; each
      // write must happen exactly once and hand back its RETURNING rows.
      const expectReturningRows = async (tag: string) => {
        const single = await sqliteTest.connector.executeSQL(
          `INSERT INTO users (name, email, age) VALUES ('ret-${tag}', 'ret-${tag}@example.com', 41) RETURNING name, age`,
          {}
        );
        expect(single.resultSets).toHaveLength(1);
        expect(single.resultSets[0].rows).toHaveLength(1);
        expect(single.resultSets[0].rows[0].name).toBe(`ret-${tag}`);
        expect(Number(single.resultSets[0].rows[0].age)).toBe(41);
        expect(single.resultSets[0].rowCount).toBe(1);
        expect(await countRows(`email = 'ret-${tag}@example.com'`)).toBe(1);

        const batch = await sqliteTest.connector.executeSQL(
          `INSERT INTO users (name, email, age) VALUES ('batch-${tag}', 'batch-${tag}@example.com', 20) RETURNING name;
           UPDATE users SET age = age + 1 WHERE email = 'batch-${tag}@example.com' RETURNING age;
           DELETE FROM users WHERE email = 'ret-${tag}@example.com' RETURNING email;
           UPDATE users SET age = age + 1 WHERE email = 'batch-${tag}@example.com'`,
          {}
        );
        expect(batch.resultSets).toHaveLength(4);
        expect(batch.resultSets[0].rows.map((row) => row.name)).toEqual([`batch-${tag}`]);
        // 20 + 1: the UPDATE ran once before its row was read back
        expect(batch.resultSets[1].rows.map((row) => Number(row.age))).toEqual([21]);
        expect(batch.resultSets[2].rows.map((row) => row.email)).toEqual([
          `ret-${tag}@example.com`,
        ]);
        // No RETURNING: no rows, and rowCount is the number of rows changed
        expect(batch.resultSets[3].rows).toEqual([]);
        expect(batch.resultSets[3].rowCount).toBe(1);

        expect(await countRows(`email = 'ret-${tag}@example.com'`)).toBe(0);
        expect(await countRows(`email = 'batch-${tag}@example.com'`)).toBe(1);
        // Two UPDATEs, each applied exactly once
        const age = await sqliteTest.connector.executeSQL(
          `SELECT age FROM users WHERE email = 'batch-${tag}@example.com'`,
          {}
        );
        expect(Number(age.resultSets[0].rows[0].age)).toBe(22);
      };

      it("should return the rows of INSERT / UPDATE / DELETE ... RETURNING, single and batched", async () => {
        await expectReturningRows("native");
      });

      it("should do the same on a runtime without StatementSync.columns() (Node 22.5 - 22.16)", async () => {
        // Hide columns() the way an older runtime lacks it, so readRows()
        // takes its fallback path.
        const statement = (sqliteTest.connector as any).db.prepare("SELECT 1");
        const prototype = Object.getPrototypeOf(statement);
        const original = Object.getOwnPropertyDescriptor(prototype, "columns");
        Object.defineProperty(prototype, "columns", {
          value: undefined,
          configurable: true,
          writable: true,
        });
        try {
          expect(typeof (sqliteTest.connector as any).db.prepare("SELECT 1").columns).toBe(
            "undefined"
          );
          await expectReturningRows("fallback");

          // A word inside a string, comment or quoted identifier is not the keyword
          const plain = await sqliteTest.connector.executeSQL(
            `UPDATE users SET name = 'returning' WHERE email = 'batch-fallback@example.com' -- returning`,
            {}
          );
          expect(plain.resultSets[0].rows).toEqual([]);
          expect(plain.resultSets[0].rowCount).toBe(1);

          // Writes, DDL and queries are still told apart without columns()
          const mixed = await sqliteTest.connector.executeSQL(
            `CREATE TABLE fallback_counts (a INTEGER);
             WITH "my cte" AS (SELECT 1 AS a UNION ALL SELECT 2) INSERT INTO fallback_counts(a) SELECT a FROM "my cte";
             CREATE INDEX fallback_counts_a ON fallback_counts (a);
             SELECT a FROM fallback_counts WHERE a > 100;
             DROP TABLE fallback_counts`,
            {}
          );
          expect(mixed.resultSets.map((resultSet) => resultSet.rowCount)).toEqual([0, 2, 0, 0, 0]);
        } finally {
          if (original) {
            Object.defineProperty(prototype, "columns", original);
          } else {
            delete prototype.columns;
          }
        }
      });
    });

    it("should execute multi-statement batches in source order", async () => {
      await sqliteTest.connector.executeSQL(
        `
        CREATE TABLE order_check (a INTEGER);
        INSERT INTO order_check VALUES (1), (2), (3);
      `,
        {}
      );

      const result = await sqliteTest.connector.executeSQL(
        `
        SELECT a AS before_delete FROM order_check ORDER BY a;
        DELETE FROM order_check;
        SELECT COUNT(*) AS after_delete FROM order_check;
      `,
        { maxRows: 2 }
      );

      expect(result.resultSets.map((rs) => rs.sql)).toEqual([
        "SELECT a AS before_delete FROM order_check ORDER BY a",
        "DELETE FROM order_check",
        "SELECT COUNT(*) AS after_delete FROM order_check",
      ]);
      // maxRows caps the SELECT (which still reports the statement as it was
      // written, above) and leaves the write that shares its batch alone
      expect(result.resultSets[0].rows.map((row) => Number(row.before_delete))).toEqual([1, 2]);
      expect(result.resultSets[0].truncated).toBe(true);
      expect(result.resultSets[1].rowCount).toBe(3);
      expect(Number(result.resultSets[2].rows[0].after_delete)).toBe(0);

      await sqliteTest.connector.executeSQL("DROP TABLE order_check", {});
    });

    it('should create a trigger whose body holds several statements', async () => {
      // The trigger text is what `sqlite-utils enable-fts --create-triggers` writes:
      // its BEGIN ... END body has its own semicolons and must reach SQLite whole.
      const result = await sqliteTest.connector.executeSQL(`
        CREATE TABLE trigger_docs (id INTEGER PRIMARY KEY, body TEXT);
        CREATE TABLE trigger_log (note TEXT);
        CREATE TRIGGER trigger_docs_ai AFTER INSERT ON trigger_docs BEGIN
          INSERT INTO trigger_log (note) VALUES ('inserted; END;');
          INSERT INTO trigger_log (note) SELECT CASE WHEN new.body IS NULL THEN 'empty' ELSE new.body END;
        END;
        INSERT INTO trigger_docs (body) VALUES ('hello');
        SELECT note FROM trigger_log ORDER BY rowid;
      `, {});

      expect(result.resultSets).toHaveLength(5);
      expect(result.resultSets[2].sql).toMatch(/^CREATE TRIGGER trigger_docs_ai[\s\S]*END$/);
      expect(result.resultSets[4].rows.map((row) => row.note)).toEqual(['inserted; END;', 'hello']);

      await sqliteTest.connector.executeSQL('DROP TABLE trigger_docs; DROP TABLE trigger_log', {});
    });

    describe.each([
      ["with DatabaseSync.isTransaction", false],
      ["on a runtime without DatabaseSync.isTransaction (Node 22.5 - 22.15)", true],
    ])("a batch that fails inside a transaction, %s", (_runtime, hideIsTransaction) => {
      const countRows = async () => {
        const result = await execute("SELECT COUNT(*) AS n FROM tx_check");
        return Number(result.resultSets[0].rows[0].n);
      };

      beforeEach(async () => {
        if (hideIsTransaction) {
          // node:sqlite defines isTransaction as a non-configurable own property of
          // each connection, so stand in for an older runtime at the connector's seam.
          vi.spyOn(sqliteTest.connector as any, "nativeInTransaction").mockReturnValue(undefined);
        }
        await execute("CREATE TABLE tx_check (a INTEGER); INSERT INTO tx_check VALUES (1)");
      });

      afterEach(async () => {
        vi.restoreAllMocks();
        await execute("DROP TABLE tx_check");
      });

      const callerWrite = "BEGIN; INSERT INTO tx_check VALUES (2)";
      const failBatch = (sql: string) =>
        expect(execute(`${sql}; SELECT * FROM no_such_table`)).rejects.toThrow(/no such table/);

      // Only writes committed before the failing transaction should survive.
      it.each([
        // [earlier call, batch before the failing SELECT, surviving row count]
        ["", "BEGIN; INSERT INTO tx_check VALUES (2)", 1],
        ["", "SAVEPOINT s; INSERT INTO tx_check VALUES (2)", 1],
        ["", "BEGIN; SAVEPOINT s; INSERT INTO tx_check VALUES (2); ROLLBACK TO s; INSERT INTO tx_check VALUES (3)", 1],
        [callerWrite, "COMMIT; BEGIN; INSERT INTO tx_check VALUES (3)", 2],
        [callerWrite, "COMMIT; SAVEPOINT s; INSERT INTO tx_check VALUES (3)", 2],
        ["SAVEPOINT old", "RELEASE old; SAVEPOINT fresh; INSERT INTO tx_check VALUES (2)", 1],
      ])("after %j, rolls back the transaction opened by %j", async (earlier, batch, rows) => {
        if (earlier) await execute(earlier);
        await failBatch(batch);
        expect(await countRows()).toBe(rows);
        // A new transaction can start on the same connection.
        await execute("BEGIN");
        await execute("ROLLBACK");
      });

      it.each([
        ["BEGIN", "INSERT INTO tx_check VALUES (2)", 2],
        [callerWrite, "SAVEPOINT s; INSERT INTO tx_check VALUES (3)", 3],
      ])("keeps the caller's %j open when %j fails", async (earlier, batch, rows) => {
        await execute(earlier);
        await failBatch(batch);
        expect(await countRows()).toBe(rows);
        await execute("ROLLBACK");
        expect(await countRows()).toBe(1);
      });

      it("keeps defer_foreign_keys set by an earlier call", async () => {
        await execute(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE fk_parent (id INTEGER PRIMARY KEY);
          CREATE TABLE fk_child (parent_id INTEGER REFERENCES fk_parent(id))`);
        try {
          await execute("PRAGMA defer_foreign_keys = ON");
          await execute("BEGIN; INSERT INTO fk_child VALUES (1); INSERT INTO fk_parent VALUES (1); COMMIT");
          const result = await execute("SELECT COUNT(*) AS n FROM fk_child");
          expect(Number(result.resultSets[0].rows[0].n)).toBe(1);
        } finally {
          await execute("DROP TABLE fk_child; DROP TABLE fk_parent; PRAGMA foreign_keys = OFF");
        }
      });
    });

    it('should return rows and apply maxRows to a query introduced by a comment', async () => {
      // SQLite picks all() vs run() by leading keyword; a leading comment
      // used to send a SELECT down the run() path and discard its rows.
      const result = await sqliteTest.connector.executeSQL(
        "-- dbhub attribution tag\nSELECT name FROM users ORDER BY name",
        { maxRows: 2 }
      );

      expect(result.resultSets[0].rows).toHaveLength(2);
      expect(result.resultSets[0].truncated).toBe(true);
    });

    it("reads change counters only for possible writes and shares them between consecutive writes", async () => {
      const counters = vi.spyOn(sqliteTest.connector as any, "changeCounters");
      try {
        await execute("SELECT 1; SELECT 2");
        expect(counters).not.toHaveBeenCalled();
        const { resultSets } = await execute(
          "CREATE TEMP TABLE bookkeeping(i); INSERT INTO bookkeeping VALUES (1); " +
          "UPDATE bookkeeping SET i = 2; SELECT i FROM bookkeeping; DELETE FROM bookkeeping; DROP TABLE bookkeeping"
        );
        expect(resultSets.map(set => set.rowCount)).toEqual([0, 1, 1, 1, 1, 0]);
        expect(counters).toHaveBeenCalledTimes(5);
      } finally {
        counters.mockRestore();
      }
    });

    describe("rowCount for DDL statements (bytebase/dbhub#568)", () => {
      // SQLite's changes() can still report the previous INSERT after DDL.
      const rowCounts = async (sql: string) => {
        const { resultSets } = await execute(sql);
        return resultSets.map((set) => set.rowCount);
      };

      it.each([
        ["CREATE INDEX ddl_idx ON ddl_test (name)", [0]],
        ["DROP TABLE ddl_test", [0]],
        ["INSERT INTO ddl_test VALUES ('d'); CREATE TABLE ddl_copy (id INTEGER)", [1, 0]],
      ])("does not carry an INSERT count into %s", async (sql, expected) => {
        await execute("CREATE TABLE ddl_test (name TEXT)");
        try {
          await execute("INSERT INTO ddl_test VALUES ('a'), ('b'), ('c')");
          expect(await rowCounts(sql)).toEqual(expected);
        } finally {
          await execute("DROP TABLE IF EXISTS ddl_test; DROP TABLE IF EXISTS ddl_copy");
        }
      });

      it("counts an INSERT after DDL", async () => {
        await execute("CREATE TABLE ddl_test (name TEXT)");
        try {
          await execute("CREATE INDEX ddl_idx ON ddl_test (name)");
          await execute("DROP INDEX ddl_idx");
          await execute("ALTER TABLE ddl_test ADD COLUMN age INTEGER");
          expect(await rowCounts("INSERT INTO ddl_test (name) VALUES ('x')")).toEqual([1]);
        } finally {
          await execute("DROP TABLE ddl_test");
        }
      });

      it("should report rowCount: 0 for every statement that changes no rows", async () => {
        await execute("CREATE TABLE no_rows (id INTEGER, name TEXT)");

        try {
          const counts = await rowCounts(`
            INSERT INTO no_rows (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c');
            CREATE TABLE no_rows_copy AS SELECT * FROM no_rows;
            ALTER TABLE no_rows_copy RENAME COLUMN name TO label;
            ANALYZE;
            PRAGMA user_version = 7;
            BEGIN;
            UPDATE no_rows SET name = 'z' WHERE id = 99;
            COMMIT;
            DROP TABLE no_rows_copy`);
          expect(counts).toEqual([3, 0, 0, 0, 0, 0, 0, 0, 0]);
        } finally {
          await execute(
            "PRAGMA user_version = 0; DROP TABLE IF EXISTS no_rows_copy; DROP TABLE no_rows"
          );
        }
      });

      it("should report rowCount: 0 for DDL that makes SQLite write rows on its behalf", async () => {
        // Creating an FTS5 table fills its shadow tables
        const counts = await rowCounts(`
          CREATE TABLE ddl_writes (id INTEGER);
          INSERT INTO ddl_writes VALUES (1), (2), (3);
          CREATE VIRTUAL TABLE ddl_fts USING fts5(body);
          INSERT INTO ddl_fts (body) VALUES ('one two'), ('three four');
          DELETE FROM ddl_fts WHERE rowid = 1;
          DROP TABLE ddl_fts;
          DROP TABLE ddl_writes`);
        expect(counts).toEqual([0, 3, 0, 2, 1, 0, 0]);
      });

      it("reports zero for DROP TABLE even when deletes cascade", async () => {
        // Dropping a parent table deletes its rows, which cascades to the children
        try {
          const cascade = await execute(
            `PRAGMA foreign_keys = ON;
             CREATE TABLE ddl_parent (id INTEGER PRIMARY KEY);
             CREATE TABLE ddl_child (id INTEGER PRIMARY KEY, parent_id REFERENCES ddl_parent (id) ON DELETE CASCADE);
             INSERT INTO ddl_parent VALUES (1), (2);
             INSERT INTO ddl_child VALUES (1, 1), (2, 1), (3, 2);
             DROP TABLE ddl_parent;
             SELECT count(*) AS n FROM ddl_child`
          );
          expect(cascade.resultSets.slice(0, 6).map((resultSet) => resultSet.rowCount)).toEqual([
            0, 0, 0, 2, 3, 0,
          ]);
          // The cascade did run: this is the case where the counters move
          expect(Number(cascade.resultSets[6].rows[0].n)).toBe(0);
        } finally {
          await execute(
            "PRAGMA foreign_keys = OFF; DROP TABLE IF EXISTS ddl_child; DROP TABLE IF EXISTS ddl_parent"
          );
        }
      });

      it("should count the rows a statement changed itself, not the ones its triggers changed", async () => {
        await execute(
          `CREATE TABLE trg_src (id INTEGER);
           CREATE TABLE trg_log (id INTEGER);
           CREATE TRIGGER trg_src_ai AFTER INSERT ON trg_src BEGIN
             INSERT INTO trg_log VALUES (new.id);
             INSERT INTO trg_log VALUES (new.id);
           END`
        );

        try {
          const result = await execute(
            "INSERT INTO trg_src VALUES (1), (2); SELECT count(*) AS n FROM trg_log"
          );
          expect(result.resultSets[0].rowCount).toBe(2);
          expect(Number(result.resultSets[1].rows[0].n)).toBe(4);
        } finally {
          await execute("DROP TABLE trg_src; DROP TABLE trg_log");
        }
      });
    });

    it.each<[string, string[], bigint[]?]>([
      ["SELECT a.id, b.id FROM users a JOIN users b ON a.id = b.id ORDER BY a.id", ["id", "id_1"]],
      ["SELECT a.id, b.id FROM users a JOIN users b ON a.id = b.id ORDER BY a.id LIMIT ?", ["id", "id_1"], [3n]],
      ["SELECT id, id FROM users UNION ALL VALUES (98, 98), (99, 99)", ["id", "id_1"]],
      ["SELECT 1 AS n, 2 AS n LIMIT -1", ["n", "n_1"]],
      ["SELECT 1 AS limit$1, 2 AS n, 3 AS n", ["limit$1", "n", "n_1"]],
      ["SELECT 1 AS id, 2 AS id, 3 AS id_1 LIMIT ?", ["id", "id_2", "id_1"], [5n]],
    ])("keeps duplicate columns with and without maxRows for %s", async (sql, names, parameters) => {
      const plain = await sqliteTest.connector.executeSQL(sql, {}, parameters);
      const capped = await sqliteTest.connector.executeSQL(sql, { maxRows: 1 }, parameters);
      const rows = plain.resultSets[0].rows;
      expect(Object.keys(rows[0])).toEqual(names);
      expect(capped.resultSets[0].rows).toEqual(rows.slice(0, 1));
      expect(capped.resultSets[0].truncated).toBe(rows.length > 1 ? true : undefined);
    });

    it('should apply maxRows to LIMIT -1 OFFSET n, the only way SQLite skips rows without a cap', async () => {
      const all = await sqliteTest.connector.executeSQL('SELECT name FROM users ORDER BY name', {});
      const skipped = all.resultSets[0].rows.length - 1;

      const result = await sqliteTest.connector.executeSQL(
        'SELECT name FROM users ORDER BY name LIMIT -1 OFFSET 1',
        { maxRows: 2 }
      );

      expect(result.resultSets[0].rows).toHaveLength(Math.min(2, skipped));
      // truncated is only set when rows were cut off
      expect(result.resultSets[0].truncated).toBe(skipped > 2 ? true : undefined);
    });

    it.each([
      ["LIMIT -1, 1 + 100", 2, true],
      ["LIMIT -(1)", 2, true],
      ["LIMIT '10'", 2, true],
      ["\uFEFFLIMIT 5", 2, true], // Standalone byte order mark before LIMIT.
      ["LIMIT -1 = -1", 1, undefined], // Comparison, not a negative count.
      ["LIMIT -0", 0, undefined],
      ["LIMIT - 0 OFFSET 1", 0, undefined],
    ])("applies maxRows to %j", async (clause, rows, truncated) => {
      const { resultSets } = await sqliteTest.connector.executeSQL(
        `SELECT name FROM users ORDER BY name ${clause}`,
        { maxRows: 2 }
      );
      expect(resultSets[0].rows).toHaveLength(rows);
      expect(resultSets[0].truncated).toBe(truncated);
    });

    it.each([
      'SELECT 1 AS n UNION VALUES (2), (3)',
      'WITH x AS (SELECT 1) VALUES (1), (2), (3)',
      // SQLite skips a BOM in front of a token
      'SELECT 1 AS n UNION ALL \uFEFFVALUES (2), (3)',
    ])('should apply maxRows to a query that ends in VALUES: %s', async (sql) => {
      const { resultSets } = await sqliteTest.connector.executeSQL(sql, { maxRows: 2 });
      expect(resultSets[0].rows.map((row) => Object.values(row).map(Number))).toEqual([[1], [2]]);
      expect(resultSets[0].truncated).toBe(true);
    });
  });

  describe("DSN Path Parsing", () => {
    describe("relative paths", () => {
      // Run from a scratch directory that is not the filesystem root, so a path
      // that is wrongly rooted (the old behaviour) cannot be mistaken for one
      // resolved against the working directory.
      const originalCwd = process.cwd();
      let workDir: string;

      beforeEach(() => {
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-sqlite-rel-")));
        fs.mkdirSync(path.join(workDir, "data"));
        process.chdir(workDir);
      });

      afterEach(() => {
        process.chdir(originalCwd);
        fs.rmSync(workDir, { recursive: true, force: true });
      });

      it.each([
        ["sqlite:///./shop.db", "shop.db"],
        ["sqlite://./shop.db", "shop.db"],
        ["sqlite://shop.db", "shop.db"],
        ["sqlite://data/shop.db", path.join("data", "shop.db")],
        ["sqlite:///./data/shop.db", path.join("data", "shop.db")],
      ])("should open %s inside the working directory", async (dsn, relativePath) => {
        const expected = path.join(workDir, relativePath);
        const connector = new SQLiteConnector();

        expect(parseSqliteDsn(dsn)).toBe(expected);

        await connector.connect(dsn);
        try {
          await connector.executeSQL("CREATE TABLE test (id INTEGER PRIMARY KEY)", {});
        } finally {
          await connector.disconnect();
        }
        expect(fs.existsSync(expected)).toBe(true);
      });
    });

    describe("opening a file that is not there", () => {
      let errorSpy: MockInstance<typeof console.error>;

      beforeEach(() => {
        errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      });

      afterEach(() => {
        errorSpy.mockRestore();
      });

      it("should name the resolved path and the missing directory", async () => {
        const missingDir = path.join(os.tmpdir(), `dbhub-missing-${Date.now()}`);
        const dbPath = path.join(missingDir, "shop.db");

        const failure = new SQLiteConnector().connect(`sqlite://${dbPath}`);

        // SQLite on its own says only "unable to open database file"
        await expect(failure).rejects.toThrow(
          `Unable to open SQLite database file '${dbPath}': directory '${missingDir}' does not exist`
        );
        await expect(failure).rejects.toThrow("sqlite:///./database.db for a relative path");
      });

      it("should say so when it creates a new database file", async () => {
        const dbPath = path.join(os.tmpdir(), `dbhub-created-${Date.now()}.db`);
        const connector = new SQLiteConnector();

        try {
          await connector.connect(`sqlite://${dbPath}`);
          expect(errorSpy).toHaveBeenCalledWith(
            `Warning: SQLite database file '${dbPath}' did not exist; created a new, empty database.`
          );

          // Reconnecting to the file that now exists is silent
          await connector.disconnect();
          errorSpy.mockClear();
          await connector.connect(`sqlite://${dbPath}`);
          expect(errorSpy).not.toHaveBeenCalled();
        } finally {
          await connector.disconnect();
          fs.rmSync(dbPath, { force: true });
        }
      });

      it("should not create the file when it is required to exist", async () => {
        const dbPath = path.join(os.tmpdir(), `dbhub-required-${Date.now()}.db`);

        await expect(
          new SQLiteConnector().connect(`sqlite://${dbPath}`, undefined, {
            requireExistingFile: true,
          })
        ).rejects.toThrow(
          `Unable to open SQLite database file '${dbPath}': the file does not exist. ` +
            "It was not created because no tool on this source can write to it."
        );
        expect(fs.existsSync(dbPath)).toBe(false);
      });

      it("should open an existing file that is required to exist", async () => {
        const dbPath = path.join(os.tmpdir(), `dbhub-required-${Date.now()}.db`);
        fs.writeFileSync(dbPath, "");
        const connector = new SQLiteConnector();

        try {
          await connector.connect(`sqlite://${dbPath}`, undefined, { requireExistingFile: true });
          expect(errorSpy).not.toHaveBeenCalled();
        } finally {
          await connector.disconnect();
          fs.rmSync(dbPath, { force: true });
        }
      });

      it("should not create the file for a source whose tools are all read-only", async () => {
        const dbPath = path.join(os.tmpdir(), `dbhub-readonly-source-${Date.now()}.db`);
        const manager = new ConnectorManager();

        try {
          await expect(
            manager.start({
              sources: [{ id: "shop", type: "sqlite", dsn: `sqlite://${dbPath}`, tools_read_only: true }],
            })
          ).rejects.toThrow("the file does not exist");
          expect(fs.existsSync(dbPath)).toBe(false);
        } finally {
          await manager.disconnect();
          fs.rmSync(dbPath, { force: true });
        }
      });

      it("should stay silent for an in-memory database", async () => {
        const connector = new SQLiteConnector();
        await connector.connect("sqlite:///:memory:");
        await connector.disconnect();

        expect(errorSpy).not.toHaveBeenCalled();
      });
    });

    it("should reject a DSN that names no file instead of opening a temporary database", async () => {
      await expect(new SQLiteConnector().connect("sqlite://")).rejects.toThrow(
        "does not name a database file"
      );
    });

    // Issue #137: a drive letter after three slashes is a Windows path, on any
    // platform. sqlite-dsn.test.ts covers the upper-case C: spellings.
    it.each(["c:/temp/test.db", "D:/path/to/db.db"])(
      "should parse the Windows drive letter path %s as written",
      (dbPath) => {
        expect(parseSqliteDsn(`sqlite:///${dbPath}`)).toBe(dbPath);
      }
    );
  });

  describe("SDK-Level Readonly Mode Tests", () => {
    it("should open file-based database in readonly mode", async () => {
      // Now open the same database in readonly mode using ConnectorConfig
      const readonlyConnector = new SQLiteConnector();
      await readonlyConnector.connect(sqliteTest.connectionString, undefined, { readonly: true });

      try {
        // Should be able to read from the main tables
        const result = await readonlyConnector.executeSQL("SELECT * FROM users LIMIT 1", {});
        expect(result.resultSets[0].rows).toHaveLength(1);

        // Should NOT be able to write data (SDK-level enforcement)
        await expect(
          readonlyConnector.executeSQL(
            "INSERT INTO users (name, email) VALUES ('fail', 'fail@test.com')",
            {}
          )
        ).rejects.toThrow(/readonly/);
      } finally {
        await readonlyConnector.disconnect();
      }
    });

    it("should allow writes to :memory: database even with readonly flag", async () => {
      const connector = new SQLiteConnector();

      // Connect to :memory: with readonly flag
      // Should succeed because we skip readonly for :memory: databases
      await connector.connect("sqlite:///:memory:", undefined, { readonly: true });

      // Should be able to create tables and insert data
      await connector.executeSQL("CREATE TABLE test (id INTEGER)", {});
      await connector.executeSQL("INSERT INTO test VALUES (1)", {});

      const result = await connector.executeSQL("SELECT * FROM test", {});
      expect(result.resultSets[0].rows).toHaveLength(1);
      expect(result.resultSets[0].rows[0].id).toBe(BigInt(1));

      await connector.disconnect();
    });

    it("should fail to open non-existent file in readonly mode, naming the file", async () => {
      const connector = new SQLiteConnector();
      const nonExistentPath = path.join(os.tmpdir(), `nonexistent_${Date.now()}.db`);
      const dsn = `sqlite://${nonExistentPath}`;

      // Should fail because file doesn't exist and we're in readonly mode
      await expect(connector.connect(dsn, undefined, { readonly: true })).rejects.toThrow(
        `Unable to open SQLite database file '${nonExistentPath}': the file does not exist`
      );
      expect(fs.existsSync(nonExistentPath)).toBe(false);
    });
  });

  describe("Per-tool readonly engine backstop: PRAGMA query_only", () => {
    // The connection itself is writable (shared by read-only and writable tools);
    // read-only enforcement is applied per execution via PRAGMA query_only.
    it("should block a write-effecting PRAGMA when options.readonly is set", async () => {
      // query_only makes the engine reject the header write; the classifier would
      // also reject the assignment form, so this is defense in depth.
      await expect(
        sqliteTest.connector.executeSQL("PRAGMA user_version = 1337", { readonly: true })
      ).rejects.toThrow(/readonly|query_only/i);
    });

    it("should allow read-only PRAGMA and SELECT when options.readonly is set", async () => {
      const select = await sqliteTest.connector.executeSQL("SELECT 1 AS one", { readonly: true });
      expect(Number(select.resultSets[0].rows[0].one)).toBe(1);

      const pragma = await sqliteTest.connector.executeSQL("PRAGMA table_info(users)", {
        readonly: true,
      });
      expect(pragma.resultSets[0].rows.length).toBeGreaterThan(0);
    });

    it("should not let an in-batch query_only toggle disable the backstop", async () => {
      // Even if the classifier were skipped, the engine re-asserts query_only=ON
      // before each statement, so a mid-batch toggle cannot enable the later INSERT.
      await expect(
        sqliteTest.connector.executeSQL(
          "PRAGMA query_only = OFF; INSERT INTO users (name, email) VALUES ('bypass', 'bypass@test.com')",
          { readonly: true }
        )
      ).rejects.toThrow(/readonly|query_only/i);

      const check = await sqliteTest.connector.executeSQL(
        "SELECT COUNT(*) AS c FROM users WHERE email = 'bypass@test.com'",
        {}
      );
      expect(Number(check.resultSets[0].rows[0].c)).toBe(0);
    });

    it("should preserve a caller-set PRAGMA query_only = ON across readonly queries", async () => {
      await sqliteTest.connector.executeSQL("PRAGMA query_only = ON", {});
      try {
        await sqliteTest.connector.executeSQL("SELECT COUNT(*) AS c FROM users", {
          readonly: true,
        });

        const pragma = await sqliteTest.connector.executeSQL("PRAGMA query_only", {});
        expect(Number(pragma.resultSets[0].rows[0].query_only)).toBe(1);

        await expect(
          sqliteTest.connector.executeSQL(
            "INSERT INTO users (name, email) VALUES ('blocked', 'blocked@test.com')",
            {}
          )
        ).rejects.toThrow(/readonly|query_only/i);
      } finally {
        await sqliteTest.connector.executeSQL("PRAGMA query_only = OFF", {});
      }
    });
  });
});
