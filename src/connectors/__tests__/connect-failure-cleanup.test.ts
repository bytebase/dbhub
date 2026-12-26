import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * A connect() that fails after creating its pool must close it.
 *
 * `ConnectorManager.connectSource` only registers a connector in `this.connectors`
 * *after* connect() resolves, so a pool stranded by a failed attempt is never
 * reachable from `disconnect()`. Lazy sources retry on every tool call, so an
 * unreachable database would otherwise strand a fresh pool per invocation.
 */

const mysqlCreatePool = vi.fn();
const mariadbCreatePool = vi.fn();
const mariadbCreateConnection = vi.fn();
const pgPoolCtor = vi.fn();

vi.mock("mysql2/promise", () => ({
  default: {
    get createPool() {
      return mysqlCreatePool;
    },
  },
}));

vi.mock("mariadb", () => ({
  createPool: (...args: any[]) => mariadbCreatePool(...args),
  createConnection: (...args: any[]) => mariadbCreateConnection(...args),
}));

vi.mock("pg", () => ({
  default: {
    // The connector derives its client class from this one.
    Client: class {},
    Pool: function (this: any, ...args: any[]) {
      return pgPoolCtor(...args);
    },
  },
}));

const mssqlPoolCtor = vi.fn();

vi.mock("mssql", () => ({
  default: {
    ConnectionPool: function (this: any, ...args: any[]) {
      return mssqlPoolCtor(...args);
    },
  },
}));

const { MySQLConnector } = await import("../mysql/index.js");
const { MariaDBConnector } = await import("../mariadb/index.js");
const { PostgresConnector } = await import("../postgres/index.js");
const { SQLServerConnector } = await import("../sqlserver/index.js");

const PROBE_FAILURE = new Error("ECONNREFUSED");

const fakeMariadbConnection = (query = vi.fn().mockResolvedValue([{ 1: 1 }])) => ({
  query,
  end: vi.fn().mockResolvedValue(undefined),
});

// A connection as the mariadb pool hands it out, and a pool that hands it out.
const fakeMariadbPoolConnection = (query = vi.fn().mockResolvedValue([{ 1: 1 }])) => ({
  query,
  release: vi.fn().mockResolvedValue(undefined),
  destroy: vi.fn(),
});
const fakeMariadbPool = (connection = fakeMariadbPoolConnection()) => ({
  getConnection: vi.fn().mockResolvedValue(connection),
  end: vi.fn().mockResolvedValue(undefined),
  on: vi.fn(),
});

describe("connect() failure cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The connectors log the failure; keep test output readable.
    vi.spyOn(console, "error").mockImplementation(() => {});
    // MariaDB opens and closes one connection before it creates its pool.
    mariadbCreateConnection.mockResolvedValue(fakeMariadbConnection());
  });

  afterEach(() => {
    // Restore the console spy: clearAllMocks() resets calls but leaves the spy
    // installed, so without this each test stacks another wrapper on the last.
    vi.restoreAllMocks();
  });

  // Each driver's pool factory, the pool method connect() probes with, and the one that closes it.
  it.each([
    ["MySQL", MySQLConnector, mysqlCreatePool, "getConnection", "end", "mysql://u:p@localhost:3306/db"],
    ["MariaDB", MariaDBConnector, mariadbCreatePool, "getConnection", "end", "mariadb://u:p@localhost:3306/db"],
    ["PostgreSQL", PostgresConnector, pgPoolCtor, "connect", "end", "postgres://u:p@localhost:5432/db"],
    ["SQL Server", SQLServerConnector, mssqlPoolCtor, "connect", "close", "sqlserver://u:p@localhost:1433/db"],
  ])("%s closes the pool when the connection probe fails", async (_name, Connector, poolFactory, probe, closer, dsn) => {
    const close = vi.fn();
    poolFactory.mockReturnValue({
      [probe]: vi.fn().mockRejectedValue(PROBE_FAILURE),
      [closer]: close,
      on: vi.fn(),
    });

    await expect(new Connector().connect(dsn)).rejects.toThrow("ECONNREFUSED");
    expect(close).toHaveBeenCalledTimes(1);
  });

  // A mariadb pool that cannot connect keeps trying until its acquireTimeout
  // (10 s) and then rejects with its own "pool timeout". With a wrong password
  // that was ten logins for one connect, which can lock the account. So
  // connect() opens one connection first, and creates the pool only when that
  // one worked.
  describe("MariaDB's first connection", () => {
    const DSN = "mariadb://u:p@localhost:3306/db";

    it("is tried once, and no pool is created when it is refused", async () => {
      const denied = Object.assign(new Error("Access denied for user 'u'@'10.0.0.9' (using password: YES)"), {
        code: "ER_ACCESS_DENIED_ERROR",
        errno: 1045,
      });
      mariadbCreateConnection.mockRejectedValue(denied);

      // The driver's own error, not a pool timeout that wraps it.
      await expect(new MariaDBConnector().connect(DSN)).rejects.toBe(denied);

      expect(mariadbCreateConnection).toHaveBeenCalledTimes(1);
      expect(mariadbCreatePool).not.toHaveBeenCalled();
    });

    // The driver drops its connect timeout once the connection is open, so a
    // query on it would wait with no limit on a server that stopped
    // answering, and so would every call waiting on this connect.
    it("runs nothing: being open is the answer", async () => {
      const connection = fakeMariadbConnection();
      mariadbCreateConnection.mockResolvedValue(connection);
      mariadbCreatePool.mockReturnValue(fakeMariadbPool());

      const connector = new MariaDBConnector();
      await connector.connect(DSN);

      expect(connection.query).not.toHaveBeenCalled();
      expect(connection.end).toHaveBeenCalledTimes(1);
      await connector.disconnect();
    });

    it("is closed before the pool is created, with the settings the pool gets", async () => {
      const connection = fakeMariadbConnection();
      mariadbCreateConnection.mockResolvedValue(connection);
      const closedFirst: boolean[] = [];
      mariadbCreatePool.mockImplementation(() => {
        closedFirst.push(connection.end.mock.calls.length === 1);
        return fakeMariadbPool();
      });

      const connector = new MariaDBConnector();
      await connector.connect(DSN, undefined, { connectionTimeoutSeconds: 7 });

      expect(closedFirst).toEqual([true]);
      expect(mariadbCreateConnection.mock.calls[0][0]).toMatchObject({ host: "localhost", connectTimeout: 7000 });
      expect(mariadbCreatePool.mock.calls[0][0]).toBe(mariadbCreateConnection.mock.calls[0][0]);
      await connector.disconnect();
    });

    it("does not hide the result when closing it fails", async () => {
      const connection = fakeMariadbConnection();
      connection.end.mockRejectedValue(new Error("end exploded"));
      mariadbCreateConnection.mockResolvedValue(connection);
      mariadbCreatePool.mockReturnValue(fakeMariadbPool());

      const connector = new MariaDBConnector();
      await expect(connector.connect(DSN)).resolves.toBeUndefined();
      await connector.disconnect();
    });
  });

  // The driver has no client-side timer on an open connection. A server that
  // accepts the login and then stops answering would hold connect() for
  // good, and with it every call waiting on the same connect.
  // mysql2 has no timer once a connection is open, so a server that accepted
  // the login and then stopped answering held connect() for good.
  describe("MySQL's first statements", () => {
    const DSN = "mysql://u:p@localhost:3306/db";
    const neverAnswers = new Promise(() => {});
    const answers = (sql: string) =>
      sql.includes("version_comment")
        ? [[{ version_comment: "MySQL Community Server - GPL" }], []]
        : [[{ version: "8.0.36" }], []];
    const mysqlPool = (query: (sql: string) => unknown) => {
      // The driver answers with a promise, whatever the statement does.
      const connection = { query: vi.fn(async (sql: string) => query(sql)), release: vi.fn(), destroy: vi.fn() };
      const pool = {
        getConnection: vi.fn().mockResolvedValue(connection),
        end: vi.fn().mockResolvedValue(undefined),
        on: vi.fn(),
      };
      mysqlCreatePool.mockReturnValue(pool);
      return { pool, connection };
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ["connection_timeout", { connectionTimeoutSeconds: 3 }, 3000],
      ["the driver's own connect timeout when none is set", undefined, 10_000],
    ])("gives the server %s to answer, then discards the connection and closes the pool", async (_name, config, ms) => {
      vi.useFakeTimers();
      const { pool, connection } = mysqlPool(() => neverAnswers);

      const outcome = new MySQLConnector().connect(DSN, undefined, config).then(
        () => "connected",
        (error) => error
      );
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(connection.destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      // ETIMEDOUT: reported to a caller as a source that cannot be reached.
      expect(await outcome).toMatchObject({
        code: "ETIMEDOUT",
        message: `Connected, but the server did not answer the first query within ${ms}ms`,
      });
      // Discarded, not released: the pool would hand it to the next caller
      // with its statement still unanswered.
      expect(connection.destroy).toHaveBeenCalledTimes(1);
      expect(connection.release).not.toHaveBeenCalled();
      expect(pool.end).toHaveBeenCalledTimes(1);
    });

    it("gives the second statement the same time", async () => {
      vi.useFakeTimers();
      const { connection } = mysqlPool((sql) => (sql.includes("version_comment") ? neverAnswers : answers(sql)));

      const outcome = new MySQLConnector().connect(DSN, undefined, { connectionTimeoutSeconds: 3 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(3000);

      expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
      expect(connection.destroy).toHaveBeenCalledTimes(1);
    });

    it("returns the connection to the pool when the server answers", async () => {
      const { pool, connection } = mysqlPool(answers);

      await new MySQLConnector().connect(DSN);

      expect(connection.release).toHaveBeenCalledTimes(1);
      expect(connection.destroy).not.toHaveBeenCalled();
      expect(pool.end).not.toHaveBeenCalled();
    });

    // A server without the variable: the comment is best effort.
    it("connects when @@version_comment cannot be read", async () => {
      const { connection } = mysqlPool((sql) => {
        if (sql.includes("version_comment")) {
          throw Object.assign(new Error("Unknown system variable 'version_comment'"), { code: "ER_UNKNOWN_SYSTEM_VARIABLE" });
        }
        return answers(sql);
      });

      await new MySQLConnector().connect(DSN);

      expect(connection.release).toHaveBeenCalledTimes(1);
    });

    it("returns the connection to the pool when a statement fails on its own", async () => {
      const { pool, connection } = mysqlPool(() => {
        throw PROBE_FAILURE;
      });

      await expect(new MySQLConnector().connect(DSN)).rejects.toBe(PROBE_FAILURE);

      expect(connection.release).toHaveBeenCalledTimes(1);
      expect(connection.destroy).not.toHaveBeenCalled();
      expect(pool.end).toHaveBeenCalledTimes(1);
    });
  });

  // The pool answers a request it cannot serve only after its own
  // `acquireTimeout` (10 s), so a server that went away right after the first
  // connection held connect() that long.
  describe("MariaDB's wait for the pool's first connection", () => {
    const DSN = "mariadb://u:p@localhost:3306/db";

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A pool whose request for a connection settles when the test says. */
    const poolWithPendingRequest = () => {
      let settle!: { resolve(connection: unknown): void; reject(error: unknown): void };
      const request = new Promise((resolve, reject) => {
        settle = { resolve, reject };
      });
      const pool = { ...fakeMariadbPool(), getConnection: vi.fn().mockReturnValue(request) };
      return { pool, settle };
    };

    it.each([
      ["connection_timeout", { connectionTimeoutSeconds: 3 }, 3000],
      ["the driver's own connect timeout when none is set", undefined, 1000],
    ])("gives the pool %s to open one, then closes the pool", async (_name, config, ms) => {
      vi.useFakeTimers();
      const { pool } = poolWithPendingRequest();
      mariadbCreatePool.mockReturnValue(pool);

      const outcome = new MariaDBConnector().connect(DSN, undefined, config).then(
        () => "connected",
        (error) => error
      );
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(pool.end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      // ETIMEDOUT: reported to a caller as a source that cannot be reached.
      expect(await outcome).toMatchObject({
        code: "ETIMEDOUT",
        message: `Connected once, but the pool opened no connection within ${ms}ms`,
      });
      expect(pool.end).toHaveBeenCalledTimes(1);
    });

    // Closing the pool turns the waiting request down. Nothing is waiting
    // for that answer any more, and Node ends the process on a rejection
    // nothing handles.
    it("handles the request the closed pool turns down", async () => {
      vi.useFakeTimers();
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const { pool, settle } = poolWithPendingRequest();
        mariadbCreatePool.mockReturnValue(pool);

        const outcome = new MariaDBConnector().connect(DSN).catch((error) => error);
        await vi.advanceTimersByTimeAsync(1000);
        await outcome;
        settle.reject(Object.assign(new Error("pool is ending, connection request aborted"), { code: "ER_CLOSING_POOL" }));
        vi.useRealTimers();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    // Held, it would keep pool.end() waiting ten seconds for it.
    it("gives back a connection that arrives after the wait is over", async () => {
      vi.useFakeTimers();
      const { pool, settle } = poolWithPendingRequest();
      mariadbCreatePool.mockReturnValue(pool);
      const late = fakeMariadbPoolConnection();

      const outcome = new MariaDBConnector().connect(DSN).catch((error) => error);
      await vi.advanceTimersByTimeAsync(1000);
      await outcome;
      settle.resolve(late);
      await vi.advanceTimersByTimeAsync(0);

      expect(late.release).toHaveBeenCalledTimes(1);
      expect(late.query).not.toHaveBeenCalled();
    });

    it("reports the pool's own failure as it is", async () => {
      const pool = { ...fakeMariadbPool(), getConnection: vi.fn().mockRejectedValue(PROBE_FAILURE) };
      mariadbCreatePool.mockReturnValue(pool);

      await expect(new MariaDBConnector().connect(DSN)).rejects.toBe(PROBE_FAILURE);
      expect(pool.end).toHaveBeenCalledTimes(1);
    });
  });

  describe("MariaDB's first query on the pool", () => {
    const DSN = "mariadb://u:p@localhost:3306/db";
    const neverAnswers = () => vi.fn().mockReturnValue(new Promise(() => {}));

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ["connection_timeout", { connectionTimeoutSeconds: 3 }, 3000],
      ["the driver's own connect timeout when none is set", undefined, 1000],
    ])("gives the server %s to answer, then discards the connection and closes the pool", async (_name, config, ms) => {
      vi.useFakeTimers();
      const connection = fakeMariadbPoolConnection(neverAnswers());
      const pool = fakeMariadbPool(connection);
      mariadbCreatePool.mockReturnValue(pool);

      const connecting = new MariaDBConnector().connect(DSN, undefined, config);
      const outcome = connecting.then(
        () => "connected",
        (error) => error
      );
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(connection.destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      // ETIMEDOUT: reported to a caller as a source that cannot be reached.
      expect(await outcome).toMatchObject({
        code: "ETIMEDOUT",
        message: `Connected, but the server did not answer the first query within ${ms}ms`,
      });
      // Discarded, not released: left in the pool it would hold pool.end().
      expect(connection.destroy).toHaveBeenCalledTimes(1);
      expect(connection.release).not.toHaveBeenCalled();
      expect(connection.destroy.mock.invocationCallOrder[0]).toBeLessThan(pool.end.mock.invocationCallOrder[0]);
      expect(pool.end).toHaveBeenCalledTimes(1);
    });

    it("returns the connection to the pool when the query fails on its own", async () => {
      const connection = fakeMariadbPoolConnection(vi.fn().mockRejectedValue(PROBE_FAILURE));
      const pool = fakeMariadbPool(connection);
      mariadbCreatePool.mockReturnValue(pool);

      await expect(new MariaDBConnector().connect(DSN)).rejects.toBe(PROBE_FAILURE);

      expect(connection.release).toHaveBeenCalledTimes(1);
      expect(connection.destroy).not.toHaveBeenCalled();
      expect(pool.end).toHaveBeenCalledTimes(1);
    });

    it("returns the connection to the pool when the server answers", async () => {
      const connection = fakeMariadbPoolConnection();
      mariadbCreatePool.mockReturnValue(fakeMariadbPool(connection));

      const connector = new MariaDBConnector();
      await connector.connect(DSN);

      expect(connection.query).toHaveBeenCalledWith("SELECT 1");
      expect(connection.release).toHaveBeenCalledTimes(1);
      expect(connection.destroy).not.toHaveBeenCalled();
      await connector.disconnect();
    });
  });

  it("surfaces the original error even when teardown itself fails", async () => {
    const end = vi.fn().mockRejectedValue(new Error("pool.end exploded"));
    mysqlCreatePool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(PROBE_FAILURE),
      end,
    });

    const connector = new MySQLConnector();
    // The connection error is the diagnostic one; a noisy teardown must not mask it.
    await expect(connector.connect("mysql://u:p@localhost:3306/db")).rejects.toThrow(
      "ECONNREFUSED"
    );
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("SQLite releases the handle when the init script fails", async () => {
    // Real node:sqlite (not mocked): the handle opens fine, then exec() throws.
    const { SQLiteConnector } = await import("../sqlite/index.js");
    const dbPath = path.join(os.tmpdir(), `dbhub-cleanup-${process.pid}.db`);
    const connector = new SQLiteConnector();

    try {
      await expect(
        connector.connect(`sqlite:///${dbPath}`, "THIS IS NOT VALID SQL;")
      ).rejects.toThrow();

      // Handle released -> the connector reports itself disconnected rather than
      // holding an open database it can never close.
      await expect(connector.executeSQL("SELECT 1", {})).rejects.toThrow(/not connected/i);
    } finally {
      await fs.promises.rm(dbPath, { force: true });
    }
  });

  it("repeated failed attempts do not strand pools", async () => {
    const ends: ReturnType<typeof vi.fn>[] = [];
    mysqlCreatePool.mockImplementation(() => {
      const end = vi.fn();
      ends.push(end);
      return { query: vi.fn().mockRejectedValue(PROBE_FAILURE), end };
    });

    // Mirrors a lazy source retrying on each tool call.
    const connector = new MySQLConnector();
    for (let i = 0; i < 3; i++) {
      await expect(connector.connect("mysql://u:p@localhost:3306/db")).rejects.toThrow();
    }

    expect(ends).toHaveLength(3);
    expect(ends.every((end) => end.mock.calls.length === 1)).toBe(true);
  });
});
