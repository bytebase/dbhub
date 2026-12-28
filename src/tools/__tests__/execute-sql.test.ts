import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { NO_PRINCIPALS } from '../../access/grants.js';
import { createExecuteSqlToolHandler } from '../execute-sql.js';
import { requestStore } from '../../requests/index.js';
import type { Connector, SQLResult } from '../../connectors/interface.js';
import type { ExecuteSqlToolConfig, SourceConfig } from '../../types/config.js';
import { asPrincipal, bindTool, createMockConnector, describeRequestTracking, parseToolResponse } from './helpers.js';

describe('execute-sql tool', () => {
  let mockConnector: Connector;
  // The tool's settings (readonly, max_rows), as its [[tools]] entry gives them
  let settings: Partial<ExecuteSqlToolConfig>;

  // A handler bound to `connector` as the connection of its source
  const handlerFor = (
    connector: Connector = mockConnector,
    { name, source, grantedTo }: { name?: string; source?: Partial<SourceConfig>; grantedTo?: string[] } = {}
  ) =>
    createExecuteSqlToolHandler(
      bindTool(connector, { name: 'execute_sql', source: 'test_source', ...settings }, { name, source, grantedTo })
    );

  // Run a handler (bound to the default mock connector unless given) and parse its response
  const execute = async (sql: string, handler = handlerFor()) => {
    const result: any = await handler({ sql }, null);
    return { result, parsed: parseToolResponse(result) };
  };

  beforeEach(() => {
    mockConnector = createMockConnector('sqlite');
    // No readonly, no max_rows
    settings = {};
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('basic execution', () => {
    it('should pass the SQL to the connector unchanged and return one entry per statement', async () => {
      const mockResult: SQLResult = {
        resultSets: [
          { sql: 'SELECT * FROM users', rows: [{ id: 1, name: 'test' }], rowCount: 1 },
          // Capped by max_rows: flagged, so it can be told from a complete result
          { sql: 'SELECT * FROM roles', rows: [{ id: 2 }, { id: 3 }], rowCount: 2, truncated: true },
        ],
      };
      vi.mocked(mockConnector.executeSQL).mockResolvedValue(mockResult);

      const sql = 'SELECT * FROM users; SELECT * FROM roles;';
      const { parsed } = await execute(sql);

      expect(parsed.success).toBe(true);
      expect(parsed.data.statements).toEqual([
        { sql: 'SELECT * FROM users', rows: [{ id: 1, name: 'test' }], count: 1 },
        { sql: 'SELECT * FROM roles', rows: [{ id: 2 }, { id: 3 }], count: 2, truncated: true },
      ]);
      expect(mockConnector.executeSQL).toHaveBeenCalledWith(sql, {
        readonly: false,
        maxRows: undefined,
        toolName: 'execute_sql',
        sqlComment: "action='execute_sql',application='dbhub'",
      });
    });

    it('should name the client in the statement tag when the request identifies it', async () => {
      vi.mocked(mockConnector.executeSQL).mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
      const extra = { http: { req: { headers: new Headers({ 'user-agent': 'claude-code/2.1.0' }) } } };

      await handlerFor()({ sql: 'SELECT 1' }, extra);

      expect(mockConnector.executeSQL).toHaveBeenCalledWith('SELECT 1', {
        readonly: false,
        maxRows: undefined,
        toolName: 'execute_sql',
        sqlComment: "action='execute_sql',application='dbhub',client='claude-code'",
      });
    });
  });

  // Error shaping and connection-failure classification live in
  // runToolRequest, the shell every tool handler runs in. They are covered
  // here once rather than per tool.
  describe('error handling', () => {
    it('should handle execution errors', async () => {
      vi.mocked(mockConnector.executeSQL).mockRejectedValue(new Error('Database error'));

      const { result, parsed } = await execute('SELECT * FROM invalid_table');

      expect(result.isError).toBe(true);
      expect(parsed.success).toBe(false);
      expect(parsed.error).toBe('Database error');
      expect(parsed.code).toBe('EXECUTION_ERROR');
    });

    // Drivers echo the SQL they were sent, which carries the attribution tag.
    it.each([
      ['whole', (tag: string) => `syntax error near '/${tag}' at line 2\nsql: SELECT 1 /${tag} - parameters:[]`],
      ['cut short', (tag: string) => `syntax error near '= = 1${tag.slice(0, 24)}' at line 2`],
    ])('should keep a statement tag echoed %s out of the error and the request trace', async (_, message) => {
      vi.mocked(mockConnector.executeSQL).mockImplementation(async (_sql, options) => {
        throw new Error(message(`\n/*${options.sqlComment}*/`));
      });
      const addSpy = vi.spyOn(requestStore, 'add').mockClear();
      const extra = { http: { req: { headers: new Headers({ 'user-agent': 'claude-code/2.1.0' }) } } };

      const result: any = await handlerFor()({ sql: 'SELECT 1 /' }, extra);

      const expected = message('');
      expect(result.isError).toBe(true);
      expect(parseToolResponse(result).error).toBe(expected);
      expect(result.content[0].text).not.toMatch(/application=|\/\*action=/);
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expected }));
    });

    // A handler whose connector fails executeSQL with a network error, on a
    // source of the type the connection-error classifier reads.
    const unreachable = (type: SourceConfig['type'] | undefined) => {
      const econn: any = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      econn.code = 'ECONNREFUSED';
      const connector = createMockConnector('postgres', 'prod', { executeSQL: vi.fn().mockRejectedValue(econn) });
      return handlerFor(connector, { source: { id: 'prod', type } });
    };

    it('returns SOURCE_UNREACHABLE, naming the source, when its connector throws a network error', async () => {
      const { result, parsed } = await execute('SELECT 1', unreachable('postgres'));

      expect(result.isError).toBe(true);
      expect(parsed.code).toBe('SOURCE_UNREACHABLE');
      expect(parsed.details.source_id).toBe('prod');
    });

    // An INSERT can reach the database and commit while its reply is lost on
    // the way back. Told to retry, a client would insert the row twice.
    it('does not advise a retry when the connection is lost under a statement', async () => {
      // What pg rejects with when the socket closes before the reply.
      const lost = new Error('Connection terminated unexpectedly');
      const connector = createMockConnector('postgres', 'prod', { executeSQL: vi.fn().mockRejectedValue(lost) });

      const { parsed } = await execute(
        "INSERT INTO orders VALUES (1)",
        handlerFor(connector, { source: { id: 'prod', type: 'postgres' } })
      );

      expect(parsed.code).toBe('SOURCE_UNREACHABLE');
      expect(parsed.error).toContain("'prod'");
      expect(parsed.error).toContain('may have completed');
      expect(parsed.error).toContain('check whether a write took effect');
      expect(parsed.error).not.toMatch(/then retry/);
    });

    it('advises a retry when the source could not be connected to, so nothing was sent', async () => {
      const econn: any = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      econn.code = 'ECONNREFUSED';
      const binding = bindTool(mockConnector, { name: 'execute_sql', source: 'prod' }, { source: { type: 'postgres' } });
      binding.manager.connect.mockRejectedValueOnce(econn);

      const { parsed } = await execute("INSERT INTO orders VALUES (1)", createExecuteSqlToolHandler(binding));

      expect(parsed.code).toBe('SOURCE_UNREACHABLE');
      expect(parsed.error).toMatch(/is unreachable\..*then retry\.$/);
      expect(mockConnector.executeSQL).not.toHaveBeenCalled();
    });

    it('falls through to EXECUTION_ERROR when the source has no type to classify the error by', async () => {
      const { result, parsed } = await execute('SELECT 1', unreachable(undefined));

      expect(result.isError).toBe(true);
      expect(parsed.code).toBe('EXECUTION_ERROR');
    });
  });

  // Attribution lives in runToolRequest too, and is covered here once.
  describe('a call by a named principal', () => {
    const SENTINEL = 'sentinel_9f3a';
    let errorSpy: MockInstance<typeof console.error>;
    let addSpy: MockInstance<typeof requestStore.add>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      addSpy = vi.spyOn(requestStore, 'add').mockClear();
      vi.mocked(mockConnector.executeSQL).mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    const accessLines = (): string[] =>
      errorSpy.mock.calls.map(([first]) => String(first)).filter((line) => line.startsWith('access '));

    it('carries the principal in the statement tag and the request trace, and logs one line', async () => {
      const handler = handlerFor(mockConnector, { name: 'execute_sql_test_source', grantedTo: ['alice'] });

      const result: any = await handler({ sql: `SELECT '${SENTINEL}'` }, asPrincipal('alice'));

      expect(parseToolResponse(result).success).toBe(true);
      expect(mockConnector.executeSQL).toHaveBeenCalledWith(
        `SELECT '${SENTINEL}'`,
        expect.objectContaining({ sqlComment: "action='execute_sql_test_source',application='dbhub',principal='alice'" })
      );
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ principal: 'alice', success: true }));
      // The tool as [[iam]] names it, beside its source: not the name it is exposed under.
      expect(accessLines()).toEqual([
        expect.stringMatching(/^access principal=alice source=test_source tool=execute_sql outcome=ok duration_ms=\d+$/),
      ]);
    });

    it.each<[string, string, () => void, { sourceType?: SourceConfig['type'] }]>([
      [
        'a statement the read-only tool refuses',
        'READONLY_VIOLATION',
        () => {
          settings = { readonly: true };
        },
        {},
      ],
      [
        'a statement the database rejects',
        'EXECUTION_ERROR',
        () => {
          vi.mocked(mockConnector.executeSQL).mockRejectedValue(new Error(`no such table: ${SENTINEL}`));
        },
        {},
      ],
      [
        'a source that cannot be reached',
        'SOURCE_UNREACHABLE',
        () => {
          const refused: any = new Error(`connect ECONNREFUSED 127.0.0.1:5432 ${SENTINEL}`);
          refused.code = 'ECONNREFUSED';
          vi.mocked(mockConnector.executeSQL).mockRejectedValue(refused);
        },
        { sourceType: 'postgres' },
      ],
    ])('logs %s by its error code, and nothing of the statement or the message', async (_name, code, arrange, { sourceType }) => {
      arrange();
      const handler = handlerFor(mockConnector, {
        grantedTo: ['alice'],
        source: sourceType ? { type: sourceType } : undefined,
      });

      const result: any = await handler({ sql: `DELETE FROM ${SENTINEL}` }, asPrincipal('alice'));

      expect(parseToolResponse(result).code).toBe(code);
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ principal: 'alice', success: false }));
      expect(accessLines()).toEqual([
        expect.stringMatching(new RegExp(`^access principal=alice source=test_source tool=execute_sql outcome=${code} duration_ms=\\d+$`)),
      ]);
      expect(errorSpy.mock.calls.flat().join('\n')).not.toContain(SENTINEL);
    });

    it('logs a call a reload overtook, which never ran', async () => {
      const tool = { name: 'execute_sql', source: 'test_source' } as const;
      const binding = bindTool(mockConnector, tool, { grantedTo: ['alice'] });
      const handler = createExecuteSqlToolHandler(binding);
      // Revoke only the grant, keeping the same source and tool.
      binding.manager.configIfLive = { ...binding.manager.configIfLive, access: NO_PRINCIPALS };

      const result: any = await handler({ sql: 'SELECT 1' }, asPrincipal('alice'));

      expect(parseToolResponse(result).code).toBe('CONFIG_CHANGED');
      expect(mockConnector.executeSQL).not.toHaveBeenCalled();
      expect(accessLines()).toEqual([expect.stringContaining('principal=alice source=test_source tool=execute_sql outcome=CONFIG_CHANGED ')]);
    });

    // Unlike the statement tag, the line keeps the whole value: nothing is dropped or cut.
    it.each([
      ['a line break and text that reads as fields', 'prod db\noutcome=ok principal=mallory', 'prod%20db%0Aoutcome%3Dok%20principal%3Dmallory'],
      ['more than 64 characters, which another source shares', `${'a'.repeat(64)}_east`, `${'a'.repeat(64)}_east`],
    ])('logs a source ID with %s whole, as one line of key=value pairs', async (_name, id, logged) => {
      const handler = handlerFor(mockConnector, { grantedTo: ['alice'], source: { id } });

      await handler({ sql: 'SELECT 1' }, asPrincipal('alice'));

      expect(accessLines().map((line) => line.replace(/ duration_ms=\d+$/, ''))).toEqual([
        `access principal=alice source=${logged} tool=execute_sql outcome=ok`,
      ]);
    });

    it('adds nothing for a caller that is not a principal', async () => {
      const extra = { http: { req: { headers: new Headers({ 'user-agent': 'claude-code/2.1.0' }) } } };

      await handlerFor()({ sql: 'SELECT 1' }, extra);

      expect(mockConnector.executeSQL).toHaveBeenCalledWith(
        'SELECT 1',
        expect.objectContaining({ sqlComment: "action='execute_sql',application='dbhub',client='claude-code'" })
      );
      expect(addSpy.mock.calls[0][0].principal).toBeUndefined();
      expect(accessLines()).toEqual([]);
    });
  });

  describe('read-only mode enforcement', () => {
    // Statement-classification coverage (write keywords, comment stripping,
    // dialect-specific bypasses, ...) is pinned in
    // src/utils/__tests__/sql-access-policy.test.ts. These tests only prove
    // the handler wires into that policy.
    beforeEach(() => {
      // The tool's readonly mode, as its [[tools]] entry sets it
      settings = { readonly: true, max_rows: 100 };
    });

    it('should allow SELECT statements, passing readonly and max_rows on to the connector', async () => {
      const mockResult: SQLResult = { resultSets: [{ rows: [{ id: 1 }], rowCount: 1 }] };
      vi.mocked(mockConnector.executeSQL).mockResolvedValue(mockResult);

      const { parsed } = await execute('SELECT * FROM users');

      expect(parsed.success).toBe(true);
      expect(mockConnector.executeSQL).toHaveBeenCalledWith('SELECT * FROM users', {
        readonly: true,
        maxRows: 100,
        toolName: 'execute_sql',
        sqlComment: "action='execute_sql',application='dbhub'",
      });
    });

    it.each([
      ['a write statement', "INSERT INTO users (name) VALUES ('test')"],
      ['a multi-statement containing a write', 'SELECT 1; DROP TABLE t'],
    ])('should reject %s', async (_, sql) => {
      const { result, parsed } = await execute(sql);

      expect(result.isError).toBe(true);
      expect(parsed.code).toBe('READONLY_VIOLATION');
      expect(mockConnector.executeSQL).not.toHaveBeenCalled();
    });

    it('should say so when PostgreSQL SQL was refused because it could not be parsed', async () => {
      const postgres = createMockConnector('postgres', 'pg_source');

      const { result, parsed } = await execute('SELECT * FORM users', handlerFor(postgres));

      expect(result.isError).toBe(true);
      expect(parsed.code).toBe('READONLY_VIOLATION');
      expect(parsed.error).toContain('could not be parsed as PostgreSQL');
      expect(parsed.error).toContain('syntax error at or near "FORM" (position 10)');
      expect(postgres.executeSQL).not.toHaveBeenCalled();
    });

    it.each(['mysql', 'mariadb'] as const)('explains ambiguous %s quoting without echoing SQL', async (type) => {
      const connector = createMockConnector(type);
      const handler = handlerFor(connector);
      for (const sql of [String.raw`SELECT 'O\'Brien'`, String.raw`SELECT "a\"b"`]) {
        const { parsed } = await execute(sql, handler);
        expect(parsed.code).toBe('READONLY_VIOLATION');
        expect(parsed.error).toContain('ambiguous across SQL modes');
        expect(parsed.error).toContain("double embedded single quotes ('')");
        expect(parsed.error).not.toContain(sql);
      }
      const { parsed } = await execute('SELECT (', handler);
      expect(parsed.error).not.toContain('ambiguous');
      expect(connector.executeSQL).not.toHaveBeenCalled();
    });

    it('rejects oversized MySQL SQL before dispatch', async () => {
      const mysql = createMockConnector('mysql', 'mysql_source');
      const { parsed } = await execute("SELECT 1" + " ".repeat(102400), handlerFor(mysql));
      expect(parsed.code).toBe("INVALID_INPUT");
      expect(mysql.executeSQL).not.toHaveBeenCalled();
    });

    it('should not let a quote inside a MySQL # comment hide a write', async () => {
      const mysql = createMockConnector('mysql', 'mysql_source');

      const { parsed } = await execute("SELECT 1 # it's a note\n; DROP TABLE users", handlerFor(mysql));

      expect(parsed.code).toBe('READONLY_VIOLATION');
      expect(mysql.executeSQL).not.toHaveBeenCalled();
    });

    it('should allow a query that starts with a MySQL # comment', async () => {
      const mysql = createMockConnector('mysql', 'mysql_source');
      vi.mocked(mysql.executeSQL).mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });

      const { parsed } = await execute('# list users\nSELECT * FROM users', handlerFor(mysql));

      expect(parsed.success).toBe(true);
    });

    it.each(['mysql', 'mariadb', 'sqlite', 'sqlserver'] as const)(
      'should allow a %s SELECT written without a space after the keyword',
      async (type) => {
        const connector = createMockConnector(type, `${type}_source`);
        vi.mocked(connector.executeSQL).mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });

        const { parsed } = await execute('SELECT(SELECT COUNT(*) FROM orders) AS n', handlerFor(connector));

        expect(parsed.success).toBe(true);
        expect(connector.executeSQL).toHaveBeenCalled();
      }
    );

    it('should forward the connector dialect to the classifier (MySQL conditional comment bypass)', async () => {
      const { parsed } = await execute(
        'SELECT 1; /*!50000 DROP TABLE users */',
        handlerFor(createMockConnector('mysql', 'mysql_source'))
      );

      expect(parsed.code).toBe('READONLY_VIOLATION');
    });
  });

  describe('edge cases', () => {
    it.each([
      ['empty string', ''],
      ['only semicolons and whitespace', '   ;  ;  ; '],
    ])('should handle %s', async (_, sql) => {
      const mockResult: SQLResult = { resultSets: [{ rows: [], rowCount: 0 }] };
      vi.mocked(mockConnector.executeSQL).mockResolvedValue(mockResult);

      expect((await execute(sql)).parsed.success).toBe(true);
    });
  });

  describeRequestTracking('execute_sql', async (name) => {
    vi.mocked(mockConnector.executeSQL).mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
    await handlerFor(mockConnector, { name })({ sql: 'SELECT 1' }, null);
  });
});
