import { describe, it, expect, vi, afterEach } from 'vitest';
import oracledb from 'oracledb';
import { OracleConnector } from '../oracle/index.js';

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
  async function connectRecording() {
    const seen: Array<{ module?: string; action?: string }> = [];
    const connection = {
      module: '',
      action: '',
      execute: vi.fn(async (_sql: string, _binds: unknown) => {
        seen.push({ module: connection.module, action: connection.action });
        return { rows: [] as Record<string, unknown>[] };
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
    return { connector, pool, connection, seen };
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

  it.each([
    ['getSchemas', 'schemas'],
    ['getTables', 'tables'],
    ['getViews', 'views'],
    ['getTableSchema', 'schema for table orders'],
    ['getTableIndexes', 'indexes for table orders'],
    ['getStoredProcedures', 'stored procedures'],
    ['getStoredProcedureDetail', 'stored procedure details'],
    ['getTableComment', null],
    ['getTableRowCount', null],
  ] as const)('tags %s and releases the session on failure', async (action, target) => {
    const { connector, connection } = await connectRecording();
    connection.close.mockClear();
    connection.execute.mockRejectedValueOnce(new Error('catalog unavailable'));

    const lookup = connector[action]('orders');
    if (target === null) {
      await expect(lookup).resolves.toBeNull();
    } else {
      await expect(lookup).rejects.toThrow(`Failed to get ${target}: catalog unavailable`);
    }
    expect(connection).toMatchObject({ module: 'search_objects', action });
    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it.each(['getTableSchema', 'getTableIndexes', 'getTableComment', 'getTableRowCount'] as const)(
    'binds folded identifiers and preserves mixed case for %s', async (action) => {
      const { connector, connection } = await connectRecording();
      await connector[action]('orders');
      await connector[action]('OrderItems', 'sales');
      await connector[action]('orders', 'SalesApp');
      expect(connection.execute.mock.calls.slice(1).map(([, binds]) => binds)).toEqual([
        { schema: 'APP', table_name: 'ORDERS' },
        { schema: 'SALES', table_name: 'OrderItems' },
        { schema: 'SalesApp', table_name: 'ORDERS' },
      ]);
    }
  );

  it('batches folded and mixed-case index lookups with bound table names', async () => {
    const { connector, connection } = await connectRecording();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [
      { table_name: 'ORDERS', name: 'ORDERS_PK' }, { table_name: "My'Table", name: 'IDX_ID' },
    ] });
    expect(await connector.getIndexNames('sales', ['orders', "My'Table"])).toEqual(
      new Map([['orders', ['ORDERS_PK']], ["My'Table", ['IDX_ID']]])
    );
    expect(connection.action).toBe('getIndexNames');
    expect(connection.execute).toHaveBeenCalledOnce();
    const [sql, binds] = connection.execute.mock.calls[0];
    expect(binds).toEqual({ schema: 'SALES', t0: 'ORDERS', t1: "My'Table" });
    expect(sql).not.toContain('all_ind_expressions');
  });

  it('reads column details for a batch, keyed by each relation as the caller spelled it', async () => {
    const column = {
      DATA_TYPE: 'NUMBER', DATA_LENGTH: 22, CHAR_LENGTH: 0, DATA_PRECISION: null, DATA_SCALE: null,
      NULLABLE: 'N', DATA_DEFAULT: null, DESCRIPTION: null,
    };
    const { connector, connection } = await connectRecording();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [
      { table_name: 'LineItems', COLUMN_NAME: 'Amount', ...column, DATA_DEFAULT: '0 ', DESCRIPTION: 'Net' },
      { table_name: 'ORDERS', COLUMN_NAME: 'ID', ...column },
      { table_name: 'ORDERS', COLUMN_NAME: 'NOTE', ...column, NULLABLE: 'Y' },
    ] });
    expect(await connector.getColumns('sales', [])).toEqual(new Map());
    const detail = { data_type: 'NUMBER', is_nullable: 'NO', column_default: null, description: null };
    expect(await connector.getColumns('sales', ['orders', 'missing', 'LineItems'])).toEqual(new Map([
      ['orders', [{ column_name: 'ID', ...detail }, { column_name: 'NOTE', ...detail, is_nullable: 'YES' }]],
      ['LineItems', [{ column_name: 'Amount', ...detail, column_default: '0', description: 'Net' }]],
    ]));
    expect(connection.action).toBe('getColumns');
    expect(connection.execute).toHaveBeenCalledOnce();
    const [sql, binds] = connection.execute.mock.calls[0];
    expect(binds).toEqual({ schema: 'SALES', t0: 'ORDERS', t1: 'MISSING', t2: 'LineItems' });
    expect(sql).toContain('ORDER BY c.table_name, c.column_id');
  });

  it('reads names without fetching column types, comments or defaults', async () => {
    const { connector, connection } = await connectRecording();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [
      { table_name: 'ORDERS', name: 'ID' }, { table_name: 'LineItems', name: 'Amount' },
    ] });
    expect(await connector.getColumnNames('sales', [])).toEqual(new Map());
    expect(await connector.getColumnNames('sales', ['orders', 'LineItems'])).toEqual(
      new Map([['orders', ['ID']], ['LineItems', ['Amount']]])
    );
    expect(connection.action).toBe('getColumnNames');
    expect(connection.execute).toHaveBeenCalledOnce();
    const [sql, binds] = connection.execute.mock.calls[0];
    expect(binds).toEqual({ schema: 'SALES', t0: 'ORDERS', t1: 'LineItems' });
    expect(sql).not.toMatch(/data_default|data_type|all_col_comments/i);
  });

  it('lists tables and views with one tagged catalog read', async () => {
    const { connector, connection, pool } = await connectRecording();
    pool.getConnection.mockClear();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [
      { TABLE_NAME: 'ACTIVE', TABLE_TYPE: 'VIEW' }, { TABLE_NAME: 'USERS', TABLE_TYPE: 'TABLE' },
    ] });
    expect(await connector.getTablesAndViews('sales')).toEqual({ tables: ['USERS'], views: ['ACTIVE'] });
    expect(pool.getConnection).toHaveBeenCalledTimes(1);
    expect(connection.action).toBe('getTablesAndViews');
    expect(connection.execute).toHaveBeenCalledTimes(1);
    expect(connection.execute.mock.calls[0][1]).toEqual({ schema: 'SALES' });
  });

  it('reads table summaries in one tagged query without column defaults', async () => {
    const { connector, connection } = await connectRecording();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [
      { TABLE_NAME: 'ORDERS', COLUMN_COUNT: 3, NUM_ROWS: null, COMMENTS: null },
    ] });
    expect(await connector.getRelationSummaries('sales', 'table')).toEqual([
      { name: 'ORDERS', column_count: 3, row_count: null },
    ]);
    expect(connection.action).toBe('getRelationSummaries');
    expect(connection.execute).toHaveBeenCalledOnce();
    expect(connection.execute.mock.calls[0][0]).not.toContain('data_default');
    expect(connection.execute.mock.calls[0][1]).toEqual({ schema: 'SALES' });
  });

  it('reads view summaries in one tagged query', async () => {
    const { connector, connection } = await connectRecording();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [
      { TABLE_NAME: 'ACTIVE', COLUMN_COUNT: 2, COMMENTS: null },
    ] });
    expect(await connector.getRelationSummaries('sales', 'view')).toEqual([
      { name: 'ACTIVE', column_count: 2 },
    ]);
    expect(connection.execute).toHaveBeenCalledOnce();
    expect(connection.execute.mock.calls[0][0]).toContain('all_views');
    expect(connection.execute.mock.calls[0][0]).not.toContain('num_rows');
    expect(connection.execute.mock.calls[0][1]).toEqual({ schema: 'SALES' });
  });

  it('keeps tables when the view catalog is inaccessible', async () => {
    const { connector, connection } = await connectRecording();
    connection.execute.mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce({ rows: [{ TABLE_NAME: 'USERS' }] });
    expect(await connector.getTablesAndViews()).toEqual({ tables: ['USERS'], views: [] });
  });

  it.each([false, true])('reads metadata in one session (indexes: %s)', async (full) => {
    const { connector, connection, pool } = await connectRecording();
    pool.getConnection.mockClear();
    connection.execute.mockClear().mockResolvedValueOnce({ rows: [{ NUM_ROWS: full ? 0 : null, COMMENTS: 'Sales' }] });
    expect(await connector.getTableMetadata('OrderItems', 'sales', full)).toEqual({
      rowCount: full ? 0 : null, comment: 'Sales', indexes: [],
    });
    expect(pool.getConnection).toHaveBeenCalledTimes(1);
    expect(connection.action).toBe('getTableMetadata');
    expect(connection.execute).toHaveBeenCalledTimes(full ? 2 : 1);
    expect(connection.execute.mock.calls[0][0]).toContain('LEFT JOIN all_tab_comments');
    for (const [, binds] of connection.execute.mock.calls) {
      expect(binds).toEqual({ schema: 'SALES', table_name: 'OrderItems' });
    }
  });

  it('allows field fallback only when the combined stats query fails', async () => {
    const { connector, connection } = await connectRecording();
    connection.execute.mockRejectedValueOnce(new Error('stats denied'));
    expect(await connector.getTableMetadata('items', 'sales', true)).toBeNull();
    connection.execute.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('indexes denied'));
    await expect(connector.getTableMetadata('items', 'sales', true)).rejects.toThrow('indexes denied');
  });

  it('reads the routine type, arguments and source on one tagged session', async () => {
    const { connector, connection, pool } = await connectRecording();
    pool.getConnection.mockClear();
    connection.close.mockClear();
    connection.execute.mockResolvedValueOnce({ rows: [{ OBJECT_TYPE: 'FUNCTION' }] });

    await connector.getStoredProcedureDetail('order_count', 'SalesApp');

    expect(pool.getConnection).toHaveBeenCalledTimes(1);
    expect(connection).toMatchObject({ module: 'search_objects', action: 'getStoredProcedureDetail' });
    expect(connection.execute.mock.calls.slice(1).map(([, binds]) => binds)).toEqual([
      { schema: 'SalesApp', name: 'ORDER_COUNT' },
      { schema: 'SalesApp', name: 'ORDER_COUNT' },
      { schema: 'SalesApp', name: 'ORDER_COUNT', object_type: 'FUNCTION' },
    ]);
    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the requested name and resolved schema in a missing routine error', async () => {
    const { connector } = await connectRecording();
    await expect(connector.getStoredProcedureDetail('missing')).rejects.toThrow(
      "Failed to get stored procedure details: Stored procedure 'missing' not found in schema 'APP'"
    );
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
    { thick: 'true', oracleThick: undefined, expected: ['initOracleClient', 'createPool'] },
    { thick: undefined, oracleThick: undefined, expected: ['createPool'] },
    { thick: 'false', oracleThick: true, expected: ['initOracleClient', 'createPool'] },
    { thick: 'true', oracleThick: false, expected: ['createPool'] },
  ])('with DBHUB_ORACLE_THICK=$thick and startup mode $oracleThick calls $expected in order', async ({ thick, oracleThick, expected }) => {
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
    await connector.connect('oracle://app:secret@db/FREEPDB1', undefined, { oracleThick });
    await connector.disconnect();

    // Thick mode is process-wide and must be enabled before the first pool exists.
    expect(calls).toEqual(expected);
  });

  it.each([
    'oracle://app:secret@db:2484/FREEPDB1?sslmode=require',
    'oracle://app:secret@db:2484/FREEPDB1?sslmode=verify-full',
    'oracle://app:secret@db:2484/FREEPDB1?sslmode=require&wallet_location=%2Fw&ssl_server_cert_dn=CN%3Ddb',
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

describe('OracleConnector.getTableIndexes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The catalog rows for
  //   CREATE TABLE users (id NUMBER PRIMARY KEY, name VARCHAR2(100), email VARCHAR2(100), age NUMBER,
  //                       score NUMBER GENERATED ALWAYS AS (age * 2) VIRTUAL);
  //   CREATE INDEX idx_users_lower_email ON users (LOWER(email));
  //   CREATE INDEX idx_users_age_name ON users (age, name DESC);
  //   CREATE INDEX idx_users_score ON users (score);
  // Function-based and DESC keys sit on hidden SYS_NC columns in ALL_IND_COLUMNS,
  // with the key itself in ALL_IND_EXPRESSIONS.COLUMN_EXPRESSION. A key on a
  // user-defined virtual column has an expression row as well, but its column
  // is user-generated (ALL_TAB_COLS.USER_GENERATED = 'YES').
  const catalog = [
    { INDEX_NAME: 'IDX_USERS_AGE_NAME', UNIQUENESS: 'NONUNIQUE', IS_PRIMARY: 0, COLUMN_NAME: 'AGE', COLUMN_EXPRESSION: null, USER_GENERATED: 'YES' },
    { INDEX_NAME: 'IDX_USERS_AGE_NAME', UNIQUENESS: 'NONUNIQUE', IS_PRIMARY: 0, COLUMN_NAME: 'SYS_NC00006$', COLUMN_EXPRESSION: '"NAME"', USER_GENERATED: 'NO' },
    { INDEX_NAME: 'IDX_USERS_LOWER_EMAIL', UNIQUENESS: 'NONUNIQUE', IS_PRIMARY: 0, COLUMN_NAME: 'SYS_NC00005$', COLUMN_EXPRESSION: 'LOWER("EMAIL")', USER_GENERATED: 'NO' },
    { INDEX_NAME: 'IDX_USERS_SCORE', UNIQUENESS: 'NONUNIQUE', IS_PRIMARY: 0, COLUMN_NAME: 'SCORE', COLUMN_EXPRESSION: '"AGE"*2', USER_GENERATED: 'YES' },
    { INDEX_NAME: 'SYS_C008201', UNIQUENESS: 'UNIQUE', IS_PRIMARY: 1, COLUMN_NAME: 'ID', COLUMN_EXPRESSION: null, USER_GENERATED: 'YES' },
  ];

  // Answers with the columns the statement selects, as the server would. The
  // expression only comes through when the statement keeps it to columns that
  // Oracle generated.
  function project(sql: string) {
    const list = /SELECT\s+([\s\S]*?)\s+FROM\s/i.exec(sql)![1];
    const names = list.split(',').map((item) => item.trim().split(/[\s.]+/).pop()!.toUpperCase());
    const generatedOnly = /user_generated\s*=\s*'NO'/i.test(sql);
    return catalog.map((row) => {
      const visible = { ...row, COLUMN_EXPRESSION: generatedOnly && row.USER_GENERATED !== 'NO' ? null : row.COLUMN_EXPRESSION };
      return Object.fromEntries(names.map((name) => [name, visible[name as keyof typeof visible]]));
    });
  }

  it('names function-based and DESC keys by what they index, and virtual-column keys by the column', async () => {
    const connection = {
      execute: vi.fn(async (sql: string) => ({ rows: /all_ind_columns/i.test(sql) ? project(sql) : [] })),
      close: vi.fn(async () => {}),
    };
    const pool = { getConnection: vi.fn(async () => connection), close: vi.fn(async () => {}) };
    vi.spyOn(oracledb, 'createPool').mockImplementation((async () => pool) as unknown as typeof oracledb.createPool);

    const connector = new OracleConnector();
    await connector.connect('oracle://app:secret@db/FREEPDB1');
    const indexes = await connector.getTableIndexes('users');
    await connector.disconnect();

    expect(indexes).toEqual([
      { index_name: 'IDX_USERS_AGE_NAME', column_names: ['AGE', 'NAME'], is_unique: false, is_primary: false },
      { index_name: 'IDX_USERS_LOWER_EMAIL', column_names: ['LOWER("EMAIL")'], is_unique: false, is_primary: false },
      { index_name: 'IDX_USERS_SCORE', column_names: ['SCORE'], is_unique: false, is_primary: false },
      { index_name: 'SYS_C008201', column_names: ['ID'], is_unique: true, is_primary: true },
    ]);
  });
});
