import { describe, expect, it } from "vitest";
import type { ConnectorType } from "../../connectors/interface.js";
import { classifyConnectionError, TUNNEL_ERROR_MARKER } from "../error-classifier.js";

const refused = { code: "ECONNREFUSED" };
const denied = { code: "ER_ACCESS_DENIED_ERROR", errno: 1045 };
const poolTimeout = (cause?: unknown) => ({
  code: "ER_GET_CONNECTION_TIMEOUT",
  errno: 45028,
  cause,
});

describe("classifyConnectionError", () => {
  it.each(["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET"])(
    "recognizes socket code %s independently of the driver",
    (code) => {
      expect(classifyConnectionError({ code }, "clickhouse", "db")?.code).toBe(
        "SOURCE_UNREACHABLE"
      );
    }
  );

  it.each<[ConnectorType, unknown]>([
    ["postgres", { message: "Connection terminated unexpectedly" }],
    ["postgres", { message: "timeout expired" }],
    ["mysql", { code: "PROTOCOL_CONNECTION_LOST" }],
    ["mariadb", poolTimeout(refused)],
    ["mariadb", poolTimeout({ code: "ER_CONNECTION_TIMEOUT" })],
    ["mariadb", poolTimeout({ code: "ER_SOCKET_UNEXPECTED_CLOSE" })],
    ["sqlserver", { name: "ConnectionError", code: "ETIMEOUT" }],
    ["oracle", { code: "NJS-503" }],
    ["oracle", { code: "NJS-500" }],
    ["oracle", { code: "NJS-510" }],
    ["mongodb", { name: "MongoServerSelectionError" }],
    ["mongodb", { name: "MongoNetworkError", code: 18 }],
    ["mongodb", { name: "MongoNetworkTimeoutError" }],
    ["redis", { name: "ConnectionTimeoutError" }],
    ["redis", { name: "SocketClosedUnexpectedlyError" }],
    ["redis", { name: "SocketTimeoutError" }],
  ])("%s connection loss gives retry advice only before dispatch (%j)", (type, error) => {
    const connecting = classifyConnectionError(error, type, "shop");
    expect(connecting).toEqual(classifyConnectionError(error, type, "shop", "connecting"));
    expect(connecting).toEqual({
      code: "SOURCE_UNREACHABLE",
      message: expect.stringMatching(/Source 'shop' is unreachable\..*then retry\.$/),
    });
    const running = classifyConnectionError(error, type, "shop", "running");
    expect(running?.code).toBe("SOURCE_UNREACHABLE");
    expect(running?.message).toContain("Source 'shop' became unreachable");
    expect(running?.message).toContain("may have completed");
    expect(running?.message).toContain("check whether a write took effect before running it again");
    expect(running?.message).not.toContain("then retry");
  });

  it.each<[ConnectorType, unknown[]]>([
    [
      "postgres",
      [{ code: "28P01" }, { code: "28000", message: "Connection terminated unexpectedly" }],
    ],
    ["mysql", [{ code: "ER_ACCESS_DENIED_ERROR" }, { errno: 1045 }, { errno: 1698 }]],
    [
      "mariadb",
      [{ code: "ER_ACCESS_DENIED_ERROR" }, { errno: 1045 }, { errno: 1698 }, poolTimeout(denied)],
    ],
    ["sqlserver", [{ code: "ELOGIN", originalError: refused }]],
    ["oracle", [{ code: "ORA-01017" }, { code: "ORA-28000" }]],
    ["clickhouse", ["516", "192", "193", "194"].map((code) => ({ code }))],
    ["mongodb", [{ code: 18 }, { code: 13 }, { code: 8000 }]],
    [
      "redis",
      [
        new Error("WRONGPASS secret"),
        new Error("NOAUTH Authentication required."),
        new Error("NOPERM"),
        new Error("NOPERM secret"),
      ],
    ],
  ])("%s access failures omit driver details even after dispatch", (type, errors) => {
    for (const error of errors) {
      expect(classifyConnectionError(error, type, "shop", "running")).toEqual({
        code: "AUTH_FAILED",
        message:
          "Authentication failed for source 'shop'. Verify the credentials/access for this source are valid, then retry.",
      });
    }
  });

  it.each<[ConnectorType, unknown[]]>([
    [
      "postgres",
      [
        { code: "42601" },
        { code: 18 },
        { errno: 1045 },
        { name: "MongoNetworkError" },
        new Error("NOPERM x"),
        { code: "P0001", message: "timeout expired" },
        { code: "P0001", message: "Connection terminated unexpectedly" },
      ],
    ],
    [
      "mysql",
      [
        new Error("timeout expired"),
        new Error("Connection terminated unexpectedly"),
        { errno: "1045" },
      ],
    ],
    ["mariadb", [poolTimeout(), { code: "PROTOCOL_CONNECTION_LOST" }]],
    ["sqlserver", [{ name: "RequestError", code: "ETIMEOUT" }]],
    ["oracle", [{ code: "ORA-00942" }]],
    ["clickhouse", [{ code: "60" }, { code: 516 }]],
    ["mongodb", [2, 50, 11000, "18"].map((code) => ({ name: "MongoServerError", code }))],
    ["redis", [new Error("WRONGTYPE Operation against a key"), new Error("NOPERMISSION denied")]],
    ["sqlite", [denied]],
    ["duckdb", [{ code: "ELOGIN" }]],
  ])("%s leaves query failures and other drivers' signals to the tool", (type, errors) => {
    for (const error of errors) {
      expect(classifyConnectionError(error, type, "db"), JSON.stringify(error)).toBeNull();
    }
  });

  it("prefers the SSH tunnel marker over a socket code", () => {
    const error = { ...refused, [TUNNEL_ERROR_MARKER]: true, message: "secret" };
    expect(classifyConnectionError(error, "postgres", "shop")).toEqual({
      code: "TUNNEL_FAILED",
      message:
        "SSH tunnel for source 'shop' failed to establish. Verify SSH host/credentials and bastion reachability, then retry.",
    });
  });

  it("follows mssql's originalError through a cause to each address", () => {
    for (const cause of [
      { code: "ECONNRESET" },
      new AggregateError([refused]),
      new AggregateError([{}, refused]),
    ]) {
      const error = {
        name: "ConnectionError",
        code: "ESOCKET",
        originalError: new Error("connect", { cause }),
      };
      expect(classifyConnectionError(error, "sqlserver", "db")?.code).toBe("SOURCE_UNREACHABLE");
    }
  });

  it("checks the outer error, cause, originalError and aggregate entries in order", () => {
    const nested = { cause: denied, originalError: refused, errors: [denied] };
    expect(classifyConnectionError({ ...nested, ...refused }, "mysql", "db")?.code).toBe(
      "SOURCE_UNREACHABLE"
    );
    expect(classifyConnectionError(nested, "mysql", "db")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ ...nested, cause: null }, "mysql", "db")?.code).toBe(
      "SOURCE_UNREACHABLE"
    );
  });

  it("stops at cycles and four levels of wrappers", () => {
    const cycle = new Error("first");
    cycle.cause = new Error("second", { cause: cycle });
    expect(classifyConnectionError(cycle, "mysql", "db")).toBeNull();
    const four = poolTimeout(poolTimeout(poolTimeout(poolTimeout(refused))));
    expect(classifyConnectionError(four, "mariadb", "db")?.code).toBe("SOURCE_UNREACHABLE");
    expect(classifyConnectionError(poolTimeout(four), "mariadb", "db")).toBeNull();
  });

  it("does not throw on unrecognized or unreadable values", () => {
    const unreadable = new Proxy(
      {},
      {
        get() {
          throw new Error("unreadable");
        },
      }
    );
    for (const error of [null, "nope", new Error("boom"), unreadable]) {
      expect(classifyConnectionError(error, "postgres", "db")).toBeNull();
    }
  });

  describe("MariaDB initSql errors quoted as text", () => {
    const closed = "(conn:59, no: 45009, SQLState: 08S01) socket has unexpectedly been closed";
    const setup = (inner: string) => ({
      code: "ER_INITIAL_SQL_ERROR",
      message: `(conn:59, no: 45030, SQLState: 08S01) Error executing initial sql command: ${inner}`,
    });

    it.each([
      closed,
      `${closed}\nsql: SET max_statement_time=30`,
      "(conn:-1, no: 45012, SQLState: 08S01) Connection timeout: failed to create socket after 2001ms",
      "read ECONNRESET",
      "read ETIMEDOUT",
    ])("recognizes a lost connection inside a pool timeout (%s)", (inner) => {
      expect(classifyConnectionError(poolTimeout(setup(inner)), "mariadb", "db")?.code).toBe(
        "SOURCE_UNREACHABLE"
      );
    });

    it.each([
      "(conn:60, no: 1193, SQLState: HY000) Unknown system variable 'max_statement_time'",
      "(conn:60, no: 1064, SQLState: 42000) You have an error near 'read ECONNRESET'",
      "write EACCES",
      "something else",
    ])("ignores a statement failure (%s)", (inner) => {
      expect(classifyConnectionError(setup(inner), "mariadb", "db")).toBeNull();
    });

    it("only interprets the driver's own wrapper", () => {
      const { message } = setup(closed);
      expect(
        classifyConnectionError({ message, code: "ER_SIGNAL_EXCEPTION" }, "mariadb", "db")
      ).toBeNull();
      expect(classifyConnectionError(new Error(message), "mariadb", "db")).toBeNull();
      expect(classifyConnectionError(setup(closed), "mysql", "db")).toBeNull();
    });
  });
});
