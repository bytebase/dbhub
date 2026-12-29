import { describe, expect, it } from "vitest";
import { classifyByKeywords } from "../allowed-keywords.js";

// Single-statement dialect syntax. The cross-engine matrix covers blocked
// functions and statement forms through the full batch policy.
describe("keyword classification", () => {
  it.each([
    ["sqlite", "SHOW TABLES", "unknown"],
    ["sqlite", "WITH c AS (SELECT 1) REPLACE INTO t VALUES (1)", "dml"],
    ["sqlite", "WITH c AS (SELECT REPLACE(name, 'a', 'b') FROM t) SELECT * FROM c", "read"],
    ["oracle", "SELECT * FROM dual", "read"],
    ["oracle", "WITH x AS (SELECT q'[it's]' AS s FROM dual) SELECT * FROM x", "read"],
    ["oracle", "WITH x AS (DELETE FROM t) SELECT q'[x]' FROM dual", "dml"],
    ["oracle", "EXPLAIN PLAN FOR SELECT * FROM users", "read"],
    ["oracle", "BEGIN DELETE FROM users; END;", "dml"],
    ["oracle", "DECLARE n NUMBER; BEGIN NULL; END;", "unknown"],
    ["oracle", "CALL my_proc()", "unknown"],
    ["sqlserver", "EXPLAIN SELECT * FROM users", "read"],
    ["sqlserver", "SHOWPLAN SELECT * FROM users", "unknown"],
    ["sqlserver", "SET SHOWPLAN_XML ON", "unknown"],
    ["sqlserver", "SELECT * FROM users WHERE name = 'EXEC is a keyword'", "read"],
    ["clickhouse", "SELECT count() FROM events FINAL", "read"],
    ["clickhouse", "WITH 1 AS x SELECT x", "read"],
    ["clickhouse", "SHOW CREATE TABLE events", "read"],
    ["clickhouse", "DESCRIBE TABLE events", "read"],
    ["clickhouse", "DESC events", "read"],
    ["clickhouse", "EXISTS TABLE analytics.events", "read"],
    ["clickhouse", "EXPLAIN indexes = 1 SELECT * FROM events WHERE id = 1", "read"],
    ["clickhouse", "EXPLAIN ESTIMATE SELECT * FROM events", "read"],
    ["clickhouse", "SELECT * FROM events SETTINGS max_threads = 1", "read"],
    ["clickhouse", "WITH t AS (SELECT uniqMerge(u) AS u FROM agg) SELECT u FROM t", "read"],
    ["clickhouse", "INSERT INTO events SELECT * FROM staging", "dml"],
    ["clickhouse", "CREATE MATERIALIZED VIEW mv TO t AS SELECT * FROM events", "ddl"],
    ["clickhouse", "SYSTEM STOP MERGES", "unknown"],
    ["clickhouse", "SET max_threads = 1", "unknown"],
    ["clickhouse", "DETACH TABLE events", "unknown"],
    ["clickhouse", "// note\nDROP TABLE events", "ddl"],
  ] as const)("%s classifies %s as %s", (dialect, sql, expected) => {
    expect(classifyByKeywords(sql, dialect)).toBe(expected);
  });

  // SQLite accepts both name=value and name(value) as setters. Quoting a
  // setter must not turn it into a bare read.
  it.each([
    "user_version", "journal_mode",
    "table_info(users)", "table_xinfo(users)", "table_list(users)",
    "index_list(users)", "index_info(idx_users_name)", "index_xinfo(idx_users_name)",
    "foreign_key_list(orders)", "foreign_key_check(orders)", "main.foreign_key_check(orders)",
    "integrity_check(10)", "quick_check(users)",
  ])("allows PRAGMA %s", (pragma) => {
    expect(classifyByKeywords(`PRAGMA ${pragma}`, "sqlite")).toBe("read");
  });

  it.each([
    "user_version = 1337", "journal_mode = WAL", "query_only = OFF", "user_version=1",
    "user_version(1337)", "journal_mode(wal)", "query_only(0)",
    "[query_only](0)", '"query_only"(0)', "`query_only`(0)", "main.[user_version](1337)",
    "wal_checkpoint", "optimize", "incremental_vacuum", "shrink_memory",
  ])("refuses PRAGMA %s", (pragma) => {
    expect(classifyByKeywords(`PRAGMA ${pragma}`, "sqlite")).not.toBe("read");
  });
});
