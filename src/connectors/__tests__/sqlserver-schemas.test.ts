import { afterEach, describe, expect, it, vi } from "vitest";
import sql from "mssql";
import { SQLServerConnector } from "../sqlserver/index.js";
import { createSearchDatabaseObjectsToolHandler } from "../../tools/search-objects.js";
import { bindTool, parseToolResponse } from "../../tools/__tests__/helpers.js";

vi.mock("../manager.js");

/**
 * search_objects over the schemas node-mssql reads from
 * INFORMATION_SCHEMA.SCHEMATA, with no server behind it. The integration suite
 * runs the same query against SQL Server.
 */
describe("SQLServerConnector.getSchemas", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("leaves out sys, INFORMATION_SCHEMA and the fixed database role schemas", async () => {
    // What INFORMATION_SCHEMA.SCHEMATA lists in a database that has one
    // schema of its own, sales, besides the ones every database has.
    const schemata = [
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
    vi.spyOn(sql.Request.prototype, "query").mockImplementation((async () => ({
      recordset: schemata.map((SCHEMA_NAME) => ({ SCHEMA_NAME })),
    })) as never);
    const connector = new SQLServerConnector();
    (connector as unknown as { connection: unknown }).connection = new sql.ConnectionPool({
      server: "localhost",
    });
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
});
