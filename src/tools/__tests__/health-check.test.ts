import { describe, expect, it } from "vitest";
import { cacheFromReads, connectionMetrics } from "../../connectors/health-check-utils.js";
import type { HealthCheckResult } from "../../connectors/interface.js";
import { getMySQLFamilyHealthCheck } from "../../connectors/mysql-family-health-check.js";
import { createHealthCheckToolHandler } from "../health-check.js";
import { bindTool, createMockConnector, parseToolResponse } from "./helpers.js";

function check(health?: HealthCheckResult) {
  const connector = health
    ? createMockConnector("postgres", "app", { getHealthCheck: async () => health })
    : createMockConnector("mysql", "app");
  const binding = bindTool(connector, { name: "health_check", source: "app" });
  return createHealthCheckToolHandler(binding)({}, null);
}

describe("health_check", () => {
  it("reports numeric counts, zero aborted transactions and nullable durations", async () => {
    const connections = connectionMetrics({
      total: "10", active: 2n, idle: "7", idle_in_transaction: "1", idle_in_transaction_aborted: "0",
      longest_idle_in_transaction_seconds: "12.5", longest_active_query_seconds: null,
    }, "100");
    const response = await check({ connections, buffer_cache: cacheFromReads(1009, 9), notes: [] });
    expect(parseToolResponse(response)).toEqual({
      success: true,
      data: {
        source_id: "app",
        connections: {
          total: 10, active: 2, idle: 7, idle_in_transaction: 1, idle_in_transaction_aborted: 0,
          max_connections: 100, longest_idle_in_transaction_seconds: 12.5, longest_active_query_seconds: null,
        },
        buffer_cache: { hit_ratio_pct: 99.11, blocks_hit: 1000, blocks_read: 9 },
      },
    });
  });

  it.each([
    { notes: ["No access to metrics"] },
    { buffer_cache: cacheFromReads(0, 0), notes: ["No access to connections"] },
    { connections: connectionMetrics({ total: 0 }, null) },
  ])("returns only available sections for %j", async (health) => {
    expect(parseToolResponse(await check(health)).data).toEqual({ source_id: "app", ...health });
  });

  it("keeps MySQL metrics when the transaction query lacks PROCESS", async () => {
    const health = await getMySQLFamilyHealthCheck(async (sql) => {
      if (sql.includes("INNODB_TRX")) throw new Error("PROCESS required");
      if (sql.includes("PROCESSLIST")) return [{ total: "1", active: null, idle: "1" }];
      return [];
    });
    expect(parseToolResponse(await check(health)).data).toEqual({
      source_id: "app",
      connections: {
        total: 1, active: 0, idle: 1, idle_in_transaction: 0, max_connections: null,
        longest_idle_in_transaction_seconds: null, longest_active_query_seconds: null,
      },
      buffer_cache: { hit_ratio_pct: null, blocks_hit: 0, blocks_read: 0 },
      notes: [expect.stringContaining("PROCESS")],
    });
  });

  it.each(["sqlite", "duckdb"] as const)("skips connecting to %s for unsupported metrics", async type => {
    const binding = bindTool(createMockConnector(type), { name: "health_check", source: "app" });
    binding.manager.connect.mockRejectedValue(new Error("offline"));
    const result = await createHealthCheckToolHandler(binding)({}, null);
    expect(parseToolResponse(result).code).toBe("UNSUPPORTED");
    expect(binding.manager.connect).not.toHaveBeenCalled();
  });

  it("returns UNSUPPORTED for a connector without health metrics", async () => {
    const result = await check();
    expect(result.isError).toBe(true);
    expect(parseToolResponse(result)).toMatchObject({ code: "UNSUPPORTED", error: expect.stringContaining("mysql") });
  });
});
