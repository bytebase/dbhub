import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ignoreMariadbStrayRejections,
  isMariadbDriverError,
  onUnhandledRejection,
} from "../mariadb/stray-rejections.js";

// The shape of the driver's SqlError (mariadb/lib/misc/errors.js).
const sqlError = (message: string, code: string, errno: number): Error =>
  Object.assign(new Error(message), { name: "SqlError", code, errno, sqlState: "08S01", fatal: true, sql: null });

// What the driver rejects, with nothing holding the promise, when a
// connection closes before its `SET max_statement_time` is answered.
const sessionTimeoutFailure = sqlError(
  "(conn:34, no: 45039, SQLState: 08S01) Error setting session queryTimeout: socket has unexpectedly been closed\nsql: SET max_statement_time=30",
  "ER_INITIAL_TIMEOUT_ERROR",
  45039
);

describe("the mariadb driver's unhandled rejections", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.removeListener("unhandledRejection", onUnhandledRejection);
  });

  it("recognizes the driver's errors and nothing else", () => {
    expect(isMariadbDriverError(sessionTimeoutFailure)).toBe(true);
    expect(isMariadbDriverError(sqlError("socket has unexpectedly been closed", "ER_SOCKET_UNEXPECTED_CLOSE", 45009))).toBe(true);

    expect(isMariadbDriverError(new Error("boom"))).toBe(false);
    expect(isMariadbDriverError(Object.assign(new Error("boom"), { name: "SqlError" }))).toBe(false);
    expect(isMariadbDriverError({ name: "SqlError", sqlState: "08S01", fatal: true })).toBe(false);
    expect(isMariadbDriverError("SqlError")).toBe(false);
    expect(isMariadbDriverError(undefined)).toBe(false);
  });

  // Unhandled, it ended the process, and every other source went with it.
  it("notes the driver's rejection in one line and goes on", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => onUnhandledRejection(sessionTimeoutFailure)).not.toThrow();

    expect(consoleError).toHaveBeenCalledTimes(1);
    const line = String(consoleError.mock.calls[0][0]);
    expect(line).toContain("MariaDB driver left a rejection unhandled, ignored:");
    expect(line).toContain("Error setting session queryTimeout");
    expect(line).not.toContain("\n");
  });

  // Any other unhandled rejection is a bug, and still ends the process.
  it("rethrows any other rejection", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const bug = new TypeError("x is not a function");

    expect(() => onUnhandledRejection(bug)).toThrow(bug);
    expect(() => onUnhandledRejection("a string")).toThrow("a string");
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("installs its listener once", () => {
    const before = process.listenerCount("unhandledRejection");

    ignoreMariadbStrayRejections();
    ignoreMariadbStrayRejections();

    expect(process.listenerCount("unhandledRejection")).toBe(before + 1);
  });
});
