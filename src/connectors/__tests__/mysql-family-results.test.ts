import { describe, expect, it } from "vitest";
import { parseQueryResultSets, statementsOfResults } from "../mysql-family-results.js";

describe.each([
  { dialect: "mysql", field: (name: string) => ({ name }), writeFields: undefined },
  { dialect: "mariadb", field: (name: string) => ({ name: () => name }), writeFields: null },
] as const)("$dialect results", ({ dialect, field, writeFields }) => {
  const fields = [field("id"), field("id")];
  const rows = [
    [1, 2],
    [3, 4],
  ];
  const read = {
    rows: [
      { id: 1, id_1: 2 },
      { id: 3, id_1: 4 },
    ],
    rowCount: 2,
  };
  const header = { affectedRows: 3, insertId: 7 };
  const write = { rows: [], rowCount: 3 };
  const empty = { rows: [], rowCount: 0 };

  it("keeps positional rows together and preserves duplicate columns", () => {
    expect(parseQueryResultSets(rows, fields)).toEqual([read]);
    expect(parseQueryResultSets([], fields)).toEqual([empty]);
    expect(parseQueryResultSets(header, writeFields)).toEqual([write]);
  });

  it("pairs each result with its own fields in either order", () => {
    expect(parseQueryResultSets([rows, header], [fields, writeFields])).toEqual([read, write]);
    expect(
      parseQueryResultSets([header, [], [[5]], rows], [writeFields, fields, [field("n")], fields])
    ).toEqual([write, empty, { rows: [{ n: 5 }], rowCount: 1 }, read]);
    expect(parseQueryResultSets([header, header], [writeFields, writeFields])).toEqual([
      write,
      write,
    ]);
  });

  // Only the default reading treats the backslash as an escape and splits at the semicolon.
  const escaped = String.raw`SELECT 'O\'Brien' AS name; -- lookup`;
  it("uses the result count to resolve ambiguous statement boundaries", () => {
    expect(statementsOfResults(escaped, 1, dialect)).toEqual([escaped]);
    expect(statementsOfResults(escaped, 2, dialect)).toEqual([
      String.raw`SELECT 'O\'Brien' AS name`,
      "-- lookup",
    ]);
    expect(statementsOfResults(escaped, 3, dialect)).toBeUndefined();
  });

  it.each([
    [String.raw`SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`, 2],
    [String.raw`CALL echo_text('it\'s; ok')`, 2],
    [String.raw`EXECUTE stmt USING 'it\'s; ok'`, 2],
    [String.raw`/*!50000 CALL echo_text('it\'s; ok') */`, 2],
    [
      String.raw`SELECT 'O\'Brien' AS name; SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 'C:\' AS path; SELECT 2 AS n -- don't; -- note`,
      4,
    ],
    [String.raw`SELECT 'O\'Brien'; FLUSH TABLES; -- done`, 3],
    [String.raw`selected 'O\'Brien'; -- done`, 2],
  ])("leaves results unnamed when the count cannot settle %j", (sql, count) => {
    expect(statementsOfResults(sql, count, dialect)).toBeUndefined();
  });

  it("names queries, writes, transaction control and trailing comments", () => {
    const statements = [
      "START TRANSACTION",
      String.raw`INSERT INTO t VALUES ('O\'Brien')`,
      "(SELECT 1) UNION (SELECT 2)",
      "COMMIT",
      "# done",
    ];
    expect(statementsOfResults(statements.join("; "), statements.length, dialect)).toEqual(
      statements
    );
  });
});

it("passes through keyed rows with or without field metadata", () => {
  const rows = [{ id: 1 }];
  for (const fields of [undefined, [], [{ name: "id" }]]) {
    const [set] = parseQueryResultSets(rows, fields);
    expect(set.rows).toBe(rows);
    expect(set.rowCount).toBe(1);
  }
  expect(parseQueryResultSets([rows, []])).toEqual([
    { rows, rowCount: 1 },
    { rows: [], rowCount: 0 },
  ]);
});
