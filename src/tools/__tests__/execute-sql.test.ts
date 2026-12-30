import { describe, expect, it, vi } from 'vitest';
import type { Connector, ConnectorType } from '../../connectors/interface.js';
import type { BuiltinToolConfig } from '../../types/config.js';
import { createExecuteSqlToolHandler } from '../execute-sql.js';
import { bindTool, createMockConnector, parseToolResponse } from './helpers.js';

function setup(
  type: ConnectorType = 'sqlite',
  settings: Partial<BuiltinToolConfig> = {}
) {
  const executeSQL = vi.fn<Connector['executeSQL']>().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
  const tool: BuiltinToolConfig = { name: 'execute_sql', source: 'test_source', ...settings };
  const binding = bindTool(createMockConnector(type, tool.source, { executeSQL }), tool);
  const handler = createExecuteSqlToolHandler(binding);

  async function execute(sql: string) {
    return parseToolResponse(await handler({ sql }, null));
  }

  return { execute, executeSQL, connect: binding.manager.connect };
}

describe('execute_sql', () => {
  it('names the command database when refusing SQL', async () => {
    const { execute, executeSQL } = setup('mongodb');
    expect(await execute('SELECT 1')).toMatchObject({
      success: false, code: 'UNSUPPORTED', error: expect.stringContaining("Source 'test_source' is MongoDB"),
    });
    expect(executeSQL).not.toHaveBeenCalled();
  });

  it('forwards the batch unchanged and preserves statement order, truncation and messages', async () => {
    const { execute, executeSQL } = setup();
    const sql = 'SELECT * FROM users; SELECT * FROM roles;';
    const messages = [{ text: 'Query complete' }];
    executeSQL.mockResolvedValue({
      resultSets: [
        { sql: 'SELECT * FROM users', rows: [{ id: 1 }], rowCount: 1 },
        { sql: 'SELECT * FROM roles', rows: [{ id: 2 }, { id: 3 }], rowCount: 2, truncated: true },
      ],
      messages,
    });

    expect(await execute(sql)).toEqual({
      success: true,
      data: {
        source_id: 'test_source',
        statements: [
          { sql: 'SELECT * FROM users', rows: [{ id: 1 }], count: 1 },
          { sql: 'SELECT * FROM roles', rows: [{ id: 2 }, { id: 3 }], count: 2, truncated: true },
        ],
        messages,
      },
    });
    expect(executeSQL).toHaveBeenCalledWith(sql, {
      readonly: false,
      maxRows: undefined,
      toolName: 'execute_sql',
      sqlComment: "action='execute_sql',application='dbhub'",
    });
  });

  it('passes the read-only flag and row limit and omits empty messages', async () => {
    const { execute, executeSQL } = setup('sqlite', { readonly: true, max_rows: 100 });
    executeSQL.mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }], messages: [] });
    const sql = 'SELECT * FROM users';

    expect((await execute(sql)).data).toEqual({
      source_id: 'test_source',
      statements: [{ rows: [], count: 0 }],
    });
    expect(executeSQL).toHaveBeenCalledWith(sql, expect.objectContaining({ readonly: true, maxRows: 100 }));
  });

  it.each(['', '   ;  ;  ; ', 'DELETE FROM users WHERE id = 1'])(
    'passes %j through to a writable connector', async (sql) => {
      const { execute, executeSQL } = setup();
      expect((await execute(sql)).success).toBe(true);
      expect(executeSQL).toHaveBeenCalledWith(sql, expect.objectContaining({ readonly: false }));
    }
  );

  describe('read-only policy', () => {
    it.each([
      ['sqlite', "INSERT INTO users (name) VALUES ('test')"],
      ['sqlite', 'SELECT 1; DROP TABLE t'],
      ['mysql', "SELECT 1 # it's a note\n; DROP TABLE users"],
      ['mysql', 'SELECT 1; /*!50000 DROP TABLE users */'],
    ] as const)('blocks a write on %s before dispatch (%s)', async (type, sql) => {
      const { execute, executeSQL, connect } = setup(type, { readonly: true });
      connect.mockRejectedValue(new Error('offline'));
      const result = await execute(sql);
      expect(result).toMatchObject({ success: false, code: 'READONLY_VIOLATION' });
      expect(connect).not.toHaveBeenCalled();
      expect(result.error).toMatch(/^Read-only mode is enabled\./);
      expect(executeSQL).not.toHaveBeenCalled();
    });

    it('reports the PostgreSQL syntax error and position', async () => {
      const { execute, executeSQL } = setup('postgres', { readonly: true });
      const result = await execute('SELECT * FORM users');
      expect(result.code).toBe('READONLY_VIOLATION');
      expect(result.error).toContain('could not be parsed as PostgreSQL');
      expect(result.error).toContain('syntax error at or near "FORM" (position 10)');
      expect(executeSQL).not.toHaveBeenCalled();
    });

    it.each(['mysql', 'mariadb'] as const)('explains ambiguous %s quoting without echoing SQL', async (type) => {
      const { execute, executeSQL } = setup(type, { readonly: true });
      for (const sql of [String.raw`SELECT 'O\'Brien'`, String.raw`SELECT "a\"b"`]) {
        const result = await execute(sql);
        expect(result.code).toBe('READONLY_VIOLATION');
        expect(result.error).toContain('ambiguous across SQL modes');
        expect(result.error).toContain("double embedded single quotes ('')");
        expect(result.error).not.toContain(sql);
      }
      expect((await execute('SELECT (')).error).not.toContain('ambiguous');
      expect(executeSQL).not.toHaveBeenCalled();
    });

    it('rejects oversized MySQL SQL before dispatch', async () => {
      const { execute, executeSQL } = setup('mysql', { readonly: true });
      expect((await execute('SELECT 1' + ' '.repeat(102400))).code).toBe('INVALID_INPUT');
      expect(executeSQL).not.toHaveBeenCalled();
    });

    it.each(['mysql', 'mariadb', 'sqlite', 'sqlserver'] as const)('accepts SELECT(...) on %s', async (type) => {
      const { execute, executeSQL } = setup(type, { readonly: true });
      const sql = 'SELECT(SELECT COUNT(*) FROM orders) AS n';
      expect((await execute(sql)).success).toBe(true);
      expect(executeSQL).toHaveBeenCalledWith(sql, expect.objectContaining({ readonly: true }));
    });

    it('accepts a leading MySQL comment', async () => {
      const { execute } = setup('mysql', { readonly: true });
      expect((await execute('# list users\nSELECT * FROM users')).success).toBe(true);
    });
  });
});
