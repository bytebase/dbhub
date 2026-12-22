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

  it.each([
    'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
    'DROP PROCEDURE IF EXISTS p;   CREATE PROCEDURE p() SELECT 1',
    'SELECT 1;  CREATE OR REPLACE VIEW v AS SELECT 1;',
    'SELECT 1 /* left open',
    "SELECT 1; SELECT 'left open",
  ])('sends %j exactly as it would without a tag', async (sql) => {
    expect(await sentFor(sql, { sqlComment })).toBe(sql);
    expect(await sentFor(sql, { sqlComment, maxRows: 5 })).toBe(await sentFor(sql, { maxRows: 5 }));
  });
});
