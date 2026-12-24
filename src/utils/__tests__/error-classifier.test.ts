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
});
