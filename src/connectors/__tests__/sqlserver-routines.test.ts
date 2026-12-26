import { afterEach, describe, expect, it, vi } from "vitest";
import sql from "mssql";
import { SQLServerConnector } from "../sqlserver/index.js";

/**
 * getStoredProcedureDetail against the rows node-mssql hands back from
 * INFORMATION_SCHEMA, with no server behind it. The integration suite runs
 * the same queries against SQL Server.
 */
describe("SQLServerConnector.getStoredProcedureDetail", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("leaves a scalar function's return value out of its parameters", async () => {
    // CREATE FUNCTION sales.add_tax(@price DECIMAL(10, 2), @rate DECIMAL(4, 2))
    // RETURNS DECIMAL(10, 2): INFORMATION_SCHEMA.PARAMETERS lists the return
    // value too, at ORDINAL_POSITION 0 with no name.
    const recordsets = [
      [{ procedure_name: "add_tax", ROUTINE_TYPE: "FUNCTION", return_data_type: "decimal" }],
      [
        {
          PARAMETER_NAME: "",
          PARAMETER_MODE: "OUT",
          DATA_TYPE: "decimal",
          CHARACTER_MAXIMUM_LENGTH: null,
          ORDINAL_POSITION: 0,
        },
        {
          PARAMETER_NAME: "@price",
          PARAMETER_MODE: "IN",
          DATA_TYPE: "decimal",
          CHARACTER_MAXIMUM_LENGTH: null,
          ORDINAL_POSITION: 1,
        },
        {
          PARAMETER_NAME: "@rate",
          PARAMETER_MODE: "IN",
          DATA_TYPE: "decimal",
          CHARACTER_MAXIMUM_LENGTH: null,
          ORDINAL_POSITION: 2,
        },
      ],
      [{ definition: "CREATE FUNCTION sales.add_tax ..." }],
    ];
    vi.spyOn(sql.Request.prototype, "query").mockImplementation((async () => ({
      recordset: recordsets.shift(),
    })) as never);
    const connector = new SQLServerConnector();
    (connector as unknown as { connection: unknown }).connection = new sql.ConnectionPool({
      server: "localhost",
    });

    const detail = await connector.getStoredProcedureDetail("add_tax", "sales");

    expect(detail).toMatchObject({
      procedure_name: "add_tax",
      procedure_type: "function",
      parameter_list: "@price IN decimal, @rate IN decimal",
      return_type: "decimal",
    });
  });
});
