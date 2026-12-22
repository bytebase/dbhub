import { describe, expect, it } from "vitest";
import { appendSqlComment, buildSqlComment, definesStoredCode, endsUnterminated } from "../sql-comment.js";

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

  it("is true when any reading of a MySQL string leaves it open", () => {
    // Closed with backslash escapes off, still open with them on (the default).
    expect(endsUnterminated("SELECT 'a\\'", "mysql")).toBe(true);
  });
});
