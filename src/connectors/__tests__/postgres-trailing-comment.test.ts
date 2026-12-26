import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

/**
 * A comment after the last `;` must not turn one statement into a batch.
 *
 * The splitter returns such a comment as a fragment of its own. Counted as a
 * statement, it made the connector wrap the statement in BEGIN/COMMIT (which
 * VACUUM and CREATE INDEX CONCURRENTLY refuse), reject bound parameters as
 * "multi-statement", and report an extra empty result set.
 */

class FakePgPool extends EventEmitter {
  statements: { text: string; values?: unknown[] }[] = [];
  release = vi.fn();
  client = Object.assign(new EventEmitter(), {
    processID: 4242,
    query: vi.fn(async (query: string | { text: string; values?: unknown[] }) => {
      this.statements.push(typeof query === "string" ? { text: query } : { text: query.text, values: query.values });
      return { rows: [[1]], fields: [{ name: "n" }], rowCount: 1 };
    }),
    release: this.release as (err?: Error | boolean) => void,
  });
  connect = vi.fn(async () => {
    this.client.release = this.release;
    return this.client;
  });
  query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
  end = vi.fn().mockResolvedValue(undefined);
}

let pool: FakePgPool;

vi.mock("pg", () => ({
  default: {
    // The connector derives its client class from this one.
    Client: class {},
    Pool: function () {
      return pool;
    },
    types: { builtins: {}, getTypeParser: () => (value: string) => value },
  },
}));

const { PostgresConnector } = await import("../postgres/index.js");

async function connect() {
  const connector = new PostgresConnector();
  await connector.connect("postgres://u:p@localhost:5432/db");
  pool.statements = [];
  return connector;
}

describe("PostgreSQL statement with a comment after its last semicolon", () => {
  beforeEach(() => {
    pool = new FakePgPool();
  });

  it.each([
    ["a line comment", "VACUUM ANALYZE users; -- nightly"],
    ["a block comment", "CREATE INDEX CONCURRENTLY users_email_idx ON users (email); /* no lock */"],
  ])("runs one statement with %s outside a transaction", async (_label, sql) => {
    const connector = await connect();

    const result = await connector.executeSQL(sql, {});

    expect(pool.statements.map((s) => s.text)).toEqual([sql.slice(0, sql.indexOf(";"))]);
    expect(result.resultSets).toHaveLength(1);
  });

  it("passes bound parameters to a statement followed by a comment", async () => {
    const connector = await connect();

    const result = await connector.executeSQL("SELECT * FROM users WHERE id = $1; -- by id", {}, [7]);

    expect(pool.statements).toEqual([{ text: "SELECT * FROM users WHERE id = $1", values: [7] }]);
    expect(result.resultSets).toHaveLength(1);
  });

  it("returns one result set per statement of a batch that ends in a comment", async () => {
    const connector = await connect();

    const result = await connector.executeSQL("SELECT 1; SELECT 2; -- done", {});

    expect(pool.statements.map((s) => s.text)).toEqual(["BEGIN", "SELECT 1", "SELECT 2", "COMMIT"]);
    expect(result.resultSets.map((set) => set.sql)).toEqual(["SELECT 1", "SELECT 2"]);
  });
});
