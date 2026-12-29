import { describe, it, expect } from "vitest";
import {
  buildMySQLSessionStatement,
  buildPostgresSessionOptions,
  toClickHouseSettings,
  validateSessionSettings,
} from "../session-settings.js";

describe("buildMySQLSessionStatement", () => {
  it("should render every setting in one SET SESSION statement", () => {
    expect(
      buildMySQLSessionStatement({
        transaction_read_only: 1,
        lock_wait_timeout: 5,
        sql_safe_updates: true,
        foreign_key_checks: false,
        time_zone: "+09:00",
      })
    ).toBe(
      "SET SESSION transaction_read_only = 1, lock_wait_timeout = 5, sql_safe_updates = TRUE, " +
        "foreign_key_checks = FALSE, time_zone = '+09:00'"
    );
  });

  it("should keep a quote inside a string value as part of the literal", () => {
    expect(buildMySQLSessionStatement({ sql_mode: "x', autocommit = '0" })).toBe(
      "SET SESSION sql_mode = 'x'', autocommit = ''0'"
    );
  });

  it("should render a TOML integer beyond the safe range in full", () => {
    expect(buildMySQLSessionStatement({ max_heap_table_size: 9223372036854775807n })).toBe(
      "SET SESSION max_heap_table_size = 9223372036854775807"
    );
  });

  it("should return undefined for an empty table", () => {
    expect(buildMySQLSessionStatement({})).toBeUndefined();
  });
});

describe("buildPostgresSessionOptions", () => {
  it("should render each setting as a -c startup option", () => {
    expect(
      buildPostgresSessionOptions({
        lock_timeout: "5s",
        idle_in_transaction_session_timeout: 60000,
        jit: false,
        "pg_stat_statements.track": "all",
      })
    ).toBe(
      " -c lock_timeout=5s -c idle_in_transaction_session_timeout=60000 -c jit=off" +
        " -c pg_stat_statements.track=all"
    );
  });

  it("should escape whitespace and backslashes so a value cannot add an option", () => {
    expect(buildPostgresSessionOptions({ application_name: "a -c\tb\\c" })).toBe(
      " -c application_name=a\\ -c\\\tb\\\\c"
    );
  });

  it("should return an empty string for an empty table", () => {
    expect(buildPostgresSessionOptions({})).toBe("");
  });
});

describe("toClickHouseSettings", () => {
  it("should render booleans as 1/0 and keep large integers exact", () => {
    expect(
      toClickHouseSettings({
        max_rows_to_read: 1000000000,
        max_bytes_to_read: 9223372036854775807n,
        max_memory_usage: "10G",
        use_uncompressed_cache: true,
        optimize_read_in_order: false,
      })
    ).toEqual({
      max_rows_to_read: 1000000000,
      max_bytes_to_read: "9223372036854775807",
      max_memory_usage: "10G",
      use_uncompressed_cache: 1,
      optimize_read_in_order: 0,
    });
  });
});

describe("validateSessionSettings", () => {
  it.each([
    ["mysql", { lock_wait_timeout: 5, sql_safe_updates: true }],
    ["postgres", { "pg_stat_statements.track": "all", application_name: "a\\b" }],
    ["clickhouse", { max_rows_to_read: 1000, log_comment: "a\\b" }],
  ] as const)("accepts settings supported by %s", (engine, settings) => {
    expect(validateSessionSettings(settings, engine)).toBeUndefined();
  });

  it.each([
    ["mysql", "MAX_EXECUTION_TIME", "query_timeout"],
    ["postgres", "Statement_Timeout", "query_timeout"],
    ["postgres", "Search_Path", "search_path"],
    ["clickhouse", "Max_Execution_Time", "query_timeout"],
  ] as const)("directs %s setting %s to its source option before checking the value", (engine, name, option) => {
    expect(validateSessionSettings({ [name]: [] }, engine)).toBe(
      `sets '${name}', which DBHub manages through the '${option}' source option. Use '${option}' instead.`
    );
  });

  it.each([
    ["mysql", "a.b", "x", "invalid setting name"],
    ["postgres", "a.b.c", "x", "invalid setting name"],
    ["clickhouse", "a.b", "x", "invalid setting name"],
    ["mysql", "sql_mode", "a\\b", "backslashes or NUL characters"],
    ["mysql", "sql_mode", "a\0b", "backslashes or NUL characters"],
    ["postgres", "application_name", "a\0b", "must not contain NUL characters"],
    ["clickhouse", "log_comment", "a\0b", "must not contain NUL characters"],
  ] as const)("rejects %s setting %s = %j", (engine, name, value, problem) => {
    expect(validateSessionSettings({ [name]: value }, engine)).toContain(problem);
  });

  it.each([
    "query", "query_id", "database", "default_format", "user", "password", "quota_key", "role",
    "session_id", "session_timeout", "session_check", "close_session", "compress", "decompress",
    "stacktrace", "client_protocol_version", "param_tenant",
  ])("rejects ClickHouse HTTP parameter %s before checking the value", (name) => {
    expect(validateSessionSettings({ [name]: [] }, "clickhouse")).toContain(
      "a parameter of ClickHouse's HTTP interface"
    );
  });

  it("reports the first invalid entry in table order", () => {
    expect(validateSessionSettings({ jit: [], search_path: "app" }, "postgres")).toContain(
      "invalid value for 'jit'"
    );
  });

  it.each([NaN, Infinity])("should reject the non-finite number %s", (value) => {
    expect(validateSessionSettings({ lock_wait_timeout: value }, "mysql")).toContain(
      "invalid value for 'lock_wait_timeout'"
    );
  });

  it("should reject a Date in place of the table", () => {
    // The TOML parser returns a Date for `session = 2024-01-01T00:00:00Z`; it has
    // no enumerable entries, so it must not pass as an empty table.
    expect(validateSessionSettings(new Date("2024-01-01T00:00:00Z"), "postgres")).toContain(
      "must be a table"
    );
  });
});
