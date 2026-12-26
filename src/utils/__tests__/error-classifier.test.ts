import { describe, it, expect } from "vitest";
import { classifyConnectionError, TUNNEL_ERROR_MARKER } from "../error-classifier.js";

describe("classifyConnectionError", () => {
  it("classifies network socket errors as SOURCE_UNREACHABLE", () => {
    for (const code of ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET"]) {
      const result = classifyConnectionError({ code }, "postgres", "staging");
      expect(result?.code).toBe("SOURCE_UNREACHABLE");
      expect(result?.message).toContain("staging");
    }
  });

  it("classifies postgres auth errors as AUTH_FAILED", () => {
    expect(classifyConnectionError({ code: "28P01" }, "postgres", "prod")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ code: "28000" }, "postgres", "prod")?.code).toBe("AUTH_FAILED");
  });

  it("classifies mysql/mariadb auth errors via code or errno", () => {
    expect(classifyConnectionError({ code: "ER_ACCESS_DENIED_ERROR" }, "mysql", "m")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ errno: 1045 }, "mariadb", "m")?.code).toBe("AUTH_FAILED");
    // 1698 = ER_ACCESS_DENIED_NO_PASSWORD_ERROR
    expect(classifyConnectionError({ errno: 1698 }, "mysql", "m")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ errno: 1698 }, "mariadb", "m")?.code).toBe("AUTH_FAILED");
  });

  it("classifies sqlserver login errors as AUTH_FAILED", () => {
    expect(classifyConnectionError({ code: "ELOGIN" }, "sqlserver", "s")?.code).toBe("AUTH_FAILED");
  });

  it("classifies clickhouse authentication errors by server error code", () => {
    // The client reports the code as a string; 516 is AUTHENTICATION_FAILED.
    for (const code of ["516", "192", "193", "194"]) {
      expect(classifyConnectionError({ code }, "clickhouse", "ch")?.code).toBe("AUTH_FAILED");
    }
    expect(classifyConnectionError({ code: "ECONNREFUSED" }, "clickhouse", "ch")?.code).toBe("SOURCE_UNREACHABLE");
    // 60 = UNKNOWN_TABLE: a query error, not a connection failure
    expect(classifyConnectionError({ code: "60" }, "clickhouse", "ch")).toBeNull();
  });

  it("classifies oracle errors: NJS-503 unreachable, ORA-01017/ORA-28000 auth", () => {
    expect(classifyConnectionError({ code: "NJS-503" }, "oracle", "o")?.code).toBe("SOURCE_UNREACHABLE");
    expect(classifyConnectionError({ code: "ORA-01017" }, "oracle", "o")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ code: "ORA-28000" }, "oracle", "o")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ code: "ORA-00942" }, "oracle", "o")).toBeNull();
  });

  it("classifies mongodb errors: numeric auth codes, and unreachable by error class", () => {
    // The driver reports the server's code as a number
    expect(classifyConnectionError({ code: 18 }, "mongodb", "m")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ code: 13 }, "mongodb", "m")?.code).toBe("AUTH_FAILED");
    expect(classifyConnectionError({ code: 8000 }, "mongodb", "m")?.code).toBe("AUTH_FAILED");
    for (const name of ["MongoServerSelectionError", "MongoNetworkError", "MongoNetworkTimeoutError"]) {
      expect(classifyConnectionError({ name }, "mongodb", "m")?.code).toBe("SOURCE_UNREACHABLE");
    }
    // A command error is the caller's to fix: 2 BadValue, 50 MaxTimeMSExpired, 11000 DuplicateKey
    for (const code of [2, 50, 11000]) {
      expect(classifyConnectionError({ name: "MongoServerError", code }, "mongodb", "m")).toBeNull();
    }
    // Another engine's error of the same class name or code is not MongoDB's
    expect(classifyConnectionError({ name: "MongoNetworkError" }, "postgres", "p")).toBeNull();
    expect(classifyConnectionError({ code: 18 }, "postgres", "p")).toBeNull();
  });

  it("classifies marked SSH tunnel errors as TUNNEL_FAILED, ahead of network code", () => {
    const err: any = { code: "ECONNREFUSED" };
    err[TUNNEL_ERROR_MARKER] = true;
    expect(classifyConnectionError(err, "postgres", "viaBastion")?.code).toBe("TUNNEL_FAILED");
  });

  it("returns null for unrecognized errors and non-objects", () => {
    expect(classifyConnectionError({ code: "42601" }, "postgres", "x")).toBeNull(); // syntax error
    expect(classifyConnectionError(new Error("boom"), "postgres", "x")).toBeNull();
    expect(classifyConnectionError("nope", "postgres", "x")).toBeNull();
    expect(classifyConnectionError(null, "postgres", "x")).toBeNull();
  });

  it("does not treat a mysql auth code as auth for a postgres source", () => {
    expect(classifyConnectionError({ errno: 1045 }, "postgres", "x")).toBeNull();
  });

  // The shapes below are what each driver threw when a tool was called on a
  // source nothing answered on: a closed port, a connection that was accepted
  // and dropped, and a listener that never spoke.
  describe("a failure the driver wraps", () => {
    const refused = (address: string): Error =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED", errno: -61 });
    // The mariadb pool rejects with its own timeout, whatever kept it from connecting.
    const poolTimeout = (cause: unknown): Error =>
      Object.assign(
        new Error("(conn:-1, no: 45028, SQLState: HY000) pool timeout: failed to retrieve a connection from pool after 10001ms", {
          cause,
        }),
        { name: "SqlError", code: "ER_GET_CONNECTION_TIMEOUT", errno: 45028 }
      );
    const mariadbError = (code: string, errno: number): Error =>
      Object.assign(new Error(`(conn:-1, no: ${errno}, SQLState: 08S01) ${code}`), { name: "SqlError", code, errno });
    // mssql: ConnectionError > tedious ConnectionError > what the socket said.
    const mssqlSocketError = (message: string, socketError: unknown): Error =>
      Object.assign(new Error(message), {
        name: "ConnectionError",
        code: "ESOCKET",
        originalError: Object.assign(new Error(message, { cause: socketError }), { code: "ESOCKET" }),
      });

    it("mariadb: a refused connection behind the pool's timeout is SOURCE_UNREACHABLE", () => {
      const result = classifyConnectionError(poolTimeout(refused("::1:3306")), "mariadb", "shop");

      expect(result?.code).toBe("SOURCE_UNREACHABLE");
      expect(result?.message).toContain("shop");
    });

    it("mariadb: a denied login behind the pool's timeout is AUTH_FAILED", () => {
      const denied = Object.assign(new Error("Access denied for user 'u'@'10.0.0.9' (using password: YES)"), {
        name: "SqlError",
        code: "ER_ACCESS_DENIED_ERROR",
        errno: 1045,
      });

      expect(classifyConnectionError(poolTimeout(denied), "mariadb", "shop")?.code).toBe("AUTH_FAILED");
    });

    it("mariadb: a socket that timed out or closed behind the pool's timeout is SOURCE_UNREACHABLE", () => {
      for (const cause of [mariadbError("ER_CONNECTION_TIMEOUT", 45012), mariadbError("ER_SOCKET_UNEXPECTED_CLOSE", 45009)]) {
        expect(classifyConnectionError(poolTimeout(cause), "mariadb", "shop")?.code).toBe("SOURCE_UNREACHABLE");
      }
    });

    // Every connection busy for longer than the pool waits: the source is
    // there, and nothing about it needs fixing.
    it("mariadb: the pool's timeout with nothing behind it is not a connection failure", () => {
      expect(classifyConnectionError(poolTimeout(undefined), "mariadb", "shop")).toBeNull();
    });

    it("sqlserver: a refused connection is SOURCE_UNREACHABLE, by name or by address", () => {
      const byAddress = new AggregateError([refused("127.0.0.1:1433")], "Could not connect (sequence)");
      const byName = new AggregateError([refused("::1:1433"), refused("127.0.0.1:1433")], "Could not connect (sequence)");

      for (const socketError of [byAddress, byName]) {
        const error = mssqlSocketError("Failed to connect to db:1433 - Could not connect (sequence)", socketError);
        expect(classifyConnectionError(error, "sqlserver", "erp")?.code).toBe("SOURCE_UNREACHABLE");
      }
    });

    it("sqlserver: a connection dropped during the handshake is SOURCE_UNREACHABLE", () => {
      const hangUp = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      const error = mssqlSocketError("Connection lost - socket hang up", hangUp);

      expect(classifyConnectionError(error, "sqlserver", "erp")?.code).toBe("SOURCE_UNREACHABLE");
    });

    it("stops at an error that leads back to itself", () => {
      const first: Error & { cause?: unknown } = new Error("first");
      const second = new Error("second", { cause: first });
      first.cause = second;

      expect(classifyConnectionError(first, "mariadb", "shop")).toBeNull();
    });

    it("does not look further than a driver's wrappers go", () => {
      let error: unknown = refused("127.0.0.1:3306");
      for (let depth = 0; depth < 6; depth++) {
        error = new Error("wrapper", { cause: error });
      }

      expect(classifyConnectionError(error, "mariadb", "shop")).toBeNull();
    });

    it("lets what the error says for itself win over what it wraps", () => {
      const login = Object.assign(new Error("Login failed for user 'u'."), {
        name: "ConnectionError",
        code: "ELOGIN",
        originalError: refused("127.0.0.1:1433"),
      });

      expect(classifyConnectionError(login, "sqlserver", "erp")?.code).toBe("AUTH_FAILED");
    });
  });

  describe("a connection that timed out or was dropped", () => {
    it("sqlserver: a connect that timed out is SOURCE_UNREACHABLE, a query that did is not", () => {
      const connect = Object.assign(new Error("Failed to connect to db:1433 in 15000ms"), {
        name: "ConnectionError",
        code: "ETIMEOUT",
      });
      const query = Object.assign(new Error("Timeout: Request failed to complete in 15000ms"), {
        name: "RequestError",
        code: "ETIMEOUT",
      });

      expect(classifyConnectionError(connect, "sqlserver", "erp")?.code).toBe("SOURCE_UNREACHABLE");
      expect(classifyConnectionError(query, "sqlserver", "erp")).toBeNull();
    });

    it("oracle: NJS-510 connect timeout and NJS-500 closed connection are SOURCE_UNREACHABLE", () => {
      for (const code of ["NJS-510", "NJS-500"]) {
        expect(classifyConnectionError({ code }, "oracle", "ora")?.code).toBe("SOURCE_UNREACHABLE");
      }
    });

    it("mysql: a connection the server closed is SOURCE_UNREACHABLE", () => {
      const lost = Object.assign(new Error("Connection lost: The server closed the connection."), {
        code: "PROTOCOL_CONNECTION_LOST",
      });

      expect(classifyConnectionError(lost, "mysql", "shop")?.code).toBe("SOURCE_UNREACHABLE");
    });

    // pg gives this one no code and no class of its own.
    it("postgres: a connection that ended before it answered is SOURCE_UNREACHABLE", () => {
      const ended = new Error("Connection terminated unexpectedly");

      expect(classifyConnectionError(ended, "postgres", "pg")?.code).toBe("SOURCE_UNREACHABLE");
      expect(classifyConnectionError(ended, "mysql", "shop")).toBeNull();
    });

    // RAISE EXCEPTION 'Connection terminated unexpectedly' on a healthy
    // connection: the server's error has a SQLSTATE, pg's own has no code.
    it("postgres: a server error with the same words is read by its code", () => {
      const raised = (code: string): Error =>
        Object.assign(new Error("Connection terminated unexpectedly"), { name: "error", code, severity: "ERROR" });

      expect(classifyConnectionError(raised("P0001"), "postgres", "pg")).toBeNull();
      expect(classifyConnectionError(raised("28000"), "postgres", "pg")?.code).toBe("AUTH_FAILED");
    });
  });

  // The same failure, before and after the call had a connection. Lost while
  // a statement was running, the reply can be what was lost: the write is in
  // the database, and "then retry" would do it twice.
  describe("the advice for an unreachable source", () => {
    const lost = new Error("Connection terminated unexpectedly");

    it("is to retry when the call never got a connection", () => {
      for (const result of [
        classifyConnectionError(lost, "postgres", "pg"),
        classifyConnectionError(lost, "postgres", "pg", "connecting"),
      ]) {
        expect(result?.code).toBe("SOURCE_UNREACHABLE");
        expect(result?.message).toMatch(/is unreachable\..*then retry\.$/);
      }
    });

    it("is to check the outcome first when the call was running", () => {
      const result = classifyConnectionError(lost, "postgres", "pg", "running");

      expect(result?.code).toBe("SOURCE_UNREACHABLE");
      expect(result?.message).toContain("'pg'");
      expect(result?.message).toContain("may have completed");
      expect(result?.message).toContain("check whether a write took effect before running it again");
      expect(result?.message).not.toMatch(/then retry/);
    });

    it("applies to every way a source is found unreachable", () => {
      const cases: Array<[unknown, Parameters<typeof classifyConnectionError>[1]]> = [
        [{ code: "ECONNRESET" }, "postgres"],
        [{ code: "PROTOCOL_CONNECTION_LOST" }, "mysql"],
        [{ name: "MongoNetworkError" }, "mongodb"],
        [{ name: "ConnectionError", code: "ETIMEOUT" }, "sqlserver"],
        [new Error("pool timeout", { cause: { code: "ER_SOCKET_UNEXPECTED_CLOSE" } }), "mariadb"],
      ];

      for (const [error, type] of cases) {
        const message = classifyConnectionError(error, type, "db", "running")?.message;
        expect(message).toContain("may have completed");
        expect(message).not.toMatch(/then retry/);
      }
    });

    // A rejected login or command did not run, whenever it is rejected.
    it("stays 'then retry' for a failed login", () => {
      const result = classifyConnectionError({ code: "28P01" }, "postgres", "pg", "running");

      expect(result?.code).toBe("AUTH_FAILED");
      expect(result?.message).toMatch(/then retry\.$/);
    });
  });

  it("returns null for an error that throws when it is read", () => {
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error("no reading");
        },
      }
    );

    expect(classifyConnectionError(hostile, "postgres", "x")).toBeNull();
  });
});
