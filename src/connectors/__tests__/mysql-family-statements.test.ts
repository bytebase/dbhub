import { describe, it, expect } from 'vitest';
import { MySQLFamilyConnector } from '../mysql-family-connector.js';
import type { Connector, ConnectorType, DSNParser, ExecuteOptions, SQLResult } from '../interface.js';
import type { MySQLFamilyQuery } from '../mysql-family-introspection.js';

/** Records the SQL executeStatements hands to the driver instead of running it. */
class RecordingConnector extends MySQLFamilyConnector {
  id: ConnectorType = 'mysql';
  name = 'recording';
  dsnParser = {} as DSNParser;
  sent: string[] = [];

  clone(): Connector {
    return new RecordingConnector();
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  protected requireQuery(): MySQLFamilyQuery {
    throw new Error('not connected');
  }

  executeSQL(sql: string, options: ExecuteOptions): Promise<SQLResult> {
    return this.executeStatements(sql, options, async (processedSQL) => {
      this.sent.push(processedSQL);
      return [[], []];
    });
  }
}

async function sentFor(sql: string, options: ExecuteOptions): Promise<string> {
  const connector = new RecordingConnector();
  await connector.executeSQL(sql, options);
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
      `INSERT INTO t VALUES (1)${tag}; SELECT 2${tag};`
    );
  });

  it('puts the tag after the row limit', async () => {
    const limited = await sentFor('SELECT * FROM t', { maxRows: 5 });
    expect(limited).toMatch(/LIMIT 6$/);
    expect(await sentFor('SELECT * FROM t', { maxRows: 5, sqlComment })).toBe(`${limited}${tag}`);
  });

  it('tags a batch that every sql_mode splits the same way', async () => {
    const batch = `SELECT 'it''s', "a;b" -- one; two\n; SELECT \`x;y\` /* ; */ FROM t # three\n`;
    expect(await sentFor(batch, { sqlComment })).toBe(
      `SELECT 'it''s', "a;b" -- one; two${tag}; SELECT \`x;y\` /* ; */ FROM t # three${tag}`
    );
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
