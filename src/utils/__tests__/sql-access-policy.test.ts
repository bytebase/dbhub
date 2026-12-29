import { describe, it, expect } from "vitest";
import { CONNECTOR_TYPES, isSqlConnectorType } from "../../connectors/databases.js";
import { classifySQL, isSqlAllowed } from "../sql-access-policy.js";

describe("SQL access", () => {
  it.each([
    ["SELECT 1", "read"],
    ["INSERT INTO t VALUES (1)", "dml"],
    ["SELECT 1; DROP TABLE t", "ddl"],
    ["GRANT SELECT ON t TO reader", "admin"],
    ["VACUUM", "unknown"],
  ] as const)("applies both access modes to %s (%s)", (sql, expected) => {
    expect(classifySQL(sql, "postgres")).toBe(expected);
    expect(isSqlAllowed(sql, "postgres", true)).toBe(expected === "read");
    expect(isSqlAllowed(sql, "postgres", false)).toBe(true);
    expect(isSqlAllowed(sql, "postgres", undefined)).toBe(true);
  });

  it.each([
    ["postgres", "SELECT 1; SELECT 2", "read"],
    ["postgres", "SELECT 1; INSERT INTO t VALUES (1)", "dml"],
    ["postgres", "SELECT 1; DROP TABLE t; INSERT INTO t VALUES (1)", "ddl"],
    ["postgres", "SELECT 1; GRANT SELECT ON t TO reader; VACUUM", "unknown"],
    ["mysql", "REPLACE INTO users VALUES (1, 'x')", "dml"],
    ["mysql", "SELECT LOAD_FILE('/etc/passwd')", "admin"],
    ["mariadb", "SELECT get_lock('x', 10)", "admin"],
    ["mysql", "SELECT 1--1;DROP TABLE victim", "ddl"],
    ["mysql", "SELECT 1 -- a comment", "read"],
    ["sqlserver", "EXEC sp_executesql N'SELECT 1'", "admin"],
    ["sqlserver", "SELECT 1; EXEC('DELETE FROM users')", "admin"],
    ["sqlserver", "SELECT 1; SELECT * FROM OPENQUERY(srv, 'DELETE FROM t')", "admin"],
    ["sqlite", "SELECT 1; REPLACE INTO t VALUES (1)", "dml"],
    ["sqlite", "CREATE TABLE t(id INT); DELETE FROM t", "ddl"],
    ["sqlite", "DROP TABLE t; SELECT load_extension('x')", "admin"],
    ["sqlite", "SELECT load_extension('x'); VACUUM", "unknown"],
    ["clickhouse", "ALTER TABLE events DELETE WHERE id = 1", "ddl"],
    ["clickhouse", "SELECT * FROM url('http://example.com/x.csv')", "admin"],
    ["clickhouse", "OPTIMIZE TABLE events FINAL", "unknown"],
  ] as const)("%s takes the strictest class for %j (%s)", (dialect, sql, expected) => {
    expect(classifySQL(sql, dialect)).toBe(expected);
  });
});

describe("comments around statement separators", () => {
  const engines = CONNECTOR_TYPES.filter(isSqlConnectorType);
  it.each(engines)("allows reads followed by a comment on %s", (engine) => {
    expect(classifySQL("SELECT * FROM users; -- all users", engine)).toBe("read");
    expect(classifySQL("SELECT 1 AS a; SELECT 2 AS b;\n/* both */ -- done\n", engine)).toBe("read");
  });

  it.each(engines)("checks writes on either side of a comment on %s", (engine) => {
    expect(classifySQL("DELETE FROM users; -- all users", engine)).not.toBe("read");
    expect(classifySQL("SELECT 1; -- one\nDELETE FROM users", engine)).not.toBe("read");
    expect(classifySQL("SELECT 1; /* one */ DELETE FROM users", engine)).not.toBe("read");
    expect(classifySQL("SELECT 1; /* one */; DELETE FROM users", engine)).not.toBe("read");
  });

  // SQL Server can run a quoted procedure name without EXEC at the start of a batch.
  it.each(["[wipe_users]; SELECT 1", '"wipe_users"; SELECT 1; -- done'])("refuses %s", (sql) => {
    expect(classifySQL(sql, "sqlserver")).not.toBe("read");
  });

  it.each(engines)("handles a comment on its own on %s", (engine) => {
    // Oracle drops the comment during splitting, leaving an empty batch.
    expect(classifySQL("-- nothing to run", engine)).toBe(engine === "oracle" ? "read" : "unknown");
  });
});

describe("classifySQL with no space after the leading keyword", () => {
  const engines = ["mysql", "mariadb", "sqlite", "sqlserver", "oracle", "clickhouse"] as const;

  it.each(engines)("reads SELECT( and SELECT* as SELECT on %s", (engine) => {
    expect(classifySQL("SELECT(price * qty) AS total FROM orders", engine)).toBe("read");
    expect(classifySQL("SELECT*FROM orders", engine)).toBe("read");
  });

  it.each(engines)("reads SELECT-1 and SELECT+1 as SELECT on %s", (engine) => {
    expect(classifySQL("SELECT-1 AS n", engine)).toBe("read");
    expect(classifySQL("SELECT+price FROM orders", engine)).toBe("read");
  });

  it.each(engines)("still refuses a write behind such a SELECT on %s", (engine) => {
    expect(classifySQL("SELECT(1); DELETE FROM orders", engine)).not.toBe("read");
    expect(classifySQL("SELECT-1; DELETE FROM orders", engine)).not.toBe("read");
    expect(classifySQL("SELECT-1 INTO copy FROM orders", engine)).not.toBe("read");
  });

  it("does not take a longer word that starts with a keyword for that keyword", () => {
    // A batch that starts with a bare name runs that procedure on SQL Server
    expect(classifySQL("select1", "sqlserver")).not.toBe("read");
    expect(classifySQL("selected(1)", "sqlserver")).not.toBe("read");
    // `@` continues a name there, so this is not SELECT @x
    expect(classifySQL("select@x", "sqlserver")).not.toBe("read");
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
  ] as const)("%j is %s", (sql, expected) => {
    expect(classifySQL(sql, "oracle")).toBe(expected);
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
