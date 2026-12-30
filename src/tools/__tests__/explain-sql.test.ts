import { describe, expect, it, vi } from 'vitest';
import type { Connector, ConnectorType } from '../../connectors/interface.js';
import { createExplainSqlToolHandler } from '../explain-sql.js';
import { bindTool, createMockConnector, parseToolResponse } from './helpers.js';

const rows = [{ plan: 'scan users' }];
const options = {
  readonly: true,
  toolName: 'explain_sql',
  sqlComment: "action='explain_sql',application='dbhub'",
};

function setup(dialect: ConnectorType) {
  const executeSQL = vi.fn<Connector['executeSQL']>().mockResolvedValue({ resultSets: [{ rows, rowCount: 1 }] });
  const connector = createMockConnector(dialect, 'test_source', { executeSQL });
  const binding = bindTool(connector, { name: 'explain_sql', source: 'test_source' });
  const handler = createExplainSqlToolHandler(binding);
  return { executeSQL, connect: binding.manager.connect, explain: (sql: string) => handler({ sql }, null) };
}

describe('explain_sql', () => {
  const query = 'SELECT * FROM users';
  it.each([
    ['postgres', query, 'EXPLAIN'],
    ['mysql', query, 'EXPLAIN'],
    ['mariadb', query, 'EXPLAIN'],
    ['sqlserver', query, 'EXPLAIN'],
    ['oracle', query, 'EXPLAIN'],
    ['duckdb', query, 'EXPLAIN'],
    ['sqlite', query, 'EXPLAIN QUERY PLAN'],
    ['clickhouse', query, 'EXPLAIN indexes = 1'],
    ['clickhouse', 'WITH 1 AS x SELECT x', 'EXPLAIN indexes = 1'],
    ['clickhouse', '(SELECT 1) UNION ALL (SELECT 2)', 'EXPLAIN indexes = 1'],
    ['clickhouse', '-- why slow?\nSELECT 1', 'EXPLAIN indexes = 1'],
    ['clickhouse', 'PIPELINE SELECT 1', 'EXPLAIN'],
    ['clickhouse', 'ESTIMATE SELECT * FROM events', 'EXPLAIN'],
    ['clickhouse', 'actions = 1 SELECT 1', 'EXPLAIN'],
    ['postgres', 'SELECT $é$; COMMIT; $é$', 'EXPLAIN'],
    ['postgres', 'SELECT 1; -- note', 'EXPLAIN'],
    ['postgres', 'SELECT 1; /* note */', 'EXPLAIN'],
    ['postgres', 'SELECT 1;\n-- one\n-- two\n', 'EXPLAIN'],
    ['postgres', '(SELECT id FROM users) UNION (SELECT id FROM admins)', 'EXPLAIN'],
    ['postgres', 'SELECT "analyse" FROM users', 'EXPLAIN'],
    ['postgres', '(FORMAT JSON) SELECT * FROM users', 'EXPLAIN'],
    ['postgres', 'DELETE FROM users WHERE id = 1', 'EXPLAIN'],
    ['duckdb', '(FORMAT JSON) SELECT * FROM users', 'EXPLAIN'],
    ['mysql', "SELECT 'ANALYZE; EXPLAIN'", 'EXPLAIN'],
  ] as const)('returns a read-only %s plan for %j', async (dialect, sql, prefix) => {
    const { executeSQL, explain } = setup(dialect);
    const result = await explain(sql);
    expect(result.isError).toBeFalsy();
    expect(parseToolResponse(result)).toEqual({ success: true, data: { rows, count: 1, source_id: 'test_source' } });
    expect(executeSQL).toHaveBeenCalledExactlyOnceWith(`${prefix} ${sql}`, options);
  });

  it.each(['mysql', 'mariadb'] as const)('uses the %s batch boundaries for plans', async (dialect) => {
    const { executeSQL, explain } = setup(dialect);
    for (const tail of ['-- note', '/* note */', '# note']) {
      expect((await explain('SELECT 1; ' + tail)).isError).toBeFalsy();
      expect(executeSQL).toHaveBeenLastCalledWith('EXPLAIN SELECT 1', options);
    }
    for (const sql of ['SELECT 1; DELETE FROM t', '/*! ANALYZE */ SELECT 1', 'ANALYZE SELECT 1', 'SELECT (']) {
      expect((await explain(sql)).isError).toBe(true);
    }
    expect(executeSQL).toHaveBeenCalledTimes(3);
  });

  it.each(['mysql', 'mariadb'] as const)('rejects oversized %s lexer replies before dispatch', async (dialect) => {
    const { executeSQL, explain } = setup(dialect);
    const items = "'',".repeat(45_000) + "''";
    for (const keyword of ['ANALYZE', 'EXPLAIN']) {
      const response = await explain(keyword + " SELECT 1 FROM t WHERE id NOT IN (" + items + ")");
      expect(parseToolResponse(response)).toMatchObject({
        success: false, code: 'INVALID_INPUT', error: expect.stringContaining('lexer limits'),
      });
    }
    expect(executeSQL).not.toHaveBeenCalled();
  });

  it('includes database messages only when present', async () => {
    const { executeSQL, explain } = setup('sqlserver');
    const messages = [{ text: 'Plan compiled' }];
    const resultSets = [{ rows, rowCount: 1 }];
    executeSQL.mockResolvedValueOnce({ resultSets, messages }).mockResolvedValueOnce({ resultSets, messages: [] });
    expect(parseToolResponse(await explain('SELECT 1')).data.messages).toEqual(messages);
    expect(parseToolResponse(await explain('SELECT 1')).data).not.toHaveProperty('messages');
  });

  it.each([
    ['postgres', 'SELECT 1; SELECT 2', 'single SQL statement'],
    ['postgres', 'SELECT 1; -- note\nDELETE FROM users', 'single SQL statement'],
    ['postgres', 'SELECT 1; /* note */ COMMIT', 'single SQL statement'],
    ['postgres', String.raw`SELECT E'\' , '; DROP TABLE t; SELECT ''`, 'single SQL statement'],
    ['mysql', String.raw`SELECT '\' , '; DROP TABLE t; SELECT ''`, 'single SQL statement'],
    ['mariadb', String.raw`SELECT '\'; DROP TABLE t; SELECT ''`, 'single SQL statement'],
    ['postgres', 'EXPLAIN SELECT * FROM users', 'must not itself start with EXPLAIN'],
    ['mysql', '/* note */ EXPLAIN SELECT 1', 'must not itself start with EXPLAIN'],
    ['postgres', 'ANALYZE DELETE FROM users', 'ANALYZE'],
    ['postgres', '(ANALYZE false) SELECT * FROM users', 'ANALYZE'],
    ['postgres', String.raw`(U&"\0061nalyze") SELECT * FROM users`, 'ANALYZE'],
    ['mysql', '# note\nANALYZE SELECT 1', 'ANALYZE'],
    ['duckdb', 'ANALYSE(SELECT 1)', 'ANALYZE'],
    ['sqlserver', '(ANALYZE false) SELECT 1', 'ANALYZE'],
    ['postgres', '(RUN_IT, ANALYZE false) SELECT 1', 'only accepts these EXPLAIN options'],
    ['postgres', '(RUN_IT) SELECT 1', 'only accepts these EXPLAIN options'],
    ['duckdb', '("analyze") SELECT 1', 'written unquoted'],
    ['postgres', '() SELECT 1', 'valid PostgreSQL EXPLAIN syntax'],
  ] as const)('rejects %s input %j before dispatch', async (dialect, sql, reason) => {
    const { executeSQL, explain, connect } = setup(dialect);
    const response = await explain(sql);
    expect(response.isError).toBe(true);
    expect(parseToolResponse(response)).toMatchObject({
      success: false, code: 'INVALID_INPUT', error: expect.stringContaining(reason),
    });
    expect(connect).not.toHaveBeenCalled();
    expect(executeSQL).not.toHaveBeenCalled();
  });
});
