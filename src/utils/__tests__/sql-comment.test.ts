import { describe, expect, it } from "vitest";
import {
  appendSqlComment,
  buildSqlComment,
  checkSqlStatements,
  prepareSqlBatch,
  removeSqlComment,
} from "../sql-comment.js";

const base = "action='execute_sql',application='dbhub'";
const comment = `${base},client='vitest'`;
const tag = `\n/*${comment}*/`;

describe("buildSqlComment", () => {
  it.each([
    [{}, base],
    [{ client: "", principal: "" }, base],
    [{ client: "vitest" }, comment],
    [{ principal: "alice" }, `${base},principal='alice'`],
    [{ client: "vitest", principal: "alice" }, `${comment},principal='alice'`],
  ])("writes nonempty fields in key order for %j", (fields, expected) => {
    expect(buildSqlComment({ action: "execute_sql", ...fields })).toBe(expected);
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
    ["x".repeat(200), "x".repeat(64)],
  ])("cleans, bounds and encodes %j", (client, encoded) => {
    expect(buildSqlComment({ action: "execute_sql", client })).toBe(`${base},client='${encoded}'`);
  });

  it("encodes comment delimiters in every field", () => {
    expect(buildSqlComment({ action: "*/", client: "/*", principal: "*/" })).toBe(
      "action='%2A%2F',application='dbhub',client='%2F%2A',principal='%2A%2F'"
    );
  });
});

describe("appendSqlComment", () => {
  it.each([
    ["SELECT 1", `SELECT 1${tag}`],
    ["SELECT 1;", `SELECT 1${tag};`],
    ["SELECT 1 ;  \n", `SELECT 1${tag};`],
    ["SELECT 1 -- note", `SELECT 1 -- note${tag}`],
  ])("tags %j on its own line before any terminator", (sql, expected) => {
    expect(appendSqlComment(sql, comment)).toBe(expected);
    expect(appendSqlComment(sql, undefined)).toBe(sql);
  });
});

describe("checkSqlStatements", () => {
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
  ])("allows ordinary SQL even with stored code keywords in %j", (sql) => {
    for (const dialect of ["postgres", "mysql", "mariadb", "sqlserver"] as const) {
      expect(checkSqlStatements([sql], dialect), dialect).toEqual({
        canTag: true,
        definesRoutine: false,
      });
    }
  });
});

describe.each(["mysql", "mariadb"] as const)("%s query tagging", (dialect) => {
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
    "CREATE OR REPLACE DEFINER = `root`@`localhost` AGGREGATE FUNCTION IF NOT EXISTS f(x INT) RETURNS INT RETURN 1",
    "SET STATEMENT max_statement_time = 1 FOR CREATE PROCEDURE p() SELECT 1",
    // Hidden in a string by default, a definition with NO_BACKSLASH_ESCAPES.
    'CREATE DEFINER="a\\"@"b" PROCEDURE p() SELECT 1 -- "',
  ])("blocks both tagging and limiting for %j", (sql) => {
    expect(checkSqlStatements([sql], dialect)).toEqual({ canTag: false, definesRoutine: true });
  });

  it("withholds tags for views but permits limits on nearby statements", () => {
    const statements = [
      "CREATE OR REPLACE ALGORITHM = MERGE DEFINER = 'root'@'localhost' SQL SECURITY INVOKER VIEW v AS SELECT 1",
      "SELECT * FROM v",
    ];
    expect(checkSqlStatements(statements, dialect)).toEqual({
      canTag: false,
      definesRoutine: false,
    });
    // A view already prevents tagging. Keep looking for routines that also prevent LIMIT.
    statements.push("CREATE PROCEDURE p() SELECT 1");
    expect(checkSqlStatements(statements, dialect).definesRoutine).toBe(true);
  });

  it.each([
    "SELECT 1 -- note",
    "SELECT 1 # note",
    "SELECT 1 /* closed */",
    "SELECT 'closed', `name`",
    "SELECT 1 /*!50000 + 1 */",
    "SELECT 1 /*M!100000 + 1 */",
    "/*!40101 SET NAMES utf8mb4 */",
    "SELECT 1 -- /*M!",
    "SELECT 1 # /*!",
    "SELECT '/*M!'",
  ])("allows a tag after %j", (sql) => {
    expect(checkSqlStatements([sql], dialect).canTag).toBe(true);
  });

  it.each([
    // Ambiguous names can conservatively cost a tag.
    "CREATE TABLE t AS SELECT event FROM log",
    "ALTER TABLE t ADD event int",
    "GRANT CREATE VIEW ON db.* TO u",
    "SHOW CREATE PROCEDURE p",
    "SELECT 1 /* open",
    "SELECT 1 /*+ open",
    "SELECT 'open",
    "SELECT `open",
    'SELECT "open',
    "SELECT 1 /* closed */ /* open",
    "SELECT 'a\\'",
    // Check executable comments both as code and as ordinary comments.
    "SELECT 1 /*!50000 + '*/' */ + '",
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
  ])("withholds the batch tag if a server could store or consume it in %j", (sql) => {
    expect(checkSqlStatements(["SELECT 1", sql], dialect).canTag).toBe(false);
  });
});

describe("prepareSqlBatch", () => {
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
    "CREATE DEFAULT phone_default AS 'unknown'",
    "CREATE RULE positive AS @value > 0",
  ])("keeps tags out of SQL Server definitions in %j", (sql) => {
    expect(prepareSqlBatch(sql, "sqlserver", comment).sqlComment).toBeUndefined();
  });

  it.each([
    "CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql",
    "CREATE OR REPLACE MATERIALIZED VIEW v AS SELECT 1",
    "/* header */ CREATE VIEW v AS SELECT 1",
    "CREATE SCHEMA s CREATE TABLE t (id int) CREATE VIEW v AS SELECT 1",
    "CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f()",
    "CREATE OR REPLACE TEMP RECURSIVE VIEW v (n) AS SELECT 1",
    "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f()",
  ])("keeps tags out of PostgreSQL definitions in %j", (sql) => {
    expect(prepareSqlBatch(sql, "postgres", comment).sqlComment).toBeUndefined();
  });

  it.each([
    ["SELECT 'it''s'", "postgres"],
    ["SELECT $$closed$$", "postgres"],
    ["SELECT 'a\\\\'", "postgres"],
    ["SELECT 1 /* outer /* inner */ */", "sqlserver"],
    ["SELECT 1 /* outer /* inner */ */", "postgres"],
    ["SELECT 1", "sqlserver"],
    ["SELECT 1;", "postgres"],
    ["SELECT $$a;b$$; SELECT 2", "postgres"],
    ["SELECT 1 /* a */ ; SELECT [x;y], 'z;'", "sqlserver"],
  ] as const)("tags a complete batch %j on %s", (sql, dialect) => {
    expect(prepareSqlBatch(sql, dialect, comment).sqlComment).toBe(comment);
  });

  it.each([
    ["", "postgres"],
    ["SELECT 1; CREATE PROCEDURE p AS SELECT 1", "sqlserver"],
    ["SELECT 'open", "postgres"],
    ["SELECT $$open", "postgres"],
    ["SELECT 1 /* outer /* inner */", "postgres"],
    ["SELECT [open", "sqlserver"],
    ["SELECT 1 /* outer /* inner */", "sqlserver"],
    ["SELECT 'a\\'", "postgres"],
    ["SELECT 'a\\''", "postgres"],
    // Nested on SQL Server, ended at the first terminator by the splitter.
    ["SELECT 1 /* a /* b */ ; SELECT 2 */", "sqlserver"],
    // standard_conforming_strings off.
    ["SELECT 'a\\' -- '; x", "postgres"],
  ] as const)("withholds the entire batch tag for %j on %s", (sql, dialect) => {
    expect(prepareSqlBatch(sql, dialect, comment).sqlComment).toBeUndefined();
  });

  it("keeps the original statements for result attribution even when tagging is disabled", () => {
    const sql = "SELECT 1; SELECT 'open";
    const expected = { statements: ["SELECT 1", "SELECT 'open"], sqlComment: undefined };
    expect(prepareSqlBatch(sql, "postgres", comment)).toEqual(expected);
    expect(prepareSqlBatch(sql, "postgres")).toEqual(expected);
  });
});

describe("removeSqlComment", () => {
  it.each(["", "' at line 1", "... - parameters:[]"])(
    "removes any tag prefix before %j",
    (ending) => {
      // The cut can fall just before a quote in the tag itself.
      for (let length = 3; length <= tag.length; length++) {
        const message = `near 'x${tag.slice(0, length)}${ending}`;
        expect(removeSqlComment(message, comment), `cut at ${length}`).toBe(`near 'x${ending}`);
      }
    }
  );

  it("removes both truncated and complete tags from an echoed batch", () => {
    const message = `near 'x${tag.slice(0, 25)}' at line 2\nsql: SELECT 1${tag}; x${tag} - parameters:[]`;
    expect(removeSqlComment(message, comment)).toBe(
      "near 'x' at line 2\nsql: SELECT 1; x - parameters:[]"
    );
    expect(removeSqlComment(message, undefined)).toBe(message);
    expect(removeSqlComment(message, "")).toBe(message);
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
});
