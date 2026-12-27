import { describe, expect, it } from "vitest";
import { appendSqlComment, buildSqlComment, prepareSqlBatch, removeSqlComment } from "../sql-comment.js";
import type { SqlConnectorType } from "../../connectors/interface.js";

describe("buildSqlComment", () => {
  it("serializes sorted key='value' pairs", () => {
    expect(buildSqlComment({ action: "execute_sql", client: "claude-code" })).toBe(
      "action='execute_sql',application='dbhub',client='claude-code'"
    );
  });

  it("puts a principal last, after the client or in its place", () => {
    expect(buildSqlComment({ action: "execute_sql", client: "claude-code", principal: "alice" })).toBe(
      "action='execute_sql',application='dbhub',client='claude-code',principal='alice'"
    );
    expect(buildSqlComment({ action: "execute_sql", principal: "alice" })).toBe(
      "action='execute_sql',application='dbhub',principal='alice'"
    );
  });

  it("omits principal when the caller is not one", () => {
    expect(buildSqlComment({ action: "execute_sql", client: "claude-code", principal: undefined })).toBe(
      "action='execute_sql',application='dbhub',client='claude-code'"
    );
  });

  it("omits client when unknown", () => {
    expect(buildSqlComment({ action: "execute_sql" })).toBe("action='execute_sql',application='dbhub'");
    expect(buildSqlComment({ action: "execute_sql", client: "" })).toBe("action='execute_sql',application='dbhub'");
  });

  it.each([
    ["*/ DROP TABLE t; /*", "%2A%2F%20DROP%20TABLE%20t%3B%20%2F%2A"],
    ["it's", "it%27s"],
    ["a?b$1:n@p1", "a%3Fb%241%3An%40p1"],
    ["!50000 x", "%2150000%20x"],
    ["tab\there\u0000", "tabhere"],
    ["héllo", "h%C3%A9llo"],
    ["(!)*'", "%28%21%29%2A%27"],
    ["x".repeat(63) + "🌍", "x".repeat(63) + "%EF%BF%BD"],
  ])("percent-encodes %j", (client, encoded) => {
    expect(buildSqlComment({ action: "a", client })).toBe(`action='a',application='dbhub',client='${encoded}'`);
  });

  it("caps each value at 64 characters before encoding", () => {
    const tag = buildSqlComment({ action: "a", client: "x".repeat(200) });
    expect(tag).toBe(`action='a',application='dbhub',client='${"x".repeat(64)}'`);
  });

  it("never produces a comment terminator or opener", () => {
    const tag = buildSqlComment({ action: "*/", client: "/*" });
    expect(tag).not.toContain("*/");
    expect(tag).not.toContain("/*");
  });
});

describe("appendSqlComment", () => {
  const tag = "action='a',application='dbhub'";

  it.each([
    ["SELECT 1", `SELECT 1\n/*${tag}*/`],
    ["SELECT 1;", `SELECT 1\n/*${tag}*/;`],
    ["SELECT 1 ;  \n", `SELECT 1\n/*${tag}*/;`],
    ["SELECT 1 -- note", `SELECT 1 -- note\n/*${tag}*/`],
  ])("tags %j on its own line before any terminator", (sql, expected) => {
    expect(appendSqlComment(sql, tag)).toBe(expected);
  });

  it("returns the statement unchanged without a tag", () => {
    expect(appendSqlComment("SELECT 1;", undefined)).toBe("SELECT 1;");
  });
});

function tagFor(sql: string, dialect: SqlConnectorType) {
  return prepareSqlBatch(sql, dialect, "tag").sqlComment;
}

describe("prepareSqlBatch: stored code", () => {
  it.each([
    "SELECT 1",
    "CREATE TABLE t (id int)",
    "CREATE TABLE t (id int, event text)",
    "CREATE TABLE t (view int)",
    "CREATE TABLE t(id int, event text)",
    "INSERT INTO t VALUES ('create procedure')",
    "DROP PROCEDURE p",
    "ALTER TABLE t ADD c int",
    "CREATE INDEX i ON t (event)",
    "SELECT create_time, event FROM t",
    "UPDATE t SET trigger = 1",
  ])("ignores %j", (sql) => {
    for (const dialect of ["postgres", "mysql", "sqlserver"] as const) {
      expect(tagFor(sql, dialect), dialect).toBe("tag");
    }
  });

  it.each([
    "CREATE DEFINER = `root`@`localhost` PROCEDURE p() SELECT 1",
    "CREATE DEFINER = CURRENT_USER() PROCEDURE p() SELECT 1",
    // mysqldump writes its definitions inside executable comments.
    "/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`%`*/ /*!50003 TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1 */",
    "/*!50106 CREATE*/ /*!50117 DEFINER=`root`@`%`*/ /*!50106 EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1 */",
    "CREATE /*!50017 DEFINER=`root`@`localhost`*/ PROCEDURE p() SELECT 1",
    "CREATE /*M!100103 OR REPLACE */ FUNCTION f() RETURNS INT RETURN 1",
    "CREATE DEFINER=CURRENT_USER ( ) FUNCTION f() RETURNS INT RETURN 1",
    "CREATE DEFINER = CURRENT_USER(\n) TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1",
    "CREATE OR REPLACE ALGORITHM = MERGE DEFINER = 'root'@'localhost' SQL SECURITY INVOKER VIEW v AS SELECT 1",
    "CREATE OR REPLACE DEFINER = `root`@`localhost` AGGREGATE FUNCTION IF NOT EXISTS f(x INT) RETURNS INT RETURN 1",
    "SET STATEMENT max_statement_time = 1 FOR CREATE PROCEDURE p() SELECT 1",
    // Hidden in a string by default, a definition with NO_BACKSLASH_ESCAPES.
    'CREATE DEFINER="a\\"@"b" PROCEDURE p() SELECT 1 -- "',
  ])("detects %j (mysql, mariadb)", (sql) => {
    expect(tagFor(sql, "mysql")).toBeUndefined();
    expect(tagFor(sql, "mariadb")).toBeUndefined();
  });

  it.each([
    "CREATE PROCEDURE p AS SELECT 1",
    "create or alter proc p as select 1",
    "ALTER TRIGGER t ON x AFTER INSERT AS SELECT 1",
    // The schema's views are created by the same statement.
    "CREATE SCHEMA s AUTHORIZATION dbo CREATE TABLE t (id int) CREATE VIEW v AS SELECT 1",
    "CREATE SCHEMA s CREATE TABLE t (id int, n int) GRANT SELECT ON t TO u CREATE VIEW v (a, b) AS SELECT id, n FROM t",
    "CREATE OR ALTER FUNCTION dbo.f (@a int) RETURNS int AS BEGIN RETURN @a END",
    "ALTER PROC [dbo].[p] @a int AS SELECT @a",
    "CREATE TRIGGER t ON DATABASE FOR CREATE_TABLE AS PRINT 1",
  ])("detects %j (sqlserver)", (sql) => {
    expect(tagFor(sql, "sqlserver")).toBeUndefined();
  });

  it.each([
    "CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql",
    "CREATE OR REPLACE MATERIALIZED VIEW v AS SELECT 1",
    "/* header */ CREATE VIEW v AS SELECT 1",
    "CREATE SCHEMA s CREATE TABLE t (id int) CREATE VIEW v AS SELECT 1",
    "CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f()",
    "CREATE OR REPLACE TEMP RECURSIVE VIEW v (n) AS SELECT 1",
    "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f()",
  ])("detects %j (postgres)", (sql) => {
    expect(tagFor(sql, "postgres")).toBeUndefined();
  });

  // False positives here only cost a tag.
  it.each([
    "CREATE TABLE t AS SELECT event FROM log",
    "ALTER TABLE t ADD event int",
    "GRANT CREATE VIEW ON db.* TO u",
    "SHOW CREATE PROCEDURE p",
  ])("conservatively leaves %j untagged", (sql) => {
    expect(tagFor(sql, "mysql")).toBeUndefined();
  });
});

describe("prepareSqlBatch: quotes and comments", () => {
  it.each([
    ["SELECT 1 /* open", "mysql"],
    ["SELECT 1 /*+ open", "mysql"],
    ["SELECT 1 /* closed */ /* open", "mariadb"],
    ["SELECT 'open", "mysql"],
    ["SELECT `open", "mysql"],
    ['SELECT "open', "mysql"],
    ["SELECT 'open", "postgres"],
    ["SELECT $$open", "postgres"],
    ["SELECT 1 /* outer /* inner */", "postgres"],
    ["SELECT [open", "sqlserver"],
    ["SELECT 1 /* outer /* inner */", "sqlserver"],
    ["SELECT 'a\\'", "postgres"],
    ["SELECT 'a\\''", "postgres"],
    ["SELECT 'a\\'", "mysql"],
  ] as const)("withholds the tag for %s (%s)", (sql, dialect) => {
    expect(tagFor(sql, dialect)).toBeUndefined();
  });

  it.each([
    ["SELECT 1", "mysql"],
    ["SELECT 1;", "mysql"],
    ["SELECT 1 -- note", "mysql"],
    ["SELECT 1 # note", "mysql"],
    ["SELECT 1 /* closed */", "mysql"],
    ["SELECT 'closed', `name`", "mysql"],
    ["SELECT 'it''s'", "postgres"],
    ["SELECT $$closed$$", "postgres"],
    ["SELECT 'a\\\\'", "postgres"],
    ["SELECT 1 /* outer /* inner */ */", "sqlserver"],
    ["SELECT 1 /* outer /* inner */ */", "postgres"],
  ] as const)("tags %s (%s)", (sql, dialect) => {
    expect(tagFor(sql, dialect)).toBe("tag");
  });

  // MySQL runs the text of /*! ... */ and MariaDB that of /*M! ... */ as well,
  // but each is an ordinary comment to a server that does not run it: /*M! on
  // MySQL, a version it has not reached on either.
  it.each([
    "SELECT 1 /*!",
    "SELECT 1 /*!50000",
    "SELECT 1 /*!999999 + 1",
    "SELECT 1 /*M!",
    "SELECT 1 /*M!100000",
    "SELECT 1 /*M!999999 + 1",
    "SELECT 1 /*M! ; DROP TABLE victim",
    "SELECT 1 /* closed */ /*M! open",
    "SELECT 1 /*M! 'closed' ",
    // A comment inside one that is not run: MySQL echoes the tag back,
    // rewritten, in the error for it.
    "SELECT 1 /*!999999 /* inner */",
    "SELECT 1 /*!50000 /* inner */",
  ])("withholds the tag for open executable comments in %s", (sql) => {
    expect(tagFor(sql, "mysql")).toBeUndefined();
    expect(tagFor(sql, "mariadb")).toBeUndefined();
  });

  it.each([
    "SELECT 1 /*!50000 + 1 */",
    "SELECT 1 /*M!100000 + 1 */",
    "/*!40101 SET NAMES utf8mb4 */",
    "SELECT 1 -- /*M!",
    "SELECT 1 # /*!",
    "SELECT '/*M!'",
  ])("tags %s on MySQL and MariaDB", (sql) => {
    expect(tagFor(sql, "mysql")).toBe("tag");
    expect(tagFor(sql, "mariadb")).toBe("tag");
  });

  it("withholds the tag when only one reading closes a quote", () => {
    // Closed where /*! is run (the string ends, then the comment); where it is
    // a comment, it ends at the first terminator and leaves the quote open.
    expect(tagFor("SELECT 1 /*!50000 + '*/' */ + '", "mysql")).toBeUndefined();
  });
});

describe("prepareSqlBatch: statement boundaries", () => {
  it.each([
    ["SELECT 1; SELECT 2", "mysql"],
    ["SELECT 'a;b', \"c;d\", `e;f` -- g;h\n; SELECT 2 /* ; */ # ;", "mysql"],
    ["/*!40101 SET NAMES utf8mb4 */; SELECT 1", "mariadb"],
    ["SELECT 1 /* a */ ; SELECT [x;y], 'z;'", "sqlserver"],
    ["SELECT 'a\\' -- '; x", "sqlite"],
  ] as const)("splits %j consistently (%s)", (sql, dialect) => {
    expect(prepareSqlBatch(sql, dialect).consistentSplit).toBe(true);
  });

  it.each([
    // NO_BACKSLASH_ESCAPES ends the string at the backslash.
    ["SELECT 'a\\' -- '; x\n FROM dual", "mysql"],
    ['SELECT "a\\" -- "; DROP TABLE victim\n', "mariadb"],
    // An executable comment that is not run hides the semicolon.
    ["SELECT 1 /*M! ; SELECT 2 */", "mysql"],
    ["SELECT 1 /*!99999 /* x */ ; SELECT 2 */", "mysql"],
    // Nested on SQL Server, ended at the first terminator by the splitter.
    ["SELECT 1 /* a /* b */ ; SELECT 2 */", "sqlserver"],
    // standard_conforming_strings off.
    ["SELECT 'a\\' -- '; x", "postgres"],
  ] as const)("rejects ambiguous splits of %j (%s)", (sql, dialect) => {
    expect(prepareSqlBatch(sql, dialect, "tag")).toMatchObject({ consistentSplit: false, sqlComment: undefined });
  });

  it.each([
    ["mysql", "SELECT 1; UPDATE t SET a = 'x;y' WHERE id = 1;"],
    ["postgres", "SELECT $$a;b$$; SELECT 2"],
    ["sqlserver", "SELECT 1"],
  ] as const)("tags a complete %s batch", (dialect, sql) => {
    expect(tagFor(sql, dialect)).toBe("tag");
  });

  it.each([
    "",
    "SELECT 1; CREATE PROCEDURE p() SELECT 1",
    "SELECT 1; SELECT 'open",
  ])("leaves the whole batch untagged for %j", (sql) => {
    expect(tagFor(sql, "mysql")).toBeUndefined();
  });
});

describe("removeSqlComment", () => {
  const comment = "action='execute_sql',application='dbhub',client='vitest'";
  const tag = `\n/*${comment}*/`;

  it("removes the tag from a statement echoed whole", () => {
    expect(removeSqlComment(`syntax error near '/${tag}' at line 1`, comment)).toBe("syntax error near '/' at line 1");
  });

  it("removes every tag of an echoed batch", () => {
    expect(removeSqlComment(`error\nsql: SET x = 1${tag}; SELECT 1 /${tag} - parameters:[]`, comment)).toBe(
      "error\nsql: SET x = 1; SELECT 1 / - parameters:[]"
    );
  });

  it("removes a tag cut to any length by MySQL's near '...'", () => {
    // Including where the cut falls just before one of the tag's own quotes.
    for (let length = 3; length < tag.length; length++) {
      expect(removeSqlComment(`syntax to use near '= = 1${tag.slice(0, length)}' at line 1`, comment), `${length}`).toBe(
        "syntax to use near '= = 1' at line 1"
      );
    }
  });

  it("removes a tag cut short by the MariaDB driver's sql echo, and by the end of the message", () => {
    expect(removeSqlComment(`error\nsql: SELECT 1 /${tag.slice(0, 20)}... - parameters:[]`, comment)).toBe(
      "error\nsql: SELECT 1 /... - parameters:[]"
    );
    expect(removeSqlComment(`error near SELECT 1 /${tag.slice(0, 20)}`, comment)).toBe("error near SELECT 1 /");
  });

  it("removes a cut tag and a whole one from the same message", () => {
    expect(
      removeSqlComment(`near 'x${tag.slice(0, 25)}' at line 2\nsql: SELECT 1${tag}; x${tag} - parameters:[]`, comment)
    ).toBe("near 'x' at line 2\nsql: SELECT 1; x - parameters:[]");
  });

  it.each([
    // The user's own comments, however close to the tag
    "near 'SELECT 1\n/*action='other_tool',application='dbhub'*/' at line 1",
    "near 'SELECT 1\n/*action='execute_sql',application='mine'*/ FROM t' at line 1",
    "near 'SELECT 1\n/* note */ FROM' at line 1",
    `near 'SELECT 1 /*${comment}*/ FROM' at line 1`,
    // A prefix of the tag that the echo did not end at
    "near 'SELECT 1\n/*action='execute_sql' FROM t' at line 1",
    "near 'SELECT 1\n/*' FROM t",
    "no tag here",
    "",
  ])("leaves %j alone", (message) => {
    expect(removeSqlComment(message, comment)).toBe(message);
  });

  it("returns the text unchanged without a tag", () => {
    expect(removeSqlComment(`near '/${tag}'`, undefined)).toBe(`near '/${tag}'`);
    expect(removeSqlComment(`near '/${tag}'`, "")).toBe(`near '/${tag}'`);
  });
});
