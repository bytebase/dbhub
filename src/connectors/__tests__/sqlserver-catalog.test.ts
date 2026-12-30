import sql from "mssql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SQLServerConnector } from "../sqlserver/index.js";
import { createSearchDatabaseObjectsToolHandler } from "../../tools/search-objects.js";
import { bindTool, parseToolResponse } from "../../tools/__tests__/helpers.js";

vi.mock("../manager.js");

// Use real node-mssql requests so the tests see the bound names and SQL types.
async function catalog(...answers: (Record<string, unknown>[] | Error)[]) {
  const requests: sql.Request[] = [];
  vi.spyOn(sql.ConnectionPool.prototype, "connect").mockImplementation(async function (
    this: sql.ConnectionPool
  ) {
    return this;
  });
  const query = async function (this: sql.Request) {
    requests.push(this);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return { recordset: answer };
  };
  vi.spyOn(sql.Request.prototype, "query").mockImplementation(query as never);

  const connector = new SQLServerConnector();
  await connector.connect("sqlserver://user:pass@localhost:1433/db");
  return { connector, requests };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SQL Server catalog", () => {
  it("summarizes views in one request with the Unicode schema bound once", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ name: `view_${i}`, column_count: 2 }));
    const { connector, requests } = await catalog(rows);
    expect(await connector.getRelationSummaries("販売", "view")).toEqual(rows);
    expect(requests).toHaveLength(1);
    expect(requests[0].parameters.schema).toMatchObject({ type: sql.NVarChar, value: "販売" });
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(expect.stringContaining("v.TABLE_TYPE = 'VIEW'"));
  });

  it("gets table counts and optional comments in one request without estimating row counts", async () => {
    const { connector, requests } = await catalog([
      { name: "a", column_count: 2, comment: "Items" },
      { name: "b", column_count: 1, comment: null },
    ]);
    expect(await connector.getRelationSummaries("販売", "table")).toEqual([
      { name: "a", column_count: 2, comment: "Items" },
      { name: "b", column_count: 1 },
    ]);
    expect(requests).toHaveLength(1);
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(expect.stringContaining("v.TABLE_TYPE = 'BASE TABLE'"));
  });

  it("omits catalog and fixed role schemas from search_objects", async () => {
    const schemas = [
      "db_accessadmin",
      "db_backupoperator",
      "db_datareader",
      "db_datawriter",
      "db_ddladmin",
      "db_denydatareader",
      "db_denydatawriter",
      "db_owner",
      "db_securityadmin",
      "dbo",
      "guest",
      "INFORMATION_SCHEMA",
      "sales",
      "sys",
    ];
    const { connector } = await catalog(schemas.map((SCHEMA_NAME) => ({ SCHEMA_NAME })));
    const search = createSearchDatabaseObjectsToolHandler(
      bindTool(connector, { name: "search_objects", source: "default" })
    );
    const result = parseToolResponse(
      await search({ object_type: "schema", pattern: "%", detail_level: "names" }, null)
    );
    expect(result.data.results.map((r: { name: string }) => r.name)).toEqual([
      "dbo",
      "guest",
      "sales",
    ]);
  });

  it.each([
    ["getTables", undefined, "dbo", "BASE TABLE"],
    ["getViews", "", "dbo", "VIEW"],
    ["getTables", "販売", "販売", "BASE TABLE"],
    ["getViews", "販売", "販売", "VIEW"],
  ] as const)("%s binds schema %j as Unicode", async (method, schema, expected, type) => {
    const { connector, requests } = await catalog([{ TABLE_NAME: "注文" }]);
    expect(await connector[method](schema)).toEqual(["注文"]);
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(
      expect.stringContaining(`TABLE_TYPE = '${type}'`)
    );
    expect(requests[0].parameters.schema).toMatchObject({ type: sql.NVarChar, value: expected });
  });

  it("counts tables in one request with each schema bound as Unicode", async () => {
    const schemas = Array.from({ length: 100 }, (_, i) => `販売'${i}`);
    const { connector, requests } = await catalog([{ TABLE_SCHEMA: schemas[0], table_count: 2 }]);
    expect(await connector.getTableCounts([])).toEqual(new Map());
    expect(await connector.getTableCounts(schemas)).toEqual(new Map([[schemas[0], 2]]));
    expect(requests).toHaveLength(1);
    schemas.forEach((value, i) => {
      expect(requests[0].parameters[`schema${i}`]).toMatchObject({ type: sql.NVarChar, value });
    });
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(expect.stringContaining("@schema99"));
  });

  it("gets tables and views in one request with a bound schema", async () => {
    const { connector, requests } = await catalog([
      { TABLE_NAME: "active", TABLE_TYPE: "VIEW" }, { TABLE_NAME: "users", TABLE_TYPE: "BASE TABLE" },
    ]);
    expect(await connector.getTablesAndViews("販売")).toEqual({ tables: ["users"], views: ["active"] });
    expect(requests).toHaveLength(1);
    expect(requests[0].parameters.schema).toMatchObject({ type: sql.NVarChar, value: "販売" });
  });

  it("fetches function summaries with one bound request and no definition or parameter reads", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ ROUTINE_NAME: "f" + i, DATA_TYPE: "decimal" }));
    const { connector, requests } = await catalog(rows);
    const summaries = await connector.getRoutineSummaries("販売", "function");
    expect(summaries).toHaveLength(100);
    expect(summaries[0]).toEqual({ name: "f0", type: "function", language: "sql", return_type: "decimal" });
    expect(requests).toHaveLength(1);
    expect(requests[0].parameters.schema).toMatchObject({ type: sql.NVarChar, value: "販売" });
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(expect.stringContaining("ROUTINE_TYPE = 'FUNCTION'"));
  });

  it("reads only column names in ordinal order using bound Unicode filters", async () => {
    const { connector, requests } = await catalog([
      { table_name: "客户", name: "z" }, { table_name: "客户", name: "a" },
    ]);
    expect(await connector.getColumnNames("销售", [])).toEqual(new Map());
    expect(await connector.getColumnNames("销售", ["客户", "x'y"])).toEqual(new Map([["客户", ["z", "a"]]]));
    expect(requests).toHaveLength(1);
    expect(requests[0].parameters.table1).toMatchObject({ type: sql.NVarChar, value: "x'y" });
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(expect.stringContaining("ORDER BY TABLE_NAME, ORDINAL_POSITION"));
  });

  it("reads column details for a bound batch, keyed by table in ordinal order", async () => {
    const column = { data_type: "int", is_nullable: "NO", column_default: null };
    const { connector, requests } = await catalog([
      { table_name: "客户", column_name: "z", ...column, description: null },
      { table_name: "客户", column_name: "a", ...column, description: "备注" },
      { table_name: "orders", column_name: "id", ...column, description: "" },
    ], [{ table_name: "items", column_name: "id", ...column, description: null }]);
    expect(await connector.getColumns("销售", [])).toEqual(new Map());
    expect(await connector.getColumns("销售", ["客户", "x'y", "orders"])).toEqual(new Map([
      ["客户", [{ column_name: "z", ...column, description: null }, { column_name: "a", ...column, description: "备注" }]],
      ["orders", [{ column_name: "id", ...column, description: null }]],
    ]));
    expect(requests).toHaveLength(1);
    expect(requests[0].parameters.schema).toMatchObject({ type: sql.NVarChar, value: "销售" });
    expect(requests[0].parameters.table1).toMatchObject({ type: sql.NVarChar, value: "x'y" });
    expect(sql.Request.prototype.query).toHaveBeenCalledWith(expect.stringContaining("ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION"));
    // A single table filter keeps its spelling on a case-insensitive server
    expect([...(await connector.getColumns("", ["Items"])).keys()]).toEqual(["Items"]);
    expect(requests[1].parameters.schema).toMatchObject({ value: "dbo" });
  });

  it("binds index name batches and preserves a case-insensitive table filter", async () => {
    const tables = Array.from({ length: 100 }, (_, i) => `商品'${i}`);
    const { connector, requests } = await catalog([], [{ table_name: "items", name: "pk" }]);
    expect(await connector.getIndexNames("sales", [])).toEqual(new Map());
    await connector.getIndexNames("sales", tables);
    expect(requests).toHaveLength(1);
    expect(requests[0].parameters.table99).toMatchObject({ type: sql.NVarChar, value: tables[99] });
    expect(await connector.getIndexNames("sales", ["Items"])).toEqual(new Map([["Items", ["pk"]]]));
  });

  it("keeps INCLUDE columns separate from ordered key columns", async () => {
    const pk = { index_name: "PK_orders", is_unique: true, is_primary_key: true, is_included: 0 };
    const cover = { index_name: "ix_cover", is_unique: false, is_primary_key: false };
    const { connector } = await catalog([
      { ...pk, column_name: "region", key_ordinal: 1 },
      { ...pk, column_name: "id", key_ordinal: 2 },
      { ...cover, column_name: "customer_id", key_ordinal: 1, is_included: 0 },
      { ...cover, column_name: "placed_at", key_ordinal: 2, is_included: 0 },
      { ...cover, column_name: "total", key_ordinal: 0, is_included: 1 },
      { ...cover, column_name: "status", key_ordinal: 0, is_included: 1 },
    ]);
    expect(await connector.getTableIndexes("orders", "sales")).toEqual([
      {
        index_name: "PK_orders",
        column_names: ["region", "id"],
        is_unique: true,
        is_primary: true,
      },
      {
        index_name: "ix_cover",
        column_names: ["customer_id", "placed_at"],
        included_columns: ["total", "status"],
        is_unique: false,
        is_primary: false,
      },
    ]);
  });

  it("omits the function return row and preserves parameter order and lengths", async () => {
    const { connector, requests } = await catalog(
      [{ procedure_name: "add_tax", ROUTINE_TYPE: "FUNCTION", return_data_type: "decimal" }],
      [
        { ORDINAL_POSITION: 0, PARAMETER_NAME: "", PARAMETER_MODE: "OUT", DATA_TYPE: "decimal" },
        {
          ORDINAL_POSITION: 1,
          PARAMETER_NAME: "@price",
          PARAMETER_MODE: "IN",
          DATA_TYPE: "decimal",
        },
        {
          ORDINAL_POSITION: 2,
          PARAMETER_NAME: "@region",
          PARAMETER_MODE: "IN",
          DATA_TYPE: "nvarchar",
          CHARACTER_MAXIMUM_LENGTH: 8,
        },
      ],
      [{ definition: "CREATE FUNCTION sales.add_tax ..." }]
    );
    expect(await connector.getStoredProcedureDetail("add_tax", "sales")).toEqual({
      procedure_name: "add_tax",
      procedure_type: "function",
      language: "sql",
      parameter_list: "@price IN decimal, @region IN nvarchar(8)",
      return_type: "decimal",
      definition: "CREATE FUNCTION sales.add_tax ...",
    });
    expect(requests).toHaveLength(3);
    expect(new Set(requests).size).toBe(1);
    expect(requests[0].parameters).toMatchObject({
      schema: { type: sql.NVarChar, value: "sales" },
      procedureName: { type: sql.NVarChar, value: "add_tax" },
    });
  });

  it.each([
    ["getSchemas", "schemas"],
    ["getTables", "tables"],
    ["getViews", "views"],
    ["getTableIndexes", "indexes for table orders"],
    ["getTableSchema", "schema for table orders"],
    ["getStoredProcedures", "stored procedures"],
    ["getStoredProcedureDetail", "stored procedure details"],
  ] as const)("%s reports the failed lookup", async (method, target) => {
    await expect(new SQLServerConnector()[method]("orders")).rejects.toThrow(
      /^Not connected to SQL Server database$/
    );
    const { connector } = await catalog(new Error("denied"));
    await expect(connector[method]("orders")).rejects.toThrow(`Failed to get ${target}: denied`);
  });

  it("stops after a missing routine and reports the resolved schema", async () => {
    const { connector, requests } = await catalog([]);
    await expect(connector.getStoredProcedureDetail("missing")).rejects.toThrow(
      "Failed to get stored procedure details: Stored procedure 'missing' not found in schema 'dbo'"
    );
    expect(requests).toHaveLength(1);
  });

  it("treats a missing comment as optional but requires a connection", async () => {
    const { connector, requests } = await catalog(new Error("denied"));
    expect(await connector.getTableComment("注文")).toBeNull();
    expect(requests[0].parameters).toMatchObject({
      schema: { type: sql.NVarChar, value: "dbo" },
      tableName: { type: sql.NVarChar, value: "注文" },
    });
    await expect(new SQLServerConnector().getTableComment("orders")).rejects.toThrow(
      "Not connected to SQL Server database"
    );
  });
});
