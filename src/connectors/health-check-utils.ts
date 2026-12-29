import type { HealthCheckBufferCache, HealthCheckConnections } from "./interface.js";

/** Converts a possibly-null/undefined driver value to a number, preserving null. */
export function toNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** SQL drivers can return aggregate counts as strings, bigints, or null for an empty sum. */
export function connectionMetrics(row: Record<string, unknown>, maxConnections: unknown): HealthCheckConnections {
  const metrics: HealthCheckConnections = {
    total: Number(row.total ?? 0),
    active: Number(row.active ?? 0),
    idle: Number(row.idle ?? 0),
    idle_in_transaction: Number(row.idle_in_transaction ?? 0),
    max_connections: toNullableNumber(maxConnections),
    longest_idle_in_transaction_seconds: toNullableNumber(row.longest_idle_in_transaction_seconds),
    longest_active_query_seconds: toNullableNumber(row.longest_active_query_seconds),
  };
  // Only PostgreSQL distinguishes an aborted transaction from an idle one.
  if (row.idle_in_transaction_aborted !== undefined) {
    metrics.idle_in_transaction_aborted = Number(row.idle_in_transaction_aborted);
  }
  return metrics;
}

/** SQL engines that report total reads and the subset that went to disk. */
export function cacheFromReads(logicalReads: number, physicalReads: number): HealthCheckBufferCache {
  return {
    hit_ratio_pct: computeHitRatioPct(logicalReads, physicalReads),
    blocks_hit: logicalReads - physicalReads,
    blocks_read: physicalReads,
  };
}

// Independently sampled counters can temporarily put the ratio outside 0–100%.
export function computeHitRatioPct(logicalReads: number, physicalReads: number): number | null {
  if (!Number.isFinite(logicalReads) || !Number.isFinite(physicalReads) || logicalReads === 0) {
    return null;
  }
  const pct = Math.round(((logicalReads - physicalReads) / logicalReads) * 10000) / 100;
  return Math.min(100, Math.max(0, pct));
}
