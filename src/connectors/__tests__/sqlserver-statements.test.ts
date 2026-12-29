import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sql from 'mssql';
import { SQLServerConnector, SQLServerDSNParser } from '../sqlserver/index.js';
import type { ExecuteOptions } from '../interface.js';
import { setApplicationVersion } from '../../utils/app-identity.js';

/**
 * What the SQL Server connector hands to node-mssql, recorded at the driver
 * call (`Request.query` for statements, `Request.batch` for EXPLAIN) with no
 * server behind it.
 */
describe('SQLServerConnector: what reaches the driver', () => {
  const sqlComment = "action='execute_sql',application='dbhub'";
  const tag = `\n/*${sqlComment}*/`;
  const emptyResult = { recordsets: [], rowsAffected: [] };

  const requests: { text: string; parameters: sql.IRequestParameters }[] = [];

  beforeEach(() => {
    requests.length = 0;
    const record = async function (this: sql.Request, text: string) {
      requests.push({ text, parameters: this.parameters });
      return emptyResult;
    };
    vi.spyOn(sql.Request.prototype, 'query').mockImplementation(record as never);
    vi.spyOn(sql.Request.prototype, 'batch').mockImplementation(record as never);
    // `begin` is overloaded (callback and promise forms); the connector awaits it.
    const begin = async function (this: sql.Transaction): Promise<sql.Transaction> {
      return this;
    };
    vi.spyOn(sql.Transaction.prototype, 'begin').mockImplementation(begin as never);
    vi.spyOn(sql.Transaction.prototype, 'rollback').mockImplementation(async () => {});
    vi.spyOn(sql.ConnectionPool.prototype, 'connect').mockImplementation(async function (this: sql.ConnectionPool) {
      return this;
    });
    vi.spyOn(sql.ConnectionPool.prototype, 'close').mockImplementation(async () => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function connectedConnector(): SQLServerConnector {
    const connector = new SQLServerConnector();
    const internals = connector as unknown as { connection: unknown; config: sql.config };
    internals.config = { server: 'localhost' };
    internals.connection = {
      config: internals.config,
      acquire: async () => ({ close: () => {} }),
      release: () => {},
    };
    return connector;
  }

  async function sentFor(statement: string, options: ExecuteOptions, parameters?: unknown[]): Promise<string> {
    requests.length = 0;
    await connectedConnector().executeSQL(statement, options, parameters);
    // EXPLAIN sends its session toggle first.
    return requests.at(-1)!.text;
  }

  it.each([
    ['SELECT 1 AS a, 2 AS a', ['a', 'a'], [1, 2], { a: 1, a_1: 2 }],
    // node-mssql assembles FOR JSON chunks into one keyed object even in array mode.
    ['SELECT 1 AS a FOR JSON PATH', ['JSON_F52E2B61'], { 0: '[{"a":1}]' }, { JSON_F52E2B61: '[{"a":1}]' }],
  ] as const)('reads positional values for %s', async (statement, names, row, expected) => {
    const recordset = Object.assign([row], { columns: names.map((name) => ({ name })) });
    vi.mocked(sql.Request.prototype.query).mockImplementationOnce((async function (this: sql.Request) {
      expect(this.arrayRowMode).toBe(true);
      return { recordsets: [recordset], rowsAffected: [1] };
    }) as never);

    const { resultSets } = await connectedConnector().executeSQL(statement, {});
    expect(resultSets).toEqual([{ sql: statement, rows: [expected], rowCount: 1 }]);
  });

  it.each([
    'SELECT 1',
    '  SELECT 1 ;  \n',
    'SELECT 1;   SELECT 2 -- two\n;',
    '-- nothing to run',
    '',
  ])('sends %j untouched without a tag or row limit', async (statement) => {
    expect(await sentFor(statement, {})).toBe(statement);
    expect(await sentFor(statement, { readonly: true, toolName: 'execute_sql' })).toBe(statement);
  });

  it('tags a single statement, ahead of its semicolon', async () => {
    expect(await sentFor('SELECT 1', { sqlComment })).toBe(`SELECT 1${tag}`);
    expect(await sentFor('SELECT 1;', { sqlComment })).toBe(`SELECT 1${tag};`);
    expect(await sentFor('SELECT 1 -- note', { sqlComment })).toBe(`SELECT 1 -- note${tag}`);
    expect(await sentFor('SELECT @p1 AS n', { sqlComment, readonly: true }, [7])).toBe(`SELECT @p1 AS n${tag}`);
  });

  it.each([
    ['ASCII text', 'Tokyo', sql.VarChar],
    ['text outside the code page', '東京', sql.NVarChar],
    ['accented text', 'Zoë', sql.NVarChar],
    ['an array as JSON', ['東京'], sql.NVarChar, '["東京"]'],
    ['an object as JSON', { city: '東京' }, sql.NVarChar, '{"city":"東京"}'],
    ['a boolean', false, sql.Bit],
    ['a 32-bit integer', 2147483647, sql.Int],
    ['a larger integer', 2147483648, sql.BigInt],
    ['a smaller integer', -2147483649, sql.BigInt],
    ['a fraction', 1.5, sql.Float],
    ['NULL', null, sql.VarChar],
  ])('binds %s with a type that keeps the value', async (_name, value, type, encoded?: string) => {
    for (const statement of ['SELECT @p1 AS v', 'EXPLAIN SELECT @p1 AS v']) {
      await sentFor(statement, {}, [value]);
      expect(requests.at(-1)!.parameters.p1, statement).toMatchObject({ type, value: encoded ?? value });
    }
  });

  it('tags each statement of a batch', async () => {
    expect(await sentFor('INSERT INTO t VALUES (1); SELECT 2;', { sqlComment })).toBe(
      `INSERT INTO t VALUES (1)${tag}\n;\nSELECT 2${tag}\n;`
    );
    expect(await sentFor('SELECT 1 -- one\n; SELECT 2', { sqlComment, readonly: true })).toBe(
      `SELECT 1 -- one${tag}\n;\nSELECT 2${tag}`
    );
  });

  it('puts the tag after the row limit', async () => {
    const limited = await sentFor('SELECT * FROM t', { maxRows: 5 });
    expect(limited).toBe('SELECT TOP 6 * FROM t');
    expect(await sentFor('SELECT * FROM t', { maxRows: 5, sqlComment })).toBe(`${limited}${tag}`);

    const batch = await sentFor('SELECT * FROM t; SELECT * FROM u;', { maxRows: 5 });
    expect(await sentFor('SELECT * FROM t; SELECT * FROM u;', { maxRows: 5, sqlComment, readonly: true })).toBe(
      batch.split('\n;').join(`${tag}\n;`)
    );
  });

  it.each([
    'SELECT id, name FROM users FOR JSON PATH',
    'SELECT id, name FROM users ORDER BY id FOR JSON AUTO, ROOT(\'users\');',
    "SELECT id FROM users FOR XML PATH('user'), ROOT('users')",
    'WITH u AS (SELECT id FROM users) SELECT id FROM u FOR JSON PATH',
  ])('does not cap the rows folded into a FOR JSON / FOR XML document: %j', async (statement) => {
    // The document comes back as one row, so a TOP would drop rows from it unseen.
    expect(await sentFor(statement, { maxRows: 5 })).toBe(statement);
  });

  it('still caps a query that uses FOR XML only in a subquery', async () => {
    const statement = "SELECT id, STUFF((SELECT ',' + tag FROM tags FOR XML PATH('')), 1, 1, '') AS tags FROM users";
    expect(await sentFor(statement, { maxRows: 5 })).toBe(statement.replace(/^SELECT/, 'SELECT TOP 6'));
  });

  it.each([
    'CREATE PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END',
    'CREATE OR ALTER PROCEDURE p AS SELECT 1',
    'SELECT 1;   CREATE OR ALTER VIEW v AS SELECT 1 AS n;',
    'ALTER FUNCTION f() RETURNS INT AS BEGIN RETURN 1 END',
    "CREATE DEFAULT phone_default AS 'unknown'",
    'CREATE RULE positive AS @value > 0',
    'SELECT 1 /* left open',
    "SELECT 1; SELECT 'left open",
    'SELECT 1 AS [left open',
    // Block comments nest on SQL Server: this one is still open, and the
    // statements the splitter finds after it are inside it.
    'SELECT 1 /* outer /* inner */',
    'SELECT 1 /* outer /* inner */ ; DROP TABLE t -- */\n; SELECT 2',
    'SELECT 1 /* outer /* inner */ ; DROP TABLE t */',
    // A view created by the statement that creates its schema.
    'CREATE SCHEMA s AUTHORIZATION dbo CREATE TABLE t (id int) CREATE VIEW v AS SELECT 1',
    '',
  ])('sends %j exactly as it would without a tag', async (statement) => {
    expect(await sentFor(statement, { sqlComment })).toBe(statement);
    expect(await sentFor(statement, { sqlComment, maxRows: 5 })).toBe(await sentFor(statement, { maxRows: 5 }));
  });

  it('checks read-only escapes on the text without the tag', async () => {
    // The tag is a comment, so it can neither trip a check nor hide a statement from one.
    await expect(
      connectedConnector().executeSQL('SELECT 1; COMMIT', { readonly: true, sqlComment })
    ).rejects.toThrow(/transaction control/);
    await expect(
      connectedConnector().executeSQL('EXPLAIN ANALYZE EXEC sp_who', { readonly: true, sqlComment })
    ).rejects.toThrow(/dynamic SQL/);
    expect(requests).toEqual([]);
  });

  // What the rolled-back transaction would not undo, refused before it opens
  // even if the classifier in front of the connector let it through.
  it.each([
    ['SELECT 1DELETE FROM t SELECT 2COMMIT', /transaction control/],
    ["SELECT 1.0e0exec('DROP TABLE t')", /dynamic SQL/],
    ['SELECT 1 a USE master', /USE is not allowed/],
    ['SELECT 1USE master', /USE is not allowed/],
    ['SELECT 1 a DBCC FREEPROCCACHE', /DBCC is not allowed/],
    ['SELECT NEXT VALUE FOR s', /NEXT VALUE FOR/],
    ["SELECT * FROM [OPENQUERY](s, 'x')", /pass-through/],
  ])('refuses %s in read-only mode', async (statement, message) => {
    await expect(connectedConnector().executeSQL(statement, { readonly: true })).rejects.toThrow(message);
    expect(requests).toEqual([]);
  });

  describe('EXPLAIN', () => {
    it.each(['EXPLAIN', 'EXPLAIN ANALYZE'])('%s tags the statement it sends', async (prefix) => {
      expect(await sentFor(`${prefix} SELECT 1 AS n`, {})).toBe('SELECT 1 AS n');
      expect(await sentFor(`${prefix} SELECT 1 AS n`, { sqlComment })).toBe(`SELECT 1 AS n${tag}`);
      expect(await sentFor(`${prefix} SELECT 1 AS n;`, { sqlComment, readonly: true })).toBe(`SELECT 1 AS n${tag};`);
    });

    // A plan document quotes the statement it is for (StatementText), which
    // would hand the tag back to the caller. The encodings are the ones an XML
    // attribute can carry a newline and an apostrophe in; none is verified
    // against a server here.
    it.each([
      ['EXPLAIN', '&#xA;', "'"],
      ['EXPLAIN', '&#xD;&#xA;', '&apos;'],
      ['EXPLAIN ANALYZE', '\n', "'"],
      ['EXPLAIN ANALYZE', '&#x0A;', '&#39;'],
    ])('%s keeps the tag out of the plan it returns (newline as %j, quote as %j)', async (prefix, newline, quote) => {
      const planFor = (text: string) =>
        `<ShowPlanXML><StmtSimple StatementText="${text}" StatementId="1" /></ShowPlanXML>`;
      vi.mocked(sql.Request.prototype.batch).mockImplementation((async (text: string) => {
        const echoed = text.replace(/\n/g, newline).replace(/'/g, quote);
        return { recordsets: [[{ plan: planFor(echoed) }]], recordset: [{ plan: planFor(echoed) }], rowsAffected: [] };
      }) as never);

      const result = await connectedConnector().executeSQL(`${prefix} SELECT 1 AS n`, { sqlComment });

      expect(result.resultSets[0].rows).toEqual([{ plan: planFor('SELECT 1 AS n') }]);
    });

    it.each(['EXPLAIN', 'EXPLAIN ANALYZE'])('%s leaves a module definition untagged', async (prefix) => {
      // EXPLAIN ANALYZE really runs the statement, so the procedure is created.
      const define = 'CREATE PROCEDURE p AS SELECT 1';
      expect(await sentFor(`${prefix} ${define}`, { sqlComment })).toBe(define);
      expect(await sentFor(`${prefix} SELECT 1 /* left open`, { sqlComment })).toBe('SELECT 1 /* left open');
    });
  });
});

describe('SQLServerDSNParser: application name', () => {
  const dsn = 'sqlserver://sa:secret@localhost:1433/master';

  afterEach(() => {
    setApplicationVersion(undefined);
  });

  it('identifies the connection as dbhub with its version', async () => {
    // Unset, node-mssql names every connection "node-mssql".
    expect((await new SQLServerDSNParser().parse(dsn)).options?.appName).toBe('dbhub');

    setApplicationVersion('9.8.7');
    expect((await new SQLServerDSNParser().parse(dsn)).options?.appName).toBe('dbhub/9.8.7');
  });
});
