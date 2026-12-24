import { describe, expect, it, vi } from "vitest";
import { MongoServerError } from "mongodb";
import { MongoDBConnector } from "../mongodb/index.js";
import { healthFromServerStatus, SERVER_STATUS_COMMAND, UNAUTHORIZED_NOTE } from "../mongodb/health-check.js";

const DURATIONS_NOTE =
  "longest_active_query_seconds and longest_idle_in_transaction_seconds are not measured: serverStatus counts connections and transactions but does not time them.";

/** A replica-set member's reply, cut down to what the health check reads. */
const mongod = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  process: "mongod",
  connections: { current: 12, available: 838848, active: 5, awaitingTopologyChanges: 2 },
  transactions: { currentActive: 1, currentInactive: 3, currentOpen: 4 },
  wiredTiger: { cache: { "pages requested from the cache": 20000, "pages read into cache": 500 } },
  ok: 1,
  ...overrides,
});

describe("MongoDB health check", () => {
  describe("reading a serverStatus reply", () => {
    it("reports connections and the WiredTiger cache", () => {
      expect(healthFromServerStatus(mongod())).toEqual({
        connections: {
          // 12, less the connection the check runs on
          total: 11,
          // 5, less 2 monitoring connections and the check's own
          active: 2,
          idle: 9,
          idleInTransaction: 3,
          maxConnections: 838860,
          longestIdleInTransactionSeconds: null,
          longestActiveQuerySeconds: null,
        },
        bufferCache: { hitRatioPct: 97.5, blocksHit: 19500, blocksRead: 500 },
        notes: [DURATIONS_NOTE],
      });
    });

    it("does not count a client that is only connected as active", () => {
      // Four clients, each with one monitoring connection waiting on the
      // server, and nothing running but the check.
      const health = healthFromServerStatus(
        mongod({ connections: { current: 13, available: 100, active: 5, awaitingTopologyChanges: 4 } })
      );
      expect(health.connections).toMatchObject({ total: 12, active: 0, idle: 12 });
    });

    it("keeps active within 0 and total when the counters disagree", () => {
      const below = healthFromServerStatus(
        mongod({ connections: { current: 3, available: 100, active: 1, awaitingTopologyChanges: 2 } })
      );
      expect(below.connections).toMatchObject({ total: 2, active: 0, idle: 2 });

      const above = healthFromServerStatus(mongod({ connections: { current: 2, available: 100, active: 9 } }));
      expect(above.connections).toMatchObject({ total: 1, active: 1, idle: 0 });
    });

    it("reads Int64 counters that arrive as bigint", () => {
      const health = healthFromServerStatus(
        mongod({
          connections: { current: 12, available: 88, active: 5, awaitingTopologyChanges: 2n },
          transactions: { currentInactive: 3n },
          wiredTiger: { cache: { "pages requested from the cache": 20000n, "pages read into cache": 500n } },
        })
      );
      expect(health.connections).toMatchObject({ active: 2, idleInTransaction: 3, maxConnections: 100 });
      expect(health.bufferCache).toEqual({ hitRatioPct: 97.5, blocksHit: 19500, blocksRead: 500 });
    });

    it("reports no idle transactions and no limit when the server names neither", () => {
      const health = healthFromServerStatus(mongod({ connections: { current: 4, active: 1 }, transactions: undefined }));
      expect(health.connections).toMatchObject({ total: 3, idleInTransaction: 0, maxConnections: null });
    });

    it("has no hit ratio before the cache has served a read", () => {
      const health = healthFromServerStatus(
        mongod({ wiredTiger: { cache: { "pages requested from the cache": 0, "pages read into cache": 0 } } })
      );
      expect(health.bufferCache).toEqual({ hitRatioPct: null, blocksHit: 0, blocksRead: 0 });
    });

    it("leaves out the cache on a mongos router, and says whose connections these are", () => {
      const health = healthFromServerStatus(mongod({ process: "mongos", wiredTiger: undefined, transactions: undefined }));
      expect(health.connections).toMatchObject({ total: 11, active: 2 });
      expect(health.bufferCache).toBeUndefined();
      expect(health.notes).toEqual([
        DURATIONS_NOTE,
        "This server is a mongos router: connections are the clients of this router, not of the shards behind it, and buffer_cache is not reported because a router stores no data.",
      ]);
    });

    it("leaves out the cache on a server with no WiredTiger statistics", () => {
      const health = healthFromServerStatus(mongod({ wiredTiger: undefined }));
      expect(health.connections).toBeDefined();
      expect(health.bufferCache).toBeUndefined();
      expect(health.notes).toEqual([
        DURATIONS_NOTE,
        "buffer_cache is not reported: serverStatus has no WiredTiger cache statistics on this server.",
      ]);
    });

    it("leaves out connections when the reply has no such section", () => {
      const health = healthFromServerStatus(mongod({ connections: undefined }));
      expect(health.connections).toBeUndefined();
      expect(health.bufferCache).toBeDefined();
      expect(health.notes).toEqual([
        "connections is not reported: serverStatus has no connections section on this server.",
      ]);
    });
  });

  describe("the connector", () => {
    /** A connector whose client answers `command` with the given function. */
    const connectorWith = (command: (...args: unknown[]) => Promise<unknown>, queryTimeoutMs?: number) => {
      const connector = new MongoDBConnector();
      const db = vi.fn(() => ({ command }));
      Object.assign(connector, { client: { db }, queryTimeoutMs });
      return { connector, db };
    };

    it("sends one serverStatus to admin, without the sections it does not read", async () => {
      const command = vi.fn().mockResolvedValue(mongod());
      const { connector, db } = connectorWith(command);

      const health = await connector.getHealthCheck();

      expect(db).toHaveBeenCalledWith("admin");
      expect(command).toHaveBeenCalledTimes(1);
      expect(command).toHaveBeenCalledWith({ serverStatus: 1, metrics: 0, locks: 0, repl: 0 });
      expect(SERVER_STATUS_COMMAND).toEqual({ serverStatus: 1, metrics: 0, locks: 0, repl: 0 });
      expect(health.connections?.total).toBe(11);
    });

    it("bounds the command by the source's query_timeout", async () => {
      const command = vi.fn().mockResolvedValue(mongod());
      const { connector } = connectorWith(command, 30_000);

      await connector.getHealthCheck();

      expect(command).toHaveBeenCalledWith({ serverStatus: 1, metrics: 0, locks: 0, repl: 0, maxTimeMS: 30_000 });
    });

    it("returns a note naming the role when the user may not run serverStatus", async () => {
      const unauthorized = new MongoServerError({
        code: 13,
        codeName: "Unauthorized",
        errmsg: "not authorized on admin to execute command { serverStatus: 1 }",
      });
      const { connector } = connectorWith(vi.fn().mockRejectedValue(unauthorized));

      expect(await connector.getHealthCheck()).toEqual({ notes: [UNAUTHORIZED_NOTE] });
      expect(UNAUTHORIZED_NOTE).toContain("clusterMonitor");
    });

    it("raises any other failure", async () => {
      const timedOut = new MongoServerError({ code: 50, codeName: "MaxTimeMSExpired", errmsg: "operation exceeded time limit" });
      const { connector } = connectorWith(vi.fn().mockRejectedValue(timedOut));

      await expect(connector.getHealthCheck()).rejects.toBe(timedOut);
    });

    it("needs a connection", async () => {
      await expect(new MongoDBConnector().getHealthCheck()).rejects.toThrow("Not connected to MongoDB database");
    });
  });
});
