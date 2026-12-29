import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeMysqlProbe } from "./shared/fake-mysql-probe.js";
import {
  CLIENT_QUERY_TIMEOUT_GRACE_MS,
  MAX_QUERY_TIMEOUT_SECONDS,
  CANCEL_QUERY_TIMEOUT_MS,
} from "../../utils/query-timeout.js";
import { ROLLBACK_TIMEOUT_MS } from "../../utils/readonly-transaction.js";
import { MySQLConnector } from "../mysql/index.js";
import { MariaDBConnector } from "../mariadb/index.js";

const { mysqlCreatePool, mysqlCreateConnection, mariadbCreatePool } = vi.hoisted(() => ({
  mysqlCreatePool: vi.fn(),
  mysqlCreateConnection: vi.fn(),
  mariadbCreatePool: vi.fn(),
}));

vi.mock("mysql2/promise", () => ({ default: { createPool: mysqlCreatePool } }));
vi.mock("mysql2", () => ({ default: { createConnection: mysqlCreateConnection } }));
vi.mock("mariadb", () => ({
  createPool: mariadbCreatePool,
  createConnection: async () => ({ end: async () => undefined }),
}));

interface Server {
  driver: "mysql" | "mariadb";
  version: string;
  versionComment?: string | Error;
}

const mysql: Server = { driver: "mysql", version: "8.0.36" };
const mariadb: Server = { driver: "mariadb", version: "11.4.2-MariaDB-ubu2404" };
const tidb: Server = { driver: "mysql", version: "8.0.11-TiDB-v7.5.0" };
const doris: Server = {
  driver: "mysql",
  version: "5.7.99",
  versionComment: "Doris version doris-4.0.8-rc01-1234abcd",
};

// mysql2 only times out statements sent with a timeout. The mariadb driver
// never ends the wait itself, so the connector must supply the deadline.
function stall(timeout?: number): Promise<never> {
  return new Promise((_, reject) => {
    if (timeout !== undefined) {
      const error = Object.assign(new Error("Query inactivity timeout"), {
        code: "PROTOCOL_SEQUENCE_TIMEOUT",
      });
      setTimeout(() => reject(error), timeout);
    }
  });
}

function makeFakePool({
  driver,
  version,
  versionComment = "MySQL Community Server - GPL",
}: Server) {
  const statements: string[] = [];
  const failOnce = new Map<string, unknown>();
  const conn = {
    threadId: 42,
    flag: 0 as unknown,
    stallOn: undefined as string | undefined,
    query: vi.fn(async (arg: string | { sql: string; timeout?: number; metaAsArray?: boolean }) => {
      const { sql, timeout, metaAsArray } = typeof arg === "string" ? { sql: arg } : arg;
      statements.push(sql);
      if (sql === conn.stallOn) return stall(timeout);
      if (failOnce.has(sql)) {
        const error = failOnce.get(sql);
        failOnce.delete(sql);
        throw error;
      }
      const rows = sql.startsWith("SELECT @@session.") ? [{ ro: conn.flag }] : [{ id: 1 }];
      return driver === "mysql" || metaAsArray ? [rows, []] : rows;
    }),
    release: vi.fn(),
    destroy: vi.fn(),
    connection: { stream: { destroy: vi.fn() } },
  };
  const killer = { query: vi.fn(), release: vi.fn(), destroy: vi.fn() };
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql === "SELECT @@version_comment AS version_comment") {
        if (versionComment instanceof Error) throw versionComment;
        return [[{ version_comment: versionComment }], []];
      }
      return [[{ version }], []];
    }),
    getConnection: vi.fn(),
    end: vi.fn(),
    on: vi.fn(),
  };
  return { pool, conn, killer, statements, failOnce };
}

async function setup(server: Server, queryTimeoutSeconds?: number) {
  const fake = makeFakePool(server);
  const { pool, conn, killer } = fake;
  let connector: MySQLConnector | MariaDBConnector;
  if (server.driver === "mysql") {
    mysqlCreatePool.mockReturnValue(pool);
    mysqlCreateConnection.mockReturnValue(fakeMysqlProbe(pool.query));
    connector = new MySQLConnector();
  } else {
    mariadbCreatePool.mockReturnValue(pool);
    // MariaDB checks a connection out of the pool during connect().
    pool.getConnection.mockResolvedValueOnce({ query: async () => [{ 1: 1 }], release: vi.fn() });
    connector = new MariaDBConnector();
  }

  await connector.connect(`${server.driver}://user:pass@localhost:3306/db`, undefined, {
    queryTimeoutSeconds,
  });
  pool.getConnection.mockClear().mockResolvedValueOnce(conn).mockResolvedValueOnce(killer);
  return { ...fake, connector };
}

// Expected wire SQL is independent of the production statement builders.
const READ = "SELECT @@session.transaction_read_only AS ro";
const READ_LEGACY = "SELECT @@session.tx_read_only AS ro";
const OPEN = "SET SESSION TRANSACTION READ ONLY; START TRANSACTION READ ONLY";
const ROLLBACK = "ROLLBACK AND NO CHAIN NO RELEASE";
const COMMIT = "COMMIT AND NO CHAIN NO RELEASE";
const RESTORE = "SET SESSION transaction_read_only = 0";
const RESTORE_LEGACY = "SET SESSION tx_read_only = 0";
const SELECT = "SELECT 1";
const BATCH = "BEGIN; INSERT INTO t VALUES (1); SELECT * FROM no_such_table";

const strategies = [
  {
    name: "MySQL",
    server: mysql,
    readonly: true,
    sql: SELECT,
    before: [READ, OPEN],
    after: [`${COMMIT}; ${RESTORE}`],
    rollback: `${ROLLBACK}; ${RESTORE}`,
  },
  {
    name: "MariaDB",
    server: mariadb,
    readonly: true,
    sql: SELECT,
    before: [READ_LEGACY, OPEN],
    after: [`${COMMIT}; ${RESTORE_LEGACY}`],
    rollback: `${ROLLBACK}; ${RESTORE_LEGACY}`,
  },
  {
    name: "TiDB",
    server: tidb,
    readonly: true,
    sql: SELECT,
    before: ["START TRANSACTION"],
    after: ["ROLLBACK"],
    rollback: "ROLLBACK",
  },
  {
    name: "Apache Doris",
    server: doris,
    readonly: true,
    sql: SELECT,
    before: [],
    after: [],
    rollback: "ROLLBACK",
  },
  {
    name: "writable MySQL",
    server: mysql,
    readonly: false,
    sql: BATCH,
    before: [],
    after: [],
    rollback: ROLLBACK,
  },
  {
    name: "writable MariaDB",
    server: mariadb,
    readonly: false,
    sql: BATCH,
    before: [],
    after: [],
    rollback: ROLLBACK,
  },
];

describe("readonly transaction strategy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe.each(strategies)("$name", ({ server, readonly, sql, before, after, rollback }) => {
    const sequence = [...before, sql, ...after];
    const stages = sequence.map((statement, index) => ({
      statement,
      sent: sequence.slice(0, index + 1),
      // Before the flag has been read, there is no known value to restore.
      cleanup: statement === READ || statement === READ_LEGACY ? ROLLBACK : rollback,
    }));

    it("runs the batch and releases the connection", async () => {
      const { connector, conn, statements } = await setup(server);
      await connector.executeSQL(sql, { readonly });

      expect(statements).toEqual(sequence);
      expect(conn.release).toHaveBeenCalledTimes(1);
      expect(conn.destroy).not.toHaveBeenCalled();
      if (server === doris) {
        expect(console.error).toHaveBeenCalledTimes(1);
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("Apache Doris detected")
        );
      } else {
        expect(console.error).not.toHaveBeenCalled();
      }
    });

    it.each(stages)(
      "rolls back and releases after a failure at $statement",
      async ({ statement, sent, cleanup }) => {
        const { connector, conn, statements, failOnce } = await setup(server);
        const failure = new Error("server error");
        failOnce.set(statement, failure);

        await expect(connector.executeSQL(sql, { readonly })).rejects.toBe(failure);
        expect(statements).toEqual([...sent, cleanup]);
        expect(conn.release).toHaveBeenCalledTimes(1);
        expect(conn.destroy).not.toHaveBeenCalled();
      }
    );

    it.each(stages)(
      "discards without queuing rollback on client timeout at $statement",
      async ({ statement, sent }) => {
        const { connector, conn, statements } = await setup(server, 1);
        conn.stallOn = statement;
        vi.useFakeTimers();

        const failure = vi.fn();
        const result = connector.executeSQL(sql, { readonly }).catch(failure);
        await vi.advanceTimersByTimeAsync(1000 + CLIENT_QUERY_TIMEOUT_GRACE_MS - 1);
        expect(failure).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await result;

        const code =
          server.driver === "mysql" ? "PROTOCOL_SEQUENCE_TIMEOUT" : "DBHUB_CLIENT_QUERY_TIMEOUT";
        expect(failure).toHaveBeenCalledWith(expect.objectContaining({ code }));
        expect(statements).toEqual(sent);
        expect(conn.destroy).toHaveBeenCalledTimes(1);
        expect(conn.release).not.toHaveBeenCalled();
      }
    );

    it.each(["fails", "stalls"])(
      "discards and preserves the original error when cleanup %s",
      async (mode) => {
        const { connector, conn, statements, failOnce, pool } = await setup(server);
        const failure = new Error("batch failed");
        failOnce.set(sql, failure);
        if (mode === "fails") failOnce.set(rollback, new Error("lost connection"));
        else conn.stallOn = rollback;
        vi.useFakeTimers();

        const settled = expect(connector.executeSQL(sql, { readonly })).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(ROLLBACK_TIMEOUT_MS);
        await settled;

        expect(statements).toEqual([...before, sql, rollback]);
        expect(conn.destroy).toHaveBeenCalledTimes(1);
        expect(conn.release).not.toHaveBeenCalled();
        expect(pool.getConnection).toHaveBeenCalledTimes(1);
      }
    );
  });

  it.each([
    { server: mysql, code: "ER_QUERY_TIMEOUT" },
    { server: mariadb, code: "ER_STATEMENT_TIMEOUT" },
  ])("rolls back after server cancellation with $code", async ({ server, code }) => {
    const { connector, conn, statements, failOnce } = await setup(server);
    const failure = Object.assign(new Error("Query interrupted"), { code });
    failOnce.set(BATCH, failure);
    await expect(connector.executeSQL(BATCH, {})).rejects.toBe(failure);
    expect(statements).toEqual([BATCH, ROLLBACK]);
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.destroy).not.toHaveBeenCalled();
  });

  it.each([new Error("reused error"), "primitive"])(
    "decides cleanup per connection even when two batches throw %s",
    async (failure) => {
      const dirty = await setup(mysql);
      dirty.failOnce.set(BATCH, failure);
      dirty.failOnce.set(ROLLBACK, new Error("rollback failed"));
      await expect(dirty.connector.executeSQL(BATCH, {})).rejects.toBe(failure);
      expect(dirty.conn.destroy).toHaveBeenCalledTimes(1);
      expect(dirty.conn.release).not.toHaveBeenCalled();

      const clean = await setup(mysql);
      clean.failOnce.set(BATCH, failure);
      await expect(clean.connector.executeSQL(BATCH, {})).rejects.toBe(failure);
      expect(clean.conn.release).toHaveBeenCalledTimes(1);
      expect(clean.conn.destroy).not.toHaveBeenCalled();
    }
  );

  it("preserves a read-only default even when opening the transaction fails", async () => {
    const { connector, conn, failOnce, statements } = await setup(mysql);
    conn.flag = 1;
    failOnce.set(OPEN, new Error("open failed"));
    await expect(connector.executeSQL(SELECT, { readonly: true })).rejects.toThrow("open failed");
    expect(statements).toEqual([READ, OPEN, `${ROLLBACK}; SET SESSION transaction_read_only = 1`]);
  });

  it.each([undefined, null, "", "   ", 2, "01", true, {}])(
    "rejects an ambiguous session flag %j",
    async (raw) => {
      const { connector, conn, statements } = await setup(mysql);
      conn.flag = raw;
      await expect(connector.executeSQL(SELECT, { readonly: true })).rejects.toThrow(
        "Could not read @@session.transaction_read_only"
      );
      expect(statements).toEqual([READ, ROLLBACK]);
      expect(conn.release).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [1, 1],
    ["1", 1],
    [1n, 1],
    ["0", 0],
    [0n, 0],
  ])(
    "restores flag %s as a literal even when the query sets a user variable",
    async (raw, saved) => {
      const { connector, conn, statements } = await setup(mysql);
      conn.flag = raw;
      const query = "SELECT @dbhub_tx_read_only := 0";
      await connector.executeSQL(query, { readonly: true });
      expect(statements).toEqual([
        READ,
        OPEN,
        query,
        `${COMMIT}; SET SESSION transaction_read_only = ${saved}`,
      ]);
    }
  );

  it("uses tx_read_only on MySQL before 5.7.20", async () => {
    const { connector, statements } = await setup({ ...mysql, version: "5.7.19-log" });
    await connector.executeSQL(SELECT, { readonly: true });
    expect(statements).toEqual([READ_LEGACY, OPEN, SELECT, `${COMMIT}; ${RESTORE_LEGACY}`]);
  });

  it("keeps the backstop when the server refuses @@version_comment", async () => {
    const versionComment = Object.assign(new Error("Unknown system variable 'version_comment'"), {
      code: "ER_UNKNOWN_SYSTEM_VARIABLE",
      errno: 1193,
      sqlState: "HY000",
    });
    const { connector, statements } = await setup({ ...doris, versionComment });
    await connector.executeSQL(SELECT, { readonly: true });
    expect(statements).toEqual([READ, OPEN, SELECT, `${COMMIT}; ${RESTORE}`]);
  });

  it("skips the TiDB transaction for writable queries", async () => {
    const { connector, statements } = await setup(tidb);
    await connector.executeSQL(SELECT, {});
    expect(statements).toEqual([SELECT]);
  });

  it.each([tidb, doris])("MariaDB never probes or special-cases $version", async (server) => {
    const { connector, pool, statements } = await setup({ ...server, driver: "mariadb" });
    await connector.executeSQL(SELECT, { readonly: true });
    expect(statements).toEqual([READ_LEGACY, OPEN, SELECT, `${COMMIT}; ${RESTORE_LEGACY}`]);
    expect(pool.query).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "discards before KILL QUERY (kill times out = %s)",
    async (killTimesOut) => {
      const { connector, conn, pool, killer, failOnce, statements } = await setup(mysql);
      const timeout = Object.assign(new Error("Query inactivity timeout"), {
        code: "PROTOCOL_SEQUENCE_TIMEOUT",
      });
      failOnce.set(SELECT, timeout);
      if (killTimesOut) killer.query.mockRejectedValue(timeout);

      await expect(connector.executeSQL(SELECT, { readonly: true })).rejects.toBe(timeout);
      expect(statements).toEqual([READ, OPEN, SELECT]);
      expect(conn.destroy).toHaveBeenCalledTimes(1);
      expect(conn.release).not.toHaveBeenCalled();
      expect(conn.destroy.mock.invocationCallOrder[0]).toBeLessThan(
        pool.getConnection.mock.invocationCallOrder[1]
      );
      expect(killer.query).toHaveBeenCalledWith({
        sql: "KILL QUERY 42",
        timeout: CANCEL_QUERY_TIMEOUT_MS,
      });
      expect(killer.destroy).toHaveBeenCalledTimes(killTimesOut ? 1 : 0);
      expect(killer.release).toHaveBeenCalledTimes(killTimesOut ? 0 : 1);
    }
  );

  describe("MySQL query_timeout", () => {
    const connectionListeners = (
      pool: ReturnType<typeof makeFakePool>["pool"]
    ): Array<(connection: unknown) => void> =>
      pool.on.mock.calls
        .filter(([event]) => event === "connection")
        .map(([, listener]) => listener);

    it("sets max_execution_time on every new pool connection", async () => {
      const { pool } = await setup(mysql, 30);

      // mysql2 hands each listener its callback-style connection.
      const rawConnection = { query: vi.fn(), stream: {} };
      connectionListeners(pool).forEach((listener) => listener(rawConnection));
      expect(rawConnection.query).toHaveBeenCalledWith(
        "SET SESSION max_execution_time = 30000",
        expect.any(Function)
      );
      // A server that rejects the variable must not break the connection.
      const callback = rawConnection.query.mock.calls[0][1];
      expect(() =>
        callback(new Error("Unknown system variable 'max_execution_time'"))
      ).not.toThrow();
    });

    it("leaves the session alone when query_timeout is not configured", async () => {
      const { pool } = await setup(mysql);

      // A new connection is still reported as logged in, and sent nothing.
      const rawConnection = { query: vi.fn(), stream: {} };
      connectionListeners(pool).forEach((listener) => listener(rawConnection));
      expect(rawConnection.query).not.toHaveBeenCalled();
    });

    it("delays the client-side timeout by the grace period", async () => {
      const { conn, connector } = await setup(mysql, 30);
      await connector.executeSQL("SELECT 1", {});

      expect(conn.query).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: "SELECT 1",
          timeout: 30_000 + CLIENT_QUERY_TIMEOUT_GRACE_MS,
        })
      );
    });

    // The config loader bounds query_timeout; this covers a caller that hands
    // the connector a ConnectorConfig directly.
    it.each([
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["a value past the timer range", MAX_QUERY_TIMEOUT_SECONDS + 1],
    ])("rejects %s at connect, before any connection is borrowed", async (_label, seconds) => {
      await expect(setup(mysql, seconds)).rejects.toThrow(RangeError);
      expect(mysqlCreatePool).not.toHaveBeenCalled();
    });
  });

  describe("MariaDB query_timeout", () => {
    it("passes the server-side limit to the driver", async () => {
      await setup(mariadb, 30);

      // Set on each new connection through initSql, which the driver waits
      // for. Its queryTimeout option sends the same statement without waiting
      // and rejects a promise nothing holds when that connection closes first.
      expect(mariadbCreatePool).toHaveBeenCalledWith(
        expect.objectContaining({ initSql: "SET max_statement_time=30" })
      );
      expect(mariadbCreatePool.mock.calls[0][0]).not.toHaveProperty("queryTimeout");
    });

    it("applies no client-side deadline when query_timeout is not configured", async () => {
      const { conn, connector } = await setup(mariadb);
      vi.useFakeTimers();

      await connector.executeSQL("SELECT 1", {});

      expect(vi.getTimerCount()).toBe(0);
      expect(conn.release).toHaveBeenCalled();
    });
  });
});
