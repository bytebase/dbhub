import { afterEach, describe, expect, it, vi } from "vitest";
import sql from "mssql";
import { SQLServerConnector } from "../sqlserver/index.js";

/**
 * getTableIndexes against the rows node-mssql hands back for an index's
 * entries in sys.index_columns, with no server behind it. The integration
 * suite runs the same query against SQL Server.
 */
describe("SQLServerConnector.getTableIndexes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function indexesFor(recordset: Record<string, unknown>[]) {
    vi.spyOn(sql.Request.prototype, "query").mockImplementation((async () => ({
      recordset,
    })) as never);
    const connector = new SQLServerConnector();
    (connector as unknown as { connection: unknown }).connection = new sql.ConnectionPool({
      server: "localhost",
    });
    return connector.getTableIndexes("orders", "sales");
  }

  it("keeps INCLUDE columns out of the key columns", async () => {
    // CREATE INDEX ix_cover ON sales.orders (customer_id, placed_at) INCLUDE (total, status):
    // the INCLUDE columns have key_ordinal 0.
    const row = { index_name: "ix_cover", is_unique: false, is_primary_key: false };
    const indexes = await indexesFor([
      { ...row, column_name: "customer_id", key_ordinal: 1, is_included: 0 },
      { ...row, column_name: "placed_at", key_ordinal: 2, is_included: 0 },
      { ...row, column_name: "total", key_ordinal: 0, is_included: 1 },
      { ...row, column_name: "status", key_ordinal: 0, is_included: 1 },
    ]);

    expect(indexes).toEqual([
      {
        index_name: "ix_cover",
        column_names: ["customer_id", "placed_at"],
        included_columns: ["total", "status"],
        is_unique: false,
        is_primary: false,
      },
    ]);
  });

  it("leaves an index without INCLUDE columns as it was", async () => {
    const row = { index_name: "PK_orders", is_unique: true, is_primary_key: true, is_included: 0 };
    const indexes = await indexesFor([
      { ...row, column_name: "region", key_ordinal: 1 },
      { ...row, column_name: "id", key_ordinal: 2 },
    ]);

    expect(indexes).toEqual([
      {
        index_name: "PK_orders",
        column_names: ["region", "id"],
        is_unique: true,
        is_primary: true,
      },
    ]);
  });
});
