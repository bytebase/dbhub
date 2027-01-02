import { describe, it, expect } from "vitest";
import { isPostgresSelect } from "../postgres-sql.js";
import { flagTruncation, limitOracleRows, limitRows } from "../sql-row-limiter.js";

type Dialect = Parameters<typeof limitRows>[2];

describe("limitRows", () => {
  it.each([undefined, "postgres", "mysql", "mariadb", "sqlite", "sqlserver"] as const)(
    "skips disabled caps and writes on %s",
    (dialect) => {
      const select = "SELECT * FROM users";
      const write = "-- looks harmless\nUPDATE users SET active = true";
      expect(limitRows(select, undefined, dialect)).toEqual({ sql: select, probeApplied: false });
      expect(limitRows(write, 100, dialect)).toEqual({ sql: write, probeApplied: false });
    }
  );

  it.each([
    "SELECT * FROM users",
    "SELECT 'show limit 10 records' AS msg FROM users",
    'SELECT "limit 10" AS col FROM users',
    "SELECT * FROM users -- limit 10\nWHERE active = true",
    "SELECT * FROM users -- limit 10",
    "SELECT * FROM users /* limit 10 */ WHERE active = true",
    "SELECT 'it''s limit 10' AS msg FROM users",
    "-- dbhub agent query\nSELECT * FROM users",
    "/* tag: report */ SELECT * FROM users",
    "-- one\n/* two */\n-- three\nSELECT * FROM users",
    "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent JOIN big ON true",
    "SELECT * FROM (SELECT * FROM t LIMIT 5) s",
    "WITH x AS (SELECT * FROM t LIMIT $1) SELECT * FROM x",
    "(SELECT id FROM a) UNION (SELECT id FROM b)",
    "SELECT id FROM a UNION ALL SELECT id FROM b",
  ])("appends a probe after the outer query in %j", (sql) => {
    expect(limitRows(sql, 100)).toEqual({ sql: `${sql}\nLIMIT 101`, probeApplied: true });
  });

  it.each([
    "SELECT 'limit' AS word FROM users LIMIT 10",
    "SELECT * FROM users /* show limit */ LIMIT 10",
    "SELECT * FROM users LIMIT 50",
    "SELECT * FROM users LIMIT 100",
    "SELECT * FROM users LIMIT 500, 50",
    "SELECT * FROM users LIMIT 500, 100",
    "SELECT * FROM users LIMIT -0",
    "SELECT * FROM users LIMIT - 0 OFFSET 5",
  ])("preserves the user's tighter or equal LIMIT in %j", (sql) => {
    expect(limitRows(sql, 100, "sqlite")).toEqual({ sql, probeApplied: false });
  });

  // In LIMIT offset, count the second operand is the cap. SQLite treats
  // negative counts as unlimited but still honors the offset.
  it.each([
    [";", "\nLIMIT 101;"],
    [" LIMIT 200", " LIMIT 101"],
    [" LIMIT 500, 200", " LIMIT 500, 101"],
    [" LIMIT 5, 200", " LIMIT 5, 101"],
    [" LIMIT 500,200;", " LIMIT 500,101;"],
    [" LIMIT ?, 200", " LIMIT ?, 101"],
    [" LIMIT 200 OFFSET 500", " LIMIT 101 OFFSET 500"],
    [" LIMIT -1 OFFSET 5", " LIMIT 101 OFFSET 5"],
    [" LIMIT 5, -1;", " LIMIT 5, 101;"],
  ])("preserves offsets and terminators in %s", (clause, expected) => {
    const query = "SELECT * FROM users";
    expect(limitRows(query + clause, 100, "sqlite")).toEqual({
      sql: query + expected,
      probeApplied: true,
    });
  });

  it.each([
    ["$1", "$2"],
    ["?", "?"],
    ["@p1", "@p2"],
  ])("preserves %s placeholders", (param, count) => {
    const query = `SELECT * FROM users WHERE name = ${param} LIMIT ${count}`;
    for (const semi of ["", ";"]) {
      expect(limitRows(query + semi, 100)).toEqual({
        sql: `SELECT * FROM (${query}\n) AS subq LIMIT 101${semi}`,
        probeApplied: true,
        wrapped: true,
      });
    }
  });

  it.each([
    "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
    "WITH i AS (INSERT INTO t SELECT * FROM s RETURNING *) SELECT * FROM i",
    "WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u",
    "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d AS OF SYSTEM TIME '-10s'",
  ])("leaves data-modifying CTEs alone even if parsing fails: %j", (sql) => {
    expect(limitRows(sql, 100, "postgres")).toEqual({ sql, probeApplied: false });
  });

  it.each([
    "SELECT pg_ls_dir('.')",
    "SELECT id FROM orders FOR UPDATE",
    "SELECT * FROM t AS OF SYSTEM TIME '-10s'",
    "WITH x AS (SELECT $$DELETE FROM t$$ AS s) SELECT * FROM x",
    "TABLE users",
    "VALUES (1), (2)",
  ])("limits PostgreSQL row-returning statements independently of read-only rules: %j", (sql) => {
    expect(limitRows(sql, 10, "postgres")).toEqual({ sql: `${sql}\nLIMIT 11`, probeApplied: true });
  });
});

describe("MySQL and MariaDB", () => {
  it("ignores a parenthesis in a backtick identifier", () => {
    expect(limitRows("SELECT * FROM `a(` LIMIT 500", 100, "mysql").sql).toBe(
      "SELECT * FROM `a(` LIMIT 101"
    );
  });

  it.each([
    ["SELECT id FROM t FOR UPDATE", "SELECT id FROM t LIMIT 11 FOR UPDATE"],
    ["SELECT id FROM t FOR SHARE SKIP LOCKED;", "SELECT id FROM t LIMIT 11 FOR SHARE SKIP LOCKED;"],
    [
      "SELECT id FROM t -- note\nLOCK IN SHARE MODE",
      "SELECT id FROM t -- note\nLIMIT 11 LOCK IN SHARE MODE",
    ],
    [
      "SELECT id FROM (SELECT id FROM t FOR UPDATE) AS s",
      "SELECT id FROM (SELECT id FROM t FOR UPDATE) AS s LIMIT 11",
    ],
    ["SELECT 'for update' AS s FROM t", "SELECT 'for update' AS s FROM t LIMIT 11"],
    // A numeric literal ends where the keyword starts, an identifier does not
    [
      "SELECT id FROM t WHERE id >= 1.0FOR UPDATE",
      "SELECT id FROM t WHERE id >= 1.0LIMIT 11 FOR UPDATE",
    ],
    [
      "SELECT id FROM t WHERE id >= .5FOR SHARE",
      "SELECT id FROM t WHERE id >= .5LIMIT 11 FOR SHARE",
    ],
    [
      "SELECT id FROM t WHERE id >= 1e0FOR UPDATE",
      "SELECT id FROM t WHERE id >= 1e0LIMIT 11 FOR UPDATE",
    ],
    ["SELECT t1.0for share FROM t1", "SELECT t1.0for share FROM t1 LIMIT 11"],
    [
      "SELECT /*! SQL_NO_CACHE */ id FROM t FOR UPDATE",
      "SELECT /*! SQL_NO_CACHE */ id FROM t LIMIT 11 FOR UPDATE",
    ],
  ])(
    "puts the MySQL and MariaDB LIMIT before the statement's own locking clause: %j",
    (sql, expected) => {
      for (const dialect of ["mysql", "mariadb"] as const) {
        expect(limitRows(sql, 10, dialect)).toEqual({
          sql: dialect === "mariadb" && sql.includes("FOR SHARE") ? sql : expected,
          probeApplied: true,
        });
      }
    }
  );

  it.each<[Dialect, string]>([
    ["mysql", "SELECT a.id, b.id, a.limit FROM a JOIN b ON a.id = b.a_id"],
    ["mysql", "SELECT @limit AS n, 2 AS n"],
    ["mysql", "SELECT 1_000.limit FROM 1_000"],
    ["mariadb", "SELECT 1_000.limit FROM 1_000"],
    ["mysql", "SELECT `t`.limit FROM `t`"],
  ])("appends a LIMIT after a qualified name or variable on %s: %s", (dialect, sql) => {
    expect(limitRows(sql, 100, dialect)).toEqual({ sql: sql + " LIMIT 101", probeApplied: true });
  });

  it.each<[Dialect, string]>([
    ["mariadb", "SELECT * FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY"],
    ["mysql", "SELECT a.limit FROM a LIMIT (5)"],
    ["mariadb", "SELECT t . limit, t\n.\nlimit FROM t"],
    ["mysql", "SELECT fetch first FROM t"],
    ["mysql", "SELECT fetch first, first FROM t LIMIT 200"],
  ])("caps unsupported syntax locally on %s: %s", (dialect, sql) => {
    expect(limitRows(sql, 100, dialect)).toEqual({ sql, probeApplied: true });
  });

  it.each([
    ["SELECT * FROM t LIMIT ?", "LIMIT "],
    ["SELECT * FROM t LIMIT ? OFFSET ?", "LIMIT "],
    ["SELECT * FROM t LIMIT ?, ? -- count?", ", "],
    ["SELECT '😀;' FROM t LIMIT ?; -- done", "LIMIT "],
  ])("identifies just the outer count marker for %s", (sql, before) => {
    for (const dialect of ["mysql", "mariadb"] as const) {
      expect(limitRows(sql, 10, dialect)).toEqual({
        sql,
        probeApplied: true,
        limitParameter: sql.indexOf(before) + before.length,
      });
    }
  });

  it.each([
    "SELECT id FROM t /*!80000 FOR UPDATE */",
    "SELECT id FROM t /*!80000FOR UPDATE */",
    "SELECT id FROM t /*M! WHERE id > 0 FOR UPDATE */",
    "SELECT 1 UNION SELECT 2 INTO @n",
    "SELECT * FROM t LIMIT 11",
  ])("preserves %j and checks returned rows against the cap", (sql) => {
    for (const dialect of ["mysql", "mariadb"] as const) {
      expect(limitRows(sql, 10, dialect)).toEqual({ sql, probeApplied: true });
    }
  });

  // A name can look like a write keyword too.
  // INSERT() and TRUNCATE() are functions, and FOR UPDATE is a lock.
  it.each([
    [
      "WITH c AS (SELECT 1 AS truncate) SELECT truncate FROM c",
      "WITH c AS (SELECT 1 AS truncate) SELECT truncate FROM c LIMIT 11",
    ],
    [
      "WITH c AS (SELECT 1 n) SELECT TRUNCATE(n, 0) FROM c",
      "WITH c AS (SELECT 1 n) SELECT TRUNCATE(n, 0) FROM c LIMIT 11",
    ],
    [
      "WITH c AS (SELECT 1 n) (SELECT truncate (n, 0) FROM c)",
      "WITH c AS (SELECT 1 n) (SELECT truncate (n, 0) FROM c) LIMIT 11",
    ],
    [
      "WITH c AS (SELECT 1 n) SELECT INSERT('a', 1, 1, n) FROM c",
      "WITH c AS (SELECT 1 n) SELECT INSERT('a', 1, 1, n) FROM c LIMIT 11",
    ],
    [
      "WITH c AS (SELECT 1 n) SELECT n FROM c FOR UPDATE",
      "WITH c AS (SELECT 1 n) SELECT n FROM c LIMIT 11 FOR UPDATE",
    ],
    [
      "WITH c AS (SELECT 1 n) (SELECT n FROM c) FOR  UPDATE",
      "WITH c AS (SELECT 1 n) (SELECT n FROM c) LIMIT 11 FOR  UPDATE",
    ],
  ])("limits a MySQL and MariaDB WITH query that only looks like a write: %j", (sql, expected) => {
    for (const dialect of ["mysql", "mariadb"] as const) {
      expect(limitRows(sql, 10, dialect)).toEqual({ sql: expected, probeApplied: true });
    }
  });

  it.each([
    "WITH x AS (SELECT 1) REPLACE INTO t SELECT * FROM x",
    "WITH c AS (SELECT 1 n) DELETE FROM t WHERE a IN (SELECT n FROM c)",
    "WITH c AS (SELECT 1 n) UPDATE t JOIN c ON a = n SET a = 2",
    "WITH c AS (SELECT n FROM s FOR UPDATE) UPDATE t JOIN c ON a = n SET a = 2",
  ])(
    "leaves a WITH write intact: %s",
    (sql) => {
      for (const dialect of ["mysql", "mariadb"] as const) {
        expect(limitRows(sql, 10, dialect).sql).toBe(sql);
      }
    }
  );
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
    expect(limitRows(sql, 100, "sqlserver")).toEqual({ sql, probeApplied: false });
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
    "SELECT o.\"id\" INTO OUTFILE '/tmp/orders.csv' FROM orders o",
  ])("leaves %j as written on MySQL", (sql) => {
    // probeApplied: any rows that come back are still capped.
    expect(limitRows(sql, 100, "mysql")).toEqual({ sql, probeApplied: true });
  });

  it.each([
    "INSERT IGNORE INTO t (n) VALUES (1), (2) RETURNING id",
    "REPLACE INTO t (n) VALUES (1), (2) RETURNING id",
  ])("does not cap what %j returns", (sql) => {
    expect(limitRows(sql, 1, "mariadb")).toEqual({ sql, probeApplied: false });
  });

  it.each([
    "[into] FROM t -- into x",
    "* FROM t\nINSERT INTO log VALUES (1)",
    "* FROM t MERGE INTO u USING s ON 1=1 WHEN MATCHED THEN DELETE;",
  ])("distinguishes columns and subsequent T-SQL statements from SELECT INTO in %j", (tail) => {
    expect(limitRows(`SELECT ${tail}`, 5, "sqlserver").sql).toBe(`SELECT TOP 6 ${tail}`);
  });

  it.each([
    "t.into",
    "t. into",
    "t1. into",
    '"t". into',
    "col1into",
    ":into",
    "col1e5into",
    "t.1e5into",
    "@1e5into",
    ":1e5into",
    "?1e5into",
  ])("recognizes %s as a name or parameter", (column) => {
    const sql = `SELECT ${column} FROM t`;
    expect(limitRows(sql, 5, "sqlite").sql).toBe(`${sql}\nLIMIT 6`);
  });
});

describe("Oracle fetch cap", () => {
  it("leaves an uncapped query alone", () => {
    expect(limitOracleRows("SELECT 1 FROM dual", undefined)).toBe("SELECT 1 FROM dual");
  });

  it.each([
    "SELECT * FROM users",
    "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id",
    "WITH x AS (SELECT q'[DELETE FROM t]' AS s FROM dual) SELECT * FROM x",
    "SELECT 'for update' AS s FROM dual",
    "WITH function AS (SELECT 1 a FROM dual) SELECT a FROM function",
  ])("wraps the entire query and drops any trailing semicolon in %s", (sql) => {
    const expected = `SELECT * FROM (${sql}\n) FETCH FIRST 10 ROWS ONLY`;
    expect(limitOracleRows(sql, 10)).toBe(expected);
    expect(limitOracleRows(sql + ";", 10)).toBe(expected);
  });

  it.each([
    "UPDATE users SET active = 1",
    "SELECT * FROM users WHERE id = 1 FOR UPDATE",
    "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM t",
  ])("leaves the cap to the driver for %s", (sql) => {
    expect(limitOracleRows(sql, 10)).toBe(sql);
  });
});

describe("SQL Server TOP and OFFSET", () => {
  it.each([
    "SELECT TOP 50 * FROM users",
    "SELECT TOP 100 * FROM users",
    "SELECT TOP (3) name FROM users ORDER BY name",
    "SELECT TOP(3) name FROM users ORDER BY name",
    "SELECT TOP ( 3 ) name FROM users ORDER BY name",
    "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH FIRST 3 ROWS ONLY",
    "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 3 ROWS ONLY",
    "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY",
    "WITH d AS (DELETE FROM t OUTPUT deleted.*) SELECT * FROM d",
    "SELECT id FROM users FOR JSON PATH",
    "SELECT id FROM users FOR XML AUTO",
  ])("leaves bounded queries, writes and whole documents unchanged: %j", (sql) => {
    expect(limitRows(sql, 100, "sqlserver")).toEqual({ sql, probeApplied: false });
  });

  it.each([
    ["SELECT * FROM users", "SELECT TOP 101 * FROM users"],
    ["SELECT TOP 200 * FROM users", "SELECT TOP 101 * FROM users"],
    ["SELECT DISTINCT status FROM orders", "SELECT DISTINCT TOP 101 status FROM orders"],
    ["SELECT ALL status FROM orders", "SELECT ALL TOP 101 status FROM orders"],
    [
      "WITH x AS (SELECT TOP 5 id FROM t) SELECT * FROM x",
      "WITH x AS (SELECT TOP 5 id FROM t) SELECT TOP 101 * FROM x",
    ],
    [
      "WITH x AS (SELECT [delete] FROM t) SELECT * FROM x",
      "WITH x AS (SELECT [delete] FROM t) SELECT TOP 101 * FROM x",
    ],
    [
      "SELECT (SELECT id FROM t FOR XML PATH('')) AS x",
      "SELECT TOP 101 (SELECT id FROM t FOR XML PATH('')) AS x",
    ],
    [
      "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 3000 ROWS ONLY",
      "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY",
    ],
    [
      "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 1000 ROWS ONLY",
      "SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY",
    ],
    ["-- tag\nSELECT * FROM users", "-- tag\nSELECT TOP 101 * FROM users"],
    [
      ";WITH x AS (SELECT id FROM t) SELECT * FROM x",
      ";WITH x AS (SELECT id FROM t) SELECT TOP 101 * FROM x",
    ],
    [
      "WITH x AS (SELECT id FROM t) SELECT * FROM x INNER MERGE JOIN u ON x.id = u.id",
      "WITH x AS (SELECT id FROM t) SELECT TOP 101 * FROM x INNER MERGE JOIN u ON x.id = u.id",
    ],
    [
      "WITH x AS (SELECT id FROM t) SELECT id FROM x UNION SELECT id FROM u OPTION (MERGE UNION)",
      "WITH x AS (SELECT id FROM t) SELECT TOP 101 * FROM (SELECT id FROM x UNION SELECT id FROM u\n) AS subq OPTION (MERGE UNION)",
    ],
    [
      "WITH q AS (SELECT DISTINCT a FROM t) SELECT DISTINCT * FROM q",
      "WITH q AS (SELECT DISTINCT a FROM t) SELECT DISTINCT TOP 101 * FROM q",
    ],
    ["SELECT all_users FROM t", "SELECT TOP 101 all_users FROM t"],
    ["SELECT 'top (3)' AS s FROM t", "SELECT TOP 101 'top (3)' AS s FROM t"],
    ["SELECT 'union all' AS msg FROM users", "SELECT TOP 101 'union all' AS msg FROM users"],
    ["SELECT TOP (3000) name FROM users", "SELECT TOP 101 name FROM users"],
    ["SELECT DISTINCT TOP 3000 name FROM users", "SELECT DISTINCT TOP 101 name FROM users"],
    [
      "SELECT name FROM users ORDER BY name OFFSET 10 ROWS;",
      "SELECT name FROM users ORDER BY name OFFSET 10 ROWS FETCH NEXT 101 ROWS ONLY;",
    ],
    [
      "SELECT * FROM (SELECT name FROM users ORDER BY name OFFSET 5 ROWS) AS t",
      "SELECT TOP 101 * FROM (SELECT name FROM users ORDER BY name OFFSET 5 ROWS) AS t",
    ],
  ])("caps the outer query in %j", (sql, expected) => {
    expect(limitRows(sql, 100, "sqlserver")).toEqual({ sql: expected, probeApplied: true });
  });

  it.each([
    "SELECT TOP 1 WITH TIES id FROM orders ORDER BY discount",
    "SELECT TOP 1 PERCENT id FROM orders",
    "SELECT TOP (@p1) id FROM orders",
    "SELECT TOP(1)PERCENT x FROM t",
    "SELECT TOP(1)WITH TIES x FROM t ORDER BY x",
    "SELECT TOP 2 id FROM a UNION ALL SELECT id FROM b",
    "SELECT 1 AS dbhub_row_cap_probe\nUNION ALL SELECT 2\nUNION ALL SELECT 3\nUNION ALL SELECT 4",
    "SELECT id FROM a INTERSECT SELECT id FROM b",
    "SELECT id FROM a EXCEPT SELECT id FROM b",
    "SELECT TOP 50 id FROM a UNION ALL SELECT id FROM b",
    "SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM a UNION ALL SELECT id, ROW_NUMBER() OVER (ORDER BY id) FROM b",
    // OFFSET requires its ORDER BY inside the derived table (#453).
    "SELECT name FROM users ORDER BY name OFFSET 0 ROWS FETCH NEXT @p1 ROWS ONLY",
    "SELECT name FROM users ORDER BY name OFFSET @p1 * 2 ROWS",
    "SELECT x FROM t ORDER BY x OFFSET 0 ROWS FETCH NEXT (@p1) ROWS ONLY",
    "SELECT TOP (COALESCE(NULLIF(@p, 0), 10)) x FROM t",
  ])("wraps the entire query %j", (sql) => {
    expect(limitRows(sql, 100, "sqlserver")).toEqual({
      sql: `SELECT TOP 101 * FROM (${sql}\n) AS subq`,
      probeApplied: true,
    });
  });

  it("tightens the outer TOP without rewrapping a nested UNION", () => {
    const derived = "(SELECT id FROM a UNION ALL SELECT id FROM b) AS t";
    expect(limitRows(`SELECT TOP 50 * FROM ${derived}`, 5, "sqlserver").sql).toBe(
      `SELECT TOP 6 * FROM ${derived}`
    );
  });

  it.each([
    ["WITH x AS (SELECT id FROM t)", "SELECT id FROM x UNION ALL SELECT id FROM y"],
    ["WITH q AS (SELECT id FROM orders)", "SELECT TOP 10 PERCENT id FROM q"],
  ])("keeps %j outside the derived table", (cte, query) => {
    expect(limitRows(`${cte} ${query}`, 100, "sqlserver").sql).toBe(
      `${cte} SELECT TOP 101 * FROM (${query}\n) AS subq`
    );
  });

  // A top-level ORDER BY on a UNION, OPTION and the terminator belong
  // outside the wrapper. A parameterized TOP keeps its own ORDER BY.
  const union = "SELECT id FROM a UNION ALL SELECT id FROM b";
  const top = "SELECT TOP (@p1) id FROM orders ORDER BY id";
  it.each([
    [union, ";"],
    [union, " ORDER BY id"],
    [union, " OPTION (MAXDOP 1)"],
    [union, " ORDER BY id OPTION (MAXDOP 1)"],
    [top, ";"],
    ["SELECT TOP (@p1) x FROM t ORDER BY x", " OPTION (RECOMPILE);"],
  ])("wraps %j keeping %j outside", (query, suffix) => {
    expect(limitRows(query + suffix, 100, "sqlserver").sql).toBe(
      `SELECT TOP 101 * FROM (${query}\n) AS subq${suffix}`
    );
  });
});

describe("flagTruncation", () => {
  it("drops the probe row and reports the number of visible rows", () => {
    const result = { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], rowCount: 3 };
    flagTruncation(result, 2, true);
    expect(result).toStrictEqual({ rows: [{ id: 1 }, { id: 2 }], rowCount: 2, truncated: true });
  });

  it.each([
    ["the result fits exactly", 3, true],
    ["the probe was skipped", 2, false],
    ["there is no cap", undefined, true],
  ])("leaves the result untouched when %s", (_, maxRows, probeApplied) => {
    const result = { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], rowCount: 3 };
    flagTruncation(result, maxRows, probeApplied);
    expect(result).toStrictEqual({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }], rowCount: 3 });
  });
});

describe("top-level LIMIT and FETCH clauses", () => {
  it("tightens the outer LIMIT and leaves the CTE alone", () => {
    const query = "WITH recent AS (SELECT * FROM orders LIMIT 5) SELECT * FROM recent";
    expect(limitRows(query + " LIMIT 500", 100).sql).toBe(query + " LIMIT 101");
  });

  it.each([
    "SELECT * FROM users ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
    "SELECT * FROM users LIMIT 5, -1",
  ])("retains a semicolon when wrapping %s", (sql) => {
    expect(limitRows(sql + ";", 100)).toEqual({
      sql: `SELECT * FROM (${sql}\n) AS subq LIMIT 101;`,
      wrapped: true,
      probeApplied: true,
    });
  });

  // Keep the inner query intact when the row count cannot be tightened in place.
  it.each<[Dialect, string]>([
    [undefined, "SELECT * FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY"],
    ["postgres", "SELECT * FROM users ORDER BY id FETCH FIRST 5 ROWS ONLY"],
    [undefined, "SELECT * FROM users LIMIT ALL"],
    [undefined, "SELECT * FROM users LIMIT ? -- cap"],
    [undefined, "SELECT * FROM users LIMIT 500, ?"],
    [undefined, "SELECT * FROM users LIMIT 5, :count"],
    [undefined, "SELECT * FROM users ORDER BY id LIMIT -1 OFFSET 5"],
    [undefined, "WITH recent AS (SELECT * FROM orders) SELECT * FROM recent LIMIT $1"],
    ["sqlite", "SELECT * FROM users LIMIT 1 + 100"],
    ["sqlite", "SELECT * FROM users LIMIT -1, 1 + 100"],
    ["sqlite", "SELECT * FROM users LIMIT -1 = -1"],
    ["sqlite", "SELECT * FROM users LIMIT 500 IS 500"],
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
    ["sqlite", "SELECT :limit AS m FROM t LIMIT :n"],
    ["sqlite", "SELECT 1 LIMIT -(1)"],
    ["sqlite", "SELECT 1 LIMIT -:n"],
    ["sqlite", "SELECT 1 LIMIT '1'"],
    ["sqlite", "SELECT 1 LIMIT?"],
    ["sqlite", "SELECT 1 LIMIT-1"],
    // SQLite forbids LIMIT after a final VALUES clause.
    ["sqlite", "SELECT id FROM t UNION VALUES (99)"],
    ["sqlite", "WITH x AS (SELECT 1) VALUES (1), (2)"],
    ["sqlite", "SELECT 1 UNION ALL \uFEFFVALUES(2)"],
  ])("wraps on %s: %s", (dialect, sql) => {
    expect(limitRows(sql, 100, dialect)).toEqual({
      sql: `SELECT * FROM (${sql}\n) AS subq LIMIT 101`,
      probeApplied: true,
      wrapped: true,
    });
  });

  // PostgreSQL rejects a second LIMIT after the parentheses ("multiple LIMIT clauses not allowed").
  it.each([
    ["(SELECT * FROM t LIMIT 5)", "(SELECT * FROM t LIMIT 5)"],
    ["(SELECT * FROM t LIMIT 500)", "(SELECT * FROM t LIMIT 101)"],
    ["( ( SELECT * FROM t LIMIT 500 ) ) ; -- all", "( ( SELECT * FROM t LIMIT 101 ) ) ; -- all"],
    ["((SELECT * FROM t) LIMIT 500)", "((SELECT * FROM t) LIMIT 101)"],
    [
      "(SELECT * FROM t LIMIT $1)",
      "SELECT * FROM ((SELECT * FROM t LIMIT $1)\n) AS subq LIMIT 101",
    ],
    [
      "(SELECT * FROM t FETCH FIRST 5 ROWS ONLY)",
      "SELECT * FROM ((SELECT * FROM t FETCH FIRST 5 ROWS ONLY)\n) AS subq LIMIT 101",
    ],
    ["(SELECT * FROM t)", "(SELECT * FROM t)\nLIMIT 101"],
    [
      "(SELECT 1 LIMIT 5) UNION (SELECT 2 LIMIT 5)",
      "(SELECT 1 LIMIT 5) UNION (SELECT 2 LIMIT 5)\nLIMIT 101",
    ],
  ])("uses the LIMIT inside parentheses around the whole statement: %s", (sql, expected) => {
    const capped = limitRows(sql, 100, "postgres").sql;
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
    expect(isPostgresSelect(`${sql}\nLIMIT 101`)).toBeNull();

    const capped = limitRows(sql, 100, "postgres");
    expect(isPostgresSelect(capped.sql)).toBe(true);
    expect(capped).toEqual({
      sql: `SELECT * FROM (${sql}\n) AS subq LIMIT 101`,
      probeApplied: true,
      wrapped: true,
    });
  });

  it("leaves standalone SQLite VALUES alone", () => {
    const sql = "VALUES (99)";
    expect(limitRows(sql, 100, "sqlite")).toEqual({ sql, probeApplied: false });
  });

  // A nested clause, qualified column, parameter or alias leaves the outer query uncapped.
  it.each<[Dialect, string]>([
    [undefined, "WITH x AS (SELECT * FROM t FETCH FIRST 5 ROWS ONLY) SELECT * FROM x"],
    ["postgres", "SELECT * FROM t WHERE note = 'limit'"],
    ["postgres", "SELECT fetch_limit FROM t ORDER BY 1"],
    ["postgres", "SELECT * FROM (SELECT * FROM t LIMIT 5) s"],
    ["postgres", "(SELECT * FROM t) ORDER BY 1"],
    ["postgres", "SELECT a.limit FROM a"],
    ["postgres", "SELECT 1 AS limit"],
    ["sqlite", "SELECT 1 UNION VALUES (2) UNION SELECT 3"],
    ["sqlite", "WITH x(n) AS (VALUES (1), (2)) SELECT n FROM x"],
    ["sqlite", "SELECT 'values' AS \"values\""],
    ["sqlite", "SELECT x$values FROM t"],
    ["sqlite", "SELECT :values, @values, $values"],
    ["sqlite", "SELECT x\uFEFFvalues FROM t"],
    ["sqlite", "SELECT :limit AS n, 2 AS n"],
    ["sqlite", "SELECT $limit AS n, 2 AS n"],
    ["sqlite", "SELECT 1 AS limit$1, 2 AS n, 3 AS n"],
    ["sqlite", "SELECT 1 AS limit字, 2 AS 字limit, 3 AS n"],
    ["sqlite", "SELECT 1 AS x\uFEFFlimit, 2 AS limit\uFEFFx, 3 AS n"],
    ["postgres", "SELECT 1 AS \uFEFFlimit, 2 AS n"],
    ["postgres", "SELECT limit$1 FROM t"],
    ["sqlite", "SELECT t1.limit FROM t1"],
    ["postgres", "SELECT t1_000.limit FROM t1_000"],
    ["postgres", 'SELECT "t".limit FROM "t"'],
  ])("appends on %s: %s", (dialect, sql) => {
    expect(limitRows(sql, 100, dialect)).toEqual({
      sql: `${sql}\nLIMIT 101`,
      probeApplied: true,
    });
  });

  it.each<[Dialect, string]>([
    [undefined, "SELECT * FROM users LIMIT  \n "],
    [undefined, "SELECT * FROM (SELECT * FROM t LIMIT ALL) a LIMIT "],
    ["sqlite", "SELECT 1_000. LIMIT "],
    ["sqlite", "SELECT 1 \uFEFFLIMIT "],
    ["postgres", "SELECT 1_000. LIMIT "],
    [undefined, "SELECT 1_000. LIMIT "],
    ["mysql", "SELECT a.id, b.id, a.limit FROM a JOIN b ON a.id = b.a_id LIMIT "],
    ["sqlite", "SELECT fetch first, first FROM t LIMIT "],
  ])("tightens the literal count on %s: %s", (dialect, prefix) => {
    const sql = `${prefix}200`;
    expect(limitRows(sql, 100, dialect)).toEqual({
      sql: `${prefix}101`,
      probeApplied: true,
    });
  });
});
