import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectionWithin } from "../connect-timeout.js";

describe("pool checkout", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const timeout = (ms: number) => new Error(`Waited ${ms}ms`);

  it.each([
    [undefined, 60_000],
    [1000, 999],
  ] as const)("hands the connection to the caller with a limit of %s", async (limit, delay) => {
    const conn = { release: vi.fn() };
    const pending = new Promise<typeof conn>((resolve) => setTimeout(() => resolve(conn), delay));
    const result = getConnectionWithin(pending, limit, timeout);

    await vi.advanceTimersByTimeAsync(delay);
    await expect(result).resolves.toBe(conn);
    expect(conn.release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the pool's own timeout and clears the deadline", async () => {
    const failure = Object.assign(new Error("Connection refused"), { code: "ETIMEDOUT" });
    await expect(getConnectionWithin(Promise.reject(failure), 1000, timeout)).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resolves", "rejects", "fails to release"])("cleans up a late checkout that %s", async (outcome) => {
    const conn = { release: vi.fn() };
    if (outcome === "fails to release") conn.release.mockRejectedValue(new Error("Pool closed"));
    const pending = new Promise<typeof conn>((resolve, reject) => {
      setTimeout(() => outcome === "rejects" ? reject(new Error("Pool closed")) : resolve(conn), 1100);
    });

    const result = expect(getConnectionWithin(pending, 1000, timeout)).rejects.toThrow("Waited 1000ms");
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(conn.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(conn.release).toHaveBeenCalledTimes(outcome === "rejects" ? 0 : 1);
  });
});
