import type { HealthCheckResult } from "./interface.js";
import { cacheFromReads, connectionMetrics } from "./health-check-utils.js";
import type { MySQLFamilyQuery } from "./mysql-family-introspection.js";

export async function getMySQLFamilyHealthCheck(query: MySQLFamilyQuery): Promise<HealthCheckResult> {
  const [[proc], [limit], bufferPoolRows, transactions] = await Promise.all([
    query(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN COMMAND != 'Sleep' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN COMMAND = 'Sleep' THEN 1 ELSE 0 END) AS idle,
        MAX(CASE WHEN COMMAND != 'Sleep' THEN TIME ELSE NULL END) AS longest_active_query_seconds
      FROM information_schema.PROCESSLIST
      WHERE ID <> CONNECTION_ID()
    `),
    query(`SHOW VARIABLES LIKE 'max_connections'`),
    query(`
      SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads')
    `),
    // INNODB_TRX requires PROCESS. Keep the other metrics when it is unavailable.
    query(`
      SELECT
        COUNT(*) AS idle_in_transaction,
        MAX(TIMESTAMPDIFF(SECOND, t.trx_started, NOW())) AS longest_idle_in_transaction_seconds
      FROM information_schema.INNODB_TRX t
      JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id
      WHERE p.COMMAND = 'Sleep'
    `).catch(() => undefined),
  ]);

  const stats = Object.fromEntries(bufferPoolRows.map((row) => [row.Variable_name, Number(row.Value)]));
  const result: HealthCheckResult = {
    connections: connectionMetrics({ ...proc, ...transactions?.[0] }, limit?.Value),
    buffer_cache: cacheFromReads(stats.Innodb_buffer_pool_read_requests ?? 0, stats.Innodb_buffer_pool_reads ?? 0),
  };
  if (!transactions) {
    result.notes = [
      "Connected user lacks the PROCESS privilege: PROCESSLIST visibility is restricted to the connecting user's own sessions, and this diagnostic session is excluded from the count, so connection counts and active-query duration may under-report (down to 0). Idle-in-transaction detection is unavailable."
    ];
  }
  return result;
}
