import { describe, it, expect } from "vitest";
import path from "path";
import {
  buildDuckdbDSN,
  duckdbDsnDatabase,
  isDuckdbRemoteTarget,
  normalizeDuckdbDsn,
  parseDuckdbDsn,
} from "../duckdb-dsn.js";
import { obfuscateDSNPassword, parseConnectionInfoFromDSN } from "../dsn-obfuscate.js";
import { hasDuckdbFileReference, isReadOnlySQL } from "../allowed-keywords.js";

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
    expect(parseDuckdbDsn("duckdb://md:my_db?token=abc")).toEqual({
      kind: "remote",
      target: "md:my_db",
      scheme: "md",
      alias: "my_db",
      readOnlyOnly: false,
      token: "abc",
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
    expect(() => parseDuckdbDsn("duckdb://md:db?tokn=x")).toThrow(/unknown DuckDB DSN parameter 'tokn'/);
    expect(() => parseDuckdbDsn("duckdb:///app.duckdb?token=x")).toThrow(/only apply to a remote target/);
    expect(() => parseDuckdbDsn("duckdb://quack:h?alias=a-b")).toThrow(/plain identifier/);
    expect(() => parseDuckdbDsn("sqlite:///x.db")).toThrow(/not a DuckDB DSN/);
  });

  it("normalizes a relative path and leaves remote targets alone", () => {
    expect(normalizeDuckdbDsn("duckdb:///./x.duckdb", "/base")).toBe(
      buildDuckdbDSN(path.resolve("/base", "x.duckdb"))
    );
    expect(normalizeDuckdbDsn("duckdb://md:db?token=x")).toBe("duckdb://md:db?token=x");
  });

  it("builds DSNs from a TOML database value", () => {
    expect(buildDuckdbDSN("/data/x.duckdb")).toBe("duckdb:///data/x.duckdb");
    expect(buildDuckdbDSN(":memory:")).toBe("duckdb:///:memory:");
    expect(buildDuckdbDSN("md:my_db")).toBe("duckdb://md:my_db");
    expect(isDuckdbRemoteTarget("C:/x.duckdb")).toBe(false);
    expect(isDuckdbRemoteTarget("quack:host:9494")).toBe(true);
  });

  it("masks the token and reports the database for display", () => {
    expect(obfuscateDSNPassword("duckdb://md:my_db?token=supersecret")).toBe("duckdb://md:my_db?token=********");
    expect(obfuscateDSNPassword("duckdb:///x.duckdb")).toBe("duckdb:///x.duckdb");
    expect(parseConnectionInfoFromDSN("duckdb://quack:h:9494?token=t")).toEqual({
      type: "duckdb",
      database: "quack:h:9494",
    });
    expect(duckdbDsnDatabase("duckdb:///:memory:")).toBe(":memory:");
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
  ])("allows %s", (sql) => {
    expect(isReadOnlySQL(sql, "duckdb")).toBe(true);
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
  ])("refuses %s", (sql) => {
    expect(isReadOnlySQL(sql, "duckdb")).toBe(false);
  });

  it("does not take a string passed to a FROM-clause function for a file", () => {
    expect(hasDuckdbFileReference("SELECT * FROM generate_series(1, 3, 'x')")).toBe(false);
    expect(hasDuckdbFileReference("SELECT * FROM t -- FROM 'x.csv'")).toBe(false);
  });
});
