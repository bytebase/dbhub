import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fakeMysqlProbe, mysqlIdentityAnswer } from "./shared/fake-mysql-probe.js";

/**
 * A connect() that fails after creating its pool must close it.
 *
 * `ConnectorManager.connectSource` only registers a connector in `this.connectors`
 * *after* connect() resolves, so a pool stranded by a failed attempt is never
 * reachable from `disconnect()`. Lazy sources retry on every tool call, so an
 * unreachable database would otherwise strand a fresh pool per invocation.
 */

const mysqlCreatePool = vi.fn();
const mysqlCreateConnection = vi.fn();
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

// The connection MySQL's connect() opens to read the server's version, before the pool.
vi.mock("mysql2", () => ({
  default: {
    get createConnection() {
      return mysqlCreateConnection;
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
    // MySQL does the same, and asks that connection for the server's version.
    mysqlCreateConnection.mockImplementation(() => fakeMysqlProbe());
  });

  afterEach(() => {
    // Restore the console spy: clearAllMocks() resets calls but leaves the spy
    // installed, so without this each test stacks another wrapper on the last.
    vi.restoreAllMocks();
  });

  // Each driver's pool factory, the pool method connect() probes with, and the one that closes it.
  it.each([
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
  // MySQL reads the server's version on a connection of its own, opened and
  // closed before the pool is created. mysql2 drops its connect timer at the
  // server's first packet and has none on an open connection, so a server
  // that greeted and never answered the login, or took the login and never
  // answered a statement, held connect() for good.
  describe("MySQL's connection before the pool", () => {
    const DSN = "mysql://u:p@localhost:3306/db";
    const neverAnswers = new Promise(() => {});
    const probeWith = (...args: Parameters<typeof fakeMysqlProbe>) => {
      const probe = fakeMysqlProbe(...args);
      mysqlCreateConnection.mockReturnValue(probe);
      return probe;
    };
    const pool = () => {
      const created = { end: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
      mysqlCreatePool.mockReturnValue(created);
      return created;
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    // connect() does not time the login itself. mysql2 opens every connection
    // of the source, this one and the pool's, on a socket from one
    // LoginDeadline, through its `stream` option (mysql-login-deadline.test.ts
    // runs the deadline; this checks what it is given).
    it.each([
      ["connection_timeout", { connectionTimeoutSeconds: 3 }, 3000],
      ["the driver's own connect timeout when none is set", undefined, 10_000],
    ])("gives the login of every connection, its own and the pool's, %s", async (_name, config, ms) => {
      const server = net.createServer((socket) => socket.on("error", () => {}));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      probeWith();
      pool();
      const connector = new MySQLConnector();
      await connector.connect(DSN, undefined, config);

      const openSocket = mysqlCreatePool.mock.calls[0][0].stream;
      expect(openSocket).toBeTypeOf("function");
      expect(mysqlCreateConnection.mock.calls[0][0].stream).toBe(openSocket);

      vi.useFakeTimers();
      const socket: net.Socket = openSocket({
        config: { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port },
      });
      socket.on("error", () => {});
      try {
        vi.advanceTimersByTime(ms - 1);
        expect(socket.destroyed).toBe(false);
        vi.advanceTimersByTime(1);
        expect(socket.destroyed).toBe(true);
      } finally {
        socket.destroy();
        server.close();
        await connector.disconnect();
      }
    });

    // With query_timeout a new pool connection is sent two statements ahead
    // of its caller's first. mysql2 times neither.
    it.each([
      ["ends a new pool connection whose setup statements are not all answered", 1, true],
      ["keeps one whose setup statements are all answered", 2, false],
    ])("%s", async (_name, answers, destroyed) => {
      probeWith();
      const created = pool();
      const connector = new MySQLConnector();
      await connector.connect(DSN, undefined, { connectionTimeoutSeconds: 3, queryTimeoutSeconds: 30 });
      const openSocket = mysqlCreatePool.mock.calls[0][0].stream;
      const server = net.createServer((socket) => socket.on("error", () => {}));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

      vi.useFakeTimers();
      const socket: net.Socket = openSocket({
        config: { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port },
      });
      const errors: Error[] = [];
      socket.on("error", (error) => errors.push(error));
      try {
        // Logged in 2 s after the socket was opened: the setup has 3 s of its own.
        vi.advanceTimersByTime(2000);
        const query = vi.fn();
        const listeners = created.on.mock.calls.filter(([event]) => event === "connection");
        listeners.forEach(([, listener]) => listener({ stream: socket, query }));
        expect(query.mock.calls.map(([sql]) => sql)).toEqual([
          "SET SESSION max_execution_time = 30000",
          "SELECT CONNECTION_ID() AS id",
        ]);
        query.mock.calls.slice(0, answers).forEach(([, answered]) => answered(null, [{ id: 7 }]));

        vi.advanceTimersByTime(2999);
        expect(socket.destroyed).toBe(false);
        // Async: the socket reports the error it was destroyed with a tick later.
        await vi.advanceTimersByTimeAsync(1);

        expect(socket.destroyed).toBe(destroyed);
        expect(errors.map((error) => error.message)).toEqual(
          destroyed ? ["Logged in, but the server did not answer the session setup within 3000ms"] : []
        );
      } finally {
        socket.destroy();
        server.close();
        await connector.disconnect();
      }
    });

    it("reports a new pool connection to the deadline as logged in", async () => {
      probeWith();
      const created = pool();
      const connector = new MySQLConnector();
      await connector.connect(DSN, undefined, { connectionTimeoutSeconds: 3 });
      const openSocket = mysqlCreatePool.mock.calls[0][0].stream;
      const server = net.createServer((socket) => socket.on("error", () => {}));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

      vi.useFakeTimers();
      const socket: net.Socket = openSocket({
        config: { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port },
      });
      try {
        // mysql2 emits 'connection' once a pool connection is logged in.
        const listeners = created.on.mock.calls.filter(([event]) => event === "connection");
        listeners.forEach(([, listener]) => listener({ stream: socket, query: vi.fn() }));
        vi.advanceTimersByTime(60_000);

        expect(socket.destroyed).toBe(false);
      } finally {
        socket.destroy();
        server.close();
        await connector.disconnect();
      }
    });

    it("reports a login the server refuses as it is, and creates no pool", async () => {
      const denied = Object.assign(new Error("Access denied for user 'u'@'localhost'"), {
        code: "ER_ACCESS_DENIED_ERROR",
        errno: 1045,
      });
      const probe = probeWith(mysqlIdentityAnswer, denied);

      await expect(new MySQLConnector().connect(DSN)).rejects.toBe(denied);

      expect(probe.destroy).toHaveBeenCalledTimes(1);
      // The socket too: mysql2's destroy() waits for the server to close its end.
      expect(probe.stream.destroy).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).not.toHaveBeenCalled();
    });

    it.each([
      ["connection_timeout", { connectionTimeoutSeconds: 3 }, 3000],
      ["the driver's own connect timeout when none is set", undefined, 10_000],
    ])("gives the first statement %s, then destroys the connection", async (_name, config, ms) => {
      vi.useFakeTimers();
      const probe = probeWith(() => neverAnswers);

      const outcome = new MySQLConnector().connect(DSN, undefined, config).catch((error) => error);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(probe.destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(await outcome).toMatchObject({
        code: "ETIMEDOUT",
        message: `Connected, but the server did not answer the first query within ${ms}ms`,
      });
      expect(probe.destroy).toHaveBeenCalledTimes(1);
      expect(probe.stream.destroy).toHaveBeenCalledTimes(1);
      expect(probe.end).not.toHaveBeenCalled();
      expect(mysqlCreatePool).not.toHaveBeenCalled();
    });

    it("gives the second statement the same time", async () => {
      vi.useFakeTimers();
      const probe = probeWith((sql) => (sql.includes("version_comment") ? neverAnswers : mysqlIdentityAnswer(sql)));

      const outcome = new MySQLConnector().connect(DSN, undefined, { connectionTimeoutSeconds: 3 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(3000);

      expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
      expect(probe.destroy).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).not.toHaveBeenCalled();
    });

    it("closes the connection and creates the pool when the server answers", async () => {
      const probe = probeWith();
      const created = pool();

      const connector = new MySQLConnector();
      await connector.connect(DSN);

      // The quit, then the socket, whatever became of the quit.
      expect(probe.end).toHaveBeenCalledTimes(1);
      expect(probe.destroy).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).toHaveBeenCalledTimes(1);
      expect(created.end).not.toHaveBeenCalled();
      await connector.disconnect();
      expect(created.end).toHaveBeenCalledTimes(1);
    });

    it("does not wait for a quit the server never takes", async () => {
      vi.useFakeTimers();
      const probe = probeWith();
      probe.end.mockReturnValue(neverAnswers as Promise<void>);
      pool();

      const connecting = new MySQLConnector().connect(DSN, undefined, { connectionTimeoutSeconds: 3 });
      await vi.advanceTimersByTimeAsync(3000);
      await connecting;

      expect(probe.destroy).toHaveBeenCalledTimes(1);
    });

    // The comment is best effort: a server without the variable refuses the
    // statement, and the server's error packet carries a SQLSTATE.
    it("connects when the server refuses @@version_comment", async () => {
      const probe = probeWith((sql) => {
        if (sql.includes("version_comment")) {
          throw Object.assign(new Error("Unknown system variable 'version_comment'"), {
            code: "ER_UNKNOWN_SYSTEM_VARIABLE",
            errno: 1193,
            sqlState: "HY000",
          });
        }
        return mysqlIdentityAnswer(sql);
      });
      pool();

      await new MySQLConnector().connect(DSN);

      expect(probe.end).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).toHaveBeenCalledTimes(1);
    });

    // A connection that dropped is not a server without the variable. Taken
    // for one, the connect succeeded with its only connection gone.
    it.each([
      ["is closed by the server", { code: "PROTOCOL_CONNECTION_LOST", message: "Connection lost: The server closed the connection." }],
      ["is reset", { code: "ECONNRESET", message: "read ECONNRESET", errno: -54 }],
    ])("fails the connect when the connection %s at @@version_comment", async (_name, fields) => {
      const lost = Object.assign(new Error(fields.message), fields);
      const probe = probeWith((sql) => {
        if (sql.includes("version_comment")) {
          throw lost;
        }
        return mysqlIdentityAnswer(sql);
      });

      await expect(new MySQLConnector().connect(DSN)).rejects.toBe(lost);

      expect(probe.destroy).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).not.toHaveBeenCalled();
    });

    // Every pool connection will run the settings. A server that rejects
    // them must fail the connect, not the first call on the source.
    it("fails the connect when the server rejects a [sources.session] setting", async () => {
      const refused = Object.assign(new Error("Unknown system variable 'no_such_variable'"), {
        code: "ER_UNKNOWN_SYSTEM_VARIABLE",
        errno: 1193,
        sqlState: "HY000",
      });
      const probe = probeWith((sql) => {
        if (sql.startsWith("SET SESSION")) {
          throw refused;
        }
        return mysqlIdentityAnswer(sql);
      });

      await expect(
        new MySQLConnector().connect(DSN, undefined, { sessionSettings: { no_such_variable: 1 } })
      ).rejects.toBe(refused);

      expect(probe.query.mock.calls[0][0]).toMatch(/^SET SESSION .*no_such_variable/);
      expect(probe.destroy).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).not.toHaveBeenCalled();
    });

    it("destroys the connection when a statement fails on its own", async () => {
      const probe = probeWith(() => {
        throw PROBE_FAILURE;
      });

      await expect(new MySQLConnector().connect(DSN)).rejects.toBe(PROBE_FAILURE);

      expect(probe.destroy).toHaveBeenCalledTimes(1);
      expect(mysqlCreatePool).not.toHaveBeenCalled();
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
    mariadbCreatePool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(PROBE_FAILURE),
      end,
      on: vi.fn(),
    });

    const connector = new MariaDBConnector();
    // The connection error is the diagnostic one; a noisy teardown must not mask it.
    await expect(connector.connect("mariadb://u:p@localhost:3306/db")).rejects.toThrow(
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

  it("repeated failed attempts do not strand connections", async () => {
    const probes: Array<ReturnType<typeof fakeMysqlProbe>> = [];
    mysqlCreateConnection.mockImplementation(() => {
      const probe = fakeMysqlProbe(() => {
        throw PROBE_FAILURE;
      });
      probes.push(probe);
      return probe;
    });

    // Mirrors a lazy source retrying on each tool call.
    const connector = new MySQLConnector();
    for (let i = 0; i < 3; i++) {
      await expect(connector.connect("mysql://u:p@localhost:3306/db")).rejects.toThrow();
    }

    expect(probes).toHaveLength(3);
    expect(probes.every((probe) => probe.destroy.mock.calls.length === 1)).toBe(true);
    // The pool comes after the connection that failed: there is none to strand.
    expect(mysqlCreatePool).not.toHaveBeenCalled();
  });
});
