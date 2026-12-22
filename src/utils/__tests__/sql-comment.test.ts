import { describe, expect, it } from "vitest";
import {
  appendSqlComment,
  buildSqlComment,
  definesStoredCode,
  endsUnterminated,
  removeSqlComment,
} from "../sql-comment.js";

describe("buildSqlComment", () => {
  it("serializes sorted key='value' pairs", () => {
    expect(buildSqlComment({ action: "execute_sql", client: "claude-code" })).toBe(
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

  it("appends on its own line", () => {
    expect(appendSqlComment("SELECT 1", tag)).toBe(`SELECT 1\n/*${tag}*/`);
  });

  it("keeps a trailing semicolon after the tag", () => {
    expect(appendSqlComment("SELECT 1;", tag)).toBe(`SELECT 1\n/*${tag}*/;`);
    expect(appendSqlComment("SELECT 1 ;  \n", tag)).toBe(`SELECT 1\n/*${tag}*/;`);
  });

  it("is not swallowed by a trailing line comment", () => {
    expect(appendSqlComment("SELECT 1 -- note", tag)).toBe(`SELECT 1 -- note\n/*${tag}*/`);
  });

  it("returns the statement unchanged without a tag", () => {
    expect(appendSqlComment("SELECT 1;", undefined)).toBe("SELECT 1;");
  });
});

describe("definesStoredCode", () => {
  it.each([
    "CREATE PROCEDURE p AS SELECT 1",
    "create or alter proc p as select 1",
    "CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql",
    "ALTER TRIGGER t ON x AFTER INSERT AS SELECT 1",
    "CREATE DEFINER = `root`@`localhost` PROCEDURE p() SELECT 1",
    "CREATE DEFINER = CURRENT_USER() PROCEDURE p() SELECT 1",
    "CREATE OR REPLACE MATERIALIZED VIEW v AS SELECT 1",
    "/* header */ CREATE VIEW v AS SELECT 1",
  ])("detects %j", (sql) => {
    expect(definesStoredCode(sql)).toBe(true);
  });

  it.each([
    "SELECT 1",
    "CREATE TABLE t (id int)",
    "CREATE TABLE t (id int, event text)",
    "CREATE TABLE t (view int)",
    "CREATE TABLE t(id int, event text)",
    "INSERT INTO t VALUES ('create procedure')",
    "DROP PROCEDURE p",
    "ALTER TABLE t ADD c int",
  ])("ignores %j", (sql) => {
    expect(definesStoredCode(sql)).toBe(false);
  });
});

describe("endsUnterminated", () => {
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
  ] as const)("is true for %s (%s)", (sql, dialect) => {
    expect(endsUnterminated(sql, dialect)).toBe(true);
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
    ["SELECT 1 /* outer /* inner */ */", "postgres"],
    ["", "mysql"],
  ] as const)("is false for %s (%s)", (sql, dialect) => {
    expect(endsUnterminated(sql, dialect)).toBe(false);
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
  ])("is true for %s, an executable comment left open (mysql, mariadb)", (sql) => {
    expect(endsUnterminated(sql, "mysql")).toBe(true);
    expect(endsUnterminated(sql, "mariadb")).toBe(true);
  });

  it.each([
    "SELECT 1 /*!50000 + 1 */",
    "SELECT 1 /*M!100000 + 1 */",
    "/*!40101 SET NAMES utf8mb4 */",
    "SELECT 1 -- /*M!",
    "SELECT 1 # /*!",
    "SELECT '/*M!'",
  ])("is false for %s, an executable comment that is closed or is not one (mysql, mariadb)", (sql) => {
    expect(endsUnterminated(sql, "mysql")).toBe(false);
    expect(endsUnterminated(sql, "mariadb")).toBe(false);
  });

  it("is true when an executable comment closes only what it holds as text", () => {
    // Closed where /*! is run (the string ends, then the comment); where it is
    // a comment, it ends at the first terminator and leaves the quote open.
    expect(endsUnterminated("SELECT 1 /*!50000 + '*/' */ + '", "mysql")).toBe(true);
  });

  it("is true for a SQL Server comment left open by nesting", () => {
    expect(endsUnterminated("SELECT 1 /* outer /* inner */", "sqlserver")).toBe(true);
    expect(endsUnterminated("SELECT 1 /* outer /* inner */ */", "sqlserver")).toBe(false);
  });

  it("is true for a PostgreSQL string left open with standard_conforming_strings off", () => {
    expect(endsUnterminated("SELECT 'a\\'", "postgres")).toBe(true);
    expect(endsUnterminated("SELECT 'a\\''", "postgres")).toBe(true);
    expect(endsUnterminated("SELECT 'a\\\\'", "postgres")).toBe(false);
  });

  it("is true when any reading of a MySQL string leaves it open", () => {
    // Closed with backslash escapes off, still open with them on (the default).
    expect(endsUnterminated("SELECT 'a\\'", "mysql")).toBe(true);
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
