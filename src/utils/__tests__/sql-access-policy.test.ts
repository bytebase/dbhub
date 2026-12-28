import { describe, it, expect } from "vitest";
import {
  classifyStatement,
  classifySQL,
  policyFromReadonly,
  isReadOnlyPolicy,
  sqlVerdict,
} from "../sql-access-policy.js";

describe("classifyStatement", () => {
  it.each([
    ["SELECT * FROM users", "read"],
    ["WITH t AS (SELECT 1) SELECT * FROM t", "read"],
    ["EXPLAIN SELECT 1", "read"],
    ["INSERT INTO users (name) VALUES ('x')", "dml"],
    ["UPDATE users SET name = 'x'", "dml"],
    ["DELETE FROM users", "dml"],
    ["CREATE TABLE t (id INT)", "ddl"],
    ["DROP TABLE users", "ddl"],
    ["ALTER TABLE users ADD COLUMN x INT", "ddl"],
    ["TRUNCATE TABLE users", "ddl"],
    ["GRANT SELECT ON users TO reader", "admin"],
    ["REVOKE SELECT ON users FROM reader", "admin"],
    ["VACUUM", "unknown"],
  ] as const)("classifies %j as %s (postgres)", (sql, expected) => {
    expect(classifyStatement(sql, "postgres")).toBe(expected);
  });

  it.each([
    ["SELECT count() FROM events FINAL", "read"],
    ["SHOW CREATE TABLE events", "read"],
    ["EXPLAIN indexes = 1 SELECT * FROM events", "read"],
    ["INSERT INTO events SELECT * FROM staging", "dml"],
    // A mutation is written as ALTER, so it ranks as schema modification
    ["ALTER TABLE events DELETE WHERE id = 1", "ddl"],
    ["CREATE MATERIALIZED VIEW mv TO t AS SELECT * FROM events", "ddl"],
    ["SELECT * FROM url('http://example.com/x.csv')", "admin"],
    ["OPTIMIZE TABLE events FINAL", "unknown"],
    ["SYSTEM STOP MERGES", "unknown"],
    ["SET max_threads = 1", "unknown"],
  ] as const)("classifies %j as %s (clickhouse)", (sql, expected) => {
    expect(classifyStatement(sql, "clickhouse")).toBe(expected);
  });

  it("classifies REPLACE INTO as dml on MySQL but read-only REPLACE() stays read", () => {
    expect(classifyStatement("REPLACE INTO users VALUES (1, 'x')", "mysql")).toBe("dml");
    expect(classifyStatement("SELECT REPLACE(name, 'a', 'b') FROM users", "mysql")).toBe("read");
  });

  it("classifies T-SQL dynamic SQL and pass-through sources as admin on SQL Server only", () => {
    expect(classifyStatement("EXEC sp_executesql N'SELECT 1'", "sqlserver")).toBe("admin");
    expect(classifyStatement("SELECT * FROM OPENQUERY(lnk, 'SELECT 1')", "sqlserver")).toBe("admin");
  });

  it("classifies SELECT-invocable escape-hatch functions as admin (issue #377)", () => {
    // File/lock functions that a read-only transaction does not contain.
    expect(classifyStatement("SELECT LOAD_FILE('/etc/passwd')", "mysql")).toBe("admin");
    expect(classifyStatement("SELECT get_lock('x', 10)", "mariadb")).toBe("admin");
    expect(classifyStatement("SELECT pg_read_file('/etc/passwd')", "postgres")).toBe("admin");
  });

  it("classifies set_config as admin so readonly denies it like SET (issue #448)", () => {
    expect(classifyStatement("SELECT set_config('statement_timeout', '0', false)", "postgres")).toBe("admin");
    expect(classifyStatement("SELECT current_setting('statement_timeout')", "postgres")).toBe("read");
    const readonly = policyFromReadonly(true);
    expect(sqlVerdict(readonly, "SET statement_timeout = 0", "postgres")).toBe("deny");
    expect(sqlVerdict(readonly, "SELECT set_config('statement_timeout', '0', false)", "postgres")).toBe("deny");
    expect(sqlVerdict(readonly, "SELECT current_setting('statement_timeout')", "postgres")).toBe("allow");
  });

  it("classifies additional PostgreSQL SELECT escape hatches as admin (issue #558)", () => {
    expect(classifyStatement("SELECT pg_stat_file('/etc/passwd')", "postgres")).toBe("admin");
    expect(classifyStatement("SELECT lo_export(1, '/tmp/x')", "postgres")).toBe("admin");
    expect(classifyStatement("SELECT pg_notify('c', 'p')", "postgres")).toBe("admin");
    expect(classifyStatement("SELECT pg_terminate_backend(123)", "postgres")).toBe("admin");
    expect(
      classifyStatement(
        "SELECT query_to_xml('SELECT pg_read_file(''/etc/passwd'')', true, false, '')",
        "postgres"
      )
    ).toBe("admin");
    const readonly = policyFromReadonly(true);
    expect(sqlVerdict(readonly, "SELECT pg_ls_logdir()", "postgres")).toBe("deny");
    expect(sqlVerdict(readonly, "SELECT 1", "postgres")).toBe("allow");
  });

  it("classifies ts_stat / ts_rewrite as admin: they run SQL passed as text", () => {
    const readonly = policyFromReadonly(true);
    expect(
      sqlVerdict(
        readonly,
        "SELECT * FROM ts_stat($q$SELECT to_tsvector(set_config('search_path', 'x', false))$q$)",
        "postgres"
      )
    ).toBe("deny");
    expect(sqlVerdict(readonly, "SELECT ts_rewrite('a'::tsquery, 'SELECT t, s FROM aliases')", "postgres")).toBe("deny");
    expect(sqlVerdict(readonly, "SELECT to_tsvector('a b')", "postgres")).toBe("allow");
  });
});

describe("classifySQL (multi-statement)", () => {
  it("takes the most privileged class across statements", () => {
    expect(classifySQL("SELECT 1; INSERT INTO t VALUES (1)", "postgres")).toBe("dml");
    expect(classifySQL("SELECT 1; DROP TABLE t; INSERT INTO t VALUES (1)", "postgres")).toBe("ddl");
    expect(classifySQL("SELECT 1; SELECT 2", "postgres")).toBe("read");
  });

  it("catches T-SQL dynamic SQL and pass-through sources after a multi-statement split", () => {
    expect(classifySQL("SELECT 1; EXEC('DELETE FROM users')", "sqlserver")).toBe("admin");
    expect(classifySQL("SELECT 1; SELECT * FROM OPENQUERY(srv, 'DELETE FROM t')", "sqlserver")).toBe("admin");
  });

  describe("MySQL/MariaDB -- comment bypass prevention", () => {
    // MySQL/MariaDB only treat "--" as a comment when followed by whitespace.
    // "SELECT 1--1;DROP TABLE t" is one statement to a naive parser but two to
    // the engine, so after splitting the hidden DROP must be checked and rejected.
    it("splits and rejects a DROP hidden after -- without whitespace", () => {
      expect(classifySQL("SELECT 1--1;DROP TABLE victim", "mysql")).toBe("ddl");
    });

    it("still treats '-- ' followed by whitespace as a comment", () => {
      expect(classifySQL("SELECT 1 -- a comment", "mysql")).toBe("read");
    });
  });
});

describe("policyFromReadonly", () => {
  it("readonly=true denies everything beyond read", () => {
    const policy = policyFromReadonly(true);
    expect(isReadOnlyPolicy(policy)).toBe(true);
    expect(policy).toEqual({ read: "allow", dml: "deny", ddl: "deny", admin: "deny", unknown: "deny" });
  });

  it.each([false, undefined] as const)("readonly=%s allows everything", (readonly) => {
    const policy = policyFromReadonly(readonly);
    expect(isReadOnlyPolicy(policy)).toBe(false);
    expect(Object.values(policy).every((v) => v === "allow")).toBe(true);
  });
});

describe("sqlVerdict", () => {
  const readOnly = policyFromReadonly(true);
  const writable = policyFromReadonly(false);

  it("denies writes and unknown statements under a read-only policy", () => {
    expect(sqlVerdict(readOnly, "SELECT 1", "postgres")).toBe("allow");
    expect(sqlVerdict(readOnly, "INSERT INTO t VALUES (1)", "postgres")).toBe("deny");
    expect(sqlVerdict(readOnly, "SELECT 1; DROP TABLE t", "postgres")).toBe("deny");
    expect(sqlVerdict(readOnly, "VACUUM", "postgres")).toBe("deny");
  });

  it("allows everything under a writable policy", () => {
    expect(sqlVerdict(writable, "DROP TABLE t", "postgres")).toBe("allow");
    expect(sqlVerdict(writable, "GRANT ALL ON t TO x", "postgres")).toBe("allow");
  });
});

describe("sqlVerdict with a comment after the last semicolon", () => {
  const engines = ["postgres", "mysql", "mariadb", "sqlite", "sqlserver", "oracle", "clickhouse", "duckdb"] as const;
  const verdict = (sql: string, engine: (typeof engines)[number]) =>
    sqlVerdict(policyFromReadonly(true), sql, engine);

  it.each(engines)("allows the reads before it on %s", (engine) => {
    expect(verdict("SELECT * FROM users; -- all users", engine)).toBe("allow");
    expect(verdict("SELECT 1 AS a; SELECT 2 AS b;\n/* both */ -- done\n", engine)).toBe("allow");
  });

  it.each(engines)("still refuses a write around it on %s", (engine) => {
    expect(verdict("DELETE FROM users; -- all users", engine)).toBe("deny");
    expect(verdict("SELECT 1; -- one\nDELETE FROM users", engine)).toBe("deny");
    expect(verdict("SELECT 1; /* one */ DELETE FROM users", engine)).toBe("deny");
    expect(verdict("SELECT 1; /* one */; DELETE FROM users", engine)).toBe("deny");
  });

  it("still refuses a batch that calls a procedure by its quoted name", () => {
    // SQL Server runs the first statement of a batch without EXEC
    expect(verdict("[wipe_users]; SELECT 1", "sqlserver")).toBe("deny");
    expect(verdict('"wipe_users"; SELECT 1; -- done', "sqlserver")).toBe("deny");
  });

  it.each(["sqlite", "sqlserver", "clickhouse", "duckdb"] as const)("still refuses only a comment on %s", (engine) => {
    expect(verdict("-- nothing to run", engine)).toBe("deny");
  });
});

describe("classifyStatement with no space after the leading keyword", () => {
  const engines = ["mysql", "mariadb", "sqlite", "sqlserver", "oracle", "clickhouse"] as const;

  it.each(engines)("reads SELECT( and SELECT* as SELECT on %s", (engine) => {
    expect(classifyStatement("SELECT(price * qty) AS total FROM orders", engine)).toBe("read");
    expect(classifyStatement("SELECT*FROM orders", engine)).toBe("read");
  });

  it.each(engines)("reads SELECT-1 and SELECT+1 as SELECT on %s", (engine) => {
    expect(classifyStatement("SELECT-1 AS n", engine)).toBe("read");
    expect(classifyStatement("SELECT+price FROM orders", engine)).toBe("read");
  });

  it.each(engines)("still refuses a write behind such a SELECT on %s", (engine) => {
    expect(classifySQL("SELECT(1); DELETE FROM orders", engine)).not.toBe("read");
    expect(classifySQL("SELECT-1; DELETE FROM orders", engine)).not.toBe("read");
    expect(classifyStatement("SELECT-1 INTO copy FROM orders", engine)).not.toBe("read");
  });

  it("does not take a longer word that starts with a keyword for that keyword", () => {
    // A batch that starts with a bare name runs that procedure on SQL Server
    expect(classifyStatement("select1", "sqlserver")).not.toBe("read");
    expect(classifyStatement("selected(1)", "sqlserver")).not.toBe("read");
    // `@` continues a name there, so this is not SELECT @x
    expect(classifyStatement("select@x", "sqlserver")).not.toBe("read");
  });
});

describe("classifySQL with backslash-escaped quotes", () => {
  // The AST uses the default session mode. When modes disagree about
  // executable text, reject before parsing instead of guessing a class.
  it.each([
    ["mysql", String.raw`SELECT '\' , '; DROP TABLE t; SELECT ''`],
    ["mariadb", String.raw`SELECT '\' , '; DROP TABLE t; SELECT ''`],
    ["mysql", String.raw`SELECT '\' , '; SELECT LOAD_FILE('/etc/passwd'); SELECT ''`],
    ["mysql", String.raw`SELECT '\' , '; SET SESSION transaction_read_only = 0; COMMIT; SELECT ''`],
    ["mysql", String.raw`SELECT '\'; DROP TABLE t; SELECT ''`],
    ["mariadb", String.raw`SELECT 1 AS "\" , '\' , '; DROP TABLE t; SELECT 1 AS "a"`],
    ["mysql", String.raw`SELECT 'it\'s' AS a, 'C:\\Users\\me' AS p, "say \"hi\"" AS q`],
  ] as const)("%s: %s is ambiguous", (dialect, sql) => {
    expect(classifySQL(sql, dialect)).toBe("unknown");
    expect(sqlVerdict(policyFromReadonly(true), sql, dialect)).toBe("deny");
  });

  it.each([
    ["mysql", String.raw`SELECT '\\' AS a, '' AS b, X'41', N'abc'`],
    ["mariadb", String.raw`SELECT 'it''s' AS a, 'C:\Users\me' AS p`],
  ] as const)("%s: %s stays read", (dialect, sql) => {
    expect(classifySQL(sql, dialect)).toBe("read");
  });
});

describe("classifySQL with MySQL/MariaDB # comments", () => {
  it.each([
    // A quote inside the comment must not open a string that hides the DROP
    ["mysql", "SELECT 1 # it's a note\n; DROP TABLE t", "ddl"],
    ["mariadb", "SELECT 1 # it's a note\n; DROP TABLE t", "ddl"],
    ["mysql", 'SELECT 1 # say "hi\n; DROP TABLE t', "ddl"],
    ["mysql", "SELECT 1 # note\n; DROP TABLE t", "ddl"],
  ] as const)("%s: %j is %s", (dialect, sql, expected) => {
    expect(classifySQL(sql, dialect)).toBe(expected);
  });

  it.each([
    ["mysql", "# list users\nSELECT * FROM users"],
    ["mariadb", "# list users\nSELECT * FROM users"],
    ["mysql", "SELECT * FROM users # DROP TABLE t"],
    ["mysql", "SELECT '#' AS a, `#x` AS b FROM t"],
  ] as const)("%s: %j stays read", (dialect, sql) => {
    expect(classifySQL(sql, dialect)).toBe("read");
  });

  it.each(["postgres", "sqlite", "sqlserver"] as const)(
    "%s: # is not a comment",
    (dialect) => {
      expect(classifySQL("# note\nSELECT 1", dialect)).not.toBe("read");
    }
  );
});

describe("classifySQL with Oracle statement boundaries", () => {
  // The Oracle connector ends a statement at a SQL*Plus `/` line as well as at
  // `;`, so what follows one is a statement of its own and must be checked.
  it.each([
    ["SELECT 1 FROM dual\n/\nDROP TABLE t", "ddl"],
    ["SELECT 1 FROM dual\r\n/\r\nDROP TABLE t", "ddl"],
    ["SELECT 1 FROM dual\n \t/ \t\nDROP TABLE t", "ddl"],
    ["SELECT 1 FROM dual\n/\n/\nTRUNCATE TABLE t", "ddl"],
    ["SELECT 1 FROM dual;\n/\nDROP TABLE t", "ddl"],
    ["SELECT 1 FROM dual -- note\n/\nDROP TABLE t", "ddl"],
    ["SELECT 1 FROM dual\n/\n/* note */ DROP TABLE t", "ddl"],
    ["-- note\n/\nDROP TABLE t", "ddl"],
    ["SELECT 1 FROM dual\n/\nDELETE FROM t", "dml"],
    ["SELECT 1 FROM dual\n/\nGRANT DBA TO u", "admin"],
    ["SELECT 1 FROM dual\n/\nCOMMIT", "unknown"],
    ["SELECT 1 FROM dual\n/\nBEGIN p; END;", "unknown"],
    ["BEGIN p; END;", "unknown"],
    ["DECLARE n NUMBER; BEGIN SELECT 1 INTO n FROM dual; END;", "unknown"],
  ] as const)("%j is %s and denied", (sql, expected) => {
    expect(classifySQL(sql, "oracle")).toBe(expected);
    expect(sqlVerdict(policyFromReadonly(true), sql, "oracle")).toBe("deny");
  });

  it.each([
    "SELECT 1 FROM dual\n/\nSELECT 2 FROM dual\n/\n",
    "SELECT 10 / 2 FROM dual",
    "SELECT 10\n/ 2 FROM dual",
    "SELECT 'x\n/\nDROP TABLE t' FROM dual",
    "SELECT 1 /*\n/\nDROP TABLE t */ FROM dual",
  ])("%j stays read", (sql) => {
    expect(classifySQL(sql, "oracle")).toBe("read");
  });
});
