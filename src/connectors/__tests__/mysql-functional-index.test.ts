import { describe, it, expect, vi } from "vitest";
import { MySQLConnector } from "../mysql/index.js";

/**
 * getTableIndexes against the INFORMATION_SCHEMA.STATISTICS rows MySQL 8
 * returns, with no server behind it. A functional key part
 * (CREATE INDEX ... ((expr))) has COLUMN_NAME NULL and its expression in
 * EXPRESSION. The integration suite runs the same query against MySQL 8.0.
 */
describe("MySQLConnector.getTableIndexes", () => {
  // The rows of STATISTICS for `users`, cut down to the columns that matter.
  const statistics = [
    { INDEX_NAME: "PRIMARY", COLUMN_NAME: "id", EXPRESSION: null, NON_UNIQUE: 0, SEQ_IN_INDEX: 1 },
    {
      INDEX_NAME: "idx_lower_email",
      COLUMN_NAME: null,
      EXPRESSION: "lower(`email`)",
      NON_UNIQUE: 0,
      SEQ_IN_INDEX: 1,
    },
    {
      INDEX_NAME: "idx_name_year",
      COLUMN_NAME: "name",
      EXPRESSION: null,
      NON_UNIQUE: 1,
      SEQ_IN_INDEX: 1,
    },
    {
      INDEX_NAME: "idx_name_year",
      COLUMN_NAME: null,
      EXPRESSION: "year(`created_at`)",
      NON_UNIQUE: 1,
      SEQ_IN_INDEX: 2,
    },
  ];

  // Answers with the columns the query selects, as the server would.
  function project(sql: string) {
    const list = /SELECT\s+([\s\S]*?)\s+FROM/i.exec(sql)![1].trim();
    if (list === "*") return statistics;
    const names = list.split(",").map((name) => name.trim());
    return statistics.map((row) =>
      Object.fromEntries(names.map((name) => [name, row[name as keyof typeof row]]))
    );
  }

  it("names a functional key part by its expression", async () => {
    const connector = new MySQLConnector();
    (connector as unknown as { pool: unknown }).pool = {
      query: vi.fn(async (sql: string) => [project(sql), []]),
    };

    const indexes = await connector.getTableIndexes("users", "testdb");

    expect(indexes).toEqual([
      { index_name: "PRIMARY", column_names: ["id"], is_unique: true, is_primary: true },
      {
        index_name: "idx_lower_email",
        column_names: ["lower(`email`)"],
        is_unique: true,
        is_primary: false,
      },
      {
        index_name: "idx_name_year",
        column_names: ["name", "year(`created_at`)"],
        is_unique: false,
        is_primary: false,
      },
    ]);
  });
});
