import { describe, it, expect } from "vitest";
import path from "path";
import {
  buildDuckdbDSN,
  duckdbDsnDatabase,
  isDuckdbRemoteTarget,
  normalizeDuckdbDsn,
  parseDuckdbDsn,
  redactDuckdbTarget,
} from "../duckdb-dsn.js";
import { obfuscateDSNPassword, parseConnectionInfoFromDSN } from "../dsn-obfuscate.js";
import { hasDuckdbFileReference, classifyByKeywords } from "../allowed-keywords.js";

describe("parseDuckdbDsn", () => {
  it("reads local paths with the SQLite rules", () => {
    expect(parseDuckdbDsn("duckdb:///:memory:")).toEqual({ kind: "memory" });
    expect(parseDuckdbDsn("duckdb:///data/app.duckdb")).toEqual({ kind: "file", path: "/data/app.duckdb" });
    expect(parseDuckdbDsn("duckdb:///./app.duckdb", "/base")).toEqual({
      kind: "file",
      path: path.resolve("/base", "app.duckdb"),
    });
    expect(parseDuckdbDsn("duckdb:///C:/app.duckdb")).toEqual({ kind: "file", path: "C:/app.duckdb" });
  });

  it("reads any scheme after duckdb:// as a target for DuckDB's ATTACH", () => {
    expect(parseDuckdbDsn("duckdb://ducklake:my_lake.ducklake?alias=lake")).toEqual({
      kind: "remote",
      target: "ducklake:my_lake.ducklake",
      scheme: "ducklake",
      alias: "lake",
      readOnlyOnly: false,
      token: undefined,
    });
    expect(parseDuckdbDsn("duckdb://quack:localhost:9494?token=t")).toMatchObject({
      target: "quack:localhost:9494",
      scheme: "quack",
      alias: "remote",
      token: "t",
    });
    expect(parseDuckdbDsn("duckdb://s3://bucket/db.duckdb")).toMatchObject({
      target: "s3://bucket/db.duckdb",
      readOnlyOnly: true,
    });
    expect(parseDuckdbDsn("duckdb://https://host/db.duckdb?alias=web")).toMatchObject({
      alias: "web",
      readOnlyOnly: true,
    });
    expect(parseDuckdbDsn("duckdb://ducklake:metadata.ducklake")).toMatchObject({ scheme: "ducklake" });
  });

  it("rejects unknown parameters, parameters on a local file, and odd aliases", () => {
    expect(() => parseDuckdbDsn("duckdb://quack:h?tokn=x")).toThrow(/unknown DuckDB DSN parameter 'tokn'/);
    expect(() => parseDuckdbDsn("duckdb:///app.duckdb?token=x")).toThrow(/only apply to a remote target/);
    expect(() => parseDuckdbDsn("duckdb://quack:h?alias=a-b")).toThrow(/plain identifier/);
    expect(() => parseDuckdbDsn("sqlite:///x.db")).toThrow(/not a DuckDB DSN/);
  });

  it("normalizes a relative path and leaves remote targets alone", () => {
    expect(normalizeDuckdbDsn("duckdb:///./x.duckdb", "/base")).toBe(
      buildDuckdbDSN(path.resolve("/base", "x.duckdb"))
    );
    expect(normalizeDuckdbDsn("duckdb://quack:h:9494?token=x")).toBe("duckdb://quack:h:9494?token=x");
  });

  it("builds DSNs from a TOML database value", () => {
    expect(buildDuckdbDSN("/data/x.duckdb")).toBe("duckdb:///data/x.duckdb");
    expect(buildDuckdbDSN(":memory:")).toBe("duckdb:///:memory:");
    expect(buildDuckdbDSN("quack:h:9494")).toBe("duckdb://quack:h:9494");
    expect(isDuckdbRemoteTarget("C:/x.duckdb")).toBe(false);
    expect(isDuckdbRemoteTarget("quack:host:9494")).toBe(true);
  });

  it("masks the token and reports the database for display", () => {
    expect(obfuscateDSNPassword("duckdb://quack:h:9494?token=supersecret")).toBe("duckdb://quack:h:9494?token=********");
    expect(obfuscateDSNPassword("duckdb:///x.duckdb")).toBe("duckdb:///x.duckdb");
    expect(parseConnectionInfoFromDSN("duckdb://quack:h:9494?token=t")).toEqual({
      type: "duckdb",
      database: "quack:h:9494",
    });
    expect(duckdbDsnDatabase("duckdb:///:memory:")).toBe(":memory:");
  });
});

describe("DuckDB DSN credentials and escaping", () => {
  it("rejects an empty token", () => {
    expect(() => parseDuckdbDsn("duckdb://quack:h:9494?token=")).toThrow(/'token' is empty/);
    expect(() => parseDuckdbDsn("duckdb://quack:h:9494?token")).toThrow(/'token' is empty/);
  });

  it("rejects MotherDuck targets", () => {
    expect(() => parseDuckdbDsn("duckdb://md:my_db")).toThrow(/MotherDuck \(md:\) targets are not supported/);
    expect(() => parseDuckdbDsn("duckdb://MD:my_db")).toThrow(/not supported/);
    expect(() => parseDuckdbDsn("duckdb://motherduck:my_db")).toThrow(/not supported/);
  });

  it("rejects a token on a scheme that does not use one", () => {
    expect(() => parseDuckdbDsn("duckdb://https://h/db.duckdb?token=abc")).toThrow(/not used by https/);
    expect(parseDuckdbDsn("duckdb://quack:h:9494?token=abc")).toMatchObject({ token: "abc" });
  });

  it("escapes a TOML remote target so it reaches ATTACH as written", () => {
    const signed = "https://h/db.duckdb?X-Amz-Signature=abc%2Fdef&x=1";
    expect(parseDuckdbDsn(buildDuckdbDSN(signed))).toMatchObject({ kind: "remote", target: signed });
    expect(parseDuckdbDsn(buildDuckdbDSN("s3://b/100%.duckdb"))).toMatchObject({ target: "s3://b/100%.duckdb" });
    expect(() => parseDuckdbDsn("duckdb://s3://b/100%.duckdb")).toThrow(/percent escape/);
  });

  it("masks credentials inside a remote target", () => {
    expect(redactDuckdbTarget("https://user:pw@h/db.duckdb")).toBe("https://user:********@h/db.duckdb");
    expect(redactDuckdbTarget("https://h/db.duckdb?X-Amz-Signature=abc&x=1")).toBe(
      "https://h/db.duckdb?X-Amz-Signature=********&x=1"
    );
    expect(redactDuckdbTarget("ducklake:postgres:dbname=lake password=hunter2 host=h")).toBe(
      "ducklake:postgres:dbname=lake password=******** host=h"
    );
    expect(redactDuckdbTarget("s3://b/x.duckdb?session_token=t")).toBe("s3://b/x.duckdb?session_token=********");
    expect(
      parseConnectionInfoFromDSN("duckdb://https://h/x.duckdb%3Fsig=s3cret")
    ).toEqual({ type: "duckdb", database: "https://h/x.duckdb?sig=********" });
  });

  it("masks userinfo through the last @ and whole connection-string values", () => {
    expect(redactDuckdbTarget("https://u:p@secret@h/a@b.duckdb")).toBe("https://u:********@h/a@b.duckdb");
    expect(redactDuckdbTarget("ducklake:postgres:dbname=x password='it\\'s a secret' host=h")).toBe(
      "ducklake:postgres:dbname=x password=******** host=h"
    );
    expect(redactDuckdbTarget("ducklake:postgres:password=a&b;c host=h")).toBe(
      "ducklake:postgres:password=******** host=h"
    );
  });

  it("masks credentials in a body read as a local path", () => {
    expect(obfuscateDSNPassword("duckdb:///https://user:secret@host/db.duckdb")).not.toMatch(/secret/);
    expect(duckdbDsnDatabase("duckdb:///https://user:secret@host/db.duckdb")).not.toMatch(/secret/);
    expect(redactDuckdbTarget("/tmp/https:/user:secret@host/db")).toBe("/tmp/https:/user:********@host/db");
    expect(redactDuckdbTarget("C:\\tmp\\https:\\user:secret@host\\db")).toBe("C:\\tmp\\https:\\user:********@host\\db");
  });

  it("masks a userinfo that has no password", () => {
    expect(redactDuckdbTarget("https://TOKEN@host/db.duckdb")).toBe("https://********@host/db.duckdb");
  });

  it("shows nothing of a target it cannot decode", () => {
    expect(obfuscateDSNPassword("duckdb://s3://b/x%3Fsession_token=SECRET%Q")).toBe("duckdb://********");
    expect(duckdbDsnDatabase("duckdb://s3://b/x%3Fsession_token=SECRET%Q")).toBe("********");
    expect(obfuscateDSNPassword("duckdb:https://user:pass@host/db")).toBe("<redacted DSN>");
  });

  it("keeps a literal + in a token", () => {
    expect(parseDuckdbDsn("duckdb://quack:h:9494?token=ab+c/d=")).toMatchObject({ token: "ab+c/d=" });
  });

  it("decodes parameter names before masking", () => {
    expect(obfuscateDSNPassword("duckdb://quack:h?to%6ben=example-secret")).toBe("duckdb://quack:h?to%6ben=********");
    expect(obfuscateDSNPassword("duckdb://https:%2F%2Fu:p@h%2Fx.duckdb")).toBe(
      "duckdb://https://u:********@h/x.duckdb"
    );
  });
});

describe("DuckDB read-only classification", () => {
  it.each([
    "SELECT 1",
    "FROM t",
    "FROM t SELECT count(*)",
    "SUMMARIZE t",
    "DESCRIBE t",
    "SHOW TABLES",
    "PIVOT t ON x",
    "EXPLAIN SELECT 1",
    "SELECT * FROM range(1, 3) r, (SELECT 'x') s",
    "SELECT 'a', 'b' FROM t WHERE x = 'y'",
    'SELECT * FROM "my table"',
    "SELECT * FROM t1 JOIN t2 ON t1.a = 'x'",
    "SELECT EXTRACT(YEAR FROM '2024-01-01'::DATE)",
    "SELECT substring('abc' FROM 2), trim(BOTH 'x' FROM 'xax')",
    "SELECT * FROM t WHERE a IS DISTINCT FROM 'x'",
    "SELECT * FROM t WHERE a IS NOT DISTINCT FROM 'x'",
    "SELECT * FROM t PIVOT (sum(x) FOR y IN ('a', 'b'))",
    "SELECT tags[1:2] FROM t",
    "SELECT * FROM t1 JOIN t2 ON ['a', 'b'] = ['a', 'b']",
    "SELECT * FROM t1 JOIN t2 ON {'k': 'a', 'v': 'b'} = t2.s",
    "SELECT * FROM (SELECT 'x' AS a) s",
    "TABLE t",
    "DESC t",
    "PIVOT_WIDER t ON x",
    "PIVOT_LONGER t ON a, b INTO NAME k VALUE v",
    "SELECT * FROM (UNPIVOT t ON a, b INTO NAME k VALUE v)",
    "SELECT x::INT, '1'::INT FROM t",
    "SELECT * FROM t1 AS a JOIN t2 AS b ON a.id = b.id",
    "WITH c AS (SELECT 1 AS x, 2 AS y) PIVOT c ON x USING sum(y)",
    "SELECT * FROM t PIVOT (sum(y) FOR x IN ('a', 'b'))",
    "SELECT * FROM café: t",
    "SELECT 1 UNION ALL BY NAME PIVOT t ON x USING sum(y)",
  ])("allows %s", (sql) => {
    expect(classifyByKeywords(sql, "duckdb") === "read").toBe(true);
  });

  it.each([
    "INSERT INTO t VALUES (1)",
    "COPY t TO 'out.csv'",
    "SET threads = 1",
    "ATTACH 'x.duckdb'",
    "INSTALL httpfs",
    "LOAD httpfs",
    "WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a",
    "EXPLAIN ANALYZE DELETE FROM t",
    "SELECT * FROM read_csv('x.csv')",
    "SELECT * FROM read_parquet('s3://b/x.parquet')",
    "SELECT getenv('HOME')",
    "SELECT * FROM query('SELECT 1')",
    "SELECT * FROM 'data.csv'",
    "FROM 'data.parquet'",
    "SELECT * FROM t, '/etc/hosts'",
    "SELECT * FROM t JOIN 's3://bucket/x.parquet' USING (id)",
    'SELECT * FROM "data.csv"',
    'SELECT * FROM "/etc/hosts"',
    "SELECT * FROM read_avro('x.avro')",
    "SELECT * FROM st_readosm('x.osm.pbf')",
    "SELECT * FROM bigquery_scan('p.d.t')",
    `SELECT * FROM "read_text"('/etc/hosts')`,
    `SELECT * FROM main."READ_TEXT"('/etc/hosts')`,
    "SELECT * FROM t1 JOIN t2 ON true, 'data.csv'",
    "SELECT * FROM t1 JOIN t2 USING (id), 'data.csv'",
    "SELECT * FROM t PIVOT (sum(x) FOR y IN ('a')), 'data.csv'",
    "SUMMARIZE 'data.csv'",
    "DESCRIBE 'data.csv'",
    "PIVOT 'data.csv' ON x USING sum(y)",
    "UNPIVOT 'data.csv' ON a, b INTO NAME k VALUE v",
    "SELECT * FROM (SUMMARIZE 'data.csv')",
    "SELECT 1; SUMMARIZE 'data.csv'",
    "SELECT json_execute_serialized_sql('{}')",
    `SELECT "json_execute_serialized_sql"('{}')`,
    `SELECT * FROM "postgres_scan_pushdown"('dbname=x', 'public', 't')`,
    "SELECT * FROM (t CROSS JOIN 'data.csv')",
    "SELECT * FROM (t JOIN (u CROSS JOIN 'data.csv') ON true)",
    "SELECT 1 UNION ALL TABLE 'data.csv'",
    "SUMMARIZE TABLE 'data.csv'",
    "SELECT * FROM file_alias: 'data.csv'",
    "SELECT * FROM é: '/tmp/report.csv'",
    "SELECT * FROM t, 表名: 'data.csv'",
    "SELECT * FROM\u00a0é: 'data.csv'",
    `SELECT * FROM "file alias": 'data.csv'`,
    "SELECT * FROM t, f: '/etc/hosts'",
    "WITH a AS ((SELECT 1) UNION ALL SELECT * FROM 'data.csv') SELECT * FROM a",
    "SELECT * FROM ((SELECT 1) UNION ALL (FROM 'data.csv'))",
    "WITH c AS (SELECT 1) PIVOT 'data.csv' ON x USING sum(y)",
    "WITH c AS MATERIALIZED (SELECT 1), d AS (SELECT 2) UNPIVOT 'data.csv' ON a INTO NAME k VALUE v",
    "SELECT 1 UNION ALL PIVOT 'data.csv' ON x USING sum(y)",
    "SELECT 1 UNION PIVOT 'data.csv' ON x USING sum(y)",
    "SELECT 1 UNION BY NAME PIVOT 'data.csv' ON x USING sum(y)",
    "SELECT 1 UNION ALL BY NAME UNPIVOT 'data.csv' ON a INTO NAME k VALUE v",
    "SELECT 1 UNION DISTINCT BY /* comment */ NAME PIVOT 'data.csv' ON x USING sum(y)",
    "SELECT 1 EXCEPT DISTINCT UNPIVOT 'data.csv' ON a INTO NAME k VALUE v",
    "SUMMARIZE PIVOT 'data.csv' ON x USING sum(y)",
    "EXPLAIN ANALYSE SUMMARIZE 'data.csv'",
    "SELECT * FROM -- note\rread_text('/etc/hosts')",
  ])("refuses %s", (sql) => {
    expect(classifyByKeywords(sql, "duckdb") === "read").toBe(false);
  });

  it("does not take a string passed to a FROM-clause function for a file", () => {
    expect(hasDuckdbFileReference("SELECT * FROM generate_series(1, 3, 'x')")).toBe(false);
    expect(hasDuckdbFileReference("SELECT * FROM t -- FROM 'x.csv'")).toBe(false);
  });
});
