import * as pg from "libpg-query";
import { describe, expect, it, vi } from "vitest";
import { classifyPostgresSQL, isPostgresSelect, postgresSyntaxError } from "../postgres-sql.js";
import { isSqlAllowed } from "../sql-access-policy.js";
import { splitSQLStatements } from "../sql-parser.js";

describe("PostgreSQL AST classification", () => {
  it.each([classifyPostgresSQL, postgresSyntaxError])("parses identical SQL only once in %s", (check) => {
    const parse = vi.spyOn(pg, "parseSync");
    try {
      check("SELECT 1");
      expect(parse.mock.calls).toEqual([["SELECT 1"]]);
      parse.mockClear();
      check("SELECT 1; SELECT 2");
      expect(parse.mock.calls).toEqual([["SELECT 1; SELECT 2"], ["SELECT 1"], ["SELECT 2"]]);
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    ["WITH t AS (SELECT 1) SELECT * FROM t", "read"],
    ["EXPLAIN SELECT 1", "read"],
    ["UPDATE users SET name = 'x'", "dml"],
    ["DELETE FROM users", "dml"],
    ["CREATE TABLE t (id INT)", "ddl"],
    ["ALTER TABLE users ADD COLUMN x INT", "ddl"],
    ["TRUNCATE TABLE users", "ddl"],
    ["REVOKE SELECT ON users FROM reader", "admin"],
    ["SELECT * FROM ts_stat($q$SELECT to_tsvector(set_config('search_path', 'x', false))$q$)", "admin"],
    ["SELECT to_tsvector('a b')", "read"],
    ["WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "dml"],
    ["SELECT * FROM (WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d) x", "dml"],
    ["WITH x AS (SELECT 1) UPDATE t SET a = 1", "dml"],
    ["SELECT * INTO backup FROM t", "ddl"],
    ["SELECT 1 INTO backup UNION SELECT 2", "ddl"],
    ["SELECT pg_catalog.\"set_config\"('search_path', 'public', false)", "admin"],
    [String.raw`SELECT U&"\0073et_config"('search_path', 'public', false)`, "admin"],
    ["SELECT * FROM (SELECT pg_read_file('x')) t", "admin"],
    ["SELECT pg_read_binary_file('x')", "admin"],
    ["SELECT pg_ls_dir('x')", "admin"],
    ["SELECT pg_stat_file('/etc/passwd')", "admin"],
    ["SELECT pg_ls_logdir()", "admin"],
    ["SELECT pg_ls_waldir()", "admin"],
    ["SELECT pg_ls_tmpdir()", "admin"],
    ["SELECT lo_export(1, '/tmp/x')", "admin"],
    ["SELECT lo_import('/etc/hostname')", "admin"],
    ["SELECT pg_notify('c', 'p')", "admin"],
    ["SELECT pg_terminate_backend(123)", "admin"],
    ["SELECT pg_cancel_backend(123)", "admin"],
    ["SELECT pg_reload_conf()", "admin"],
    ["SELECT query_to_xml('SELECT pg_read_file(''/etc/passwd'')', true, false, '')", "admin"],
    ["SELECT query_to_xmlschema('SELECT 1', true, false, '')", "admin"],
    ["SELECT query_to_xml_and_xmlschema('SELECT 1', true, false, '')", "admin"],
    ["SELECT xpath('/r', query_to_xml('SELECT pg_ls_dir(''/'')', true, false, ''))", "admin"],
    ["SELECT * FROM ts_stat('SELECT to_tsvector(set_config(''search_path'', ''x'', false))')", "admin"],
    ["SELECT * FROM ts_stat('SELECT v FROM t', 'ab')", "admin"],
    ["SELECT * FROM pg_catalog.ts_stat('SELECT v FROM t')", "admin"],
    ["SELECT * FROM TS_STAT('SELECT v FROM t')", "admin"],
    ["SELECT ts_rewrite('a & b'::tsquery, 'SELECT t, s FROM aliases')", "admin"],
    ["SELECT pg_catalog.TS_REWRITE('a'::tsquery, 'SELECT t, s FROM aliases')", "admin"],
    ["SELECT 1 UNION SELECT pg_read_file('x')", "admin"],
    ["INSERT INTO t SELECT pg_read_file('x')", "admin"],
    // Attribute notation: PostgreSQL calls a one-argument function written as a field.
    ["SELECT ('PG_VERSION'::text).pg_read_file", "admin"],
    ["SELECT (t.path).pg_ls_dir FROM t", "admin"],
    ["SELECT t.pg_read_file FROM t", "admin"],
    ["SELECT t.pg_ls_dir FROM (SELECT '.'::text) t", "admin"],
    ["SELECT (t.c).name FROM t", "read"],
    // current_setting / pg_sleep stay read: name-only denylist is too broad / DoS is query_timeout's job (#379).
    ["SELECT current_setting('data_directory')", "read"],
    ["SELECT pg_sleep(1)", "read"],
    ["SELECT set_config, 'DELETE', $$; DROP TABLE t$$ FROM t", "read"],
    // Row-locking clauses acquire row locks and are not pure reads.
    ["SELECT id FROM orders FOR UPDATE", "dml"],
    ["SELECT id FROM orders FOR NO KEY UPDATE", "dml"],
    ["SELECT id FROM orders FOR SHARE", "dml"],
    ["TABLE orders FOR UPDATE", "dml"],
    ["EXPLAIN DELETE FROM t", "read"],
    ["EXPLAIN ANALYZE SELECT 1", "read"],
    ["EXPLAIN (VERBOSE, FORMAT JSON) DELETE FROM t", "read"],
    ["EXPLAIN (RUN_IT) SELECT 1", "read"],
    ["EXPLAIN (ANALYZE true, ANALYZE false) DELETE FROM t", "read"],
    ["EXPLAIN (ANALYZE false, ANALYZE true) DELETE FROM t", "dml"],
    ['EXPLAIN ("analyze") DELETE FROM t', "dml"],
    ["EXPLAIN (ANALYZE 'off') DELETE FROM t", "read"],
    ["EXPLAIN (RUN_IT) DELETE FROM t", "dml"],
    ["SELECT 1; GRANT SELECT ON t TO reader", "admin"],
    ["DO $$ BEGIN DELETE FROM t; END $$", "unknown"],
    ["SELECT 1; invalid syntax", "unknown"],
    ["", "unknown"],
    ["-- comment", "unknown"],
  ] as const)("%s → %s", (sql, expected) => {
    expect(classifyPostgresSQL(sql)).toBe(expected);
  });

  it("denies parse failures only when the policy requires read-only", () => {
    const sql = "SELECT * FROM `t`";
    expect(isSqlAllowed(sql, "postgres", true)).toBe(false);
    expect(isSqlAllowed(sql, "postgres", false)).toBe(true);
  });

  // The connector sends each piece splitSQLStatements produces as its own
  // query, so a piece the whole-text parse never saw as a statement must count.
  it("classifies the statements the connector will send", () => {
    // `a$$` is an identifier: the parser and the splitter both see one SELECT and a comment.
    const commented = "SELECT 1 AS a$$ -- $$ ; COMMIT; DELETE FROM t";
    expect(splitSQLStatements(commented, "postgres")).toEqual([commented]);
    expect(classifyPostgresSQL(commented)).toBe("read");
    // One string constant to both.
    const tagged = "SELECT $\u00e9$; COMMIT; $\u00e9$";
    expect(splitSQLStatements(tagged, "postgres")).toEqual([tagged]);
    expect(classifyPostgresSQL(tagged)).toBe("read");
    // One statement to the parser, but the splitter does not know rule actions
    // and would send the DELETE on its own.
    const split = "CREATE RULE r AS ON INSERT TO t DO (SELECT 1; DELETE FROM u)";
    expect(splitSQLStatements(split, "postgres")).toContain("DELETE FROM u)");
    expect(classifyPostgresSQL(split)).toBe("unknown");
    expect(classifyPostgresSQL("SELECT 1; -- done")).toBe("read");
  });

  it("does not limit writes or multiple statements as an ordinary SELECT", () => {
    expect(isPostgresSelect("SELECT 1 INTO backup UNION SELECT 2")).toBe(false);
    expect(isPostgresSelect("WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d")).toBe(false);
    expect(isPostgresSelect("SELECT 1; SELECT 2")).toBe(false);
  });

  // Whether a LIMIT applies depends on the statement's shape, not on whether a
  // read-only tool would allow it.
  it("treats a SELECT calling a restricted function or locking clause as an ordinary SELECT to limit", () => {
    expect(classifyPostgresSQL("SELECT pg_ls_dir('.')")).toBe("admin");
    expect(isPostgresSelect("SELECT pg_ls_dir('.')")).toBe(true);
    expect(isPostgresSelect("SELECT *, set_config('app.x', '1', true) FROM t")).toBe(true);
    expect(isPostgresSelect("SELECT id FROM orders FOR UPDATE")).toBe(true);
    expect(isPostgresSelect("TABLE orders FOR SHARE")).toBe(true);
    expect(isPostgresSelect("EXPLAIN ANALYZE SELECT 1")).toBe(false);
    expect(isPostgresSelect("-- comment")).toBe(false);
  });

  it("cannot tell the shape of SQL the parser does not read", () => {
    expect(isPostgresSelect("SELECT * FROM t AS OF SYSTEM TIME '-10s'")).toBeNull();
  });

  it("reports the parser's error, with PostgreSQL's 1-based position", () => {
    expect(postgresSyntaxError("SELECT * FORM t")).toBe('syntax error at or near "FORM" (position 10)');
    // Readable as a whole, but not as the pieces the connector would send.
    expect(postgresSyntaxError("CREATE RULE r AS ON INSERT TO t DO (SELECT 1; DELETE FROM u)")).toBe(
      "syntax error at end of input"
    );
    expect(postgresSyntaxError("DELETE FROM t")).toBeNull();
    expect(postgresSyntaxError("-- comment")).toBeNull();
    expect(postgresSyntaxError("")).toBeNull();
  });
});
