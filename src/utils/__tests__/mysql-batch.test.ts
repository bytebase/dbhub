import { describe, expect, it } from "vitest";
import { readMySQLBatch } from "../mysql-batch.js";
import { classifySQL } from "../sql-access-policy.js";

describe.each(["mysql", "mariadb"] as const)("readMySQLBatch on %s", (dialect) => {
  it.each<[string, string[], string]>([
    ["SELECT 1", ["SELECT 1"], ""],
    ["SELECT 1 --\x7fc; SELECT 2", ["SELECT 1 --\x7fc; SELECT 2"], ""],
    ["  SELECT 1 ;  \n", ["SELECT 1"], ";  \n"],
    ["SELECT 1;   SELECT 2 -- two\n;", ["SELECT 1", "SELECT 2 -- two"], ";"],
    ["SELECT 'a;b', \"c;d\", `e;f` -- g;h\n; SELECT 2 /* ; */ # ;", ["SELECT 'a;b', \"c;d\", `e;f` -- g;h", "SELECT 2 /* ; */ # ;"], ""],
    ["SELECT 'é;😀'; SELECT '😀'", ["SELECT 'é;😀'", "SELECT '😀'"], ""],
    ["CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", ["CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END"], ""],
    [
      "DROP TRIGGER IF EXISTS g; CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END; SELECT 1",
      ["DROP TRIGGER IF EXISTS g", "CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END", "SELECT 1"], "",
    ],
    [
      "CREATE FUNCTION f() RETURNS INT BEGIN IF 1 THEN RETURN 1; END IF; RETURN 2; END;",
      ["CREATE FUNCTION f() RETURNS INT BEGIN IF 1 THEN RETURN 1; END IF; RETURN 2; END"], ";",
    ],
    ["SELECT 1; -- note", ["SELECT 1"], ";"],
    ["SELECT 1; /* a */; SELECT 2", ["SELECT 1", "SELECT 2"], ""],
    ["SELECT 1;; SELECT 2;", ["SELECT 1", "SELECT 2"], ";"],
    ["/* a */; # b\n; SELECT 1", ["SELECT 1"], ""],
    ["SELECT 1;;", ["SELECT 1"], ";"],
    // The server answers for unterminated comments and strings.
    ["SELECT 1; /* left open", ["SELECT 1", "/* left open"], ""],
    ["SELECT 1; SELECT 'left open", ["SELECT 1", "SELECT 'left open"], ""],
  ])("reads the statements and trailing delimiter of %j", (sql, expected, tail) => {
    const batch = readMySQLBatch(sql, dialect)!;
    expect(batch.statements.map(({ text }) => text)).toEqual(expected);
    expect(batch.tail).toBe(tail);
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
    "SELECT 1 --\x00c; SELECT 2",
    // The mysql client's own command. The servers reject it.
    "SELECT 1;\nDELIMITER $$\nSELECT 2$$",
    "DELIMITER $$\nSELECT 1$$\nDELIMITER ;",
    "SELECT 1; DELIMITER $$",
  ])("does not settle the statements of %j", (sql) => {
    expect(readMySQLBatch(sql, dialect)).toBeUndefined();
  });

  it("distinguishes quoted control bytes from comments and later statements", () => {
    expect(classifySQL("SELECT '--\x7f' AS label", dialect)).toBe("read");
    expect(classifySQL("SELECT 1 --\x01 ; DELETE FROM t", dialect)).toBe("read");
    expect(classifySQL("SELECT 1 --\x7f ;\n; DELETE FROM t", dialect)).not.toBe("read");
  });

  it("does not settle a batch past the splitter's size limit", () => {
    expect(readMySQLBatch(`SELECT 1; SELECT '${"x".repeat(256 * 1024)}'`, dialect)).toBeUndefined();
  });

  // Names and scalar IF expressions must not start a compound body (#2431, #2438).
  const missedBoundary = [
    "SELECT 1 AS begin, 2 AS b; SELECT 2",
    "SELECT begin.x FROM (SELECT 1 AS x) begin; SELECT 2",
    "SELECT CASE WHEN 1 THEN IF(1,2,3) ELSE 4 END; SELECT 2",
    "SELECT CASE WHEN 1 THEN 2 ELSE IF(1,2,3) END AS x; SELECT 2; -- done",
  ];
  it.each(missedBoundary)("checks every statement of %j", (sql) => {
    expect(classifySQL(sql, dialect)).toBe("read");
    expect(classifySQL(sql.replace("SELECT 2", "DELETE FROM t"), dialect)).toBe("dml");
    expect(classifySQL(sql.replace("SELECT 2", "SELECT 2; DROP TABLE t"), dialect)).toBe("ddl");
    expect(classifySQL(sql.replace("SELECT 2", "SELECT ("), dialect)).toBe("unknown");
    expect(classifySQL(sql.replace("SELECT 2", "SELECT SLEEP(1) INTO @a"), dialect)).toBe("unknown");
  });

  it.each([
    "CREATE TEMPORARY TABLE t1 (begin int); SELECT 2",
    "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END",
    "SELECT 1; CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END",
    // A column named end must not split a body (bytebase/omni#2437).
    "CREATE PROCEDURE p() BEGIN SELECT 1 AS end; SELECT 2; END",
    "SELECT 1; CREATE PROCEDURE p() BEGIN SELECT t.end FROM t; DELETE FROM t; END",
  ])("does not classify %j as a read", (sql) => {
    expect(classifySQL(sql, dialect)).not.toBe("read");
  });

  it("does not split across a change of quoting mode", () => {
    const sql = "SET sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 'a\\'; SELECT 2";
    expect(readMySQLBatch(sql, dialect)).toBeUndefined();
    expect(classifySQL(sql, dialect)).toBe("unknown");
  });

  it.each([
    'SELECT GROUP_CONCAT(name SEPARATOR ",") FROM t',
    'SHOW TABLES LIKE "x%"',
    'SHOW VARIABLES LIKE "max%"',
    'SELECT * FROM t WHERE d > DATE "2020-01-01"',
    'SELECT * FROM JSON_TABLE("[1]", "$[*]" COLUMNS(id INT PATH "$")) AS jt',
  ])("allows double-quoted string literals in %s", (sql) => {
    expect(classifySQL(sql, dialect)).toBe("read");
  });

  it("recognizes reads and preserves outer INTO", () => {
    expect(classifySQL("SELECT SCHEMA()", dialect)).toBe("read");
    expect(classifySQL("(SELECT 1) INTO @v", dialect)).toBe("unknown");
    expect(classifySQL("SELECT 1 /* note */ /*M! INTO @a */", dialect)).toBe("unknown");
    if (dialect === "mariadb") {
      expect(classifySQL("WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<3) CYCLE n RESTRICT SELECT * FROM c", dialect)).toBe("read");
    }
  });

  // The adapter tests the exact byte limit. Check the runtime survives it.
  it("stays usable after an oversized split reply", () => {
    expect(readMySQLBatch("xxxx" + ";".repeat(39034), dialect)).toBeUndefined();
    expect(classifySQL("SELECT 1", dialect)).toBe("read");
  });

  it("classifies the statements that hold SQL", () => {
    expect(classifySQL("SELECT 1; -- note", dialect)).toBe("read");
    expect(classifySQL("/* a */; SELECT 1;; SELECT 2", dialect)).toBe("read");
    expect(classifySQL("SELECT 1; /* a */; DELETE FROM t", dialect)).toBe("dml");
    expect(classifySQL("SELECT 1; SELECT 2", dialect)).toBe("read");
    expect(classifySQL("-- only a comment", dialect)).toBe("unknown");
    expect(classifySQL("SELECT 1; SELECT (", dialect)).toBe("unknown");
  });
});
