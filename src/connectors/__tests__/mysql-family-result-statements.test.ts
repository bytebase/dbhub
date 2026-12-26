import { describe, it, expect } from "vitest";
import { statementsOfResults } from "../mysql-family-result-statements.js";

// Each of these splits one way with backslash escapes (the default) and another
// with NO_BACKSLASH_ESCAPES, where a string ends at the backslash.
const dialects = ["mysql", "mariadb"] as const;

describe.each(dialects)("statementsOfResults on %s", (dialect) => {
  const escaped = String.raw`SELECT 'O\'Brien' AS name; -- lookup`;

  it("picks the reading with as many statements as there are results", () => {
    // By default a statement and a comment; otherwise one statement
    expect(statementsOfResults(escaped, 2, dialect)).toEqual([String.raw`SELECT 'O\'Brien' AS name`, "-- lookup"]);
    expect(statementsOfResults(escaped, 1, dialect)).toEqual([escaped]);
  });

  it("gives none when no reading has that many statements", () => {
    expect(statementsOfResults(escaped, 3, dialect)).toBeUndefined();
  });

  it("gives none when two readings have that many, split at different semicolons", () => {
    // Two statements either way: 'C: to don' is one string by default
    const moved = String.raw`SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`;

    expect(statementsOfResults(moved, 2, dialect)).toBeUndefined();
  });

  it.each([
    // One statement by default, and the procedure's row and its OK are two
    // results: that fits only the reading that splits inside the string
    ["a CALL, which returns as many results as the procedure", String.raw`CALL echo_text('it\'s; ok')`, 2],
    ["an EXECUTE, which may run a CALL", String.raw`EXECUTE stmt USING 'it\'s; ok'`, 2],
    [
      "a CALL behind an executable comment",
      String.raw`/*!50000 CALL echo_text('it\'s; ok') */`,
      2,
    ],
    // Four statements only by default, but the server reads the last two in
    // the mode the second one sets
    [
      "a SET, after which sql_mode may differ",
      String.raw`SELECT 'O\'Brien' AS name; SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`,
      4,
    ],
    ["a statement that is not known to return one result", String.raw`SELECT 'O\'Brien'; FLUSH TABLES; -- done`, 3],
    ["a longer word that starts like a known one", String.raw`selected 'O\'Brien'; -- done`, 2],
  ])("gives none for a batch with %s", (_label, sql, resultCount) => {
    expect(statementsOfResults(sql, resultCount, dialect)).toBeUndefined();
  });

  it("names queries, writes and transaction control", () => {
    const sql = String.raw`START TRANSACTION; INSERT INTO t VALUES ('O\'Brien'); (SELECT 1) UNION (SELECT 2); COMMIT; # done`;

    expect(statementsOfResults(sql, 5, dialect)).toEqual([
      "START TRANSACTION",
      String.raw`INSERT INTO t VALUES ('O\'Brien')`,
      "(SELECT 1) UNION (SELECT 2)",
      "COMMIT",
      "# done",
    ]);
  });
});
