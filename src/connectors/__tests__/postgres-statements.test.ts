import { beforeEach, describe, expect, it, vi } from "vitest";

// Transaction control uses plain strings. Query configs request positional rows.
const query = vi.fn(async (statement: string | { text: string }) =>
  typeof statement === "string"
    ? { rows: [], rowCount: null }
    : { rows: [[1, 2]], fields: [{ name: "a" }, { name: "a" }], rowCount: 1 }
);

vi.mock("pg", () => ({
  default: {
    Client: class {},
    Pool: function () {
      return {
        on: vi.fn(),
        connect: async () => ({ on: vi.fn(), removeListener: vi.fn(), release: vi.fn(), query }),
        end: vi.fn(),
      };
    },
  },
}));

const { PostgresConnector } = await import("../postgres/index.js");

describe("PostgreSQL statements", () => {
  const connector = new PostgresConnector();

  beforeEach(async () => {
    await connector.connect("postgres://u:p@localhost:5432/db");
    query.mockClear();
    return () => connector.disconnect();
  });

  // A trailing comment must not turn one statement into a batch, which would
  // reject bound parameters and put VACUUM or CREATE INDEX inside a transaction.
  it.each([false, true])(
    "binds parameters and keeps duplicate columns with readonly=%s",
    async (readonly) => {
      const text = "SELECT $1 AS a, $2 AS a";
      const values = [1, 2];
      const { resultSets } = await connector.executeSQL(`${text}; -- by id`, { readonly }, values);
      expect(query).toHaveBeenCalledWith({ text, values, rowMode: "array" });
      if (!readonly) expect(query).toHaveBeenCalledTimes(1);
      expect(resultSets).toEqual([{ sql: text, rows: [{ a: 1, a_1: 2 }], rowCount: 1 }]);
    }
  );

  it.each([
    "VACUUM ANALYZE users; -- nightly",
    "CREATE INDEX CONCURRENTLY users_email_idx ON users (email); /* no lock */",
  ])("runs %j outside a transaction", async (sql) => {
    const { resultSets } = await connector.executeSQL(sql, {});
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ text: sql.split(";")[0] }));
    expect(resultSets).toHaveLength(1);
  });

  it("keeps duplicate columns in each result of a batch ending in a comment", async () => {
    const statements = ["SELECT 1 AS a, 2 AS a", "SELECT 1 AS a, 2 AS a WHERE true"];
    const { resultSets } = await connector.executeSQL(`${statements.join("; ")}; -- done`, {});
    const sent = query.mock.calls.map(([q]) => (typeof q === "string" ? q : q.text));
    expect(sent).toEqual(["BEGIN", ...statements, "COMMIT"]);
    expect(resultSets).toEqual(
      statements.map((sql) => ({ sql, rows: [{ a: 1, a_1: 2 }], rowCount: 1 }))
    );
  });
});
