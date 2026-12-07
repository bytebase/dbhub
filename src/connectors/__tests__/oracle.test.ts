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

  it('sets module and action on every checkout of a reused pooled connection', async () => {
    // One session handed out for every checkout, as a pool of size one would:
    // node-oracledb does not reset module/action on release.
    const seen: Array<{ sql: string; module?: string; action?: string }> = [];
    const connection: Record<string, any> = {
      execute: vi.fn(async (sql: string) => {
        seen.push({ sql, module: connection.module, action: connection.action });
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
    await connector.executeSQL('SELECT 1 FROM dual', {});
    await connector.getTables('APP');
    await connector.executeSQL('SELECT 2 FROM dual', {});
    await connector.disconnect();

    expect(pool.getConnection).toHaveBeenCalledTimes(4);
    expect(seen.map(({ module, action }) => ({ module, action }))).toEqual([
      { module: 'connect', action: 'connect' },
      { module: 'execute_sql', action: 'executeSQL' },
      { module: 'search_objects', action: 'getTables' },
      { module: 'execute_sql', action: 'executeSQL' },
    ]);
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
      /not supported with DBHUB_ORACLE_THICK=true/
    );
    // Fails before switching the process to Thick mode or opening a pool.
    expect(initOracleClient).not.toHaveBeenCalled();
    expect(createPool).not.toHaveBeenCalled();
  });
});
