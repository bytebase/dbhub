import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { OracleDbContainer, StartedOracleDbContainer } from '@testcontainers/oraclefree';
import { OracleConnector } from '../oracle/index.js';
import { stallingProxy } from './shared/connect-stall.js';
import { IntegrationTestBase, type TestContainer, type DatabaseTestConfig } from './shared/integration-test-base.js';
import { isSqlAllowed } from '../../utils/sql-access-policy.js';
import type { Connector } from '../interface.js';

// Oracle Database 23ai Free. The `faststart` variant ships with the database
// already expanded, trading a larger pull for a much shorter startup.
const ORACLE_IMAGE = 'gvenzl/oracle-free:23-slim-faststart';
const APP_USER = 'test';
const APP_PASSWORD = 'test';

class OracleTestContainer implements TestContainer {
  constructor(private container: StartedOracleDbContainer) {}

  getConnectionUri(): string {
    // oracle://user:password@host:port/service
    return `oracle://${APP_USER}:${APP_PASSWORD}@${this.container.getHost()}:${this.container.getPort()}/${this.container.getDatabase()}`;
  }

  async stop(): Promise<void> {
    await this.container.stop();
  }
}

class OracleIntegrationTest extends IntegrationTestBase<OracleTestContainer> {
  constructor() {
    const config: DatabaseTestConfig = {
      // Every Oracle user is a schema; the container's application user is
      // the session's default schema.
      expectedSchemas: [APP_USER.toUpperCase()],
      // Unquoted identifiers are folded to upper case by Oracle.
      expectedTables: ['USERS', 'ORDERS', 'PRODUCTS'],
      supportsStoredProcedures: true,
      expectedStoredProcedures: ['GET_USER_COUNT', 'CALCULATE_TOTAL_AGE'],
      supportsComments: true,
      // A READ ONLY transaction makes the server itself reject DML.
      readonlyWriteError: /ORA-01456/,
      // Stall the login after the listener accepts the first TNS packet.
      connectStall: { stallAt: [1], initScript: 'SELECT 1 FROM dual' },
      valueFormat: {
        expressions: {
          // No date-only type: DATE carries a time of day, and is covered with
          // TIMESTAMP in the Oracle-specific tests below.
          date: null,
          timestamp: "TIMESTAMP '2024-03-01 12:34:56'",
          timestampMicros: "TIMESTAMP '2024-03-01 12:34:56.123456'",
          instant: "TIMESTAMP '2024-03-01 12:34:56 +09:00'",
          time: null,
          bigInteger: '9007199254740993',
          binary: "HEXTORAW('48656c6c6f')",
          nullDate: 'CAST(NULL AS DATE)',
        },
        from: ' FROM dual',
        knownGaps: () => ({
          timestampMicros: '2024-03-01 12:34:56.123',
          instant: '2024-03-01T03:34:56.000Z',
        }),
      },
      sessionState: [
        {
          state: 'the current schema',
          change: 'ALTER SESSION SET CURRENT_SCHEMA = SYSTEM',
          read: "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS v FROM dual",
          changed: 'SYSTEM',
          leftByWritableTool: true,
        },
        {
          state: 'a session parameter',
          change: "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY'",
          read: "SELECT value AS v FROM nls_session_parameters WHERE parameter = 'NLS_DATE_FORMAT'",
          changed: 'YYYY',
          leftByWritableTool: true,
        },
      ],
    };
    super(config);
  }

  async createContainer(): Promise<OracleTestContainer> {
    const container = await new OracleDbContainer(ORACLE_IMAGE)
      .withUsername(APP_USER)
      .withPassword(APP_PASSWORD)
      .withStartupTimeout(300_000)
      .start();

    return new OracleTestContainer(container);
  }

  createConnector(): Connector {
    return new OracleConnector();
  }

  protected userLimitedSQL(rows: number): string {
    return `SELECT * FROM users ORDER BY id FETCH FIRST ${rows} ROWS ONLY`;
  }

  async setupTestData(connector: Connector): Promise<void> {
    await connector.executeSQL(`
      CREATE TABLE users (
        id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        name VARCHAR2(100) NOT NULL,
        email VARCHAR2(100) UNIQUE NOT NULL,
        age NUMBER
      )
    `, {});

    await connector.executeSQL(`
      CREATE TABLE orders (
        id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        user_id NUMBER,
        total NUMBER(10,2),
        created_at TIMESTAMP DEFAULT SYSTIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `, {});

    await connector.executeSQL(`
      CREATE TABLE products (
        id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        name VARCHAR2(100) NOT NULL,
        price NUMBER(10,2)
      )
    `, {});

    await connector.executeSQL(`CREATE VIEW active_users AS SELECT id, name FROM users WHERE age IS NOT NULL`, {});

    // Table and column comments
    await connector.executeSQL(`COMMENT ON TABLE users IS 'Application users'`, {});
    await connector.executeSQL(`COMMENT ON COLUMN users.name IS 'Full name of the user'`, {});
    await connector.executeSQL(`COMMENT ON COLUMN users.email IS 'Unique email address'`, {});

    // One batch of several statements: exercises the connector's splitting.
    await connector.executeSQL(`
      INSERT INTO users (name, email, age) VALUES ('John Doe', 'john@example.com', 30);
      INSERT INTO users (name, email, age) VALUES ('Jane Smith', 'jane@example.com', 25);
      INSERT INTO users (name, email, age) VALUES ('Bob Johnson', 'bob@example.com', 35);
    `, {});

    await connector.executeSQL(`
      INSERT INTO orders (user_id, total) VALUES (1, 99.99);
      INSERT INTO orders (user_id, total) VALUES (1, 149.50);
      INSERT INTO orders (user_id, total) VALUES (2, 75.25);
    `, {});

    await connector.executeSQL(`
      INSERT INTO products (name, price) VALUES ('Widget A', 19.99);
      INSERT INTO products (name, price) VALUES ('Widget B', 29.99);
    `, {});

    // A function and a procedure: PL/SQL bodies must reach the server whole,
    // internal semicolons included.
    await connector.executeSQL(`
      CREATE OR REPLACE FUNCTION get_user_count RETURN NUMBER IS
        n NUMBER;
      BEGIN
        SELECT COUNT(*) INTO n FROM users;
        RETURN n;
      END;
    `, {});

    await connector.executeSQL(`
      CREATE OR REPLACE PROCEDURE calculate_total_age(p_total OUT NUMBER) IS
      BEGIN
        SELECT NVL(SUM(age), 0) INTO p_total FROM users WHERE age IS NOT NULL;
      END;
    `, {});

    // A READ ONLY snapshot can briefly predate the users DDL (ORA-01466).
    // Wait for the fixture to be readable before testing read-only enforcement.
    await vi.waitUntil(async () => {
      try {
        await connector.executeSQL("SELECT id FROM users WHERE email = 'john@example.com'", { readonly: true });
        return true;
      } catch (error) {
        if ((error as { code?: string }).code === 'ORA-01466') return false;
        throw error;
      }
    }, { timeout: 5000, interval: 100 });
  }
}

const oracleTest = new OracleIntegrationTest();

describe('Oracle Connector Integration Tests', () => {
  oracleTest.registerLifecycle(360_000); // image pull + database startup

  oracleTest.createCommonTests();

  it('summarizes the same tables as name discovery and retains comments and estimates', async () => {
    const { connector } = oracleTest;
    const summaries = await connector.getRelationSummaries!(APP_USER, 'table');
    expect(summaries?.map(row => row.name)).toEqual(await connector.getTables(APP_USER));
    expect(summaries).toContainEqual({
      name: 'USERS', column_count: 4, comment: 'Application users',
      row_count: await connector.getTableRowCount!('users', APP_USER),
    });
  });

  it('summarizes views with comments and no row counts', async () => {
    const { connector } = oracleTest;
    await connector.executeSQL("COMMENT ON TABLE active_users IS 'Active accounts'", {});
    try {
      const views = await connector.getRelationSummaries!(APP_USER, 'view');
      expect(views?.map(row => row.name)).toEqual(await connector.getViews(APP_USER));
      expect(views).toContainEqual({ name: 'ACTIVE_USERS', column_count: 2, comment: 'Active accounts' });
    } finally {
      await connector.executeSQL("COMMENT ON TABLE active_users IS ''", {});
    }
  });

  it('reads table comments, estimates and indexes together', async () => {
    const { connector } = oracleTest;
    const schema = (await connector.getDefaultSchema!())!;
    expect(await connector.getTableMetadata!('users', schema, true)).toEqual({
      comment: 'Application users',
      rowCount: await connector.getTableRowCount!('users', schema),
      indexes: await connector.getTableIndexes('users', schema),
    });
  });

  it('times out only the stalled login when two pools connect to the same endpoint', async () => {
    const proxy = await stallingProxy(oracleTest.connectionString, 1, { count: 1 });
    const stalled = new OracleConnector();
    const healthy = new OracleConnector();
    try {
      const login = expect(stalled.connect(proxy.dsn, undefined, { connectionTimeoutSeconds: 2 }))
        .rejects.toMatchObject({ code: 'ETIMEDOUT' });
      await vi.waitUntil(() => proxy.stalled() === 1);
      await healthy.connect(proxy.dsn);
      await login;

      expect(proxy.open()).toBe(1);
      await healthy.executeSQL('SELECT 1 FROM dual', {});
      expect(proxy.opened()).toBe(2);
    } finally {
      proxy.close();
      await Promise.all([stalled.disconnect(), healthy.disconnect()]);
    }
  }, 15_000);

  describe('Oracle-specific: identifier case', () => {
    it('finds tables and columns by their unquoted (lower-case) DDL spelling', async () => {
      // Mixed case is taken as spelled (a quoted identifier), so 'Users' would
      // be a different name; the unquoted spellings all resolve to USERS.
      for (const name of ['users', 'USERS']) {
        expect((await oracleTest.connector.getTableSchema(name)).length).toBeGreaterThan(0);
      }
      expect((await oracleTest.connector.getTableSchema('users', 'test')).length).toBeGreaterThan(0);
      expect(await oracleTest.connector.getTableSchema('Users')).toEqual([]);

      const columns = await oracleTest.connector.getTableSchema('users');
      expect(columns.map((c) => c.column_name)).toEqual(['ID', 'NAME', 'EMAIL', 'AGE']);
      const names = await oracleTest.connector.getColumnNames!('test', ['users', 'ACTIVE_USERS', 'Users']);
      expect(names.get('users')).toEqual(columns.map(column => column.column_name));
      expect(names.get('ACTIVE_USERS')).toEqual(['ID', 'NAME']);
      expect(names.get('Users')).toEqual([]);
      // A group of relations shows what each shows alone, and leaves out one that is not there
      const details = await oracleTest.connector.getColumns!('test', ['users', 'ACTIVE_USERS', 'Users']);
      expect([...details.keys()]).toEqual(['users', 'ACTIVE_USERS']);
      expect(details.get('users')).toEqual(columns);
      expect(details.get('ACTIVE_USERS')).toEqual(await oracleTest.connector.getTableSchema('ACTIVE_USERS', 'test'));
      expect(await oracleTest.connector.getColumns!('test', ['Users'])).toEqual(new Map());
    });

    it('renders column types the way DDL spells them', async () => {
      await oracleTest.connector.executeSQL(
        'CREATE TABLE type_probe (i INTEGER, s NUMBER(*,2), f FLOAT(10), v NVARCHAR2(20), r RAW(16))',
        {}
      );
      const probe = Object.fromEntries(
        (await oracleTest.connector.getTableSchema('type_probe')).map((c) => [c.column_name, c.data_type])
      );
      expect(probe).toEqual({ I: 'NUMBER(*,0)', S: 'NUMBER(*,2)', F: 'FLOAT(10)', V: 'NVARCHAR2(20)', R: 'RAW(16)' });

      const columns = await oracleTest.connector.getTableSchema('orders');
      const byName = Object.fromEntries(columns.map((c) => [c.column_name, c]));
      expect(byName.TOTAL.data_type).toBe('NUMBER(10,2)');
      expect(byName.USER_ID.data_type).toBe('NUMBER');
      expect(byName.CREATED_AT.data_type).toBe('TIMESTAMP(6)');
      expect(byName.CREATED_AT.column_default).toBe('SYSTIMESTAMP');
      expect(byName.ID.is_nullable).toBe('NO');
    });

    it('lists views separately from tables', async () => {
      expect(await oracleTest.connector.getViews()).toContain('ACTIVE_USERS');
      expect(await oracleTest.connector.getTables()).not.toContain('ACTIVE_USERS');
      expect(await oracleTest.connector.getTablesAndViews!('test')).toEqual({
        tables: await oracleTest.connector.getTables(), views: await oracleTest.connector.getViews(),
      });
    });

    it('reports the connected user as the default schema', async () => {
      expect(await oracleTest.connector.getDefaultSchema!()).toBe('TEST');
    });
  });

  describe('Oracle-specific: indexes', () => {
    it('names function-based and DESC index keys by what they index, and virtual-column keys by the column', async () => {
      await oracleTest.connector.executeSQL(
        'CREATE TABLE index_probe (a NUMBER, b VARCHAR2(20), v NUMBER GENERATED ALWAYS AS (a * 2) VIRTUAL)',
        {}
      );
      await oracleTest.connector.executeSQL('CREATE INDEX idx_probe_upper_b ON index_probe (UPPER(b))', {});
      await oracleTest.connector.executeSQL('CREATE INDEX idx_probe_a_b ON index_probe (a, b DESC)', {});
      await oracleTest.connector.executeSQL('CREATE INDEX idx_probe_v ON index_probe (v)', {});

      const indexes = await oracleTest.connector.getTableIndexes('index_probe');
      const names = await oracleTest.connector.getIndexNames!('', ['index_probe', 'users']);
      expect(names.get('index_probe')).toEqual(indexes.map(index => index.index_name));
      expect(names.get('users')).toEqual((await oracleTest.connector.getTableIndexes('users')).map(index => index.index_name));
      expect(Object.fromEntries(indexes.map((i) => [i.index_name, i.column_names]))).toEqual({
        IDX_PROBE_UPPER_B: ['UPPER("B")'],
        IDX_PROBE_A_B: ['A', 'B'],
        IDX_PROBE_V: ['V'],
      });
    });
  });

  describe('Oracle-specific: stored procedure detail', () => {
    it('returns the OUT parameter and PL/SQL source of a procedure', async () => {
      const proc = await oracleTest.connector.getStoredProcedureDetail('calculate_total_age');
      expect(proc.procedure_type).toBe('procedure');
      expect(proc.language).toBe('plsql');
      expect(proc.parameter_list).toBe('P_TOTAL OUT NUMBER');
      expect(proc.return_type).toBeUndefined();
      expect(proc.definition).toContain('NVL(SUM(age), 0)');
    });

    it('returns the return type of a function', async () => {
      const fn = await oracleTest.connector.getStoredProcedureDetail('GET_USER_COUNT');
      expect(fn.procedure_type).toBe('function');
      expect(fn.return_type).toBe('NUMBER');
      expect(fn.parameter_list).toBe('');
    });

    it('summarizes standalone routines with their return types', async () => {
      const { connector } = oracleTest;
      expect(await connector.getRoutineSummaries!(APP_USER, 'function')).toEqual([
        { name: 'GET_USER_COUNT', type: 'function', language: 'plsql', return_type: 'NUMBER' },
      ]);
      expect(await connector.getRoutineSummaries!(APP_USER, 'procedure')).toEqual([
        { name: 'CALCULATE_TOTAL_AGE', type: 'procedure', language: 'plsql' },
      ]);
    });

    it('filters by routine type', async () => {
      expect(await oracleTest.connector.getStoredProcedures(undefined, 'function')).toEqual(['GET_USER_COUNT']);
      expect(await oracleTest.connector.getStoredProcedures(undefined, 'procedure')).toEqual(['CALCULATE_TOTAL_AGE']);
    });
  });

  describe('Oracle-specific: SQL execution', () => {
    it('binds positional :1 parameters', async () => {
      const result = await oracleTest.connector.executeSQL(
        'SELECT name FROM users WHERE email = :1',
        {},
        ['jane@example.com']
      );
      expect(result.resultSets[0].rows).toEqual([{ NAME: 'Jane Smith' }]);
    });

    it('binds repeated and reordered placeholders by name, per statement', async () => {
      const result = await oracleTest.connector.executeSQL(
        `SELECT :2 AS a, :1 AS b, :1 AS c FROM dual;
         SELECT :1 AS only FROM dual`,
        {},
        ['one', 'two']
      );
      expect(result.resultSets[0].rows).toEqual([{ A: 'two', B: 'one', C: 'one' }]);
      expect(result.resultSets[1].rows).toEqual([{ ONLY: 'one' }]);
    });

    // The server's READ ONLY transaction does not stop DDL, so the read-only
    // check has to see every statement the connector would send.
    it('runs a batch divided by `/` lines, which the read-only check refuses when one is DDL', async () => {
      const drop = 'SELECT 1 AS n FROM dual\n/\nDROP TABLE slash_victim';
      await oracleTest.connector.executeSQL('CREATE TABLE slash_victim (id NUMBER)', {});

      expect(isSqlAllowed(drop, 'oracle', true)).toBe(false);

      const result = await oracleTest.connector.executeSQL(drop, {});
      expect(result.resultSets).toHaveLength(2);
      await expect(
        oracleTest.connector.executeSQL('SELECT * FROM slash_victim', {})
      ).rejects.toMatchObject({ code: 'ORA-00942' });
    });

    it('runs a query that opens with a parenthesis, read-only and capped', async () => {
      const union = '(SELECT 1 AS n FROM dual) UNION (SELECT 2 FROM dual) ORDER BY 1';
      expect(isSqlAllowed(union, 'oracle', true)).toBe(true);

      const whole = await oracleTest.connector.executeSQL(union, { readonly: true });
      expect(whole.resultSets[0].rows).toEqual([{ N: 1 }, { N: 2 }]);

      const capped = await oracleTest.connector.executeSQL(union, { readonly: true, maxRows: 1 });
      expect(capped.resultSets[0]).toMatchObject({ rows: [{ N: 1 }], rowCount: 1, truncated: true });
    });

    describe('a query that declares PL/SQL in its WITH clause', () => {
      const declared = 'WITH FUNCTION plus_one(n NUMBER) RETURN NUMBER IS BEGIN RETURN n + 1; END;';

      it('is sent whole, alone or in a batch', async () => {
        const result = await oracleTest.connector.executeSQL(
          `SELECT 1 AS n FROM dual;
           ${declared}
           SELECT plus_one(1) AS n FROM dual;
           SELECT 3 AS n FROM dual`,
          {}
        );
        expect(result.resultSets.map((set) => set.rows)).toEqual([[{ N: 1 }], [{ N: 2 }], [{ N: 3 }]]);
      });

      // Each is one statement to Oracle, and the batch has a second one after it.
      it.each([
        [
          'a CASE statement in the function',
          'WITH FUNCTION f RETURN NUMBER IS BEGIN CASE WHEN 1=1 THEN RETURN 1; ELSE RETURN 0; END CASE; END; SELECT f AS n FROM dual',
          1,
        ],
        [
          'a CASE initializer before another declaration',
          'WITH FUNCTION f RETURN NUMBER IS x NUMBER := CASE WHEN 1=1 THEN 1 ELSE 0 END; y NUMBER := 2; BEGIN RETURN x + y; END; SELECT f AS n FROM dual',
          3,
        ],
        [
          'a CTE named function after the declaration',
          'WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; function AS (SELECT f AS n FROM dual) SELECT n FROM function',
          1,
        ],
        [
          'a function whose name starts with AS',
          'WITH FUNCTION as$fn RETURN NUMBER IS BEGIN RETURN 1; END; SELECT as$fn AS n FROM dual',
          1,
        ],
        [
          'a CTE whose name starts with FUNCTION',
          'WITH function名 AS (SELECT 1 n FROM dual) SELECT n FROM function名',
          1,
        ],
      ])('ends where Oracle ends it, with %s', async (_what, statement, expected) => {
        const result = await oracleTest.connector.executeSQL(`${statement}; SELECT 2 AS n FROM dual;`, {});
        expect(result.resultSets.map((set) => set.rows)).toEqual([[{ N: expected }], [{ N: 2 }]]);
      });

      // Oracle refuses it inside the inline view that caps other queries (ORA-32034).
      it('is capped as its rows are fetched', async () => {
        const sql = `${declared} SELECT plus_one(LEVEL) AS n FROM dual CONNECT BY LEVEL <= 5`;
        const capped = await oracleTest.connector.executeSQL(sql, { maxRows: 2 });
        expect(capped.resultSets[0]).toMatchObject({ rows: [{ N: 2 }, { N: 3 }], rowCount: 2, truncated: true });

        const whole = await oracleTest.connector.executeSQL(sql, { maxRows: 5 });
        expect(whole.resultSets[0].rows).toHaveLength(5);
        expect(whole.resultSets[0].truncated).toBeUndefined();
      });

      // The server's READ ONLY transaction does not stop it: an autonomous
      // transaction writes and commits on its own. So the read-only check does.
      it('writes inside a READ ONLY transaction, which is why the read-only check refuses it', async () => {
        await oracleTest.connector.executeSQL(
          'CREATE TABLE plsql_victim (id NUMBER); INSERT INTO plsql_victim VALUES (1)',
          {}
        );
        const write = `WITH FUNCTION wipe RETURN NUMBER IS
            PRAGMA AUTONOMOUS_TRANSACTION;
          BEGIN
            DELETE FROM plsql_victim;
            COMMIT;
            RETURN 1;
          END;
          SELECT wipe AS n FROM dual`;
        try {
          expect(isSqlAllowed(write, 'oracle', true)).toBe(false);

          await oracleTest.connector.executeSQL(write, { readonly: true });
          const left = await oracleTest.connector.executeSQL('SELECT COUNT(*) AS n FROM plsql_victim', {});
          expect(left.resultSets[0].rows).toEqual([{ N: 0 }]);
        } finally {
          await oracleTest.connector.executeSQL('DROP TABLE plsql_victim', {});
        }
      });
    });

    it('caps a locking read as its rows are fetched', async () => {
      const result = await oracleTest.connector.executeSQL(
        'SELECT name FROM users ORDER BY name FOR UPDATE',
        { maxRows: 1 }
      );
      expect(result.resultSets[0]).toMatchObject({ rowCount: 1, truncated: true });
      expect(result.resultSets[0].rows).toHaveLength(1);
    });

    it('fetches a BLOB as a Buffer', async () => {
      const result = await oracleTest.connector.executeSQL("SELECT TO_BLOB(HEXTORAW('00FF48')) AS b FROM dual", {});
      expect(result.resultSets[0].rows[0].B).toStrictEqual(Buffer.from([0, 255, 72]));
    });

    it('returns one result set per statement in a batch, with affected counts for writes', async () => {
      const result = await oracleTest.connector.executeSQL(`
        INSERT INTO products (name, price) VALUES ('Widget C', 9.99);
        SELECT COUNT(*) AS n FROM products WHERE name LIKE 'Widget%';
        DELETE FROM products WHERE name = 'Widget C';
      `, {});
      expect(result.resultSets).toHaveLength(3);
      expect(result.resultSets[0]).toMatchObject({ rowCount: 1, rows: [] });
      expect(Number(result.resultSets[1].rows[0].N)).toBe(3);
      expect(result.resultSets[2]).toMatchObject({ rowCount: 1, rows: [] });
    });

    it('accepts a trailing semicolon on a plain statement', async () => {
      const result = await oracleTest.connector.executeSQL('SELECT 1 AS one FROM dual;', {});
      expect(result.resultSets[0].rows).toEqual([{ ONE: 1 }]);
    });

    it('runs an anonymous PL/SQL block as a single statement', async () => {
      const result = await oracleTest.connector.executeSQL(`
        BEGIN
          UPDATE products SET price = price WHERE 1 = 0;
        END;
      `, {});
      expect(result.resultSets).toHaveLength(1);
    });

    it('keeps a block whole when a CASE or a local procedure ends before the block does', async () => {
      const result = await oracleTest.connector.executeSQL(`
        DECLARE
          n NUMBER := CASE WHEN 1 = 1 THEN 1 ELSE 0 END;
          m NUMBER := 2;
          PROCEDURE bump IS BEGIN n := n + m; END;
        BEGIN
          CASE WHEN n = 1 THEN bump; ELSE NULL; END CASE;
        END;
        BEGIN CASE WHEN 1 = 1 THEN NULL; ELSE NULL; END CASE; END;
        SELECT 1 AS n FROM dual
      `, {});
      expect(result.resultSets).toHaveLength(3);
      expect(result.resultSets[2].rows).toEqual([{ N: 1 }]);
    });

    // A statement sent with the next one appended still "succeeds": Oracle
    // stores the unit as INVALID. So each case checks what was stored.
    describe('a stored unit followed by another statement', () => {
      const units: [string, string, string[]][] = [
        [
          'a package that names its callers',
          'CREATE OR REPLACE PACKAGE split_p1 ACCESSIBLE BY (PROCEDURE caller) IS\n  PROCEDURE a;\nEND split_p1;',
          ['PACKAGE SPLIT_P1'],
        ],
        [
          'a declaration whose default holds AS',
          'CREATE OR REPLACE PACKAGE split_p2 AS\n  PROCEDURE p(x NUMBER DEFAULT CAST(NULL AS NUMBER));\nEND split_p2;',
          ['PACKAGE SPLIT_P2'],
        ],
        [
          'a routine that names its callers, with a default that holds AS',
          'CREATE OR REPLACE FUNCTION split_f1(x NUMBER DEFAULT CAST(1 AS NUMBER)) RETURN NUMBER ACCESSIBLE BY (FUNCTION g) IS BEGIN RETURN x; END split_f1;',
          ['FUNCTION SPLIT_F1'],
        ],
        [
          'a package body with a routine named function and statements of its own',
          [
            'CREATE OR REPLACE PACKAGE split_p3 AS PROCEDURE a; FUNCTION function RETURN NUMBER; END split_p3;',
            'CREATE OR REPLACE PACKAGE BODY split_p3 AS',
            '  g NUMBER := CASE WHEN 1 = 1 THEN 1 ELSE 0 END;',
            '  FUNCTION later RETURN NUMBER;',
            '  /* a; it has an END and a BEGIN */',
            '  PROCEDURE a IS BEGIN CASE WHEN 1 = 1 THEN IF 1 = 1 THEN g := later; END IF; END CASE; END a;',
            '  FUNCTION function RETURN NUMBER IS BEGIN RETURN 1; END function;',
            '  FUNCTION later RETURN NUMBER IS',
            '    PROCEDURE inner IS BEGIN NULL; END inner;',
            '  BEGIN inner; RETURN 2; END;',
            'BEGIN',
            '  g := 5;',
            'END split_p3;',
          ].join('\n'),
          ['PACKAGE SPLIT_P3', 'PACKAGE BODY SPLIT_P3'],
        ],
      ];

      afterAll(async () => {
        await oracleTest.connector.executeSQL(
          'DROP PACKAGE split_p1; DROP PACKAGE split_p2; DROP FUNCTION split_f1; DROP PACKAGE split_p3',
          {}
        );
      });

      it.each(units)('%s', async (_what, ddl, objects) => {
        const result = await oracleTest.connector.executeSQL(`${ddl}\nSELECT 2 AS n FROM dual;`, {});
        expect(result.resultSets.at(-1)?.rows).toEqual([{ N: 2 }]);
        const stored = await oracleTest.connector.executeSQL(
          "SELECT object_type || ' ' || object_name AS o, status FROM user_objects WHERE object_name LIKE 'SPLIT\\_%' ESCAPE '\\' ORDER BY 1",
          {}
        );
        const status = new Map(stored.resultSets[0].rows.map((row) => [row.O, row.STATUS]));
        expect(objects.map((name) => [name, status.get(name)])).toEqual(objects.map((name) => [name, 'VALID']));
      });

      it.each([
        ['a CTE named function in a block', 'DECLARE n NUMBER; BEGIN WITH function AS (SELECT 1 n FROM dual) SELECT n INTO n FROM function; END;'],
        ['a column named function in a cursor', 'DECLARE CURSOR c IS SELECT 1 AS function FROM dual WHERE dummy IS NOT NULL; n NUMBER; BEGIN NULL; END;'],
        ['a WITH function named function', 'WITH FUNCTION function RETURN NUMBER IS\nBEGIN RETURN 1; END function;\nSELECT function FROM dual;'],
        ['conditional compilation', 'BEGIN $IF 1 = 1 $THEN NULL; $ELSE NULL; $END END;'],
      ])('%s', async (_what, statement) => {
        const result = await oracleTest.connector.executeSQL(`${statement}\nSELECT 2 AS n FROM dual;`, {});
        expect(result.resultSets).toHaveLength(2);
        expect(result.resultSets[1].rows).toEqual([{ N: 2 }]);
      });
    });

    it('keeps a PL/SQL block whole in the middle of a mixed batch', async () => {
      const result = await oracleTest.connector.executeSQL(`
        INSERT INTO products (name, price) VALUES ('Widget D', 1);
        DECLARE
          n NUMBER;
        BEGIN
          SELECT COUNT(*) INTO n FROM products WHERE name = 'Widget D';
          IF n = 1 THEN
            UPDATE products SET price = 2 WHERE name = 'Widget D';
          END IF;
        END;
        SELECT price FROM products WHERE name = 'Widget D';
        DELETE FROM products WHERE name = 'Widget D';
      `, {});
      expect(result.resultSets).toHaveLength(4);
      expect(Number(result.resultSets[2].rows[0].PRICE)).toBe(2);
    });

    it('preserves NUMBER integers beyond 2^53 and keeps decimals numeric', async () => {
      const result = await oracleTest.connector.executeSQL(
        'SELECT 9007199254740993 AS big, 42 AS small, 1.5 AS dec, NULL AS none FROM dual',
        {}
      );
      expect(result.resultSets[0].rows[0]).toEqual({
        BIG: 9007199254740993n,
        SMALL: 42,
        DEC: 1.5,
        NONE: null,
      });
    });

    it('keeps the time in DATE and pads years and milliseconds in TIMESTAMP', async () => {
      const result = await oracleTest.connector.executeSQL(
        `SELECT DATE '2024-03-01' AS d,
                TO_DATE('2024-03-01 12:34:56', 'YYYY-MM-DD HH24:MI:SS') AS dt,
                TIMESTAMP '0987-12-31 23:59:59.007' AS ts,
                TIMESTAMP '2024-03-01 12:34:56 +09:00' AS tstz
           FROM dual`,
        {}
      );
      expect(result.resultSets[0].rows).toEqual([{
        D: '2024-03-01 00:00:00',
        DT: '2024-03-01 12:34:56',
        TS: '0987-12-31 23:59:59.007',
        TSTZ: new Date('2024-03-01T03:34:56.000Z'),
      }]);
    });

    it('keeps a q-quoted literal intact', async () => {
      const result = await oracleTest.connector.executeSQL(`SELECT q'[it's; fine]' AS s FROM dual`, {});
      expect(result.resultSets[0].rows).toEqual([{ S: "it's; fine" }]);
    });
  });

  describe('Oracle-specific: statement attribution', () => {
    const ACTION = "SELECT SYS_CONTEXT('USERENV', 'MODULE') AS m, SYS_CONTEXT('USERENV', 'ACTION') AS a FROM dual";

    it('reports the calling tool as the session action', async () => {
      const tagged = await oracleTest.connector.executeSQL(ACTION, { toolName: 'salary_search', readonly: true });
      expect(tagged.resultSets[0].rows).toEqual([{ M: 'execute_sql', A: 'salary_search' }]);
      expect(tagged.resultSets[0].sql).toBe(ACTION);

      // A caller that names no tool does not inherit the pooled session's last one.
      const untagged = await oracleTest.connector.executeSQL(ACTION, {});
      expect(untagged.resultSets[0].rows).toEqual([{ M: 'execute_sql', A: 'executeSQL' }]);
    });

    it('cuts a long tool name to 32 bytes without splitting a character', async () => {
      const ascii = await oracleTest.connector.executeSQL(ACTION, { toolName: `execute_sql_${'a'.repeat(30)}` });
      expect(ascii.resultSets[0].rows[0].A).toBe(`execute_sql_${'a'.repeat(20)}`);

      // 1 + 11 x 3 bytes: the eleventh character would end past the limit.
      const wide = await oracleTest.connector.executeSQL(ACTION, { toolName: `a${'日'.repeat(11)}` });
      expect(wide.resultSets[0].rows[0].A).toBe(`a${'日'.repeat(10)}`);
    });

    it('still explains when called for a named tool', async () => {
      const result = await oracleTest.connector.executeSQL(
        'EXPLAIN SELECT * FROM users WHERE id = 1',
        { readonly: true, toolName: 'explain_sql', sqlComment: "action='explain_sql',application='dbhub'" }
      );
      expect(result.resultSets[0].rows[0].plan).toContain('USERS');
      expect(result.resultSets[0].rows[0].plan).not.toContain('application=');
    });
  });

  describe('Oracle-specific: health check', () => {
    // The image gives SYSTEM the same password as the application user, so
    // the test can shape privileges deterministically: grant the app user
    // the catalog role (privileged path) and create a user without it
    // (restricted path).
    const RESTRICTED_USER = 'dbhub_restricted';
    let restricted: Connector;

    beforeAll(async () => {
      const admin = new OracleConnector();
      await admin.connect(oracleTest.connectionString.replace(`${APP_USER}:${APP_PASSWORD}@`, `system:${APP_PASSWORD}@`));
      try {
        await admin.executeSQL(`GRANT SELECT_CATALOG_ROLE TO ${APP_USER}`, {});
        await admin.executeSQL(`CREATE USER ${RESTRICTED_USER} IDENTIFIED BY "${APP_PASSWORD}"`, {});
        await admin.executeSQL(`GRANT CREATE SESSION TO ${RESTRICTED_USER}`, {});
      } finally {
        await admin.disconnect();
      }

      // A fresh pool so the new role applies to every session it opens.
      await oracleTest.connector.disconnect();
      await oracleTest.connector.connect(oracleTest.connectionString);

      restricted = new OracleConnector();
      await restricted.connect(oracleTest.connectionString.replace(`${APP_USER}:${APP_PASSWORD}@`, `${RESTRICTED_USER}:${APP_PASSWORD}@`));
    });

    afterAll(async () => {
      await restricted?.disconnect();
    });

    it('reports connection pool state and buffer cache hit ratio with SELECT_CATALOG_ROLE', async () => {
      const { connections, reads, notes } = await oracleTest.checkHealth();
      expect(notes).toBeUndefined();
      expect(connections.active + connections.idle).toBeLessThanOrEqual(connections.total);
      expect(connections.max_connections).toBeGreaterThan(0);
      expect(reads).toBeGreaterThan(0);
    });

    it('degrades to notes, not an error, without the catalog role', async () => {
      const health = await restricted.getHealthCheck!();

      expect(health.connections).toBeUndefined();
      expect(health.buffer_cache).toBeUndefined();
      expect(health.notes).toEqual([
        expect.stringContaining('V$SESSION'),
        expect.stringContaining('V$SYSSTAT'),
      ]);
    });
  });

  describe('Oracle-specific: EXPLAIN', () => {
    it('returns an execution plan for a bare EXPLAIN without executing the statement', async () => {
      const result = await oracleTest.connector.executeSQL('EXPLAIN SELECT * FROM users WHERE id = 1', { readonly: true });
      expect(result.resultSets[0].rowCount).toBe(1);
      expect(result.resultSets[0].rows[0].plan).toContain('USERS');
    });

    it("accepts Oracle's native EXPLAIN PLAN FOR form", async () => {
      const result = await oracleTest.connector.executeSQL('EXPLAIN PLAN FOR SELECT name FROM users', {});
      expect(result.resultSets[0].rows[0].plan).toContain('USERS');
    });

    it('refuses to explain a write in read-only mode', async () => {
      await expect(
        oracleTest.connector.executeSQL("EXPLAIN DELETE FROM users", { readonly: true })
      ).rejects.toThrow(/Read-only mode/);
    });
  });
});
