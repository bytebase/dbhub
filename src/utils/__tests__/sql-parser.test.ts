import { describe, it, expect } from "vitest";
import type { SqlConnectorType } from "../../connectors/interface.js";
import {
  stripCommentsAndStrings,
  stripCommentsAndStringsVariants,
  splitSQLStatements,
  splitSQLStatementVariants,
  blankCommentsAndStrings,
  declaresOraclePlsql,
  dropCommentOnlyStatements,
  readBatchEveryWay,
} from "../sql-parser.js";

describe("stripCommentsAndStrings", () => {
  describe("ANSI syntax (no dialect specified)", () => {
    it.each([
      ["multiple single-line comments", "SELECT * -- first\nFROM users -- second", "SELECT *  \nFROM users  "],
      ["a multi-line comment spanning lines", "SELECT * /* multi\nline\ncomment */ FROM users", "SELECT *   FROM users"],
      ["multiple multi-line comments", "SELECT /* a */ * /* b */ FROM users", "SELECT   *   FROM users"],
      ["escaped single quotes", "SELECT 'it''s escaped' AS msg", "SELECT   AS msg"],
      ["multiple strings", "SELECT 'a', 'b', 'c' FROM test", "SELECT  ,  ,   FROM test"],
      ["a double-quoted identifier", 'SELECT * FROM "my table"', "SELECT * FROM  "],
      ["escaped double quotes", 'SELECT * FROM "table""name"', "SELECT * FROM  "],
      ["a comment inside a string (part of the string)", "SELECT '/* not a comment */' AS msg", "SELECT   AS msg"],
      ["comments, single and double quotes together", "SELECT 'text' FROM \"table\" -- comment", "SELECT   FROM    "],
      ["an empty string", "", ""],
      ["SQL with no comments or strings", "SELECT * FROM users WHERE id = 1", "SELECT * FROM users WHERE id = 1"],
      ["an unclosed string", "SELECT 'unclosed", "SELECT  "],
      ["an unclosed double-quoted identifier", 'SELECT * FROM "unclosed', "SELECT * FROM  "],
      ["an unclosed comment", "SELECT * /* unclosed", "SELECT *  "],
      // The ANSI scanner knows none of the dialect quoting forms — each passes
      // through as plain text.
      ["dollar-quoting, left as plain text", "DO $$ BEGIN NULL; END; $$", "DO $$ BEGIN NULL; END; $$"],
      ["backtick-quoting, left as plain text", "SELECT * FROM `my table`", "SELECT * FROM `my table`"],
      ["bracket-quoting, left as plain text", "SELECT * FROM [my table]", "SELECT * FROM [my table]"],
    ])("should handle %s", (_label, sql, expected) => {
      expect(stripCommentsAndStrings(sql)).toBe(expected);
    });

    it("should handle complex mixed SQL", () => {
      const sql = `
        SELECT 'text with $1' AS a, /* comment with $2 */ col
        FROM users -- comment with $3
        WHERE id = $1
      `;
      const result = stripCommentsAndStrings(sql);
      expect(result).toContain("WHERE id = $1");
      expect(result).not.toContain("text with $1");
      expect(result).not.toContain("comment with $2");
      expect(result).not.toContain("comment with $3");
    });
  });

  describe("dialect-specific syntax", () => {
    it.each<[string, SqlConnectorType, string, string]>([
      // Block comments
      ["nested block comments", "postgres", "SELECT /* outer /* inner */ still comment */ 1", "SELECT   1"],
      // The non-nested scanner closes at the first */, leaving "still comment */" as plain text
      ["a block comment only up to its first */", "mysql", "SELECT /* outer /* inner */ still comment */ 1", "SELECT   still comment */ 1"],
      ["a regular comment", "mysql", "SELECT /* comment */ 1", "SELECT   1"],
      // PostgreSQL/SQLite/SQL Server don't execute conditional comments
      ["a MySQL conditional comment, which is an ordinary comment here", "postgres", "/*!50000 DELETE FROM users */", " "],
      ["a MySQL conditional comment, which is an ordinary comment here", "sqlite", "/*!50000 DELETE FROM users */", " "],
      ["a MySQL conditional comment, which is an ordinary comment here", "sqlserver", "/*!50000 DELETE FROM users */", " "],

      // Dollar-quoted blocks (PostgreSQL)
      ["a $$ block", "postgres", "DO $$ BEGIN RAISE NOTICE 'test'; END; $$", "DO  "],
      ["a $tag$ block", "postgres", "DO $body$ BEGIN RAISE NOTICE 'test'; END; $body$", "DO  "],
      [
        "a dollar-quoted block containing semicolons and keywords",
        "postgres",
        "CREATE FUNCTION foo() RETURNS void AS $$ DELETE FROM bar; INSERT INTO baz VALUES (1); $$ LANGUAGE plpgsql",
        "CREATE FUNCTION foo() RETURNS void AS   LANGUAGE plpgsql",
      ],
      ["$1 parameters, which are not dollar-quotes", "postgres", "SELECT $1, $2 FROM users WHERE id = $3", "SELECT $1, $2 FROM users WHERE id = $3"],
      ["an unclosed dollar-quote", "postgres", "DO $$ BEGIN RAISE NOTICE 'oops'", "DO  "],
      ["a $tag$ with an underscore in the tag name", "postgres", "DO $fn_body$ SELECT 1; $fn_body$", "DO  "],
      ["a dollar-quote after other content", "postgres", "SELECT 1; DO $$ BEGIN NULL; END; $$", "SELECT 1; DO  "],
      ["adjacent dollar-quoted blocks", "postgres", "SELECT $$a$$, $$b$$", "SELECT  ,  "],
      // `$` is an identifier character, so this $$ opens nothing and the comment is a comment.
      ["a $$ ending an identifier, which is not a dollar-quote", "postgres", "SELECT 1 AS a$$ -- $$ ; COMMIT", "SELECT 1 AS a$$  "],
      ["a $$ block right after a number", "postgres", "SELECT 1$$;$$", "SELECT 1 "],
      ["a $tag$ with digits after the first character", "postgres", "DO $tag1$ body; $tag1$", "DO  "],
      ["an $outer$ block that a $$ inside it does not close", "postgres", "DO $outer$ x := 'text; with $$ inside'; $outer$; SELECT 1", "DO  ; SELECT 1"],
      ["a $tag$ with non-ASCII letters", "postgres", "SELECT $\u00e9$?$\u00e9$, $a\u4f60$;$a\u4f60$", "SELECT  ,  "],
      ["a $tag$ with non-ASCII letters", "duckdb", "SELECT $\u00e9$?$\u00e9$", "SELECT  "],
      ["a $tag$ with non-ASCII letters, left as plain text", "clickhouse", "SELECT $\u00e9$?$\u00e9$", "SELECT $\u00e9$?$\u00e9$"],
      ["a -- comment that ends at a carriage return", "postgres", "SELECT 1 -- note\r+ 2", "SELECT 1  \r+ 2"],
      ["dollar-quoting, left as plain text", "mysql", "SELECT $$a$$", "SELECT $$a$$"],
      ["dollar-quoting, left as plain text", "sqlserver", "SELECT $$a$$", "SELECT $$a$$"],

      // Backtick-quoted identifiers (MySQL/MariaDB/SQLite)
      ["a backtick-quoted identifier", "mysql", "SELECT * FROM `my table`", "SELECT * FROM  "],
      ["a backtick-quoted identifier", "mariadb", "SELECT * FROM `my table`", "SELECT * FROM  "],
      ["a backtick-quoted identifier", "sqlite", "SELECT * FROM `my table`", "SELECT * FROM  "],
      ["escaped backticks", "mysql", "SELECT * FROM `table``name`", "SELECT * FROM  "],
      ["backtick identifiers with keywords inside", "mysql", "SELECT `SELECT` FROM `FROM`", "SELECT   FROM  "],
      ["an unclosed backtick", "mysql", "SELECT * FROM `unclosed", "SELECT * FROM  "],
      ["backticks, left as plain text", "postgres", "SELECT * FROM `my table`", "SELECT * FROM `my table`"],
      ["backticks, left as plain text", "sqlserver", "SELECT * FROM `my table`", "SELECT * FROM `my table`"],

      // Bracket-quoted identifiers (SQL Server/SQLite)
      ["a bracket-quoted identifier", "sqlserver", "SELECT * FROM [my table]", "SELECT * FROM  "],
      ["a bracket-quoted identifier", "sqlite", "SELECT * FROM [my table]", "SELECT * FROM  "],
      ["escaped brackets (]] inside a bracket identifier)", "sqlserver", "SELECT * FROM [table]]name]", "SELECT * FROM  "],
      ["bracket identifiers with keywords inside", "sqlserver", "SELECT [SELECT] FROM [FROM]", "SELECT   FROM  "],
      ["an unclosed bracket", "sqlserver", "SELECT * FROM [unclosed", "SELECT * FROM  "],
      ["brackets, left as plain text", "postgres", "SELECT * FROM [my table]", "SELECT * FROM [my table]"],
      ["brackets, left as plain text", "mysql", "SELECT * FROM [my table]", "SELECT * FROM [my table]"],

      // Alternative-quoted strings (Oracle q'...')
      ["q'[it's a ]test]'", "oracle", "SELECT q'[it's a ]test]' FROM dual", "SELECT   FROM dual"],
      ["Q'{a'b}'", "oracle", "SELECT Q'{a'b}' FROM dual", "SELECT   FROM dual"],
      ["q'<x>'", "oracle", "SELECT q'<x>' FROM dual", "SELECT   FROM dual"],
      ["q'!it's!'", "oracle", "SELECT q'!it's!' FROM dual", "SELECT   FROM dual"],
      ["a bare q identifier, which is not a quote opener", "oracle", "SELECT q, 'x' FROM t", "SELECT q,   FROM t"],
      ["an unterminated q-quote, which consumes the rest of the input", "oracle", "SELECT q'[oops FROM t", "SELECT  "],
    ])("should handle %s (%s)", (_label, dialect, sql, expected) => {
      expect(stripCommentsAndStrings(sql, dialect)).toBe(expected);
    });

    // Conditional comments (`/*!nnnnn ... */`) and MariaDB's `/*M! ... */` are
    // executable in MySQL and MariaDB — they must not be stripped.
    it.each([
      ["mysql", "SELECT 1; /*!50000 DELETE FROM users */"],
      ["mysql", "/*! DROP TABLE users */"],
      ["mariadb", "/*!50000 DELETE FROM users */"],
      ["mariadb", "SELECT 1; /*M! DROP TABLE users; DELETE FROM audit_log */"],
      ["mysql", "/*M! DELETE FROM users */"],
    ] as const)("should preserve an executable comment for %s: %s", (dialect, sql) => {
      expect(stripCommentsAndStrings(sql, dialect)).toBe(sql);
    });
  });
});

describe("splitSQLStatements", () => {
  describe("ANSI syntax (no dialect specified)", () => {
    it.each([
      ["single statement without semicolon", "SELECT 1", ["SELECT 1"]],
      ["single statement with trailing semicolon", "SELECT 1;", ["SELECT 1"]],
      ["two statements", "SELECT 1; SELECT 2", ["SELECT 1", "SELECT 2"]],
      ["empty input", "", []],
      ["whitespace-only segments between statements", "SELECT 1; ; ; SELECT 2", ["SELECT 1", "SELECT 2"]],
      ["surrounding whitespace (trimmed)", "  SELECT 1 ;  SELECT 2  ", ["SELECT 1", "SELECT 2"]],
      ["a semicolon inside a string", "SELECT 'hello; world'", ["SELECT 'hello; world'"]],
      ["escaped quotes with semicolons", "SELECT 'it''s; complicated'", ["SELECT 'it''s; complicated'"]],
      ["a semicolon inside a double-quoted identifier", 'SELECT * FROM "table; name"', ['SELECT * FROM "table; name"']],
      [
        "semicolons inside a single-line comment",
        "SELECT 1 -- this; has; semicolons\n; SELECT 2",
        ["SELECT 1 -- this; has; semicolons", "SELECT 2"],
      ],
      [
        "semicolons inside a block comment",
        "SELECT 1 /* semi; colon; here */ ; SELECT 2",
        ["SELECT 1 /* semi; colon; here */", "SELECT 2"],
      ],
      [
        "multiple quoting types in one statement",
        `SELECT 'value with ;' FROM "table; name" WHERE x = $1; SELECT 2`,
        [`SELECT 'value with ;' FROM "table; name" WHERE x = $1`, "SELECT 2"],
      ],
      [
        "comments-only input with no executable SQL",
        "-- just a comment\n/* another one */",
        ["-- just a comment\n/* another one */"],
      ],
    ])("should handle %s", (_label, sql, expected) => {
      expect(splitSQLStatements(sql)).toEqual(expected);
    });
  });

  describe("dialect-specific syntax", () => {
    // The scanners themselves are pinned under stripCommentsAndStrings; here
    // only the split-specific behaviour matters: no split inside a quoted
    // block, and splitting resumes once it closes.
    it.each<[string, SqlConnectorType, string, string[]]>([
      ["semicolons inside a $$ block", "postgres", "DO $$ BEGIN RAISE NOTICE 'test'; END; $$", ["DO $$ BEGIN RAISE NOTICE 'test'; END; $$"]],
      ["a statement after a dollar-quoted block ends", "postgres", "DO $$ BEGIN NULL; END; $$; SELECT 1", ["DO $$ BEGIN NULL; END; $$", "SELECT 1"]],
      [
        "no split in a comment after an identifier ending in $$",
        "postgres",
        "SELECT 1 AS a$$ -- $$ ; COMMIT; DELETE FROM t",
        ["SELECT 1 AS a$$ -- $$ ; COMMIT; DELETE FROM t"],
      ],
      [
        "semicolons inside a $tag$ function body",
        "postgres",
        "CREATE FUNCTION test() RETURNS void AS $fn$ BEGIN INSERT INTO log VALUES (1); END; $fn$ LANGUAGE plpgsql;",
        ["CREATE FUNCTION test() RETURNS void AS $fn$ BEGIN INSERT INTO log VALUES (1); END; $fn$ LANGUAGE plpgsql"],
      ],
      ["a semicolon inside a backtick identifier", "mysql", "SELECT * FROM `table; name`; SELECT 1", ["SELECT * FROM `table; name`", "SELECT 1"]],
      ["a semicolon inside a backtick identifier", "mariadb", "SELECT * FROM `table; name`; SELECT 1", ["SELECT * FROM `table; name`", "SELECT 1"]],
      ["a semicolon inside a backtick identifier", "sqlite", "SELECT * FROM `table; name`; SELECT 1", ["SELECT * FROM `table; name`", "SELECT 1"]],
      ["escaped backticks with semicolons", "mysql", "SELECT * FROM `tab``le; name`; SELECT 1", ["SELECT * FROM `tab``le; name`", "SELECT 1"]],
      // PostgreSQL doesn't recognize backtick quoting, so the semicolon inside backticks IS a split point
      ["a semicolon inside backticks, which is a split point here", "postgres", "SELECT * FROM `table; name`", ["SELECT * FROM `table", "name`"]],
      ["a semicolon inside a bracket identifier", "sqlserver", "SELECT * FROM [table; name]; SELECT 1", ["SELECT * FROM [table; name]", "SELECT 1"]],
      ["a semicolon inside a bracket identifier", "sqlite", "SELECT * FROM [table; name]; SELECT 1", ["SELECT * FROM [table; name]", "SELECT 1"]],
      ["escaped brackets with semicolons", "sqlserver", "SELECT * FROM [table]]; name]; SELECT 1", ["SELECT * FROM [table]]; name]", "SELECT 1"]],
      // MySQL doesn't recognize bracket quoting, so semicolons inside brackets ARE split points
      ["a semicolon inside brackets, which is a split point here", "mysql", "SELECT * FROM [table; name]", ["SELECT * FROM [table", "name]"]],
      ["both backtick and bracket identifiers", "sqlite", "SELECT `col; a` FROM [table; b]; SELECT 1", ["SELECT `col; a` FROM [table; b]", "SELECT 1"]],
      ["a semicolon inside a q-quote", "oracle", "SELECT q'[a;b]' FROM dual; SELECT 2 FROM dual", ["SELECT q'[a;b]' FROM dual", "SELECT 2 FROM dual"]],
    ])("should handle %s (%s)", (_label, dialect, sql, expected) => {
      expect(splitSQLStatements(sql, dialect)).toEqual(expected);
    });

    it("should handle a multi-line CREATE FUNCTION with dollar-quoting (postgres)", () => {
      const sql = `
        CREATE OR REPLACE FUNCTION increment(i integer) RETURNS integer AS $$
          BEGIN
            RETURN i + 1;
          END;
        $$ LANGUAGE plpgsql;
        SELECT increment(1);
      `;
      const stmts = splitSQLStatements(sql, "postgres");
      expect(stmts).toHaveLength(2);
      expect(stmts[0]).toContain("CREATE OR REPLACE FUNCTION");
      expect(stmts[0]).toContain("RETURN i + 1;");
      expect(stmts[0]).toContain("$$ LANGUAGE plpgsql");
      expect(stmts[1]).toBe("SELECT increment(1)");
    });
  });

  describe("compound bodies (SQLite triggers, PostgreSQL BEGIN ATOMIC)", () => {
    it.each<[string, SqlConnectorType, string, string[]]>([
      [
        "a trigger body with several statements",
        "sqlite",
        "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO a VALUES (1); INSERT INTO b VALUES (2); END; SELECT 1",
        ["CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO a VALUES (1); INSERT INTO b VALUES (2); END", "SELECT 1"],
      ],
      [
        "a temporary trigger with IF NOT EXISTS, in lower case",
        "sqlite",
        "create temp trigger if not exists t_ad after delete on t begin delete from a; end; select 1",
        ["create temp trigger if not exists t_ad after delete on t begin delete from a; end", "select 1"],
      ],
      [
        "CASE ... END inside a trigger body is not the end of the body",
        "sqlite",
        "CREATE TRIGGER t_au AFTER UPDATE ON t BEGIN UPDATE a SET x = CASE WHEN new.y THEN CASE WHEN 1 THEN 2 END END; DELETE FROM b; END; SELECT 1",
        [
          "CREATE TRIGGER t_au AFTER UPDATE ON t BEGIN UPDATE a SET x = CASE WHEN new.y THEN CASE WHEN 1 THEN 2 END END; DELETE FROM b; END",
          "SELECT 1",
        ],
      ],
      [
        "a CASE in the WHEN clause of a trigger",
        "sqlite",
        "CREATE TRIGGER t_ai AFTER INSERT ON t WHEN CASE WHEN new.a THEN 1 END BEGIN DELETE FROM a; END; SELECT 1",
        ["CREATE TRIGGER t_ai AFTER INSERT ON t WHEN CASE WHEN new.a THEN 1 END BEGIN DELETE FROM a; END", "SELECT 1"],
      ],
      [
        "END inside a string, a comment or a quoted name is not the end of the body",
        "sqlite",
        "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO a VALUES ('END;'); /* END; */ INSERT INTO a (\"end\") VALUES (new.[end]); END; SELECT 1",
        [
          "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO a VALUES ('END;'); /* END; */ INSERT INTO a (\"end\") VALUES (new.[end]); END",
          "SELECT 1",
        ],
      ],
      [
        "a column named end is not the end of the body",
        "sqlite",
        "CREATE TRIGGER t_au AFTER UPDATE OF end ON t BEGIN UPDATE a SET end = 1; INSERT INTO b (end) VALUES (new.end); END; SELECT 1",
        ["CREATE TRIGGER t_au AFTER UPDATE OF end ON t BEGIN UPDATE a SET end = 1; INSERT INTO b (end) VALUES (new.end); END", "SELECT 1"],
      ],
      [
        "a transaction BEGIN does not open a body",
        "sqlite",
        "BEGIN; INSERT INTO a VALUES (1); COMMIT; SELECT 1",
        ["BEGIN", "INSERT INTO a VALUES (1)", "COMMIT", "SELECT 1"],
      ],
      [
        "BEGIN in a statement that does not create a trigger",
        "sqlite",
        "SELECT 'a' AS begin; SELECT 1",
        ["SELECT 'a' AS begin", "SELECT 1"],
      ],
      [
        "an SQL-standard function body",
        "postgres",
        "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT f()",
        ["CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END", "SELECT f()"],
      ],
      [
        "an SQL-standard procedure body with CASE and a comment between BEGIN and ATOMIC",
        "postgres",
        "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql BEGIN /* a; */ ATOMIC INSERT INTO t VALUES (CASE WHEN true THEN 1 END); INSERT INTO t VALUES ('END;'); END; SELECT 1",
        [
          "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql BEGIN /* a; */ ATOMIC INSERT INTO t VALUES (CASE WHEN true THEN 1 END); INSERT INTO t VALUES ('END;'); END",
          "SELECT 1",
        ],
      ],
      [
        "a transaction BEGIN does not open a body",
        "postgres",
        "BEGIN; SELECT 1; COMMIT",
        ["BEGIN", "SELECT 1", "COMMIT"],
      ],
      [
        "a view that selects a column named begin as atomic does not open a body",
        "postgres",
        "CREATE VIEW v AS SELECT begin atomic FROM t; SELECT 2",
        ["CREATE VIEW v AS SELECT begin atomic FROM t", "SELECT 2"],
      ],
      [
        "a table named begin with a column named atomic does not open a body",
        "postgres",
        "CREATE TABLE begin (atomic integer); SELECT 2",
        ["CREATE TABLE begin (atomic integer)", "SELECT 2"],
      ],
      [
        "a function named begin with a parameter named atomic does not open a body",
        "postgres",
        "CREATE FUNCTION begin(atomic int) RETURNS int LANGUAGE sql RETURN 1; SELECT 2",
        ["CREATE FUNCTION begin(atomic int) RETURNS int LANGUAGE sql RETURN 1", "SELECT 2"],
      ],
      [
        "a parameter named begin of a type named atomic does not open a body",
        "postgres",
        "CREATE FUNCTION f(begin atomic) RETURNS int LANGUAGE sql RETURN 1; SELECT 2",
        ["CREATE FUNCTION f(begin atomic) RETURNS int LANGUAGE sql RETURN 1", "SELECT 2"],
      ],
      [
        "BEGIN ATOMIC inside a dollar-quoted body is just text",
        "postgres",
        "CREATE FUNCTION m() RETURNS int AS $$ BEGIN ATOMIC SELECT 1; END $$ LANGUAGE sql; SELECT 1",
        ["CREATE FUNCTION m() RETURNS int AS $$ BEGIN ATOMIC SELECT 1; END $$ LANGUAGE sql", "SELECT 1"],
      ],
      [
        "a body with no END runs to the end of the input",
        "sqlite",
        "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN DELETE FROM a; DELETE FROM b",
        ["CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN DELETE FROM a; DELETE FROM b"],
      ],
      [
        "other dialects keep splitting at every semicolon",
        "mysql",
        "CREATE TRIGGER t_ai AFTER INSERT ON t FOR EACH ROW BEGIN DELETE FROM a; END",
        ["CREATE TRIGGER t_ai AFTER INSERT ON t FOR EACH ROW BEGIN DELETE FROM a", "END"],
      ],
    ])("%s (%s)", (_label, dialect, sql, expected) => {
      expect(splitSQLStatements(sql, dialect)).toEqual(expected);
    });
  });

  describe("MySQL/MariaDB dialect-aware -- comments", () => {
    it.each<[string, SqlConnectorType, string, number]>([
      // `--1;DROP...` is not a comment in MySQL, so the ; still splits.
      ["does not treat -- as a comment unless followed by whitespace/control/EOL", "mysql", "SELECT 1--1;DROP TABLE t", 2],
      ["does not treat -- as a comment unless followed by whitespace/control/EOL", "mariadb", "SELECT 1--1;DROP TABLE t", 2],
      ["treats '-- ' (whitespace) as a comment, swallowing the rest of the line", "mysql", "SELECT 1 -- c;DROP TABLE t", 1],
      // MySQL's lexer uses my_isspace() || my_iscntrl(); DEL is a control char.
      ["treats '--' followed by a control char (ASCII DEL 0x7F) as a comment", "mysql", "SELECT 1 --\x7Fc;DROP TABLE t", 1],
      ["keeps -- as an always-comment (dialect difference)", "postgres", "SELECT 1--1;DROP TABLE t", 1],
    ])("%s (%s)", (_label, dialect, sql, statementCount) => {
      expect(splitSQLStatements(sql, dialect)).toHaveLength(statementCount);
    });
  });
});

describe("dropCommentOnlyStatements", () => {
  it.each<[string, SqlConnectorType, string, string[]]>([
    ["a comment after the last semicolon", "postgres", "SELECT 1; -- done", ["SELECT 1"]],
    ["a block comment between statements", "sqlite", "SELECT 1; /* then */; SELECT 2", ["SELECT 1", "SELECT 2"]],
    ["a # comment", "mysql", "SELECT 1; # done", ["SELECT 1"]],
    ["a comment in front of a statement, kept with it", "postgres", "-- first\nSELECT 1", ["-- first\nSELECT 1"]],
    ["a MySQL executable comment, which is SQL", "mysql", "SELECT 1; /*!50000 SELECT 2 */", ["SELECT 1", "/*!50000 SELECT 2 */"]],
    ["input that is only a comment, left for the engine", "postgres", "-- nothing here", ["-- nothing here"]],
  ])("handles %s", (_label, dialect, sql, expected) => {
    expect(dropCommentOnlyStatements(splitSQLStatements(sql, dialect), dialect)).toEqual(expected);
  });
});

describe("readBatchEveryWay", () => {
  it("splits and strips a batch as each reading of the dialect sees it", () => {
    // By default a string from 'C: to don', then a comment as a statement of
    // its own. With NO_BACKSLASH_ESCAPES the string ends at the backslash.
    const sql = String.raw`SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`;

    const readings = readBatchEveryWay(sql, "mysql");
    const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

    expect(readings[0].statements).toEqual([String.raw`SELECT 'C:\' AS path; SELECT 2 AS n -- don't`, "-- note"]);
    expect(readings[0].stripped.map(squeeze)).toEqual(["SELECT t", ""]);
    expect(readings[1].statements).toEqual([String.raw`SELECT 'C:\' AS path`, "SELECT 2 AS n -- don't; -- note"]);
    expect(readings[1].stripped.map(squeeze)).toEqual(["SELECT AS path", "SELECT 2 AS n"]);
  });

  it("gives a dialect with one reading its one split", () => {
    expect(readBatchEveryWay("SELECT 1; -- done", "sqlite")).toEqual([
      { statements: ["SELECT 1", "-- done"], stripped: ["SELECT 1", " "] },
    ]);
  });
});

describe("blankCommentsAndStrings", () => {
  it("preserves the input length, unlike stripCommentsAndStrings", () => {
    const sql = "SELECT * FROM users -- a much longer comment than one space";
    const result = blankCommentsAndStrings(sql);
    expect(result).toHaveLength(sql.length);
    expect(result).toBe("SELECT * FROM users                                        ");
  });

  it("blanks single-line comments, multi-line comments, and string literals in place", () => {
    const sql = "SELECT 'it''s a test' /* note */ FROM users -- trailing";
    const result = blankCommentsAndStrings(sql);
    expect(result).toHaveLength(sql.length);
    expect(result).toBe("SELECT                           FROM users            ");
  });

  it("blanks SQL Server bracket-quoted identifiers when given the sqlserver dialect", () => {
    const sql = "SELECT [order] FROM [dbo].[users]";
    const result = blankCommentsAndStrings(sql, "sqlserver");
    expect(result).toHaveLength(sql.length);
    expect(result).toBe("SELECT         FROM      .       ");
  });
});

describe("backslash escapes in string literals", () => {
  const hidden = String.raw`SELECT '\' , '; DROP TABLE t; SELECT ''`;

  it("ends a MySQL/MariaDB string only at an unescaped quote", () => {
    for (const dialect of ["mysql", "mariadb"] as const) {
      expect(splitSQLStatements(hidden, dialect)).toEqual([
        String.raw`SELECT '\' , '`,
        "DROP TABLE t",
        "SELECT ''",
      ]);
      expect(stripCommentsAndStrings(hidden, dialect)).toContain("DROP TABLE t");
    }
    const doubleQuoted = String.raw`SELECT "\" , "; DROP TABLE t; SELECT ""`;
    expect(splitSQLStatements(doubleQuoted, "mysql")).toHaveLength(3);
  });

  it("ends a PostgreSQL E string only at an unescaped quote", () => {
    for (const prefix of ["E", "e"]) {
      const sql = String.raw`SELECT ${prefix}'\' , '; DROP TABLE t; SELECT ''`;
      expect(splitSQLStatements(sql, "postgres")).toHaveLength(3);
      expect(stripCommentsAndStrings(sql, "postgres")).toContain("DROP TABLE t");
    }
  });

  it("keeps PostgreSQL E string rules in a constant continued on the next line", () => {
    const continued = "SELECT E''\n'\\' , '; COMMIT; DROP TABLE t; SELECT ''";
    expect(splitSQLStatements(continued, "postgres")).toHaveLength(4);
    const withComment = "SELECT E'a'\n  -- note\n'\\' , '; DROP TABLE t; SELECT ''";
    expect(splitSQLStatements(withComment, "postgres")).toHaveLength(3);
    for (const gap of ["-- note\n", "\r", "\v\n", "\n\v"]) {
      expect(splitSQLStatements(`SELECT E''${gap}'\\' , '; COMMIT; DROP TABLE t; SELECT ''`, "postgres")).toHaveLength(4);
    }
    // No newline between the parts: not a continuation.
    expect(splitSQLStatements("SELECT E'a' 'b; c'", "postgres")).toHaveLength(1);
  });

  it("keeps a backslash ordinary in plain PostgreSQL, SQLite, SQL Server and ANSI strings", () => {
    for (const dialect of ["postgres", "sqlite", "sqlserver", undefined] as const) {
      expect(splitSQLStatements(hidden, dialect)).toEqual([hidden]);
    }
  });

  it("does not take an identifier ending in e as an E string prefix", () => {
    const sql = String.raw`SELECT type'\' , '; DROP TABLE t; SELECT ''`;
    expect(splitSQLStatements(sql, "postgres")).toEqual([sql]);
  });

  it("keeps blanked output the same length with escapes and a trailing backslash", () => {
    for (const sql of ["SELECT 'a\\", String.raw`SELECT 'it''s\'' ok' FROM t`]) {
      expect(blankCommentsAndStrings(sql, "mysql")).toHaveLength(sql.length);
    }
    expect(blankCommentsAndStrings(String.raw`SELECT 'a\'b' FROM t`, "mysql")).toBe(
      `SELECT${" ".repeat(8)}FROM t`
    );
  });

  it("returns every MySQL/MariaDB reading, since sql_mode is not visible in the SQL", () => {
    // Under NO_BACKSLASH_ESCAPES the string ends at the second quote and the DROP runs.
    const noBackslash = String.raw`SELECT '\'; DROP TABLE t; SELECT ''`;
    expect(splitSQLStatements(noBackslash, "mysql")).toHaveLength(1);
    expect(splitSQLStatementVariants(noBackslash, "mysql").map((v) => v.length)).toEqual([1, 3, 1]);
    // Under ANSI_QUOTES "..." is an identifier, so a backslash does not escape its quote.
    const ansiQuotes = String.raw`SELECT 1 AS "\" , '\' , '; DROP TABLE t; SELECT 1 AS "a"`;
    expect(splitSQLStatementVariants(ansiQuotes, "mariadb").map((v) => v.length)).toEqual([1, 1, 3]);
    expect(
      stripCommentsAndStringsVariants(ansiQuotes, "mariadb").some((s) => s.includes("DROP TABLE t"))
    ).toBe(true);
  });

  it("returns one reading for dialects without a mode-dependent string syntax", () => {
    expect(splitSQLStatementVariants("SELECT 1; SELECT 2", "postgres")).toEqual([
      ["SELECT 1", "SELECT 2"],
    ]);
    expect(stripCommentsAndStringsVariants("SELECT 'a'", "sqlite")).toEqual(["SELECT  "]);
  });
});

describe("ClickHouse syntax", () => {
  it.each([
    ["a -- comment", "SELECT 1 -- DROP TABLE t"],
    ["a // comment", "SELECT 1 // DROP TABLE t"],
    ["a # comment followed by a space", "SELECT 1 # DROP TABLE t"],
    ["a #! comment", "SELECT 1 #! DROP TABLE t"],
    ["a nested block comment", "SELECT 1 /* a /* DROP TABLE t */ b */"],
    ["a string with a backslash-escaped quote", String.raw`SELECT 'it\'s; DROP TABLE t'`],
    ["a quoted identifier with a backslash-escaped quote", String.raw`SELECT 1 AS "a\"; DROP TABLE t"`],
    ["a backtick identifier with a backslash-escaped backtick", "SELECT 1 AS `a\\`; DROP TABLE t`"],
    ["a heredoc", "SELECT $tag$it's; DROP TABLE t$tag$"],
  ])("hides the contents of %s", (_label, sql) => {
    expect(stripCommentsAndStrings(sql, "clickhouse")).not.toContain("DROP");
    expect(splitSQLStatements(sql, "clickhouse")).toHaveLength(1);
  });

  it("does not treat a # that is not followed by a space or ! as a comment", () => {
    expect(splitSQLStatements("SELECT 1 #x; SELECT 2", "clickhouse")).toEqual(["SELECT 1 #x", "SELECT 2"]);
  });

  it("leaves a {name:Type} placeholder and a map literal as plain text", () => {
    const sql = "SELECT {p1:String}, map('a', 1), {'k': 2}['k']";
    expect(stripCommentsAndStrings(sql, "clickhouse")).toContain("{p1:String}");
  });

  it("splits statements around comments and strings that hold semicolons", () => {
    expect(
      splitSQLStatements("SELECT 'a;b'; // one; two\nSELECT `c;d` FROM t; /* x; */ SELECT 3", "clickhouse")
    ).toEqual(["SELECT 'a;b'", "// one; two\nSELECT `c;d` FROM t", "/* x; */ SELECT 3"]);
  });
});

describe("MySQL/MariaDB # comments", () => {
  it.each(["mysql", "mariadb"] as const)("%s: a # comment runs to the end of the line", (dialect) => {
    expect(stripCommentsAndStrings("SELECT 1 # DROP TABLE t\n, 2", dialect)).toBe("SELECT 1  \n, 2");
    expect(splitSQLStatements("SELECT 1 # a; b\n; SELECT 2", dialect)).toEqual([
      "SELECT 1 # a; b",
      "SELECT 2",
    ]);
  });

  it.each(["mysql", "mariadb"] as const)("%s: a quote in a # comment does not open a string", (dialect) => {
    expect(splitSQLStatements("SELECT 1 # it's\n; SELECT 2", dialect)).toEqual([
      "SELECT 1 # it's",
      "SELECT 2",
    ]);
    for (const stripped of stripCommentsAndStringsVariants("SELECT 1 # it's\n; DROP TABLE t", dialect)) {
      expect(stripped).toContain("DROP");
    }
  });

  it.each(["mysql", "mariadb"] as const)("%s: # inside strings, backticks and block comments is literal", (dialect) => {
    expect(splitSQLStatements("SELECT '#; x'; SELECT `a#;b`; SELECT 3", dialect)).toHaveLength(3);
    expect(splitSQLStatements("SELECT /* # */ 1; SELECT 2", dialect)).toHaveLength(2);
  });

  it.each(["postgres", "sqlite", "sqlserver", "oracle"] as const)("%s: # is not a comment", (dialect) => {
    expect(splitSQLStatements("SELECT 1 # a; b", dialect)).toEqual(["SELECT 1 # a", "b"]);
    expect(stripCommentsAndStrings("SELECT 1 # x", dialect)).toBe("SELECT 1 # x");
  });
});

describe('splitSQLStatements for Oracle', () => {
  const split = (sql: string): string[] => splitSQLStatements(sql, 'oracle');

  it('splits plain SQL on top-level semicolons and drops the terminators', () => {
    expect(split("INSERT INTO t VALUES (1); SELECT * FROM t;")).toEqual([
      'INSERT INTO t VALUES (1)',
      'SELECT * FROM t',
    ]);
  });

  it('keeps an anonymous block whole, semicolons included', () => {
    const block = 'BEGIN\n  UPDATE t SET x = 1;\n  DELETE FROM u;\nEND;';
    expect(split(block)).toEqual([block]);
  });

  it('keeps a PL/SQL block whole inside a mixed batch', () => {
    const block = 'BEGIN\n  UPDATE t SET x = 1;\nEND;';
    expect(split(`INSERT INTO t VALUES (1);\n${block}\nSELECT * FROM t`)).toEqual([
      'INSERT INTO t VALUES (1)',
      block,
      'SELECT * FROM t',
    ]);
  });

  it('handles DECLARE sections, nested blocks, IF/LOOP/CASE and exception handlers', () => {
    const block = [
      'DECLARE',
      '  n NUMBER := 0;',
      'BEGIN',
      '  FOR r IN (SELECT CASE WHEN x > 1 THEN 1 ELSE 0 END AS c FROM t) LOOP',
      '    IF r.c = 1 THEN n := n + 1; END IF;',
      '    CASE n WHEN 1 THEN NULL; ELSE NULL; END CASE;',
      '  END LOOP;',
      '  BEGIN',
      '    NULL;',
      '  EXCEPTION WHEN OTHERS THEN NULL;',
      '  END;',
      'END;',
    ].join('\n');
    expect(split(`${block}\nSELECT 1 FROM dual`)).toEqual([block, 'SELECT 1 FROM dual']);
  });

  it('keeps two routine definitions apart', () => {
    const fn = 'CREATE OR REPLACE FUNCTION f RETURN NUMBER IS\nBEGIN\n  RETURN 1;\nEND;';
    const proc = 'CREATE OR REPLACE PROCEDURE p(x OUT NUMBER) IS\nBEGIN\n  x := 1;\nEND;';
    expect(split(`${fn}\n/\n${proc}\n/`)).toEqual([fn, proc]);
    expect(split(`${fn}\n${proc}`)).toEqual([fn, proc]);
  });

  it('treats a package spec as one unit even though it has no BEGIN', () => {
    const pkg = 'CREATE PACKAGE pk IS\n  PROCEDURE a;\n  FUNCTION b RETURN NUMBER;\nEND pk;';
    expect(split(`${pkg}\nSELECT 1 FROM dual`)).toEqual([pkg, 'SELECT 1 FROM dual']);
  });

  it('ignores keywords and semicolons inside strings and comments', () => {
    const sql = "SELECT q'[begin; end;]' AS s, 'end' AS e FROM dual; -- begin\nSELECT 2 FROM dual";
    // A comment between statements is boundary noise, not part of the next statement.
    expect(split(sql)).toEqual([
      "SELECT q'[begin; end;]' AS s, 'end' AS e FROM dual",
      'SELECT 2 FROM dual',
    ]);
  });

  describe('a query that declares PL/SQL in its WITH clause', () => {
    const fn = 'WITH FUNCTION f(n NUMBER) RETURN NUMBER IS BEGIN RETURN n + 1; END;';

    it('is one statement, up to the semicolon that ends the query', () => {
      expect(split(`${fn} SELECT f(1) FROM dual`)).toEqual([`${fn} SELECT f(1) FROM dual`]);
      expect(split(`${fn} SELECT f(1) FROM dual; SELECT 2 FROM dual;`)).toEqual([
        `${fn} SELECT f(1) FROM dual`,
        'SELECT 2 FROM dual',
      ]);
      expect(split(`SELECT 1 FROM dual;\n${fn}\nSELECT f(1) FROM dual\n/\nSELECT 2 FROM dual`)).toEqual([
        'SELECT 1 FROM dual',
        `${fn}\nSELECT f(1) FROM dual`,
        'SELECT 2 FROM dual',
      ]);
    });

    it('keeps several declarations, a procedure, a nested subprogram and a CTE after them', () => {
      const sql = [
        'WITH',
        '  PROCEDURE p(n IN OUT NUMBER) IS BEGIN n := n + 1; END;',
        '  FUNCTION f RETURN NUMBER IS',
        '    x NUMBER := 0;',
        '    FUNCTION g RETURN NUMBER IS BEGIN RETURN CASE WHEN x = 0 THEN 1 ELSE 2 END; END;',
        '  BEGIN',
        '    IF x = 0 THEN p(x); END IF;',
        '    RETURN g;',
        '  END;',
        '  c AS (SELECT f AS v FROM dual)',
        'SELECT v, CASE WHEN v = 1 THEN 1 END AS w FROM c',
      ].join('\n');
      expect(split(`${sql};\nSELECT 2 FROM dual`)).toEqual([sql, 'SELECT 2 FROM dual']);
    });

    it('reads a quoted subprogram name, and a comment before it', () => {
      const quoted = 'WITH FUNCTION "as" RETURN NUMBER IS BEGIN RETURN 1; END; SELECT "as" FROM dual';
      expect(split(quoted)).toEqual([quoted]);
      const commented = 'WITH FUNCTION /* as ( */ f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual';
      expect(split(commented)).toEqual([commented]);
    });

    it('leaves a CTE named function or procedure to end at its first semicolon', () => {
      expect(split('WITH function AS (SELECT 1 a FROM dual) SELECT a FROM function; SELECT 2 FROM dual')).toEqual([
        'WITH function AS (SELECT 1 a FROM dual) SELECT a FROM function',
        'SELECT 2 FROM dual',
      ]);
      expect(split('WITH procedure (a) AS (SELECT 1 FROM dual) SELECT a FROM procedure; SELECT 2 FROM dual')).toEqual([
        'WITH procedure (a) AS (SELECT 1 FROM dual) SELECT a FROM procedure',
        'SELECT 2 FROM dual',
      ]);
    });

    it('ends a name where Oracle does, not at the first character outside ASCII', () => {
      // A CTE whose name only starts with `function`
      expect(split('WITH function名 AS (SELECT 1 n FROM dual) SELECT n FROM function名; SELECT 2 FROM dual;')).toEqual([
        'WITH function名 AS (SELECT 1 n FROM dual) SELECT n FROM function名',
        'SELECT 2 FROM dual',
      ]);
      expect(split('WITH procedure$1 AS (SELECT 1 n FROM dual) SELECT n FROM procedure$1; SELECT 2 FROM dual')).toHaveLength(2);
      // A function whose name only starts with `as`
      const named = 'WITH FUNCTION as$fn RETURN NUMBER IS BEGIN RETURN 1; END; SELECT as$fn FROM dual';
      expect(split(`${named}; SELECT 2 FROM dual`)).toEqual([named, 'SELECT 2 FROM dual']);
      expect(declaresOraclePlsql(named)).toBe(true);
      expect(declaresOraclePlsql('WITH function名 AS (SELECT 1 n FROM dual) SELECT n FROM function名')).toBe(false);
    });

    it('does not end a function at the END of a CASE', () => {
      const statement =
        'WITH FUNCTION f RETURN NUMBER IS BEGIN CASE WHEN 1=1 THEN RETURN 1; ELSE RETURN 0; END CASE; END; SELECT f FROM dual';
      expect(split(`${statement}; SELECT 2 FROM dual`)).toEqual([statement, 'SELECT 2 FROM dual']);
      const initializer =
        'WITH FUNCTION f RETURN NUMBER IS x NUMBER := CASE WHEN 1=1 THEN 1 ELSE 0 END; y NUMBER := 2; BEGIN RETURN x + y; END; SELECT f FROM dual';
      expect(split(`${initializer}; SELECT 2 FROM dual`)).toEqual([initializer, 'SELECT 2 FROM dual']);
    });

    it('takes a CTE named function or procedure after the declarations for the query', () => {
      const withCte =
        'WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; function AS (SELECT f AS n FROM dual) SELECT n FROM function';
      expect(split(`${withCte}; SELECT 2 FROM dual;`)).toEqual([withCte, 'SELECT 2 FROM dual']);
      const withColumns =
        'WITH PROCEDURE p IS BEGIN NULL; END; FUNCTION f RETURN NUMBER IS BEGIN p; RETURN 1; END; procedure (a) AS (SELECT f FROM dual) SELECT a FROM procedure';
      expect(split(`${withColumns}; SELECT 2 FROM dual`)).toEqual([withColumns, 'SELECT 2 FROM dual']);
    });

    it('reads the name after END with it, a routine named function included', () => {
      const named = 'WITH FUNCTION function RETURN NUMBER IS\nBEGIN RETURN 1; END function;\nSELECT function FROM dual';
      expect(split(`${named};\nSELECT 2 FROM dual;`)).toEqual([named, 'SELECT 2 FROM dual']);
    });

    it('reads a default that holds AS as part of the heading', () => {
      const withDefault =
        'WITH FUNCTION f(d NUMBER DEFAULT CAST(1 AS NUMBER)) RETURN NUMBER IS BEGIN RETURN d; END; SELECT f FROM dual';
      expect(split(`${withDefault}; SELECT 2 FROM dual`)).toEqual([withDefault, 'SELECT 2 FROM dual']);
    });

    it('is told from its text alone', () => {
      expect(declaresOraclePlsql(`  -- note\n${fn} SELECT f(1) FROM dual`)).toBe(true);
      expect(declaresOraclePlsql('WITH function AS (SELECT 1 a FROM dual) SELECT a FROM function')).toBe(false);
      expect(declaresOraclePlsql("SELECT 'WITH FUNCTION f' FROM dual")).toBe(false);
    });
  });

  describe('where a PL/SQL block ends', () => {
    const after = 'SELECT 1 FROM dual';
    it.each([
      ['a CASE statement right after BEGIN', 'BEGIN CASE WHEN 1=1 THEN NULL; ELSE NULL; END CASE; END;'],
      ['a CASE expression in a declaration', 'DECLARE x NUMBER := CASE WHEN 1=1 THEN 1 ELSE 0 END; y NUMBER := 2; BEGIN NULL; END;'],
      ['a subprogram declared before its BEGIN', 'DECLARE PROCEDURE p IS BEGIN NULL; END; BEGIN p; END;'],
      ['a subprogram declared ahead of its body', 'DECLARE FUNCTION g RETURN NUMBER; FUNCTION g RETURN NUMBER IS BEGIN RETURN 1; END; BEGIN NULL; END;'],
      ['a subprogram inside a nested DECLARE', 'BEGIN DECLARE FUNCTION h RETURN NUMBER IS BEGIN RETURN 1; END; BEGIN NULL; END; END;'],
      ['a subprogram inside a routine', 'CREATE FUNCTION f RETURN NUMBER IS FUNCTION g RETURN NUMBER IS BEGIN RETURN 1; END; BEGIN RETURN g; END;'],
      ['a package body with a call specification', 'CREATE PACKAGE BODY pk IS PROCEDURE a IS BEGIN NULL; END; PROCEDURE c AS LANGUAGE C NAME "c" LIBRARY l; FUNCTION b RETURN NUMBER IS BEGIN RETURN 1; END b; END pk;'],
      ['a type body whose constructor returns SELF AS RESULT', 'CREATE TYPE BODY t AS CONSTRUCTOR FUNCTION t(a NUMBER) RETURN SELF AS RESULT IS BEGIN RETURN; END; MEMBER FUNCTION m RETURN NUMBER IS BEGIN RETURN 1; END; END;'],
      ['a trigger with AS and IS before its DECLARE', 'CREATE TRIGGER trg BEFORE INSERT ON t REFERENCING NEW AS n FOR EACH ROW WHEN (n.id IS NULL) DECLARE v NUMBER; BEGIN v := 1; END;'],
      ['a compound trigger with a procedure of its own', 'CREATE TRIGGER trg FOR INSERT ON t COMPOUND TRIGGER g NUMBER; PROCEDURE p IS BEGIN NULL; END; BEFORE STATEMENT IS BEGIN p; END BEFORE STATEMENT; AFTER EACH ROW IS BEGIN NULL; END AFTER EACH ROW; END trg;'],
      ['names that hold a keyword', 'BEGIN v_end$ := 1; end$x := case#1; begin名 := 2; IF a THEN NULL; END IF; FOR i IN 1..2 LOOP NULL; END LOOP; END;'],
      // FUNCTION and PROCEDURE where no declaration can start
      ['a package that names its callers', 'CREATE OR REPLACE PACKAGE p ACCESSIBLE BY (PROCEDURE caller) IS\n  PROCEDURE a;\nEND p;'],
      ['a routine that names its callers', 'CREATE FUNCTION f(x NUMBER) RETURN NUMBER ACCESSIBLE BY (FUNCTION g, PROCEDURE h) IS BEGIN RETURN x; END f;'],
      ['a CTE named function in a block', 'DECLARE n NUMBER; BEGIN WITH function AS (SELECT 1 n FROM dual) SELECT n INTO n FROM function; END;'],
      ['a column named function in a cursor', 'DECLARE CURSOR c IS SELECT 1 AS function FROM dual WHERE dummy IS NOT NULL; n NUMBER; BEGIN NULL; END;'],
      ['a column named procedure in a loop', 'BEGIN FOR r IN (SELECT 1 AS procedure FROM dual WHERE dummy IS NOT NULL) LOOP NULL; END LOOP; END;'],
      // IS and AS inside a heading's parentheses
      ['a declaration whose default holds AS', 'CREATE OR REPLACE PACKAGE pk AS\n  PROCEDURE p(x NUMBER DEFAULT CAST(NULL AS NUMBER));\n  FUNCTION f(s VARCHAR2 DEFAULT CASE WHEN 1 IS NULL THEN \'a\' END) RETURN NUMBER;\nEND pk;'],
      ['a definition whose default holds AS', 'CREATE FUNCTION f(x NUMBER DEFAULT CAST(1 AS NUMBER)) RETURN NUMBER IS BEGIN RETURN x; END;'],
      // A name after END
      ['a routine named function', 'CREATE PACKAGE BODY pk AS FUNCTION function RETURN NUMBER IS BEGIN RETURN 1; END function; PROCEDURE procedure IS BEGIN NULL; END procedure; END pk;'],
      ['a package body with statements of its own', 'CREATE PACKAGE BODY pk AS\n  g NUMBER;\n  FUNCTION later RETURN NUMBER;\n  /* a; it has an END and a BEGIN */\n  PROCEDURE a IS BEGIN g := later; END a;\n  FUNCTION later RETURN NUMBER IS BEGIN RETURN 2; END;\nBEGIN\n  g := 5;\nEND pk;'],
      ['a compound trigger whose section declares a procedure', 'CREATE TRIGGER trg FOR INSERT ON t COMPOUND TRIGGER\n  BEFORE EACH ROW IS v NUMBER; PROCEDURE q IS BEGIN v := 1; END; BEGIN q; END BEFORE EACH ROW;\nEND trg;'],
      ['a routine written in another language', "CREATE FUNCTION j RETURN NUMBER AS LANGUAGE JAVA NAME 'X.y() return int';"],
      ['conditional compilation', 'BEGIN $IF 1 = 1 $THEN NULL; $ELSE NULL; $END END;'],
    ])('with %s', (_what, block) => {
      expect(split(`${block} ${after}`)).toEqual([block, after]);
    });

    it('keeps two blocks in a row apart', () => {
      expect(split('BEGIN NULL; END; BEGIN NULL; END;')).toEqual(['BEGIN NULL; END;', 'BEGIN NULL; END;']);
    });
  });

  it('drops SQL*Plus slash terminator lines', () => {
    expect(split('SELECT 1 FROM dual;\n/\n')).toEqual(['SELECT 1 FROM dual']);
    expect(split('BEGIN NULL; END;\n/')).toEqual(['BEGIN NULL; END;']);
  });

  it('honours a slash line as the boundary of plain SQL with no semicolon', () => {
    expect(split('SELECT 1 FROM dual\n/\nSELECT 2 FROM dual')).toEqual([
      'SELECT 1 FROM dual',
      'SELECT 2 FROM dual',
    ]);
  });

  it('ignores empty statements from consecutive separators', () => {
    expect(split('SELECT 1 FROM dual;; SELECT 2 FROM dual;\n;\n')).toEqual([
      'SELECT 1 FROM dual',
      'SELECT 2 FROM dual',
    ]);
  });

  it('keeps a compound trigger whole through its section terminators', () => {
    const trigger = [
      'CREATE OR REPLACE TRIGGER audit_t',
      '  FOR INSERT OR UPDATE ON t',
      '  COMPOUND TRIGGER',
      '  n NUMBER := 0;',
      '  BEFORE STATEMENT IS',
      '  BEGIN',
      '    n := 0;',
      '  END BEFORE STATEMENT;',
      '  AFTER EACH ROW IS',
      '  BEGIN',
      '    n := n + 1;',
      '  END AFTER EACH ROW;',
      '  AFTER STATEMENT IS',
      '  BEGIN',
      '    NULL;',
      '  END AFTER STATEMENT;',
      'END audit_t;',
    ].join('\n');
    expect(split(`${trigger}\nSELECT 1 FROM dual`)).toEqual([trigger, 'SELECT 1 FROM dual']);
  });
});
