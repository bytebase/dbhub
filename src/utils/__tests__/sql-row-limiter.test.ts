import { describe, it, expect } from "vitest";
import { isPostgresSelect } from "../postgres-sql.js";
import { SQLRowLimiter } from "../sql-row-limiter.js";
import type { SqlConnectorType } from "../../connectors/interface.js";

/**
 * One statement through a plain entry point and its truncation-probe twin, both
 * at a cap of 100: [what the case shows, sql, capped, probed].
 *
 * `capped` is the plain rewrite. `probed` is the SQL the probe variant sends
 * instead (the same rewrite at cap + 1 = 101), or null when the statement's own
 * cap is already within 100: the cap cannot fire then, so the probe variant
 * returns the statement exactly as written, with probeApplied: false.
 */
type CapAndProbeCase = [name: string, sql: string, capped: string, probed: string | null];

const probeResult = (sql: string, probed: string | null) => {
  if (probed === null) return { sql, probeApplied: false };
  const wrapped = probed.includes(") AS subq LIMIT ");
  return { sql: probed, probeApplied: true, ...(wrapped && { wrapped }) };
};

describe("SQLRowLimiter", () => {
  describe("LIMIT detection - edge cases with comments and strings", () => {
    // `true`: the statement has its own LIMIT 10, within the cap, so it is left
    // alone. `false`: the word only appears in a string or comment, so the
    // statement has no LIMIT and gets the cap appended.
    it.each([
      ["inside single-quoted string", "SELECT 'show limit 10 records' AS msg FROM users", false],
      ["inside double-quoted identifier", 'SELECT "limit 10" AS col FROM users', false],
      ["inside single-line comment", "SELECT * FROM users -- limit 10\nWHERE active = true", false],
      ["inside multi-line comment", "SELECT * FROM users /* limit 10 */ WHERE active = true", false],
      ["inside string with escaped quotes", "SELECT 'it''s limit 10' AS msg FROM users", false],
      ["real LIMIT after string containing 'limit'", "SELECT 'limit' AS word FROM users LIMIT 10", true],
      ["real LIMIT after comment containing 'limit'", "SELECT * FROM users /* show limit */ LIMIT 10", true],
    ])("LIMIT %s -> %s", (_label, sql, hasOwnLimit) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(hasOwnLimit ? sql : `${sql}\nLIMIT 100`);
    });
  });

  describe("first guard shared by every entry point", () => {
    // Every apply* entry point starts with the same `!maxRows || !isSelectQuery`
    // guard; the probe variants report it as probeApplied: false.
    const unchanged = (sql: string) => sql;
    const unprobed = (sql: string) => ({ sql, probeApplied: false });
    const entryPoints: [
      string,
      (sql: string, maxRows: number | undefined) => unknown,
      (sql: string) => unknown,
    ][] = [
      ["applyMaxRows", (sql, maxRows) => SQLRowLimiter.applyMaxRows(sql, maxRows), unchanged],
      ["applyMaxRowsForSQLServer", (sql, maxRows) => SQLRowLimiter.applyMaxRowsForSQLServer(sql, maxRows), unchanged],
      ["applyMaxRowsForOracle", (sql, maxRows) => SQLRowLimiter.applyMaxRowsForOracle(sql, maxRows), unchanged],
      ["applyMaxRowsWithTruncationProbe", (sql, maxRows) => SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, maxRows), unprobed],
      ["applyMaxRowsForSQLServerWithTruncationProbe", (sql, maxRows) => SQLRowLimiter.applyMaxRowsForSQLServerWithTruncationProbe(sql, maxRows), unprobed],
      ["applyMaxRowsForOracleWithTruncationProbe", (sql, maxRows) => SQLRowLimiter.applyMaxRowsForOracleWithTruncationProbe(sql, maxRows), unprobed],
    ];

    it.each(entryPoints)("%s should not modify SQL when maxRows is undefined", (_name, apply, expected) => {
      const sql = "SELECT * FROM users";
      expect(apply(sql, undefined)).toEqual(expected(sql));
    });

    it.each(entryPoints)("%s should not modify non-SELECT queries", (_name, apply, expected) => {
      const sql = "UPDATE users SET active = true";
      expect(apply(sql, 100)).toEqual(expected(sql));
    });
  });

  describe("applyMaxRows and applyMaxRowsWithTruncationProbe", () => {
    it.each<CapAndProbeCase>([
      ["adds a LIMIT when none exists", "SELECT * FROM users", "SELECT * FROM users\nLIMIT 100", "SELECT * FROM users\nLIMIT 101"],
      ["keeps a LIMIT below the cap", "SELECT * FROM users LIMIT 50", "SELECT * FROM users LIMIT 50", null],
      // The user asked for exactly maxRows rows — that's their limit firing,
      // not the cap, so no probe and never a truncated flag.
      ["keeps a LIMIT equal to the cap", "SELECT * FROM users LIMIT 100", "SELECT * FROM users LIMIT 100", null],
      ["tightens a LIMIT above the cap", "SELECT * FROM users LIMIT 200", "SELECT * FROM users LIMIT 100", "SELECT * FROM users LIMIT 101"],
      [
        "wraps a parameterized LIMIT in a subquery",
        "SELECT * FROM users LIMIT $1",
        "SELECT * FROM (SELECT * FROM users LIMIT $1\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT $1\n) AS subq LIMIT 101",
      ],
      [
        "wraps OFFSET n ROWS FETCH NEXT m ROWS ONLY",
        "SELECT * FROM users ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY;",
        "SELECT * FROM (SELECT * FROM users ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY\n) AS subq LIMIT 100;",
        "SELECT * FROM (SELECT * FROM users ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY\n) AS subq LIMIT 101;",
      ],
      // A nested LIMIT caps only its own query; the statement can still return
      // far more rows than that (here via the join), so it needs a cap of its
      // own, and the inner LIMIT must not be mistaken for a user cap already
      // within maxRows.
      [
        "appends its own LIMIT instead of tightening a CTE's inner LIMIT",
        "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent JOIN big ON true",
        "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent JOIN big ON true\nLIMIT 100",
        "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent JOIN big ON true\nLIMIT 101",
      ],
      [
        "appends its own LIMIT instead of tightening a subquery's LIMIT",
        "SELECT * FROM (SELECT * FROM t LIMIT 5) s",
        "SELECT * FROM (SELECT * FROM t LIMIT 5) s\nLIMIT 100",
        "SELECT * FROM (SELECT * FROM t LIMIT 5) s\nLIMIT 101",
      ],
      [
        "appends its own LIMIT instead of wrapping for a CTE's parameterized LIMIT",
        "WITH x AS (SELECT * FROM t LIMIT $1) SELECT * FROM x",
        "WITH x AS (SELECT * FROM t LIMIT $1) SELECT * FROM x\nLIMIT 100",
        "WITH x AS (SELECT * FROM t LIMIT $1) SELECT * FROM x\nLIMIT 101",
      ],
    ])("%s", (_name, sql, capped, probed) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(capped);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100)).toEqual(probeResult(sql, probed));
    });

    // MySQL, MariaDB and SQLite accept `LIMIT offset, count`: the first number
    // is the offset, so the cap applies to the second and the offset is kept
    // exactly as written.
    it.each<CapAndProbeCase>([
      [
        "tightens the count, not the offset",
        "SELECT * FROM users LIMIT 500, 200",
        "SELECT * FROM users LIMIT 500, 100",
        "SELECT * FROM users LIMIT 500, 101",
      ],
      [
        "tightens a count above the cap behind an offset below it",
        "SELECT * FROM users LIMIT 5, 200",
        "SELECT * FROM users LIMIT 5, 100",
        "SELECT * FROM users LIMIT 5, 101",
      ],
      ["keeps a count below the cap behind an offset above it", "SELECT * FROM users LIMIT 500, 50", "SELECT * FROM users LIMIT 500, 50", null],
      ["keeps a count equal to the cap", "SELECT * FROM users LIMIT 500, 100", "SELECT * FROM users LIMIT 500, 100", null],
      [
        "tightens the count without spaces around the comma",
        "SELECT * FROM users LIMIT 500,200;",
        "SELECT * FROM users LIMIT 500,100;",
        "SELECT * FROM users LIMIT 500,101;",
      ],
      [
        "tightens the count behind a parameterized offset",
        "SELECT * FROM users LIMIT ?, 200",
        "SELECT * FROM users LIMIT ?, 100",
        "SELECT * FROM users LIMIT ?, 101",
      ],
      [
        "wraps a parameterized count",
        "SELECT * FROM users LIMIT 500, ?",
        "SELECT * FROM (SELECT * FROM users LIMIT 500, ?\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT 500, ?\n) AS subq LIMIT 101",
      ],
      // SQLite named parameter: not a literal, so the count is unknown
      [
        "wraps a count that is not a literal number",
        "SELECT * FROM users LIMIT 5, :count",
        "SELECT * FROM (SELECT * FROM users LIMIT 5, :count\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT 5, :count\n) AS subq LIMIT 101",
      ],
      // SQLite: a negative count means no upper bound, and OFFSET is only legal after a LIMIT
      [
        "wraps LIMIT -1 OFFSET n instead of appending a second LIMIT",
        "SELECT * FROM users ORDER BY id LIMIT -1 OFFSET 5",
        "SELECT * FROM (SELECT * FROM users ORDER BY id LIMIT -1 OFFSET 5\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users ORDER BY id LIMIT -1 OFFSET 5\n) AS subq LIMIT 101",
      ],
      [
        "wraps a negative count behind an offset",
        "SELECT * FROM users LIMIT 5, -1;",
        "SELECT * FROM (SELECT * FROM users LIMIT 5, -1\n) AS subq LIMIT 100;",
        "SELECT * FROM (SELECT * FROM users LIMIT 5, -1\n) AS subq LIMIT 101;",
      ],
      [
        "tightens LIMIT count OFFSET offset, leaving the offset alone",
        "SELECT * FROM users LIMIT 200 OFFSET 500",
        "SELECT * FROM users LIMIT 100 OFFSET 500",
        "SELECT * FROM users LIMIT 101 OFFSET 500",
      ],
    ])("LIMIT offset, count: %s", (_name, sql, capped, probed) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(capped);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100)).toEqual(probeResult(sql, probed));
    });

    // SQLite reads a negative count as no upper bound, so it is tightened in
    // place (no wrapper, so the column names stay as SQLite reports them).
    // A count that is an expression is not a literal and is wrapped.
    it.each<CapAndProbeCase>([
      [
        "tightens LIMIT -1 OFFSET n in place",
        "SELECT * FROM users ORDER BY id LIMIT -1 OFFSET 5",
        "SELECT * FROM users ORDER BY id LIMIT 100 OFFSET 5",
        "SELECT * FROM users ORDER BY id LIMIT 101 OFFSET 5",
      ],
      [
        "tightens a negative count behind an offset in place",
        "SELECT * FROM users LIMIT 5, -1;",
        "SELECT * FROM users LIMIT 5, 100;",
        "SELECT * FROM users LIMIT 5, 101;",
      ],
      [
        "wraps a count that is an expression",
        "SELECT * FROM users LIMIT 1 + 100",
        "SELECT * FROM (SELECT * FROM users LIMIT 1 + 100\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT 1 + 100\n) AS subq LIMIT 101",
      ],
      [
        "wraps an expression count behind a negative offset",
        "SELECT * FROM users LIMIT -1, 1 + 100",
        "SELECT * FROM (SELECT * FROM users LIMIT -1, 1 + 100\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT -1, 1 + 100\n) AS subq LIMIT 101",
      ],
      [
        "wraps a negative count that is part of a comparison",
        "SELECT * FROM users LIMIT -1 = -1",
        "SELECT * FROM (SELECT * FROM users LIMIT -1 = -1\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT -1 = -1\n) AS subq LIMIT 101",
      ],
      [
        "wraps a count followed by a keyword operator",
        "SELECT * FROM users LIMIT 500 IS 500",
        "SELECT * FROM (SELECT * FROM users LIMIT 500 IS 500\n) AS subq LIMIT 100",
        "SELECT * FROM (SELECT * FROM users LIMIT 500 IS 500\n) AS subq LIMIT 101",
      ],
      [
        "keeps LIMIT -0 at zero rows",
        "SELECT * FROM users LIMIT -0",
        "SELECT * FROM users LIMIT 0",
        null,
      ],
      [
        "keeps LIMIT - 0 OFFSET n at zero rows",
        "SELECT * FROM users LIMIT - 0 OFFSET 5",
        "SELECT * FROM users LIMIT 0 OFFSET 5",
        null,
      ],
    ])("SQLite: %s", (_name, sql, capped, probed) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100, "sqlite")).toBe(capped);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100, "sqlite")).toEqual(probeResult(sql, probed));
    });
  });

  describe("applyMaxRows", () => {
    // Note: @p style parameters with LIMIT is not valid SQL Server syntax
    // (SQL Server uses TOP, not LIMIT). The @p cases test the regex pattern only.
    it.each([
      { label: "PostgreSQL", p1: "$1", p2: "$2", semi: "" },
      { label: "MySQL", p1: "?", p2: "?", semi: "" },
      { label: "named parameters", p1: "@p1", p2: "@p2", semi: "" },
      { label: "PostgreSQL, trailing semicolon", p1: "$1", p2: "$2", semi: ";" },
      { label: "MySQL, trailing semicolon", p1: "?", p2: "?", semi: ";" },
      { label: "named parameters, trailing semicolon", p1: "@p1", p2: "@p2", semi: ";" },
    ])("should wrap parameterized LIMIT in subquery to enforce max_rows ($label)", ({ p1, p2, semi }) => {
      const sql = `SELECT * FROM users WHERE name = ${p1} LIMIT ${p2}${semi}`;
      const result = SQLRowLimiter.applyMaxRows(sql, 1000);
      // Should wrap in subquery to enforce max_rows as hard cap
      expect(result).toBe(
        `SELECT * FROM (SELECT * FROM users WHERE name = ${p1} LIMIT ${p2}\n) AS subq LIMIT 1000${semi}`
      );
    });

    it("should preserve semicolon at end when adding LIMIT", () => {
      const sql = "SELECT * FROM users;";
      const result = SQLRowLimiter.applyMaxRows(sql, 100);
      expect(result).toBe("SELECT * FROM users\nLIMIT 100;");
    });

    it("adds an effective LIMIT even when the query ends in a -- line comment", () => {
      // The LIMIT is appended on a new line so a trailing `--` comment cannot
      // swallow it (a same-line append would leave the cap inert).
      const sql = "SELECT * FROM users -- limit 10";
      const result = SQLRowLimiter.applyMaxRows(sql, 100);
      expect(result).toBe("SELECT * FROM users -- limit 10\nLIMIT 100");
    });

    it("keeps the subquery wrap syntactically valid when the inner query ends in a -- line comment", () => {
      const sql = "SELECT * FROM users LIMIT ? -- cap";
      const result = SQLRowLimiter.applyMaxRows(sql, 100);
      expect(result).toBe("SELECT * FROM (SELECT * FROM users LIMIT ? -- cap\n) AS subq LIMIT 100");
    });
  });

  describe("applyMaxRows - leading comments", () => {
    // A query introduced by a comment (an attribution tag, say) is still a
    // SELECT. Classifying on the raw text made max_rows silently inert for
    // every one of them. The comment text itself is load-bearing for query
    // attribution, so the SQL sent to the server keeps it verbatim.
    it.each([
      ["a -- line comment", "-- dbhub agent query\nSELECT * FROM users"],
      ["a block comment", "/* tag: report */ SELECT * FROM users"],
      ["several mixed leading comments", "-- one\n/* two */\n-- three\nSELECT * FROM users"],
    ])("caps a query introduced by %s, leaving the comment untouched", (_label, sql) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(`${sql}\nLIMIT 100`);
    });

    it("still leaves a non-SELECT hidden behind a comment alone", () => {
      const sql = "-- looks harmless\nUPDATE users SET active = true";
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(sql);
    });
  });

  describe("applyMaxRows - CTEs", () => {
    it("tightens the statement's own LIMIT on a CTE query", () => {
      const sql = "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent LIMIT 500";
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(
        "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent LIMIT 100"
      );
    });

    it("wraps a CTE query whose own LIMIT is parameterized", () => {
      const sql = "WITH recent AS (SELECT * FROM orders) SELECT * FROM recent LIMIT $1";
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(
        "SELECT * FROM (WITH recent AS (SELECT * FROM orders) SELECT * FROM recent LIMIT $1\n) AS subq LIMIT 100"
      );
    });

    it.each([
      ["DELETE", "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d"],
      ["INSERT", "WITH i AS (INSERT INTO t SELECT * FROM s RETURNING *) SELECT * FROM i"],
      ["UPDATE", "WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u"],
    ])("does not cap a data-modifying CTE (%s)", (_label, sql) => {
      // A LIMIT here would cap the rows handed back while the write still runs
      // in full: a cap that isn't one.
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(sql);
    });
  });

  describe("applyMaxRows - set operations", () => {
    it("caps a parenthesised set operation", () => {
      const sql = "(SELECT id FROM a) UNION (SELECT id FROM b)";
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(
        "(SELECT id FROM a) UNION (SELECT id FROM b)\nLIMIT 100"
      );
    });

    it("keeps appending a trailing LIMIT to a bare UNION ALL, which binds to the whole set operation", () => {
      const sql = "SELECT id FROM a UNION ALL SELECT id FROM b";
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(
        "SELECT id FROM a UNION ALL SELECT id FROM b\nLIMIT 100"
      );
    });
  });

  describe("dialect-aware scanning", () => {
    it("caps a PostgreSQL SELECT whatever it calls, and one the parser cannot read", () => {
      // A restricted function or locking clause changes what a read-only tool allows, not whether rows come back.
      const restricted = "SELECT pg_ls_dir('.')";
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(restricted, 10, "postgres")).toEqual({
        sql: `${restricted}\nLIMIT 11`,
        probeApplied: true,
      });
      const locking = "SELECT id FROM orders FOR UPDATE";
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(locking, 10, "postgres")).toEqual({
        sql: `${locking}\nLIMIT 11`,
        probeApplied: true,
      });
      // Another engine's syntax behind a postgres:// DSN: the keyword heuristic still applies.
      const foreign = "SELECT * FROM t AS OF SYSTEM TIME '-10s'";
      expect(SQLRowLimiter.applyMaxRows(foreign, 10, "postgres")).toBe(`${foreign}\nLIMIT 10`);
      const foreignWrite = "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d AS OF SYSTEM TIME '-10s'";
      expect(SQLRowLimiter.applyMaxRows(foreignWrite, 10, "postgres")).toBe(foreignWrite);
    });

    it("does not mistake a PostgreSQL dollar-quoted literal for a data-modifying CTE", () => {
      const sql = "WITH x AS (SELECT $$DELETE FROM t$$ AS s) SELECT * FROM x";
      expect(SQLRowLimiter.applyMaxRows(sql, 100, "postgres")).toBe(`${sql}\nLIMIT 100`);
      // Without the dialect only ANSI quoting is known, so the statement is
      // left alone (uncapped, the fail-safe direction).
      expect(SQLRowLimiter.applyMaxRows(sql, 100)).toBe(sql);
    });

    it("does not let a parenthesis inside a MySQL backtick identifier hide the statement's LIMIT", () => {
      const sql = "SELECT * FROM `a(` LIMIT 500";
      expect(SQLRowLimiter.applyMaxRows(sql, 100, "mysql")).toBe("SELECT * FROM `a(` LIMIT 100");
    });

    it.each([
      ["SELECT id FROM t FOR UPDATE", "SELECT id FROM t LIMIT 11 FOR UPDATE"],
      ["SELECT id FROM t FOR SHARE SKIP LOCKED;", "SELECT id FROM t LIMIT 11 FOR SHARE SKIP LOCKED;"],
      ["SELECT id FROM t -- note\nLOCK IN SHARE MODE", "SELECT id FROM t -- note\nLIMIT 11 LOCK IN SHARE MODE"],
      [
        "SELECT id FROM (SELECT id FROM t FOR UPDATE) AS s",
        "SELECT id FROM (SELECT id FROM t FOR UPDATE) AS s\nLIMIT 11",
      ],
      ["SELECT 'for update' AS s FROM t", "SELECT 'for update' AS s FROM t\nLIMIT 11"],
      // A numeric literal ends where the keyword starts, an identifier does not
      ["SELECT id FROM t WHERE id >= 1.0FOR UPDATE", "SELECT id FROM t WHERE id >= 1.0LIMIT 11 FOR UPDATE"],
      ["SELECT id FROM t WHERE id >= .5FOR SHARE", "SELECT id FROM t WHERE id >= .5LIMIT 11 FOR SHARE"],
      ["SELECT id FROM t WHERE id >= 1e0FOR UPDATE", "SELECT id FROM t WHERE id >= 1e0LIMIT 11 FOR UPDATE"],
      ["SELECT t1.0for share FROM t1", "SELECT t1.0for share FROM t1\nLIMIT 11"],
      // The server may skip a conditional comment, so the LIMIT stays outside it
      [
        "SELECT id FROM t /*!80000 FOR UPDATE */",
        "SELECT id FROM t /*!80000 */ LIMIT 11 /*!80000 FOR UPDATE */",
      ],
      [
        "SELECT id FROM t /*!80000FOR UPDATE */",
        "SELECT id FROM t /*!80000*/ LIMIT 11 /*!80000 FOR UPDATE */",
      ],
      [
        "SELECT id FROM t /*M! WHERE id > 0 FOR UPDATE */",
        "SELECT id FROM t /*M! WHERE id > 0 */ LIMIT 11 /*M! FOR UPDATE */",
      ],
      [
        "SELECT /*! SQL_NO_CACHE */ id FROM t FOR UPDATE",
        "SELECT /*! SQL_NO_CACHE */ id FROM t LIMIT 11 FOR UPDATE",
      ],
    ])("puts the MySQL and MariaDB LIMIT before the statement's own locking clause: %j", (sql, expected) => {
      for (const dialect of ["mysql", "mariadb"] as const) {
        expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 10, dialect)).toEqual({
          sql: expected,
          probeApplied: true,
        });
      }
    });

    // INSERT() and TRUNCATE() are functions, and FOR UPDATE is a lock.
    it.each([
      ["WITH c AS (SELECT 1 n) SELECT TRUNCATE(n, 0) FROM c", "WITH c AS (SELECT 1 n) SELECT TRUNCATE(n, 0) FROM c\nLIMIT 11"],
      ["WITH c AS (SELECT 1 n) (SELECT truncate (n, 0) FROM c)", "WITH c AS (SELECT 1 n) (SELECT truncate (n, 0) FROM c)\nLIMIT 11"],
      ["WITH c AS (SELECT 1 n) SELECT INSERT('a', 1, 1, n) FROM c", "WITH c AS (SELECT 1 n) SELECT INSERT('a', 1, 1, n) FROM c\nLIMIT 11"],
      ["WITH c AS (SELECT 1 n) SELECT n FROM c FOR UPDATE", "WITH c AS (SELECT 1 n) SELECT n FROM c LIMIT 11 FOR UPDATE"],
      ["WITH c AS (SELECT 1 n) (SELECT n FROM c) FOR  UPDATE", "WITH c AS (SELECT 1 n) (SELECT n FROM c) LIMIT 11 FOR  UPDATE"],
    ])("limits a MySQL and MariaDB WITH query that only looks like a write: %j", (sql, expected) => {
      for (const dialect of ["mysql", "mariadb"] as const) {
        expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 10, dialect)).toEqual({ sql: expected, probeApplied: true });
      }
    });

    it.each([
      "WITH c AS (SELECT 1 n) DELETE FROM t WHERE a IN (SELECT n FROM c)",
      "WITH c AS (SELECT 1 n) UPDATE t JOIN c ON a = n SET a = 2",
      "WITH c AS (SELECT n FROM s FOR UPDATE) UPDATE t JOIN c ON a = n SET a = 2",
      "WITH c AS (SELECT 1 AS truncate) SELECT truncate FROM c",
    ])("sends a MySQL and MariaDB WITH that may be a write as written, to be capped on arrival: %s", (sql) => {
      for (const dialect of ["mysql", "mariadb"] as const) {
        expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 10, dialect)).toEqual({ sql, probeApplied: true });
      }
    });

    it("does not mistake a SQL Server bracket identifier for a data-modifying CTE", () => {
      const sql = "WITH x AS (SELECT [delete] FROM t) SELECT * FROM x";
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(sql, 100)).toBe(
        "WITH x AS (SELECT [delete] FROM t) SELECT TOP 100 * FROM x"
      );
    });

    it("recognizes REPLACE INTO as a write inside a MySQL CTE", () => {
      const sql = "WITH x AS (SELECT 1) REPLACE INTO t SELECT * FROM x";
      expect(SQLRowLimiter.applyMaxRows(sql, 100, "mysql")).toBe(sql);
    });
  });

  describe("SELECT ... INTO", () => {
    // It returns no rows, so a cap would only cut what it writes.
    it.each([
      "SELECT * INTO orders_backup FROM orders",
      "SELECT TOP 5000 * INTO #recent FROM orders ORDER BY id DESC",
      "WITH r AS (SELECT * FROM orders) SELECT * INTO orders_backup FROM r",
      "SELECT * INTO orders_all FROM orders UNION ALL SELECT * FROM orders_archive",
      "SELECT o.[id] INTO #backup FROM #orders o",
      'SELECT o."id" INTO #backup FROM #orders o',
      "SELECT o. /* key */ [id]INTO #backup FROM #orders o",
      "SELECT n = 1. INTO #ones FROM orders",
      "SELECT n = 1e5INTO #ones FROM orders",
      "SELECT o.[insert], o.[merge] INTO #backup FROM #orders o",
    ])("leaves %j as written on SQL Server", (sql) => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServerWithTruncationProbe(sql, 100)).toEqual({ sql, probeApplied: false });
    });

    it.each([
      "SELECT * FROM orders INTO OUTFILE '/tmp/orders.csv'",
      "SELECT * INTO OUTFILE '/tmp/orders.csv' FROM orders",
      "SELECT COUNT(*) FROM orders INTO @n",
      "SELECT 1.0INTO OUTFILE '/tmp/one.csv'",
      "SELECT 1e5INTO OUTFILE '/tmp/one.csv' FROM t",
      "SELECT 1.5e5INTO OUTFILE '/tmp/one.csv' FROM t",
      "SELECT .5e5INTO OUTFILE '/tmp/one.csv' FROM t",
      "SELECT * FROM merge INTO OUTFILE '/tmp/merge.csv'",
      "SELECT o.`id` INTO OUTFILE '/tmp/orders.csv' FROM orders o",
      'SELECT o."id" INTO OUTFILE \'/tmp/orders.csv\' FROM orders o',
    ])("leaves %j as written on MySQL", (sql) => {
      // probeApplied: any rows that come back are still capped.
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100, "mysql")).toEqual({ sql, probeApplied: true });
    });

    it.each([
      "INSERT IGNORE INTO t (n) VALUES (1), (2) RETURNING id",
      "REPLACE INTO t (n) VALUES (1), (2) RETURNING id",
    ])("does not cap what %j returns", (sql) => {
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 1, "mariadb")).toEqual({ sql, probeApplied: false });
    });

    it("still caps a query that only mentions INTO", () => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServer("SELECT [into] FROM t -- into x", 5)).toBe(
        "SELECT TOP 5 [into] FROM t -- into x"
      );
      expect(SQLRowLimiter.applyMaxRowsForSQLServer("SELECT * FROM t\nINSERT INTO log VALUES (1)", 5)).toBe(
        "SELECT TOP 5 * FROM t\nINSERT INTO log VALUES (1)"
      );
      expect(
        SQLRowLimiter.applyMaxRowsForSQLServer("SELECT * FROM t MERGE INTO u USING s ON 1=1 WHEN MATCHED THEN DELETE;", 5)
      ).toBe("SELECT TOP 5 * FROM t MERGE INTO u USING s ON 1=1 WHEN MATCHED THEN DELETE;");
      for (const column of ["t.into", "t. into", "t1. into", '"t". into', "col1into", ":into"]) {
        expect(SQLRowLimiter.applyMaxRows(`SELECT ${column} FROM t`, 5, "sqlite")).toBe(
          `SELECT ${column} FROM t\nLIMIT 5`
        );
      }
      for (const column of ["col1e5into", "t.1e5into", "@1e5into", ":1e5into", "?1e5into"]) {
        expect(SQLRowLimiter.applyMaxRows(`SELECT ${column} FROM t`, 5, "sqlite")).toBe(
          `SELECT ${column} FROM t\nLIMIT 5`
        );
      }
    });
  });

  describe("applyMaxRowsForOracle", () => {
    it("wraps a SELECT in an inline view capped with FETCH FIRST, probing with one extra row", () => {
      expect(SQLRowLimiter.applyMaxRowsForOracle("SELECT * FROM users", 100)).toBe(
        "SELECT * FROM (SELECT * FROM users\n) FETCH FIRST 100 ROWS ONLY"
      );
      // The cap always wraps, so the probe applies to every row-returning statement.
      expect(
        SQLRowLimiter.applyMaxRowsForOracleWithTruncationProbe("SELECT * FROM users", 100)
      ).toEqual({
        sql: "SELECT * FROM (SELECT * FROM users\n) FETCH FIRST 101 ROWS ONLY",
        probeApplied: true,
      });
    });

    it("drops the trailing semicolon, which Oracle rejects on a plain statement", () => {
      expect(SQLRowLimiter.applyMaxRowsForOracle("SELECT * FROM users;", 10)).toBe(
        "SELECT * FROM (SELECT * FROM users\n) FETCH FIRST 10 ROWS ONLY"
      );
    });

    it("caps a set operation as a whole, keeping ORDER BY inside the view", () => {
      const sql = "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id";
      expect(SQLRowLimiter.applyMaxRowsForOracle(sql, 5)).toBe(
        `SELECT * FROM (${sql}\n) FETCH FIRST 5 ROWS ONLY`
      );
    });

    it("does not mistake a q-quoted literal for a data-modifying CTE", () => {
      const sql = "WITH x AS (SELECT q'[DELETE FROM t]' AS s FROM dual) SELECT * FROM x";
      expect(SQLRowLimiter.applyMaxRowsForOracle(sql, 100)).toBe(
        `SELECT * FROM (${sql}\n) FETCH FIRST 100 ROWS ONLY`
      );
    });

    it("leaves a FOR UPDATE locking read uncapped", () => {
      const sql = "SELECT * FROM users WHERE id = 1 FOR UPDATE";
      expect(SQLRowLimiter.applyMaxRowsForOracle(sql, 10)).toBe(sql);
      expect(SQLRowLimiter.applyMaxRowsForOracleWithTruncationProbe(sql, 10)).toEqual({
        sql,
        probeApplied: false,
      });
      // ... but not one that only mentions it inside a string or subquery.
      expect(SQLRowLimiter.applyMaxRowsForOracle("SELECT 'for update' AS s FROM dual", 10)).toContain("FETCH FIRST 10");
    });

    it("leaves a query that declares PL/SQL as written, since Oracle refuses it in an inline view", () => {
      const sql = "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM t";
      expect(SQLRowLimiter.applyMaxRowsForOracle(sql, 10)).toBe(sql);
      expect(SQLRowLimiter.applyMaxRowsForOracleWithTruncationProbe(sql, 10)).toEqual({
        sql,
        probeApplied: false,
      });
      // ... but not a CTE that is only named `function`.
      expect(
        SQLRowLimiter.applyMaxRowsForOracle("WITH function AS (SELECT 1 a FROM dual) SELECT a FROM function", 10)
      ).toContain("FETCH FIRST 10");
    });
  });

  describe("applyMaxRowsForSQLServer and applyMaxRowsForSQLServerWithTruncationProbe", () => {
    it.each<CapAndProbeCase>([
      ["adds TOP when none exists", "SELECT * FROM users", "SELECT TOP 100 * FROM users", "SELECT TOP 101 * FROM users"],
      ["keeps a TOP within the cap", "SELECT TOP 50 * FROM users", "SELECT TOP 50 * FROM users", null],
      ["tightens a TOP above the cap", "SELECT TOP 200 * FROM users", "SELECT TOP 100 * FROM users", "SELECT TOP 101 * FROM users"],
      // A parenthesised literal is the statement's own TOP (issue #453): it is
      // tightened to min(3, 100) = 3, i.e. the user's own cap, not given a second TOP.
      ["recognises TOP (3)", "SELECT TOP (3) name FROM users ORDER BY name", "SELECT TOP 3 name FROM users ORDER BY name", null],
      ["recognises TOP(3)", "SELECT TOP(3) name FROM users ORDER BY name", "SELECT TOP 3 name FROM users ORDER BY name", null],
      ["recognises TOP ( 3 )", "SELECT TOP ( 3 ) name FROM users ORDER BY name", "SELECT TOP 3 name FROM users ORDER BY name", null],
      // T-SQL requires `SELECT DISTINCT TOP n`; `SELECT TOP n DISTINCT` is a syntax error.
      ["inserts TOP after SELECT DISTINCT", "SELECT DISTINCT status FROM orders", "SELECT DISTINCT TOP 100 status FROM orders", "SELECT DISTINCT TOP 101 status FROM orders"],
      ["inserts TOP after SELECT ALL", "SELECT ALL status FROM orders", "SELECT ALL TOP 100 status FROM orders", "SELECT ALL TOP 101 status FROM orders"],
      [
        "leaves a CTE's own TOP alone and caps the final SELECT",
        "WITH x AS (SELECT TOP 5 id FROM t) SELECT * FROM x",
        "WITH x AS (SELECT TOP 5 id FROM t) SELECT TOP 100 * FROM x",
        "WITH x AS (SELECT TOP 5 id FROM t) SELECT TOP 101 * FROM x",
      ],
      // TOP 1 WITH TIES / TOP 1 PERCENT can return thousands of rows, and a
      // parameter is not known until runtime, so a literal within the cap must
      // not be taken as the user's own limit: the statement is always wrapped
      // and probed.
      [
        "wraps a TOP n WITH TIES, which is not a row bound",
        "SELECT TOP 1 WITH TIES id FROM orders ORDER BY discount",
        "SELECT TOP 100 * FROM (SELECT TOP 1 WITH TIES id FROM orders ORDER BY discount\n) AS subq",
        "SELECT TOP 101 * FROM (SELECT TOP 1 WITH TIES id FROM orders ORDER BY discount\n) AS subq",
      ],
      [
        "wraps a TOP n PERCENT, which is not a row bound",
        "SELECT TOP 1 PERCENT id FROM orders",
        "SELECT TOP 100 * FROM (SELECT TOP 1 PERCENT id FROM orders\n) AS subq",
        "SELECT TOP 101 * FROM (SELECT TOP 1 PERCENT id FROM orders\n) AS subq",
      ],
      [
        "wraps a TOP (@p1), which is not a row bound",
        "SELECT TOP (@p1) id FROM orders",
        "SELECT TOP 100 * FROM (SELECT TOP (@p1) id FROM orders\n) AS subq",
        "SELECT TOP 101 * FROM (SELECT TOP (@p1) id FROM orders\n) AS subq",
      ],
      [
        "recognises PERCENT with no whitespace after a parenthesised operand",
        "SELECT TOP(1)PERCENT x FROM t",
        "SELECT TOP 100 * FROM (SELECT TOP(1)PERCENT x FROM t\n) AS subq",
        "SELECT TOP 101 * FROM (SELECT TOP(1)PERCENT x FROM t\n) AS subq",
      ],
      [
        "recognises WITH TIES with no whitespace after a parenthesised operand",
        "SELECT TOP(1)WITH TIES x FROM t ORDER BY x",
        "SELECT TOP 100 * FROM (SELECT TOP(1)WITH TIES x FROM t ORDER BY x\n) AS subq",
        "SELECT TOP 101 * FROM (SELECT TOP(1)WITH TIES x FROM t ORDER BY x\n) AS subq",
      ],
      // T-SQL: "A TOP can not be used in the same query or sub-query as a OFFSET."
      [
        "caps an OFFSET ... FETCH query through its FETCH count, never with TOP",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 3000 ROWS ONLY",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY",
      ],
      [
        "leaves an OFFSET ... FETCH FIRST query alone when its FETCH count is within the cap",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH FIRST 3 ROWS ONLY",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH FIRST 3 ROWS ONLY",
        null,
      ],
      [
        "leaves an OFFSET ... FETCH NEXT query alone when its FETCH count is within the cap",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 3 ROWS ONLY",
        "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 3 ROWS ONLY",
        null,
      ],
      // The OFFSET applies to the combined output, and hoisting it next to
      // an outer TOP would be rejected (TOP and OFFSET on the same query).
      [
        "caps a set-operator query with OFFSET ... FETCH through its FETCH count",
        "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 1000 ROWS ONLY",
        "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY",
        "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY",
      ],
      [
        "leaves a set-operator query alone when its FETCH count is within the cap",
        "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY",
        "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY",
        null,
      ],
      // A branch-level TOP caps only that branch, so the whole statement is
      // wrapped and the probe applies to the combined output.
      [
        "wraps and probes a set-operator query even when a branch has its own TOP within the cap",
        "SELECT TOP 2 id FROM a UNION ALL SELECT id FROM b",
        "SELECT TOP 100 * FROM (SELECT TOP 2 id FROM a UNION ALL SELECT id FROM b\n) AS subq",
        "SELECT TOP 101 * FROM (SELECT TOP 2 id FROM a UNION ALL SELECT id FROM b\n) AS subq",
      ],
    ])("%s", (_name, sql, capped, probed) => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(sql, 100)).toBe(capped);
      expect(SQLRowLimiter.applyMaxRowsForSQLServerWithTruncationProbe(sql, 100)).toEqual(
        probeResult(sql, probed)
      );
    });
  });

  describe("applyMaxRowsForSQLServer", () => {
    it.each([
      ["-- tag\nSELECT * FROM users", "-- tag\nSELECT TOP 100 * FROM users"],
      [";WITH x AS (SELECT id FROM t) SELECT * FROM x", ";WITH x AS (SELECT id FROM t) SELECT TOP 100 * FROM x"],
      [
        "WITH q AS (SELECT DISTINCT a FROM t) SELECT DISTINCT * FROM q",
        "WITH q AS (SELECT DISTINCT a FROM t) SELECT DISTINCT TOP 100 * FROM q",
      ],
      ["SELECT all_users FROM t", "SELECT TOP 100 all_users FROM t"],
      ["SELECT 'top (3)' AS s FROM t", "SELECT TOP 100 'top (3)' AS s FROM t"],
      ["SELECT 'union all' AS msg FROM users", "SELECT TOP 100 'union all' AS msg FROM users"],
      ["SELECT TOP (3000) name FROM users", "SELECT TOP 100 name FROM users"],
      ["SELECT DISTINCT TOP 3000 name FROM users", "SELECT DISTINCT TOP 100 name FROM users"],
      [
        "SELECT name FROM users ORDER BY name OFFSET 10 ROWS;",
        "SELECT name FROM users ORDER BY name OFFSET 10 ROWS FETCH NEXT 100 ROWS ONLY;",
      ],
      [
        "SELECT * FROM (SELECT name FROM users ORDER BY name OFFSET 5 ROWS) AS t",
        "SELECT TOP 100 * FROM (SELECT name FROM users ORDER BY name OFFSET 5 ROWS) AS t",
      ],
    ])("caps the top-level SELECT in %j", (sql, expected) => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(sql, 100)).toBe(expected);
    });

    it("does not cap a data-modifying CTE", () => {
      const sql = "WITH d AS (DELETE FROM t OUTPUT deleted.*) SELECT * FROM d";
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(sql, 100)).toBe(sql);
    });

    // A branch-level TOP only limits that branch (#387). A window's ORDER BY
    // stays inside its OVER clause when the combined result is wrapped.
    it.each([
      ["SELECT 1 AS dbhub_row_cap_probe\nUNION ALL SELECT 2\nUNION ALL SELECT 3\nUNION ALL SELECT 4", 3],
      ["SELECT id FROM a INTERSECT SELECT id FROM b", 5],
      ["SELECT id FROM a EXCEPT SELECT id FROM b", 5],
      ["SELECT TOP 50 id FROM a UNION ALL SELECT id FROM b", 5],
      [
        "SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM a UNION ALL SELECT id, ROW_NUMBER() OVER (ORDER BY id) FROM b",
        3,
      ],
      // OFFSET requires its ORDER BY inside the derived table (#453).
      ["SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT @p1 ROWS ONLY", 100],
      ["SELECT name FROM users ORDER BY name OFFSET @p1 * 2 ROWS", 100],
      ["SELECT x FROM t ORDER BY x OFFSET 0 ROWS FETCH NEXT (@p1) ROWS ONLY", 100],
      ["SELECT TOP (COALESCE(NULLIF(@p, 0), 10)) x FROM t", 100],
    ])("wraps the entire query %j", (sql, cap) => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(sql, cap)).toBe(`SELECT TOP ${cap} * FROM (${sql}\n) AS subq`);
    });

    it("tightens the outer TOP without rewrapping a nested UNION", () => {
      const derived = "(SELECT id FROM a UNION ALL SELECT id FROM b) AS t";
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(`SELECT TOP 50 * FROM ${derived}`, 5))
        .toBe(`SELECT TOP 5 * FROM ${derived}`);
    });

    // T-SQL requires the CTE before the outer SELECT.
    it.each([
      ["WITH x AS (SELECT id FROM t)", "SELECT id FROM x UNION ALL SELECT id FROM y"],
      ["WITH q AS (SELECT id FROM orders)", "SELECT TOP 10 PERCENT id FROM q"],
    ])("keeps %j outside the derived table", (cte, query) => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(`${cte} ${query}`, 100))
        .toBe(`${cte} SELECT TOP 100 * FROM (${query}\n) AS subq`);
    });

    // A top-level ORDER BY on a UNION, OPTION and the terminator belong
    // outside the wrapper. A parameterized TOP keeps its own ORDER BY.
    const union = "SELECT id FROM a UNION ALL SELECT id FROM b";
    const top = "SELECT TOP (@p1) id FROM orders ORDER BY id";
    it.each([
      [union, ";", 5],
      [union, " ORDER BY id", 3],
      [union, " OPTION (MAXDOP 1)", 100],
      [union, " ORDER BY id OPTION (MAXDOP 1)", 100],
      [top, ";", 100],
      ["SELECT TOP (@p1) x FROM t ORDER BY x", " OPTION (RECOMPILE);", 100],
    ])("wraps %j keeping %j outside", (query, suffix, cap) => {
      expect(SQLRowLimiter.applyMaxRowsForSQLServer(query + suffix, cap))
        .toBe(`SELECT TOP ${cap} * FROM (${query}\n) AS subq${suffix}`);
    });
  });

  describe("flagTruncation", () => {
    it("should drop the probe row, clamp the count, and set truncated", () => {
      const resultSet = {
        sql: "SELECT * FROM users",
        rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
        rowCount: 3,
      };
      SQLRowLimiter.flagTruncation(resultSet, 2, true);
      expect(resultSet).toEqual({
        sql: "SELECT * FROM users",
        rows: [{ id: 1 }, { id: 2 }],
        rowCount: 2,
        truncated: true,
      });
    });

    it("should leave a complete result untouched (no truncated key)", () => {
      const resultSet = { rows: [{ id: 1 }, { id: 2 }], rowCount: 2 };
      SQLRowLimiter.flagTruncation(resultSet, 2, true);
      expect(resultSet).toEqual({ rows: [{ id: 1 }, { id: 2 }], rowCount: 2 });
      expect("truncated" in resultSet).toBe(false);
    });

    it.each([
      ["the probe was not applied", 2, false],
      ["maxRows is undefined", undefined, true],
    ])("should do nothing when %s", (_label, maxRows, probeApplied) => {
      const resultSet = { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], rowCount: 3 };
      SQLRowLimiter.flagTruncation(resultSet, maxRows, probeApplied);
      expect(resultSet).toEqual({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }], rowCount: 3 });
    });
  });

  describe("top-level LIMIT and FETCH clauses", () => {
    // Keep the inner query intact when the row count cannot be tightened in place.
    it.each<[SqlConnectorType | undefined, string]>([
      [undefined, "SELECT * FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY"],
      ["postgres", "SELECT * FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY"],
      ["mariadb", "SELECT * FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY"],
      [undefined, "SELECT * FROM users LIMIT ALL"],
      [undefined, "SELECT * FROM users LIMIT (5)"],
      [undefined, "SELECT * FROM users LIMIT (SELECT 5)"],
      [undefined, "SELECT * FROM users LIMIT :n"],
      [undefined, "SELECT * FROM (SELECT * FROM t LIMIT (5)) a ORDER BY id FETCH FIRST 3 ROWS ONLY"],
      ["sqlite", "SELECT 1. LIMIT (5)"],
      ["sqlite", "SELECT 1. LIMIT :n"],
      ["sqlite", "SELECT (1)\uFEFF\uFEFFLIMIT :n"],
      ["postgres", "SELECT 1.\nLIMIT ALL"],
      ["postgres", "SELECT 1_000_000. FETCH FIRST 5 ROWS ONLY"],
      ["postgres", "SELECT a.limit FROM a LIMIT ALL"],
      ["mysql", "SELECT a.limit FROM a LIMIT (5)"],
      ["sqlite", "SELECT :limit AS m FROM t LIMIT :n"],
      ["sqlite", "SELECT 1 LIMIT -(1)"],
      ["sqlite", "SELECT 1 LIMIT -:n"],
      ["sqlite", "SELECT 1 LIMIT '1'"],
      ["sqlite", "SELECT 1 LIMIT?"],
      ["sqlite", "SELECT 1 LIMIT-1"],
    ])("wraps on %s: %s", (dialect, sql) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100, dialect)).toBe(`SELECT * FROM (${sql}\n) AS subq LIMIT 100`);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100, dialect)).toEqual({
        sql: `SELECT * FROM (${sql}\n) AS subq LIMIT 101`,
        probeApplied: true,
        wrapped: true,
      });
    });

    // PostgreSQL rejects a second LIMIT after the parentheses ("multiple LIMIT clauses not allowed").
    it.each([
      ["(SELECT * FROM t LIMIT 5)", "(SELECT * FROM t LIMIT 5)"],
      ["(SELECT * FROM t LIMIT 500)", "(SELECT * FROM t LIMIT 100)"],
      ["( ( SELECT * FROM t LIMIT 500 ) ) ; -- all", "( ( SELECT * FROM t LIMIT 100 ) ) ; -- all"],
      ["((SELECT * FROM t) LIMIT 500)", "((SELECT * FROM t) LIMIT 100)"],
      ["(SELECT * FROM t LIMIT $1)", "SELECT * FROM ((SELECT * FROM t LIMIT $1)\n) AS subq LIMIT 100"],
      [
        "(SELECT * FROM t FETCH FIRST 5 ROWS ONLY)",
        "SELECT * FROM ((SELECT * FROM t FETCH FIRST 5 ROWS ONLY)\n) AS subq LIMIT 100",
      ],
      ["(SELECT * FROM t)", "(SELECT * FROM t)\nLIMIT 100"],
      ["(SELECT 1 LIMIT 5) UNION (SELECT 2 LIMIT 5)", "(SELECT 1 LIMIT 5) UNION (SELECT 2 LIMIT 5)\nLIMIT 100"],
    ])("uses the LIMIT inside parentheses around the whole statement: %s", (sql, expected) => {
      const capped = SQLRowLimiter.applyMaxRows(sql, 100, "postgres");
      expect(capped).toBe(expected);
      expect(isPostgresSelect(capped)).toBe(true);
    });

    // The parentheses hold a LIMIT but are not the whole statement, so there is
    // no count to tighten, and PostgreSQL rejects a second LIMIT after them.
    it.each([
      "(SELECT * FROM t LIMIT 5) ORDER BY 1",
      "(SELECT * FROM t LIMIT 5) OFFSET 2",
      "(SELECT * FROM t FETCH FIRST 5 ROWS ONLY) ORDER BY 1",
      "WITH x AS (SELECT 1) (SELECT * FROM x LIMIT 5)",
    ])("wraps a PostgreSQL query that cannot take another LIMIT: %s", (sql) => {
      expect(isPostgresSelect(`${sql}\nLIMIT 100`)).toBeNull();

      const capped = SQLRowLimiter.applyMaxRows(sql, 100, "postgres");

      expect(capped).toBe(`SELECT * FROM (${sql}\n) AS subq LIMIT 100`);
      expect(isPostgresSelect(capped)).toBe(true);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100, "postgres")).toEqual({
        sql: `SELECT * FROM (${sql}\n) AS subq LIMIT 101`,
        probeApplied: true,
        wrapped: true,
      });
    });

    // A LIMIT in a string, a name or a subquery does not get in the way of the appended one.
    it.each([
      "SELECT * FROM t WHERE note = 'limit'",
      "SELECT fetch_limit FROM t ORDER BY 1",
      "SELECT * FROM (SELECT * FROM t LIMIT 5) s",
      "(SELECT * FROM t) ORDER BY 1",
    ])("still appends to a PostgreSQL query that can take a LIMIT: %s", (sql) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100, "postgres")).toBe(`${sql}\nLIMIT 100`);
    });

    // SQLite has no LIMIT after a VALUES clause.
    it.each([
      ["SELECT id FROM t UNION VALUES (99)", true],
      ["WITH x AS (SELECT 1) VALUES (1), (2)", true],
      ["VALUES (99)", false], // Not a SELECT, so it is not capped at all
      ["SELECT 1 UNION VALUES (2) UNION SELECT 3", false],
      ["WITH x(n) AS (VALUES (1), (2)) SELECT n FROM x", false],
      ["SELECT 'values' AS \"values\"", false],
      ["SELECT x$values FROM t", false], // `$` is part of the name
      ["SELECT :values, @values, $values", false], // parameters
      ["SELECT 1 UNION ALL \uFEFFVALUES(2)", true], // SQLite skips a BOM in front of a token
      ["SELECT x\uFEFFvalues FROM t", false], // but inside a name it is part of the name
    ])("wraps a SQLite query that ends in VALUES: %s -> %s", (sql, wraps) => {
      const appended = sql.startsWith("VALUES") ? sql : `${sql}\nLIMIT 100`;
      expect(SQLRowLimiter.applyMaxRows(sql, 100, "sqlite")).toBe(
        wraps ? `SELECT * FROM (${sql}\n) AS subq LIMIT 100` : appended
      );
    });

    // A nested clause, qualified column, parameter or alias leaves the outer query uncapped.
    it.each<[SqlConnectorType | undefined, string]>([
      [undefined, "WITH x AS (SELECT * FROM t FETCH FIRST 5 ROWS ONLY) SELECT * FROM x"],
      ["mysql", "SELECT a.id, b.id, a.limit FROM a JOIN b ON a.id = b.a_id"],
      ["postgres", "SELECT a.limit FROM a"],
      ["postgres", "SELECT 1 AS limit"],
      ["mariadb", "SELECT t . limit, t\n.\nlimit FROM t"],
      ["sqlite", "SELECT :limit AS n, 2 AS n"],
      ["mysql", "SELECT @limit AS n, 2 AS n"],
      ["sqlite", "SELECT $limit AS n, 2 AS n"],
      ["sqlite", "SELECT 1 AS limit$1, 2 AS n, 3 AS n"],
      ["sqlite", "SELECT 1 AS limit字, 2 AS 字limit, 3 AS n"],
      ["sqlite", "SELECT 1 AS x\uFEFFlimit, 2 AS limit\uFEFFx, 3 AS n"],
      ["postgres", "SELECT 1 AS \uFEFFlimit, 2 AS n"],
      ["postgres", "SELECT limit$1 FROM t"],
      ["sqlite", "SELECT t1.limit FROM t1"],
      ["postgres", "SELECT t1_000.limit FROM t1_000"],
      ["mysql", "SELECT 1_000.limit FROM 1_000"],
      ["mariadb", "SELECT 1_000.limit FROM 1_000"],
      ["postgres", 'SELECT "t".limit FROM "t"'],
      ["mysql", "SELECT `t`.limit FROM `t`"],
      ["mysql", "SELECT fetch first FROM t"],
    ])("appends on %s: %s", (dialect, sql) => {
      expect(SQLRowLimiter.applyMaxRows(sql, 100, dialect)).toBe(`${sql}\nLIMIT 100`);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100, dialect)).toEqual({
        sql: `${sql}\nLIMIT 101`,
        probeApplied: true,
      });
    });

    it.each<[SqlConnectorType | undefined, string]>([
      [undefined, "SELECT * FROM users LIMIT  \n "],
      [undefined, "SELECT * FROM (SELECT * FROM t LIMIT ALL) a LIMIT "],
      ["sqlite", "SELECT 1_000. LIMIT "],
      ["sqlite", "SELECT 1 \uFEFFLIMIT "],
      ["postgres", "SELECT 1_000. LIMIT "],
      [undefined, "SELECT 1_000. LIMIT "],
      ["mysql", "SELECT a.id, b.id, a.limit FROM a JOIN b ON a.id = b.a_id LIMIT "],
      ["sqlite", "SELECT fetch first, first FROM t LIMIT "],
      ["mysql", "SELECT fetch first, first FROM t LIMIT "],
    ])("tightens the literal count on %s: %s", (dialect, prefix) => {
      const sql = `${prefix}200`;
      expect(SQLRowLimiter.applyMaxRows(sql, 100, dialect)).toBe(`${prefix}100`);
      expect(SQLRowLimiter.applyMaxRowsWithTruncationProbe(sql, 100, dialect)).toEqual({
        sql: `${prefix}101`,
        probeApplied: true,
      });
    });
  });
});
