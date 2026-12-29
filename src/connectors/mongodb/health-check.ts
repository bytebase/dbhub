/**
 * health_check for MongoDB: what one `serverStatus` reply says about
 * connections and the WiredTiger cache, in the shape the SQL engines report.
 *
 * This module must not import the `mongodb` package: it reads a reply, and is
 * tested without the driver.
 */

import { computeHitRatioPct } from "../health-check-utils.js";
import type { HealthCheckResult } from "../interface.js";

/**
 * The command the health check sends. `serverStatus` has no way to ask for
 * sections, only to leave them out, and these three are never read: `metrics`
 * alone is more than half of the reply. A section the server does not have
 * (`repl` on a standalone, `locks` on mongos) is ignored when named.
 */
export const SERVER_STATUS_COMMAND = { serverStatus: 1, metrics: 0, locks: 0, repl: 0 } as const;

/** Code of the server's `Unauthorized` error. */
export const UNAUTHORIZED_CODE = 13;

export const UNAUTHORIZED_NOTE =
  "Connected user lacks the serverStatus privilege, which the built-in clusterMonitor role grants: connections and buffer_cache are not reported.";

const DURATIONS_NOTE =
  "longest_active_query_seconds and longest_idle_in_transaction_seconds are not measured: serverStatus counts connections and transactions but does not time them.";

const MONGOS_NOTE =
  "This server is a mongos router: connections are the clients of this router, not of the shards behind it, and buffer_cache is not reported because a router stores no data.";

const NO_CACHE_NOTE =
  "buffer_cache is not reported: serverStatus has no WiredTiger cache statistics on this server.";

const NO_CONNECTIONS_NOTE = "connections is not reported: serverStatus has no connections section on this server.";

function section(document: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
  const value = document[name];
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** A counter as a number, or undefined when the server did not report one. */
function counter(document: Record<string, unknown> | undefined, name: string): number | undefined {
  const value = document?.[name];
  // Int64 counters arrive as a number or a bigint, by the driver's BSON options.
  if (typeof value !== "number" && typeof value !== "bigint") {
    return undefined;
  }
  const count = Number(value);
  return Number.isFinite(count) ? count : undefined;
}

/**
 * Connections: `connections.current` and `connections.active`, less the
 * connection the check itself runs on.
 *
 * The server counts a connection as active while a command is in progress on
 * it, and a driver's monitoring connection always has one: a `hello` that
 * waits for the topology to change. Every connected client would count as one
 * active connection for as long as it stays connected, so those
 * (`awaitingTopologyChanges`) are left out of `active` and fall under `idle`.
 *
 * `current` + `available` is the limit the server enforces: the lower of
 * `net.maxIncomingConnections` and what the operating system allows.
 *
 * Cache: WiredTiger counts the pages a read asked the cache for and the pages
 * it had to read into the cache from disk, both since the server started.
 */
export function healthFromServerStatus(status: Record<string, unknown>): HealthCheckResult {
  const result: HealthCheckResult = {};
  const notes: string[] = [];
  const isMongos = status.process === "mongos";

  const connections = section(status, "connections");
  const current = counter(connections, "current");
  if (current !== undefined) {
    const total = Math.max(0, current - 1);
    const working = (counter(connections, "active") ?? 0) - (counter(connections, "awaitingTopologyChanges") ?? 0) - 1;
    // The counters are not read at one instant, hence the bounds.
    const active = Math.min(total, Math.max(0, working));
    const available = counter(connections, "available");
    result.connections = {
      total,
      active,
      idle: total - active,
      // Transactions that are open with no command running in them.
      idle_in_transaction: counter(section(status, "transactions"), "currentInactive") ?? 0,
      max_connections: available !== undefined ? current + available : null,
      longest_idle_in_transaction_seconds: null,
      longest_active_query_seconds: null,
    };
    notes.push(DURATIONS_NOTE);
  } else {
    notes.push(NO_CONNECTIONS_NOTE);
  }

  const cache = section(section(status, "wiredTiger") ?? {}, "cache");
  const requested = counter(cache, "pages requested from the cache");
  const read = counter(cache, "pages read into cache");
  if (requested !== undefined && read !== undefined) {
    result.buffer_cache = {
      hit_ratio_pct: computeHitRatioPct(requested, read),
      blocks_hit: Math.max(0, requested - read),
      blocks_read: read,
    };
  } else if (!isMongos) {
    notes.push(NO_CACHE_NOTE);
  }

  if (isMongos) {
    notes.push(MONGOS_NOTE);
  }
  if (notes.length > 0) {
    result.notes = notes;
  }
  return result;
}
