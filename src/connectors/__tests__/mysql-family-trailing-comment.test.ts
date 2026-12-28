import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeMysqlProbe } from "./shared/fake-mysql-probe.js";

/**
 * A comment after the last `;` must not count as a statement.
 *
 * The splitter returns such a comment as a piece of its own. Sent on to the
 * server, MySQL and MariaDB answer it with an OK packet (a comment-only query is
 * not an error), so a single SELECT came back as two result sets, the second
 * one empty. The comment is left out of what is sent; the statement's `;` stays.
 */

// Answers like a server with multipleStatements on: one result per
// `;`-separated piece, an OK packet for a piece holding only a comment. A
// single result comes back on its own, a batch as one entry per statement.
// (The SQL in these tests has no `;` inside strings or comments.)
function answer(sql: string, okPacket: object, column: object) {
  const pieces = sql.split(";").filter((piece) => piece.trim() !== "");
  const results = pieces.map((piece) =>
    /^\s*(--[^\n]*\n?|\/\*[^]*?\*\/|#[^\n]*\n?|\s)*$/.test(piece) ? okPacket : [[1], [2], [3]]
  );
  const fields = results.map((result) => (Array.isArray(result) ? [column] : undefined));
  return pieces.length === 1 ? [results[0], fields[0]] : [results, fields];
}

let sent: string[] = [];
// What the server returns, for a test whose SQL the splitting above would misread.
let serverAnswer: ((okPacket: object, column: object) => unknown[]) | undefined;

function fakePool(version: string, okPacket: object, column: object) {
  const conn = {
    threadId: 1,
    query: vi.fn(async (options: { sql: string } | string) => {
      // MariaDB's connect() runs its first query here, as a plain string.
      if (typeof options === "string") {
        return [{ 1: 1 }];
      }
      sent.push(options.sql);
      return serverAnswer ? serverAnswer(okPacket, column) : answer(options.sql, okPacket, column);
    }),
    release: vi.fn(),
    destroy: vi.fn(),
  };
  return Object.assign(new EventEmitter(), {
    query: vi.fn(async () => [[{ version, version_comment: "" }], []]),
    getConnection: vi.fn(async () => conn),
    end: vi.fn(async () => {}),
  });
}

const mysqlPool = fakePool(
  "8.0.36",
  { affectedRows: 0, insertId: 0, fieldCount: 0 },
  { name: "n" }
);
const mariadbPool = fakePool(
  "11.4.2-MariaDB",
  { affectedRows: 0, insertId: 0n, warningStatus: 0 },
  { name: () => "n" }
);

vi.mock("mysql2/promise", () => ({ default: { createPool: () => mysqlPool } }));
// The one connection connect() opens and closes before it creates the pool.
vi.mock("mysql2", () => ({ default: { createConnection: () => fakeMysqlProbe() } }));
vi.mock("mariadb", () => ({
  createPool: () => mariadbPool,
  // The one connection connect() opens and closes before it creates the pool.
  createConnection: async () => ({ query: async () => [{ 1: 1 }], end: async () => undefined }),
}));

const { MySQLConnector } = await import("../mysql/index.js");
const { MariaDBConnector } = await import("../mariadb/index.js");

const connectors = [
  ["MySQL", () => new MySQLConnector(), "mysql://u:p@localhost:3306/db"],
  ["MariaDB", () => new MariaDBConnector(), "mariadb://u:p@localhost:3306/db"],
] as const;

describe.each(connectors)(
  "%s statement with a comment after its last semicolon",
  (_name, make, dsn) => {
    beforeEach(() => {
      sent = [];
      serverAnswer = undefined;
    });

    async function run(sql: string, options = {}) {
      const connector = make();
      await connector.connect(dsn);
      return connector.executeSQL(sql, options);
    }

    it.each([
      "SELECT * FROM users; -- all of them",
      "SELECT * FROM users; # all of them",
      "SELECT * FROM users;\n/* all of them */",
    ])("returns one result set for %j", async (sql) => {
      const { resultSets } = await run(sql);

      expect(resultSets).toEqual([
        { sql: "SELECT * FROM users", rows: [{ n: 1 }, { n: 2 }, { n: 3 }], rowCount: 3 },
      ]);
      expect(sent).toEqual(["SELECT * FROM users;"]);
    });

    it("still applies the row limit and attribution tag", async () => {
      const { resultSets } = await run("SELECT * FROM users; -- all of them", {
        maxRows: 2,
        sqlComment: "a='b'",
      });

      expect(resultSets).toEqual([
        { sql: "SELECT * FROM users", rows: [{ n: 1 }, { n: 2 }], rowCount: 2, truncated: true },
      ]);
      expect(sent).toEqual(["SELECT * FROM users\nLIMIT 3\n/*a='b'*/;"]);
    });

    it("returns one result set per statement of a batch that ends in a comment", async () => {
      const { resultSets } = await run("SELECT 1; SELECT 2; -- done");

      expect(resultSets.map((set) => set.sql)).toEqual(["SELECT 1", "SELECT 2"]);
    });

    // Under NO_BACKSLASH_ESCAPES the string ends at the backslash, so where this
    // splits depends on sql_mode and it is sent as written. The server then
    // answers the comment too. Two results fit only the default reading (the
    // other makes one statement of it), so each set can be named.
    it("names the result sets of a batch sent as written when one reading fits their number", async () => {
      const sql = String.raw`SELECT * FROM users WHERE name = 'O\'Brien'; -- lookup`;

      const { resultSets } = await run(sql, { sqlComment: "a='b'" });

      expect(sent).toEqual([sql]);
      expect(resultSets.map((set) => set.sql)).toEqual([
        String.raw`SELECT * FROM users WHERE name = 'O\'Brien'`,
        "-- lookup",
      ]);
    });

    // Two statements under either reading, at different semicolons: by default
    // the string runs from 'C: to don', and "-- note" is a statement of its own.
    it("leaves the result sets unnamed when two readings fit their number", async () => {
      const sql = String.raw`SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`;
      serverAnswer = (okPacket, column) => [
        [[[1]], okPacket],
        [[column], undefined],
      ];

      const { resultSets } = await run(sql, { maxRows: 5 });

      expect(sent).toEqual([sql]);
      expect(resultSets).toEqual([
        { rows: [{ n: 1 }], rowCount: 1 },
        { rows: [], rowCount: 0 },
      ]);
    });

    // The procedure's row and its OK: two results for one statement. Only the
    // reading that splits inside the string has two statements.
    it("leaves the result sets of a CALL unnamed", async () => {
      const sql = String.raw`CALL echo_text('it\'s; ok')`;
      serverAnswer = (okPacket, column) => [
        [[[1]], okPacket],
        [[column], undefined],
      ];

      const { resultSets } = await run(sql);

      expect(sent).toEqual([sql]);
      expect(resultSets).toEqual([
        { rows: [{ n: 1 }], rowCount: 1 },
        { rows: [], rowCount: 0 },
      ]);
    });

    // Four statements only by default, but the server reads the last two in the
    // mode the second sets, and n comes from the SELECT, not from "-- note".
    it("leaves the result sets unnamed when the batch changes sql_mode", async () => {
      const sql = String.raw`SELECT 'O\'Brien' AS name; SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`;
      serverAnswer = (okPacket, column) => [
        [[[1]], okPacket, [[1]], [[2]]],
        [[column], undefined, [column], [column]],
      ];

      const { resultSets } = await run(sql);

      expect(sent).toEqual([sql]);
      expect(resultSets).toEqual([
        { rows: [{ n: 1 }], rowCount: 1 },
        { rows: [], rowCount: 0 },
        { rows: [{ n: 1 }], rowCount: 1 },
        { rows: [{ n: 2 }], rowCount: 1 },
      ]);
    });
  }
);
