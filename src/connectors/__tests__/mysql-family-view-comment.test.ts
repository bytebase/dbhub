import { describe, it, expect, vi } from "vitest";
import { MariaDBConnector } from "../mariadb/index.js";
import { MySQLConnector } from "../mysql/index.js";

/**
 * getTableComment against the INFORMATION_SCHEMA.TABLES rows MySQL and MariaDB
 * return, with no server behind it. Neither lets a view have a comment: its
 * TABLE_COMMENT is the word 'VIEW', or on MySQL the reason the view is invalid.
 * The integration suites run the same query against both servers.
 */
const INVALID_VIEW =
  "View 'testdb.stale' references invalid table(s) or column(s) or function(s) or " +
  "definer/invoker of view lack rights to use them";

const tables: Record<string, Record<string, string>> = {
  users: { TABLE_TYPE: "BASE TABLE", TABLE_COMMENT: "Application users" },
  orders: { TABLE_TYPE: "BASE TABLE", TABLE_COMMENT: "" },
  labels: { TABLE_TYPE: "BASE TABLE", TABLE_COMMENT: "VIEW" },
  adults: { TABLE_TYPE: "VIEW", TABLE_COMMENT: "VIEW" },
  stale: { TABLE_TYPE: "VIEW", TABLE_COMMENT: INVALID_VIEW },
};

// Answers with the columns the query selects, as the server would.
function select(sql: string, params: unknown[]): Record<string, string>[] {
  const names = /SELECT\s+([\s\S]*?)\s+FROM/i.exec(sql)![1].split(",").map((name) => name.trim());
  const row = tables[params.at(-1) as string];
  return [Object.fromEntries(names.map((name) => [name, row[name]]))];
}

describe.each([
  {
    name: "MySQLConnector",
    connector: new MySQLConnector(),
    query: async (sql: string, params: unknown[]) => [select(sql, params), []],
  },
  {
    name: "MariaDBConnector",
    connector: new MariaDBConnector(),
    query: async (sql: string, params: unknown[]) => select(sql, params),
  },
])("getTableComment on $name", ({ connector, query }) => {
  (connector as unknown as { pool: unknown }).pool = { query: vi.fn(query) };

  it("reports no comment for a view", async () => {
    expect(await connector.getTableComment("adults", "testdb")).toBeNull();
  });

  it("keeps the reason a view is invalid", async () => {
    expect(await connector.getTableComment("stale", "testdb")).toBe(INVALID_VIEW);
  });

  it("reports a table's own comment, 'VIEW' included", async () => {
    expect(await connector.getTableComment("users", "testdb")).toBe("Application users");
    expect(await connector.getTableComment("labels", "testdb")).toBe("VIEW");
    expect(await connector.getTableComment("orders", "testdb")).toBeNull();
  });
});
