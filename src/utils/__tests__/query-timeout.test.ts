import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClientQueryTimeoutError,
  MAX_QUERY_TIMEOUT_SECONDS,
  isClientSideTimeout,
  queryTimeouts,
  withClientQueryDeadline,
} from "../query-timeout.js";

describe("queryTimeouts", () => {
  it("leaves both limits unset without query_timeout", () => {
    expect(queryTimeouts(undefined)).toBeUndefined();
  });

  it.each([
    [30, 30_000],
    [0.0001, 1],
    [1.2345, 1235],
    [MAX_QUERY_TIMEOUT_SECONDS, MAX_QUERY_TIMEOUT_SECONDS * 1000],
  ])("rounds %s seconds up to whole milliseconds and gives the server five seconds to respond", (seconds, serverMs) => {
    expect(queryTimeouts(seconds)).toEqual({ serverMs, clientMs: serverMs + 5000 });
  });

  it.each([Infinity, NaN, MAX_QUERY_TIMEOUT_SECONDS + 1])("rejects an unrepresentable timer for %s", (seconds) => {
    expect(() => queryTimeouts(seconds)).toThrow(RangeError);
  });
});

describe("isClientSideTimeout", () => {
  it.each([
    [{ code: "PROTOCOL_SEQUENCE_TIMEOUT" }, true],
    [new Error("Query read timeout"), true],
    [new ClientQueryTimeoutError(1000), true],
    [{ code: "57014" }, false],
    [{ code: "ER_QUERY_TIMEOUT" }, false],
    [{ code: "ER_STATEMENT_TIMEOUT" }, false],
    [{ code: "XX000", message: "Query read timeout" }, false],
    [new Error("syntax error"), false],
    ["Query read timeout", false],
    [null, false],
  ] as const)("classifies %j as client timeout = %s", (error, expected) => {
    expect(isClientSideTimeout(error)).toBe(expected);
  });
});

describe("withClientQueryDeadline", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("returns the original query without a timeout", () => {
    const query = Promise.resolve(1);
    expect(withClientQueryDeadline(query, undefined)).toBe(query);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer on success and failure, preserving the query result", async () => {
    await expect(withClientQueryDeadline(Promise.resolve("rows"), 1000)).resolves.toBe("rows");
    const failure = new Error("syntax error");
    await expect(withClientQueryDeadline(Promise.reject(failure), 1000)).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out at the deadline and handles a later driver rejection", async () => {
    const query = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Connection destroyed")), 1001);
    });
    const settled = vi.fn();
    const result = withClientQueryDeadline(query, 1000).catch(settled);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({
      code: "DBHUB_CLIENT_QUERY_TIMEOUT",
      message: "Query timed out on the client after 1000ms",
    }));
    await result;
    // Vitest reports unhandled rejections, including one after the timeout.
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
