import { describe, expect, it, vi } from "vitest";
import * as catalog from "../mysql-family-introspection.js";
import type { MySQLFamilyQuery } from "../mysql-family-introspection.js";

describe("MySQL and MariaDB catalog", () => {
  it.each([
    ["getTables", "shop", "TABLE_SCHEMA = ?", ["shop"]],
    ["getTables", undefined, "TABLE_SCHEMA = DATABASE()", []],
    ["getViews", "", "TABLE_SCHEMA = DATABASE()", []],
    ["getViews", "shop", "TABLE_SCHEMA = ?", ["shop"]],
    ["getStoredProcedures", undefined, "ROUTINE_SCHEMA = DATABASE()", []],
    ["getStoredProcedures", "shop", "ROUTINE_SCHEMA = ?", ["shop"]],
  ] as const)("%s scopes names to schema %j", async (method, schema, predicate, params) => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([]);
    await catalog[method](query, schema);
    expect(query).toHaveBeenCalledWith(expect.stringContaining(predicate), params);
  });

  it.each(["getTableSchema", "getTableIndexes", "getTableComment"] as const)(
    "%s binds the table after any explicit schema",
    async (method) => {
      const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([]);
      await catalog[method](query, "items", "shop");
      await catalog[method](query, "items");
      expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("TABLE_SCHEMA = ?"), ["shop", "items"]);
      expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining("TABLE_SCHEMA = DATABASE()"), ["items"]);
    }
  );

  it.each([
    ["BASE TABLE", "VIEW", "VIEW"],
    ["VIEW", "VIEW", null],
    ["VIEW", "Invalid view", "Invalid view"],
    ["BASE TABLE", "", null],
  ] as const)("normalizes the %s comment %j", async (TABLE_TYPE, TABLE_COMMENT, expected) => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([{ TABLE_TYPE, TABLE_COMMENT }]);
    expect(await catalog.getTableComment(query, "items")).toBe(expected);
  });

  it("reads only column names in ordinal order with a bound batch", async () => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([
      { table_name: "items", name: "z" }, { table_name: "items", name: "a" },
    ]);
    expect(await catalog.getColumnNames(query, "shop", [])).toEqual(new Map());
    expect(await catalog.getColumnNames(query, "shop", ["items", "x'y"])).toEqual(new Map([["items", ["z", "a"]]]));
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("ORDER BY TABLE_NAME, ORDINAL_POSITION"), ["shop", "items", "x'y"]);
  });

  it("reads column details for a bound batch, keyed by table in ordinal order", async () => {
    const column = { data_type: "int", is_nullable: "NO", column_default: null };
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([
      { table_name: "items", column_name: "z", ...column, description: "" },
      { table_name: "items", column_name: "a", ...column, description: "Note" },
      { table_name: "orders", column_name: "id", ...column, description: "" },
    ]);
    expect(await catalog.getColumns(query, "shop", [])).toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
    expect(await catalog.getColumns(query, "shop", ["items", "x'y", "orders"])).toEqual(new Map([
      ["items", [{ column_name: "z", ...column, description: null }, { column_name: "a", ...column, description: "Note" }]],
      ["orders", [{ column_name: "id", ...column, description: null }]],
    ]));
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("ORDER BY TABLE_NAME, ORDINAL_POSITION"), ["shop", "items", "x'y", "orders"]
    );
  });

  it("keys the columns of a single table filter by its spelling", async () => {
    const row = { table_name: "items", column_name: "id", data_type: "int", is_nullable: "NO", column_default: null, description: "" };
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([row]);
    expect([...(await catalog.getColumns(query, "", ["Items"])).keys()]).toEqual(["Items"]);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("TABLE_SCHEMA = DATABASE()"), ["Items"]);
    expect(await catalog.getTableSchema(query, "Items")).toEqual([
      { column_name: "id", data_type: "int", is_nullable: "NO", column_default: null, description: null },
    ]);
  });

  it("binds a batch of index lookups and keeps the spelling of a single table filter", async () => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([{ table_name: "items", name: "PRIMARY" }]);
    const tables = Array.from({ length: 100 }, (_, i) => `item'${i}`);
    expect(await catalog.getIndexNames(query, "shop", [])).toEqual(new Map());
    await catalog.getIndexNames(query, "shop", tables);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("SELECT DISTINCT"), ["shop", ...tables]);
    expect(await catalog.getIndexNames(query, "", ["Items"])).toEqual(new Map([["Items", ["PRIMARY"]]]));
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("TABLE_SCHEMA = DATABASE()"), ["Items"]);
  });

  it("summarizes views once, preserving diagnostics and views with no visible columns", async () => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([
      { TABLE_NAME: "active", TABLE_COMMENT: "VIEW", COLUMN_COUNT: "2" },
      { TABLE_NAME: "missing", TABLE_COMMENT: "Invalid view", COLUMN_COUNT: 0 },
    ]);
    expect(await catalog.getRelationSummaries(query, "shop", "view")).toEqual([
      { name: "active", column_count: 2 },
      { name: "missing", column_count: 0, comment: "Invalid view" },
    ]);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("t.TABLE_SCHEMA = ?"), ["shop"]);
  });

  it("summarizes regular and versioned tables and keeps literal VIEW comments", async () => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([
      { TABLE_NAME: "history", TABLE_COMMENT: "VIEW", COLUMN_COUNT: 2n },
    ]);
    expect(await catalog.getRelationSummaries(query, "shop", "table")).toEqual([
      { name: "history", column_count: 2, comment: "VIEW" },
    ]);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("'BASE TABLE', 'SYSTEM VERSIONED'"), ["shop"]);
  });

  it("gets tables, including system-versioned ones, and views in one query", async () => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([
      { TABLE_NAME: "accounts", TABLE_TYPE: "VIEW" },
      { TABLE_NAME: "history", TABLE_TYPE: "SYSTEM VERSIONED" },
      { TABLE_NAME: "users", TABLE_TYPE: "BASE TABLE" },
    ]);
    expect(await catalog.getTablesAndViews(query, "shop")).toEqual({ tables: ["history", "users"], views: ["accounts"] });
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("'BASE TABLE', 'SYSTEM VERSIONED', 'VIEW'"), ["shop"]);
  });

  it("logs and rethrows failed lookups but silently omits unavailable comments", async () => {
    const error = new Error("permission denied");
    const query = vi.fn<MySQLFamilyQuery>().mockRejectedValue(error);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(catalog.getViews(query)).rejects.toBe(error);
      expect(log).toHaveBeenCalledWith("Error getting views:", error);
      expect(await catalog.getTableComment(query, "items")).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe("MySQL and MariaDB routine details", () => {
  // Pooled connections can have different default databases. A function and
  // procedure can also share a name in the same database.
  it.each([
    [undefined, "shop", "PROCEDURE", "Create Procedure"],
    ["bank", "bank", "FUNCTION", "Create Function"],
  ] as const)("uses the resolved schema and type for %s", async (schema, database, type, column) => {
    const query = vi.fn<MySQLFamilyQuery>()
      .mockResolvedValueOnce([{ ROUTINE_SCHEMA: database, ROUTINE_NAME: "save_item", ROUTINE_TYPE: type }])
      .mockResolvedValueOnce([{ parameter: "id IN int" }])
      .mockResolvedValueOnce([{ [column]: "full definition" }]);

    const detail = await catalog.getStoredProcedureDetail(query, "save_item", schema);

    expect(query.mock.calls[0][1]).toEqual(schema ? [schema, "save_item"] : ["save_item"]);
    expect(query.mock.calls[1][1]).toEqual([database, "save_item", type]);
    expect(query.mock.calls[2][0]).toBe(`SHOW CREATE ${type} \`${database}\`.\`save_item\``);
    expect(detail).toMatchObject({ parameter_list: "id IN int", definition: "full definition" });
  });

  it("reads all function summaries in one query", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ ROUTINE_NAME: "f" + i, DTD_IDENTIFIER: "int" }));
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue(rows);
    expect(await catalog.getRoutineSummaries(query, "shop", "function")).toHaveLength(100);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("DTD_IDENTIFIER"), ["shop", "FUNCTION"]);
  });

  it("selects the requested kind when a procedure and function share a name", async () => {
    const query = vi.fn<MySQLFamilyQuery>().mockResolvedValue([]);
    await expect(catalog.getStoredProcedureDetail(query, "price", "shop", "procedure")).rejects.toThrow("not found");
    expect(query).toHaveBeenCalledWith(expect.stringContaining("AND ROUTINE_TYPE = ?"), ["shop", "price", "PROCEDURE"]);
  });

  it("keeps the selected routine's definition when SHOW CREATE returns no text", async () => {
    const query = vi.fn<MySQLFamilyQuery>()
      .mockResolvedValueOnce([{
        ROUTINE_SCHEMA: "shop", ROUTINE_NAME: "price", ROUTINE_TYPE: "FUNCTION", ROUTINE_DEFINITION: "RETURN 1",
      }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ "Create Function": null }]);

    expect(await catalog.getStoredProcedureDetail(query, "price")).toMatchObject({ definition: "RETURN 1" });
    expect(query).toHaveBeenCalledTimes(3);
  });
});
