import { describe, it, expect, vi, afterEach } from "vitest";
import { createHealthCheckToolHandler } from "../health-check.js";
import type { Connector, HealthCheckResult } from "../../connectors/interface.js";
import { bindTool, createMockConnector, describeRequestTracking, parseToolResponse } from "./helpers.js";

vi.mock("../../connectors/manager.js");

describe("health-check tool", () => {
  // A handler bound to `connector`, exposed under `name`
  const handlerFor = (connector: Connector, name?: string) =>
    createHealthCheckToolHandler(bindTool(connector, { name: "health_check", source: "test_source" }, { name }));

  // A handler bound to a postgres connector reporting `health`
  const useHealthCheck = (health: HealthCheckResult, name?: string) =>
    handlerFor(
      createMockConnector("postgres", "test_source", { getHealthCheck: vi.fn().mockResolvedValue(health) }),
      name
    );

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns connections and buffer_cache in snake_case", async () => {
    const handler = useHealthCheck({
      connections: {
        total: 10,
        active: 2,
        idle: 7,
        idleInTransaction: 1,
        idleInTransactionAborted: 0,
        maxConnections: 100,
        longestIdleInTransactionSeconds: 12.5,
        longestActiveQuerySeconds: null,
      },
      bufferCache: {
        hitRatioPct: 99.1,
        blocksHit: 1000,
        blocksRead: 9,
      },
    });

    const result = await handler({}, null);
    const parsed = parseToolResponse(result);

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({
      source_id: "test_source",
      connections: {
        total: 10,
        active: 2,
        idle: 7,
        idle_in_transaction: 1,
        idle_in_transaction_aborted: 0,
        max_connections: 100,
        longest_idle_in_transaction_seconds: 12.5,
        longest_active_query_seconds: null,
      },
      buffer_cache: {
        hit_ratio_pct: 99.1,
        blocks_hit: 1000,
        blocks_read: 9,
      },
    });
  });

  it("returns UNSUPPORTED when the connector has no getHealthCheck implementation", async () => {
    const handler = handlerFor(createMockConnector("sqlite", "test_source"));
    const result = await handler({}, null);

    expect(result.isError).toBe(true);
    const parsed = parseToolResponse(result);
    expect(parsed.code).toBe("UNSUPPORTED");
  });

  describeRequestTracking("health_check", async (name) => {
    await useHealthCheck({} as HealthCheckResult, name)({}, null);
  });
});
