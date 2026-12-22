import { describe, it, expect, vi, afterEach } from 'vitest';
import oracledb from 'oracledb';
import { OracleConnector } from '../oracle/index.js';

describe('OracleConnector.splitStatements', () => {
  const split = OracleConnector.splitStatements;

  it('splits plain SQL on top-level semicolons and drops the terminators', () => {
    expect(split("INSERT INTO t VALUES (1); SELECT * FROM t;")).toEqual([
      'INSERT INTO t VALUES (1)',
      'SELECT * FROM t',
    ]);
  });

  it('keeps an anonymous block whole, semicolons included', () => {
    const block = 'BEGIN\n  UPDATE t SET x = 1;\n  DELETE FROM u;\nEND;';
    expect(split(block)).toEqual([block]);
  });

  it('keeps a PL/SQL block whole inside a mixed batch', () => {
    const block = 'BEGIN\n  UPDATE t SET x = 1;\nEND;';
    expect(split(`INSERT INTO t VALUES (1);\n${block}\nSELECT * FROM t`)).toEqual([
      'INSERT INTO t VALUES (1)',
      block,
      'SELECT * FROM t',
    ]);
  });

  it('handles DECLARE sections, nested blocks, IF/LOOP/CASE and exception handlers', () => {
    const block = [
      'DECLARE',
      '  n NUMBER := 0;',
      'BEGIN',
      '  FOR r IN (SELECT CASE WHEN x > 1 THEN 1 ELSE 0 END AS c FROM t) LOOP',
      '    IF r.c = 1 THEN n := n + 1; END IF;',
      '    CASE n WHEN 1 THEN NULL; ELSE NULL; END CASE;',
      '  END LOOP;',
      '  BEGIN',
      '    NULL;',
      '  EXCEPTION WHEN OTHERS THEN NULL;',
      '  END;',
      'END;',
    ].join('\n');
    expect(split(`${block}\nSELECT 1 FROM dual`)).toEqual([block, 'SELECT 1 FROM dual']);
  });

  it('keeps two routine definitions apart', () => {
    const fn = 'CREATE OR REPLACE FUNCTION f RETURN NUMBER IS\nBEGIN\n  RETURN 1;\nEND;';
    const proc = 'CREATE OR REPLACE PROCEDURE p(x OUT NUMBER) IS\nBEGIN\n  x := 1;\nEND;';
    expect(split(`${fn}\n/\n${proc}\n/`)).toEqual([fn, proc]);
    expect(split(`${fn}\n${proc}`)).toEqual([fn, proc]);
  });

  it('treats a package spec as one unit even though it has no BEGIN', () => {
    const pkg = 'CREATE PACKAGE pk IS\n  PROCEDURE a;\n  FUNCTION b RETURN NUMBER;\nEND pk;';
    expect(split(`${pkg}\nSELECT 1 FROM dual`)).toEqual([pkg, 'SELECT 1 FROM dual']);
  });

  it('ignores keywords and semicolons inside strings and comments', () => {
    const sql = "SELECT q'[begin; end;]' AS s, 'end' AS e FROM dual; -- begin\nSELECT 2 FROM dual";
    // A comment between statements is boundary noise, not part of the next statement.
    expect(split(sql)).toEqual([
      "SELECT q'[begin; end;]' AS s, 'end' AS e FROM dual",
      'SELECT 2 FROM dual',
    ]);
  });

  it('drops SQL*Plus slash terminator lines', () => {
    expect(split('SELECT 1 FROM dual;\n/\n')).toEqual(['SELECT 1 FROM dual']);
    expect(split('BEGIN NULL; END;\n/')).toEqual(['BEGIN NULL; END;']);
  });

  it('honours a slash line as the boundary of plain SQL with no semicolon', () => {
    expect(split('SELECT 1 FROM dual\n/\nSELECT 2 FROM dual')).toEqual([
      'SELECT 1 FROM dual',
      'SELECT 2 FROM dual',
    ]);
  });

  it('ignores empty statements from consecutive separators', () => {
    expect(split('SELECT 1 FROM dual;; SELECT 2 FROM dual;\n;\n')).toEqual([
      'SELECT 1 FROM dual',
      'SELECT 2 FROM dual',
    ]);
  });

  it('keeps a compound trigger whole through its section terminators', () => {
    const trigger = [
      'CREATE OR REPLACE TRIGGER audit_t',
      '  FOR INSERT OR UPDATE ON t',
      '  COMPOUND TRIGGER',
      '  n NUMBER := 0;',
      '  BEFORE STATEMENT IS',
      '  BEGIN',
      '    n := 0;',
      '  END BEFORE STATEMENT;',
      '  AFTER EACH ROW IS',
      '  BEGIN',
      '    n := n + 1;',
      '  END AFTER EACH ROW;',
      '  AFTER STATEMENT IS',
      '  BEGIN',
      '    NULL;',
      '  END AFTER STATEMENT;',
      'END audit_t;',
    ].join('\n');
    expect(split(`${trigger}\nSELECT 1 FROM dual`)).toEqual([trigger, 'SELECT 1 FROM dual']);
  });
});

describe('OracleConnector.bindsFor', () => {
  it('names each :N placeholder after parameters[N-1], once, in any order', () => {
    expect(OracleConnector.bindsFor('SELECT :2 AS a, :1 AS b, :1 AS c FROM dual', ['one', 'two'])).toEqual({
      '1': 'one',
      '2': 'two',
    });
  });

  it('includes only the placeholders the statement uses', () => {
    expect(OracleConnector.bindsFor('SELECT :2 FROM dual', ['one', 'two', 'three'])).toEqual({ '2': 'two' });
    expect(OracleConnector.bindsFor('SELECT 1 FROM dual', ['one'])).toEqual({});
  });

  it('ignores :N inside literals, comments and PostgreSQL-style casts', () => {
    expect(OracleConnector.bindsFor("SELECT q'[:1]' AS s, ':2' AS t, x::1 FROM dual -- :3", ['a', 'b', 'c'])).toEqual({});
  });
});

describe('OracleConnector.convertNumber', () => {
  it('returns safe integers as numbers, larger integers as BigInt, decimals as numbers', () => {
    expect(OracleConnector.convertNumber('42')).toBe(42);
    expect(OracleConnector.convertNumber('-7')).toBe(-7);
    expect(OracleConnector.convertNumber('9007199254740991')).toBe(9007199254740991);
    expect(OracleConnector.convertNumber('9007199254740993')).toBe(9007199254740993n);
    expect(OracleConnector.convertNumber('-12345678901234567890')).toBe(-12345678901234567890n);
    expect(OracleConnector.convertNumber('1.5')).toBe(1.5);
    expect(OracleConnector.convertNumber('1E+125')).toBe(1e125);
    expect(OracleConnector.convertNumber(null)).toBeNull();
  });
});

describe('OracleConnector session tags', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * A connector whose pool hands out one session for every checkout, as a pool
   * of size one would (node-oracledb does not reset module/action on release),
   * and the tag that session carried for each statement run after connecting.
   */
  async function connectRecording(): Promise<{
    connector: OracleConnector;
    pool: { getConnection: ReturnType<typeof vi.fn> };
    seen: Array<{ module?: string; action?: string }>;
  }> {
    const seen: Array<{ module?: string; action?: string }> = [];
    const connection: Record<string, any> = {
      execute: vi.fn(async () => {
        seen.push({ module: connection.module, action: connection.action });
        return { rows: [] };
      }),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const pool = {
      getConnection: vi.fn(async () => connection),
      close: vi.fn(async () => {}),
    };
    vi.spyOn(oracledb, 'createPool').mockImplementation((async () => pool) as unknown as typeof oracledb.createPool);

    const connector = new OracleConnector();
    await connector.connect('oracle://app:secret@db/FREEPDB1');
    return { connector, pool, seen };
  }

  it('sets module and action on every checkout of a reused pooled connection', async () => {
    const { connector, pool, seen } = await connectRecording();
    await connector.executeSQL('SELECT 1 FROM dual', {});
    await connector.getTables('APP');
    await connector.executeSQL('SELECT 2 FROM dual', {});
    await connector.disconnect();

    expect(pool.getConnection).toHaveBeenCalledTimes(4);
    expect(seen).toEqual([
      { module: 'connect', action: 'connect' },
      { module: 'execute_sql', action: 'executeSQL' },
      { module: 'search_objects', action: 'getTables' },
      { module: 'execute_sql', action: 'executeSQL' },
    ]);
  });

  it('reports the calling tool as the action of the statements it runs', async () => {
    const { connector, seen } = await connectRecording();
    seen.length = 0;
    await connector.executeSQL('SELECT 1 FROM dual', { toolName: 'salary_search' });
    // The next caller on the same session does not inherit it.
    await connector.executeSQL('SELECT 2 FROM dual', {});
    await connector.executeSQL('SELECT 3 FROM dual', { toolName: '' });

    expect(seen).toEqual([
      { module: 'execute_sql', action: 'salary_search' },
      { module: 'execute_sql', action: 'executeSQL' },
      { module: 'execute_sql', action: 'executeSQL' },
    ]);
  });

  it('reports the calling tool as the action of an EXPLAIN', async () => {
    const { connector, seen } = await connectRecording();
    seen.length = 0;
    await connector.executeSQL('EXPLAIN SELECT 1 FROM dual', { toolName: 'explain_sql_prod', readonly: true });
    await connector.executeSQL('EXPLAIN SELECT 1 FROM dual', {});

    // Each EXPLAIN is three statements: the plan, reading it, and clearing it.
    expect(seen).toEqual([
      ...Array(3).fill({ module: 'explain_sql', action: 'explain_sql_prod' }),
      ...Array(3).fill({ module: 'explain_sql', action: 'explainQuery' }),
    ]);
  });

  it.each([
    { name: 'an ASCII name', toolName: `execute_sql_${'a'.repeat(30)}`, action: `execute_sql_${'a'.repeat(20)}` },
    { name: 'a name of exactly 32 bytes', toolName: 'é'.repeat(16), action: 'é'.repeat(16) },
    { name: 'two-byte characters', toolName: 'é'.repeat(20), action: 'é'.repeat(16) },
    // 1 + 10 x 3 = 31 bytes: the next character would end past the limit.
    { name: 'a character that straddles the limit', toolName: `a${'日'.repeat(11)}`, action: `a${'日'.repeat(10)}` },
    { name: 'surrogate pairs', toolName: '😀'.repeat(9), action: '😀'.repeat(8) },
  ])('cuts the action to 32 bytes without splitting a character: $name', async ({ toolName, action }) => {
    const { connector, seen } = await connectRecording();
    seen.length = 0;
    await connector.executeSQL('SELECT 1 FROM dual', { toolName });

    expect(seen).toEqual([{ module: 'execute_sql', action }]);
    expect(Buffer.byteLength(seen[0].action!)).toBeLessThanOrEqual(32);
  });
});

describe('OracleConnector thick mode', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { thick: 'true', expected: ['initOracleClient', 'createPool'] },
    { thick: undefined, expected: ['createPool'] },
  ])('with DBHUB_ORACLE_THICK=$thick calls $expected in order', async ({ thick, expected }) => {
    vi.stubEnv('DBHUB_ORACLE_THICK', thick);
    const calls: string[] = [];
    const connection = {
      execute: vi.fn(async () => ({ rows: [{ SCHEMA_NAME: 'APP' }] })),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const pool = {
      getConnection: vi.fn(async () => connection),
      close: vi.fn(async () => {}),
    };
    // Stubbed so the test never loads the Oracle Client libraries.
    vi.spyOn(oracledb, 'initOracleClient').mockImplementation(() => {
      calls.push('initOracleClient');
    });
    vi.spyOn(oracledb, 'createPool').mockImplementation((async () => {
      calls.push('createPool');
      return pool;
    }) as unknown as typeof oracledb.createPool);

    const connector = new OracleConnector();
    await connector.connect('oracle://app:secret@db/FREEPDB1');
    await connector.disconnect();

    // Thick mode is process-wide and must be enabled before the first pool exists.
    expect(calls).toEqual(expected);
  });

  it.each([
    'oracle://app:secret@db:2484/FREEPDB1?sslmode=require',
    'oracle://app:secret@db:2484/FREEPDB1?sslmode=verify-full',
    'oracle://app:secret@db:2484/FREEPDB1?sslmode=require&ssl_server_cert_dn=CN%3Ddb',
  ])('rejects TLS options it cannot enforce in Thick mode: %s', async (dsn) => {
    vi.stubEnv('DBHUB_ORACLE_THICK', 'true');
    const initOracleClient = vi.spyOn(oracledb, 'initOracleClient').mockImplementation(() => {});
    const createPool = vi.spyOn(oracledb, 'createPool');

    await expect(new OracleConnector().connect(dsn)).rejects.toThrow(
      /not supported in Thick mode/
    );
    // Fails before switching the process to Thick mode or opening a pool.
    expect(initOracleClient).not.toHaveBeenCalled();
    expect(createPool).not.toHaveBeenCalled();
  });
});
