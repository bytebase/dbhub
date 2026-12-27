import { describe, it, expect } from 'vitest';
import { MySQLConnector } from '../mysql/index.js';
import type { ExecuteOptions } from '../interface.js';

class RecordingConnector extends MySQLConnector {
  sent: string[] = [];

  run(sql: string, options: ExecuteOptions, rows: number[][] = []) {
    return this.executeStatements(sql, options, async (text) => {
      this.sent.push(text);
      return [rows, [{ name: 'n' }]];
    });
  }
}

async function sentFor(sql: string, options: ExecuteOptions): Promise<string> {
  const connector = new RecordingConnector();
  await connector.run(sql, options);
  expect(connector.sent).toHaveLength(1);
  return connector.sent[0];
}

describe('MySQLFamilyConnector.executeStatements: what reaches the driver', () => {
  const sqlComment = "action='execute_sql',application='dbhub'";
  const tag = `\n/*${sqlComment}*/`;

  it.each([
    'SELECT 1',
    '  SELECT 1 ;  \n',
    'SELECT 1;   SELECT 2 -- two\n;',
    '-- nothing to run',
    '',
  ])('sends %j untouched without a tag or row limit', async (sql) => {
    expect(await sentFor(sql, {})).toBe(sql);
    expect(await sentFor(sql, { readonly: true, toolName: 'execute_sql' })).toBe(sql);
  });

  it('tags a single statement, ahead of its semicolon', async () => {
    expect(await sentFor('SELECT 1', { sqlComment })).toBe(`SELECT 1${tag}`);
    expect(await sentFor('SELECT 1;', { sqlComment })).toBe(`SELECT 1${tag};`);
    expect(await sentFor('SELECT 1 -- note', { sqlComment })).toBe(`SELECT 1 -- note${tag}`);
  });

  it('tags each statement of a batch', async () => {
    expect(await sentFor('INSERT INTO t VALUES (1); SELECT 2;', { sqlComment })).toBe(
      `INSERT INTO t VALUES (1)${tag}\n;\nSELECT 2${tag};`
    );
  });

  it('puts the tag after the row limit', async () => {
    const limited = await sentFor('SELECT * FROM t', { maxRows: 5 });
    expect(limited).toMatch(/LIMIT 6$/);
    expect(await sentFor('SELECT * FROM t', { maxRows: 5, sqlComment })).toBe(`${limited}${tag}`);
  });

  // bytebase/dbhub#608 follow-up: the row limit is written into each statement
  // the default reading finds, and a server in another sql_mode would get a
  // different call from the rebuilt text.
  it.each([
    `SELECT 'a\\' -- '; x\n FROM dual`,
    `SELECT "a\\" -- "; DROP TABLE victim\n`,
    `SELECT 'it\\'s'; SELECT 2`,
  ])('sends %j as written under a row limit when sql_mode decides how it splits', async (sql) => {
    expect(await sentFor(sql, { maxRows: 2 })).toBe(sql);
    expect(await sentFor(sql, { maxRows: 2, sqlComment })).toBe(sql);
  });

  it.each([
    { rows: [[1], [2], [3]], truncated: true },
    { rows: [[1], [2]], truncated: undefined },
  ])('caps an ambiguous batch locally when the driver returns $rows', async ({ rows, truncated }) => {
    const connector = new RecordingConnector();
    const sql = `SELECT 'it\\'s'; SELECT 2`;
    const { resultSets } = await connector.run(sql, { maxRows: 2 }, rows);
    expect(connector.sent).toEqual([sql]);
    expect(resultSets).toHaveLength(1);
    expect(resultSets[0].rows).toEqual([{ n: 1 }, { n: 2 }]);
    expect(resultSets[0].rowCount).toBe(2);
    expect(resultSets[0].truncated).toBe(truncated);
  });

  // MariaDB 11 reads /*!80000 ... */ as a comment, so the INTO never runs and
  // the rows come back.
  it.each([
    { rows: [[1], [2], [3]], truncated: true },
    { rows: [[1], [2]], truncated: undefined },
  ])('sends a SELECT ... INTO as written and caps locally when the driver returns $rows', async ({ rows, truncated }) => {
    const connector = new RecordingConnector();
    const sql = 'SELECT n FROM t /*!80000 INTO @v */';
    const { resultSets } = await connector.run(sql, { maxRows: 2 }, rows);
    expect(connector.sent).toEqual([sql]);
    expect(resultSets).toHaveLength(1);
    expect(resultSets[0].rows).toEqual([{ n: 1 }, { n: 2 }]);
    expect(resultSets[0].rowCount).toBe(2);
    expect(resultSets[0].truncated).toBe(truncated);
  });

  it('tags a batch that every sql_mode splits the same way', async () => {
    const batch = `SELECT 'it''s', "a;b" -- one; two\n; SELECT \`x;y\` /* ; */ FROM t # three\n`;
    expect(await sentFor(batch, { sqlComment })).toBe(
      `SELECT 'it''s', "a;b" -- one; two${tag}\n;\nSELECT \`x;y\` /* ; */ FROM t # three${tag}`
    );
  });

  // A batch that creates a view is not tagged, so nothing else ends the line
  // comment before the next statement.
  it.each(['-- v1', '# v1'])('keeps a statement out of the %j comment that ends the one before it', async (comment) => {
    const view = `CREATE VIEW v AS SELECT 1 AS a ${comment}`;
    const sent = `${view}\n;\nINSERT INTO log VALUES (1)`;
    const batch = `${view}\n; INSERT INTO log VALUES (1)`;
    expect(await sentFor(batch, { sqlComment, maxRows: 5 })).toBe(sent);
    expect(await sentFor(`${batch}; -- done`, { sqlComment })).toBe(sent);
  });

  it.each([
    'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
    'DROP PROCEDURE IF EXISTS p;   CREATE PROCEDURE p() SELECT 1',
    'SELECT 1;  CREATE OR REPLACE VIEW v AS SELECT 1;',
    'SELECT 1 /* left open',
    "SELECT 1; SELECT 'left open",
    // An executable comment is a plain one to a server that does not run it.
    'SELECT 1 /*M! ; DROP TABLE victim',
    'SELECT a FROM big /*M!',
    'SELECT 1 /*M!999999 + 1',
    'SELECT 1 /*!50000',
    // Statement boundaries that depend on sql_mode. With NO_BACKSLASH_ESCAPES
    // the first string ends at the backslash and the line comment after it
    // runs to the end of the line, semicolon included. Tagging statement by
    // statement would put a line break in that comment and so end it.
    "SELECT 'a\\' -- '; x\n FROM dual",
    'SELECT "a\\" -- "; DROP TABLE victim\n',
    // With ANSI_QUOTES the double-quoted name ends at its second quote.
    'SELECT "a\\" -- \\"; DROP TABLE victim\n" FROM t',
    // Where a comment ends: at the first terminator, or with the comment it holds.
    'SELECT 1 /*!99999 /* x */ ; SELECT 2 */',
    // Open only when the call is read whole, with NO_BACKSLASH_ESCAPES: the
    // first string ends at the backslash, the line comment after it hides the
    // semicolon and the second statement's opening quote, and the last quote
    // is left open. Each piece of the default split is complete on its own.
    "SELECT 'a\\' -- '; SELECT ' y\n z'",
  ])('sends %j exactly as it would without a tag', async (sql) => {
    expect(await sentFor(sql, { sqlComment })).toBe(sql);
    expect(await sentFor(sql, { sqlComment, maxRows: 5 })).toBe(await sentFor(sql, { maxRows: 5 }));
  });
});
