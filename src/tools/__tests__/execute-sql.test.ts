import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { NO_PRINCIPALS } from '../../access/grants.js';
import type { Connector, ConnectorType } from '../../connectors/interface.js';
import { requestStore } from '../../requests/index.js';
import type { BuiltinToolConfig } from '../../types/config.js';
import { createExecuteSqlToolHandler } from '../execute-sql.js';
import { asPrincipal, bindTool, createMockConnector, describeRequestTracking, parseToolResponse } from './helpers.js';

const client = { http: { req: { headers: new Headers({ 'user-agent': 'claude-code/2.1.0' }) } } };
const refused = (message = 'connect ECONNREFUSED 127.0.0.1:5432') =>
  Object.assign(new Error(message), { code: 'ECONNREFUSED' });

function setup(
  type: ConnectorType = 'sqlite',
  settings: Partial<BuiltinToolConfig> = {},
  options?: Parameters<typeof bindTool>[2]
) {
  const executeSQL = vi.fn<Connector['executeSQL']>().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
  const tool: BuiltinToolConfig = { name: 'execute_sql', source: 'test_source', ...settings };
  const binding = bindTool(createMockConnector(type, tool.source, { executeSQL }), tool, options);
  const handler = createExecuteSqlToolHandler(binding);

  async function execute(sql: string, extra?: unknown) {
    const response = await handler({ sql }, extra);
    const payload = parseToolResponse(response);
    expect(response.isError ?? false).toBe(!payload.success);
    return payload;
  }

  return { execute, executeSQL, manager: binding.manager };
}

describe('execute_sql', () => {
  afterEach(() => vi.restoreAllMocks());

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
      const { execute, executeSQL } = setup(type, { readonly: true });
      const result = await execute(sql);
      expect(result).toMatchObject({ success: false, code: 'READONLY_VIOLATION' });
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

  // These cases cover the error handling and attribution shared by all tools in runToolRequest.
  describe('errors', () => {
    it('returns the driver message for an execution error', async () => {
      const { execute, executeSQL } = setup();
      executeSQL.mockRejectedValue(new Error('Database error'));
      expect(await execute('SELECT * FROM invalid_table')).toEqual({
        success: false, error: 'Database error', code: 'EXECUTION_ERROR',
      });
    });

    it.each([
      ['whole', (tag: string) => `syntax error near '/${tag}' at line 2\nsql: SELECT 1 /${tag} - parameters:[]`],
      ['cut short', (tag: string) => `syntax error near '= = 1${tag.slice(0, 24)}' at line 2`],
    ] as const)('removes a %s attribution tag from the error and trace', async (_, message) => {
      const { execute, executeSQL } = setup();
      const add = vi.spyOn(requestStore, 'add');
      executeSQL.mockImplementation(async (_sql, options) => {
        throw new Error(message(`\n/*${options.sqlComment}*/`));
      });

      const result = await execute('SELECT 1 /', client);
      expect(result.error).toBe(message(''));
      expect(JSON.stringify(result)).not.toMatch(/application=|\/\*action=/);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: message('') }));
    });

    it.each([
      ['postgres', 'SOURCE_UNREACHABLE'],
      [undefined, 'EXECUTION_ERROR'],
    ] as const)('classifies network failures with source type %s', async (type, code) => {
      const { execute, executeSQL } = setup('postgres', { source: 'prod' }, { source: { type } });
      executeSQL.mockRejectedValue(refused());
      expect(await execute('SELECT 1')).toMatchObject({ success: false, code });
    });

    it.each(['connecting', 'running'])('advises retry only before dispatch (failure while %s)', async (stage) => {
      const { execute, executeSQL, manager } = setup('postgres', { source: 'prod' });
      if (stage === 'connecting') manager.connect.mockRejectedValueOnce(refused());
      else executeSQL.mockRejectedValue(new Error('Connection terminated unexpectedly'));

      const result = await execute('INSERT INTO orders VALUES (1)');
      expect(result).toMatchObject({ code: 'SOURCE_UNREACHABLE', details: { source_id: 'prod' } });
      if (stage === 'connecting') {
        expect(result.error).toMatch(/is unreachable\..*then retry\.$/);
        expect(executeSQL).not.toHaveBeenCalled();
      } else {
        expect(result.error).toContain("'prod'");
        expect(result.error).toContain('may have completed');
        expect(result.error).toContain('check whether a write took effect');
        expect(result.error).not.toMatch(/then retry/);
      }
    });
  });

  describe('attribution', () => {
    const alice = asPrincipal('alice');
    const grant = { grantedTo: ['alice'] };
    let log: MockInstance<typeof console.error>;
    let add: MockInstance<typeof requestStore.add>;

    beforeEach(() => {
      log = vi.spyOn(console, 'error').mockImplementation(() => {});
      add = vi.spyOn(requestStore, 'add');
    });

    const accessLines = () => log.mock.calls.map(([first]) => String(first)).filter((line) => line.startsWith('access '));

    it('tags a client without adding a principal or access log', async () => {
      const { execute, executeSQL } = setup();
      await execute('SELECT 1', client);
      expect(executeSQL).toHaveBeenCalledWith('SELECT 1', expect.objectContaining({
        sqlComment: "action='execute_sql',application='dbhub',client='claude-code'",
      }));
      expect(add.mock.calls[0][0].principal).toBeUndefined();
      expect(accessLines()).toEqual([]);
    });

    it('uses the exposed name in the tag and the configured name in the access log', async () => {
      const { execute, executeSQL } = setup('sqlite', {}, { ...grant, name: 'execute_sql_test_source' });
      expect((await execute('SELECT 1', alice)).success).toBe(true);
      expect(executeSQL).toHaveBeenCalledWith('SELECT 1', expect.objectContaining({
        sqlComment: "action='execute_sql_test_source',application='dbhub',principal='alice'",
      }));
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ principal: 'alice', success: true }));
      expect(accessLines()).toEqual([
        expect.stringMatching(/^access principal=alice source=test_source tool=execute_sql outcome=ok duration_ms=\d+$/),
      ]);
    });

    it.each([
      ['READONLY_VIOLATION', undefined],
      ['EXECUTION_ERROR', new Error('no such table: sentinel_9f3a')],
      ['SOURCE_UNREACHABLE', refused('connect ECONNREFUSED sentinel_9f3a')],
    ] as const)('logs only the error code for %s', async (code, error) => {
      const { execute, executeSQL } = setup('postgres', { readonly: !error }, grant);
      if (error) executeSQL.mockRejectedValue(error);
      expect((await execute('DELETE FROM sentinel_9f3a', alice)).code).toBe(code);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ principal: 'alice', success: false }));
      expect(accessLines()).toEqual([
        expect.stringMatching(new RegExp(`^access principal=alice source=test_source tool=execute_sql outcome=${code} duration_ms=\\d+$`)),
      ]);
      expect(log.mock.calls.flat().join('\n')).not.toContain('sentinel_9f3a');
    });

    it('logs a revoked grant and refuses the call before dispatch', async () => {
      const { execute, executeSQL, manager } = setup('sqlite', {}, grant);
      manager.configIfLive = { ...manager.configIfLive, access: NO_PRINCIPALS };
      expect((await execute('SELECT 1', alice)).code).toBe('CONFIG_CHANGED');
      expect(executeSQL).not.toHaveBeenCalled();
      expect(accessLines()).toEqual([expect.stringContaining('principal=alice source=test_source tool=execute_sql outcome=CONFIG_CHANGED ')]);
    });

    it.each([
      ['prod db\noutcome=ok principal=mallory', 'prod%20db%0Aoutcome%3Dok%20principal%3Dmallory'],
      [`${'a'.repeat(64)}_east`, `${'a'.repeat(64)}_east`],
    ])('logs the entire source ID %j on one line', async (source, encoded) => {
      const { execute } = setup('sqlite', { source }, grant);
      await execute('SELECT 1', alice);
      expect(accessLines().map((line) => line.replace(/ duration_ms=\d+$/, ''))).toEqual([
        `access principal=alice source=${encoded} tool=execute_sql outcome=ok`,
      ]);
    });
  });

  describeRequestTracking('execute_sql', (name) => setup('sqlite', {}, { name }).execute('SELECT 1'));
});
