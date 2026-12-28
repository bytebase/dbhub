import { describe, expect, it } from "vitest";
import { readMySQLBatch } from "../mysql-batch.js";
import { classifySQL, classifyStatement } from "../sql-access-policy.js";

const dialects = ["mysql", "mariadb"] as const;

/** The statements with a `+` after one the scanner alone would cut further, and the tail. */
function read(sql: string, dialect: (typeof dialects)[number]) {
  const batch = readMySQLBatch(sql, dialect);
  return batch && [...batch.statements.map((s) => s.text + (s.single ? "" : "+")), batch.tail];
}

describe.each(dialects)("readMySQLBatch on %s", (dialect) => {
  it.each([
    ["SELECT 1", ["SELECT 1", ""]],
    ["  SELECT 1 ;  \n", ["SELECT 1", ";  \n"]],
    ["SELECT 1;   SELECT 2 -- two\n;", ["SELECT 1", "SELECT 2 -- two", ";"]],
    ["SELECT 'a;b', \"c;d\", `e;f` -- g;h\n; SELECT 2 /* ; */ # ;", ["SELECT 'a;b', \"c;d\", `e;f` -- g;h", "SELECT 2 /* ; */ # ;", ""]],
    ["SELECT 'é;😀'; SELECT '😀'", ["SELECT 'é;😀'", "SELECT '😀'", ""]],
  ])("finds the statements of %j", (sql, expected) => {
    expect(read(sql, dialect)).toEqual(expected);
  });

  it("gives each statement by where it is in the text", () => {
    const sql = " SELECT 'é;😀' ;\n SELECT 2 ; ";
    const { statements } = readMySQLBatch(sql, dialect)!;
    expect(statements.map((s) => sql.slice(s.start, s.end))).toEqual([" SELECT 'é;😀' ", "\n SELECT 2 "]);
  });

  it.each([
    ["CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", ["CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END+", ""]],
    [
      "DROP TRIGGER IF EXISTS g; CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END; SELECT 1",
      ["DROP TRIGGER IF EXISTS g", "CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END+", "SELECT 1", ""],
    ],
    [
      "CREATE FUNCTION f() RETURNS INT BEGIN IF 1 THEN RETURN 1; END IF; RETURN 2; END;",
      ["CREATE FUNCTION f() RETURNS INT BEGIN IF 1 THEN RETURN 1; END IF; RETURN 2; END+", ";"],
    ],
  ])("reads the body in %j as one statement", (sql, expected) => {
    expect(read(sql, dialect)).toEqual(expected);
  });

  it.each([
    ["SELECT 1; -- note", ["SELECT 1", ";"]],
    ["SELECT 1; /* a */; SELECT 2", ["SELECT 1", "SELECT 2", ""]],
    ["SELECT 1;; SELECT 2;", ["SELECT 1", "SELECT 2", ";"]],
    ["/* a */; # b\n; SELECT 1", ["SELECT 1", ""]],
    ["SELECT 1;;", ["SELECT 1", ";"]],
  ])("leaves the pieces of %j without SQL out", (sql, expected) => {
    expect(read(sql, dialect)).toEqual(expected);
  });

  // An executable comment holds SQL, and so does a comment or a string left
  // open: the server answers for those.
  it.each([
    ["SELECT 1; /* left open", ["SELECT 1", "/* left open", ""]],
    ["SELECT 1; SELECT 'left open", ["SELECT 1", "SELECT 'left open", ""]],
  ])("keeps the last piece of %j", (sql, expected) => {
    expect(read(sql, dialect)).toEqual(expected);
  });

  it.each([
    // Nothing to run.
    "",
    "  ",
    ";",
    "-- only a comment",
    // Where these split depends on sql_mode, or on whether the server runs
    // the executable comment.
    "SELECT 'a\\' -- '; x\n FROM dual",
    'SELECT "a\\" -- "; DROP TABLE victim\n',
    "SELECT 1 /*M! ; SELECT 2 */",
    "SELECT 1 /*!99999 /* x */ ; SELECT 2 */",
    // The mysql client's own command. The servers reject it.
    "SELECT 1;\nDELIMITER $$\nSELECT 2$$",
    "DELIMITER $$\nSELECT 1$$\nDELIMITER ;",
    "SELECT 1; DELIMITER $$",
  ])("does not settle the statements of %j", (sql) => {
    expect(read(sql, dialect)).toBeUndefined();
  });

  it("does not settle a batch past the splitter's size limit", () => {
    expect(read(`SELECT 1; SELECT '${"x".repeat(256 * 1024)}'`, dialect)).toBeUndefined();
  });

  // bytebase/omni#2431: a bare `begin` used as a name, with more of the
  // statement after it, is read as the start of a body. Both servers run two
  // statements (MySQL 8.0.42, MariaDB 11.1.6). The connector caps their rows
  // itself and a read-only tool refuses the call. Remove this when Omni reads
  // them as two.
  it.each([
    "SELECT 1 AS begin, 2 AS b; SELECT 2",
    "CREATE TEMPORARY TABLE t1 (begin int); SELECT 2",
    "SELECT begin.x FROM (SELECT 1 AS x) begin; SELECT 2",
  ])("known gap: reads the two statements of %j as one", (sql) => {
    expect(read(sql, dialect)).toEqual([`${sql}+`, ""]);
    expect(classifySQL(sql, dialect)).toBe("unknown");
  });

  it("classifies a body as the statement that creates it", () => {
    expect(classifySQL("CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", dialect)).not.toBe("read");
    expect(classifySQL("SELECT 1; CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END", dialect)).not.toBe("read");
  });

  it("classifies the statements that hold SQL", () => {
    expect(classifySQL("SELECT 1; -- note", dialect)).toBe("read");
    expect(classifySQL("/* a */; SELECT 1;; SELECT 2", dialect)).toBe("read");
    expect(classifySQL("SELECT 1; /* a */; DELETE FROM t", dialect)).toBe("dml");
    expect(classifyStatement("SELECT 1; SELECT 2", dialect)).toBe("unknown");
    expect(classifySQL("-- only a comment", dialect)).toBe("unknown");
    expect(classifySQL("SELECT 1; SELECT (", dialect)).toBe("unknown");
  });
});
