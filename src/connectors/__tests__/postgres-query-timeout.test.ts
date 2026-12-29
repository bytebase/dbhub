import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";
import { CANCEL_QUERY_TIMEOUT_MS } from "../../utils/query-timeout.js";

const BACKEND_PID = 4242;

/** The error node-postgres raises for its client-side timeout: no `code`. */
const clientTimeout = () => new Error("Query read timeout");

class FakePgPool extends EventEmitter {
  statements: string[] = [];
  failOn: (sql: string) => Error | undefined = () => undefined;
  // pg-pool installs a new release function on each checkout. The connector wraps it.
  release = vi.fn();
  // A real EventEmitter, like pg.Client.
  client = Object.assign(new EventEmitter(), {
    processID: BACKEND_PID,
    // execute_sql statements arrive as a query config (array row mode);
    // transaction control and the cancel probe as plain strings.
    query: vi.fn(async (query: string | { text: string }) => {
      const sql = typeof query === "string" ? query : query.text;
      this.statements.push(sql);
      const failure = this.failOn(sql);
      if (failure) throw failure;
      return { rows: [{ ok: 1 }], rowCount: 1 };
    }),
    release: this.release as (err?: Error | boolean) => void,
  });
  connect = vi.fn(async () => {
    this.client.release = this.release;
    return this.client;
  });
  query = vi.fn(async (_config: unknown) => ({ rows: [{ pg_cancel_backend: true }], rowCount: 1 }));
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

describe("PostgreSQL query timeout and rollback", () => {
  let connector: InstanceType<typeof PostgresConnector>;

  beforeEach(async () => {
    pool = new FakePgPool();
    connector = new PostgresConnector();
    await connector.connect("postgres://u:p@localhost:5432/db", undefined, { queryTimeoutSeconds: 30 });
    pool.release.mockClear(); // connect() probes the pool.
  });

  it.each([
    ["BEGIN READ ONLY", "SELECT 1", { readonly: true }],
    ["pg_sleep", "SELECT pg_sleep(600)", { readonly: true }],
    ["pg_sleep", "SELECT pg_sleep(600)", {}],
    ["pg_sleep", "SET statement_timeout = 0; SELECT pg_sleep(600)", {}],
    ["COMMIT", "SELECT 1", { readonly: true }],
  ])("discards before cancelling a timeout at %s in %s with %j", async (at, sql, options) => {
    const error = clientTimeout();
    pool.failOn = (statement) => statement.includes(at) ? error : undefined;

    await expect(connector.executeSQL(sql, options)).rejects.toBe(error);
    expect(pool.statements).not.toContain("ROLLBACK");
    expect(pool.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(pool.query).toHaveBeenCalledExactlyOnceWith({
      text: "SELECT pg_cancel_backend($1)",
      values: [BACKEND_PID],
      query_timeout: CANCEL_QUERY_TIMEOUT_MS,
    });
    // The cancel needs the same pool slot when pool_max_connections = 1.
    expect(pool.release).toHaveBeenCalledBefore(pool.query);
  });

  it("preserves the client timeout if cancellation fails", async () => {
    const error = clientTimeout();
    pool.failOn = (sql) => sql.includes("pg_sleep") ? error : undefined;
    pool.query.mockRejectedValue(new Error("connection refused"));

    await expect(connector.executeSQL("SELECT pg_sleep(600)", { readonly: true })).rejects.toBe(error);
    expect(pool.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("rolls back a server timeout and returns the client to the pool", async () => {
    const error = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    pool.failOn = (sql) => sql.includes("pg_sleep") ? error : undefined;

    await expect(connector.executeSQL("SELECT pg_sleep(600)", { readonly: true })).rejects.toBe(error);
    expect(pool.statements.at(-1)).toBe("ROLLBACK");
    expect(pool.release).toHaveBeenCalledExactlyOnceWith();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it.each([
    ["succeeds", undefined],
    ["fails", new Error("terminating connection")],
    ["times out", clientTimeout()],
  ] as const)("keeps the batch error when rollback %s", async (_label, rollbackError) => {
    const failure = new Error('relation "no_such_table" does not exist');
    pool.failOn = (sql) => {
      if (sql.includes("no_such_table")) return failure;
      if (sql === "ROLLBACK") return rollbackError;
    };

    await expect(
      connector.executeSQL("INSERT INTO t VALUES (1); SELECT * FROM no_such_table", {})
    ).rejects.toBe(failure);
    expect(pool.statements.at(-1)).toBe("ROLLBACK");
    expect(pool.release.mock.calls).toEqual(rollbackError ? [[true]] : [[]]);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
