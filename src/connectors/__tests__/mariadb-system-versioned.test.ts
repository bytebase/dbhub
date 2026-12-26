import { describe, it, expect, vi } from "vitest";
import { MariaDBConnector } from "../mariadb/index.js";

/**
 * getTables against the INFORMATION_SCHEMA.TABLES rows MariaDB returns, with
 * no server behind it. A table created WITH SYSTEM VERSIONING has TABLE_TYPE
 * 'SYSTEM VERSIONED' rather than 'BASE TABLE'. The integration suite runs the
 * same query against MariaDB.
 */
describe("MariaDBConnector.getTables", () => {
  const tables = [
    { TABLE_NAME: "orders", TABLE_TYPE: "BASE TABLE" },
    { TABLE_NAME: "prices", TABLE_TYPE: "SYSTEM VERSIONED" },
    { TABLE_NAME: "order_totals", TABLE_TYPE: "VIEW" },
    { TABLE_NAME: "order_seq", TABLE_TYPE: "SEQUENCE" },
  ];

  // Applies the query's TABLE_TYPE condition (= 'x' or IN ('x', ...)) as the
  // server would.
  function select(sql: string) {
    const condition = /TABLE_TYPE\s*(?:=\s*'[^']*'|IN\s*\([^)]*\))/i.exec(sql)![0];
    const types = [...condition.matchAll(/'([^']*)'/g)].map((match) => match[1]);
    return tables
      .filter((row) => types.includes(row.TABLE_TYPE))
      .map((row) => ({ TABLE_NAME: row.TABLE_NAME }));
  }

  it("lists a system-versioned table", async () => {
    const connector = new MariaDBConnector();
    (connector as unknown as { pool: unknown }).pool = {
      query: vi.fn(async (sql: string) => select(sql)),
    };

    expect(await connector.getTables("testdb")).toEqual(["orders", "prices"]);
  });
});
