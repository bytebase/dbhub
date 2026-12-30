import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { PostgresConnector } from '../postgres/index.js';
import { ConnectorManager } from '../manager.js';
import { IntegrationTestBase, type DatabaseTestConfig } from './shared/integration-test-base.js';
import { settle, waitFor } from './shared/query-timeout-helpers.js';
import { CLIENT_QUERY_TIMEOUT_GRACE_MS } from '../../utils/query-timeout.js';
import { setApplicationVersion } from '../../utils/app-identity.js';
import type { Connector, ExecuteOptions } from '../interface.js';
import { requestStore } from '../../requests/index.js';
import { runToolRequest } from '../../utils/tool-handler-helpers.js';
import { liveToolHandler } from '../../__fixtures__/helpers.js';
import { bindTool } from '../../tools/__tests__/helpers.js';

class PostgreSQLIntegrationTest extends IntegrationTestBase<StartedPostgreSqlContainer> {
  constructor() {
    const config: DatabaseTestConfig = {
      expectedSchemas: ['public', 'test_schema'],
      expectedTables: ['users', 'orders'],
      expectedTestSchemaTable: 'products',
      testSchema: 'test_schema',
      supportsStoredProcedures: true,
      expectedStoredProcedures: ['get_user_count', 'calculate_total_age'],
      supportsComments: true,
      readonlyWriteError: /read-only transaction/i,
      // The client names the method in its first authentication message.
      connectStall: { stallAt: ['SCRAM-SHA-256'] },
      valueFormat: {
        expressions: {
          date: "DATE '2024-03-01'",
          timestamp: "TIMESTAMP '2024-03-01 12:34:56'",
          timestampMicros: "TIMESTAMP '2024-03-01 12:34:56.123456'",
          instant: "TIMESTAMPTZ '2024-03-01 12:34:56+09'",
          time: "TIME '12:34:56'",
          bigInteger: '9007199254740993::bigint',
          binary: "decode('48656c6c6f', 'hex')",
          nullDate: 'NULL::date',
        },
      },
      sessionState: [
        {
          state: 'the search path',
          change: 'SET search_path TO test_schema',
          read: "SELECT current_setting('search_path') AS v",
          changed: 'test_schema',
          leftByWritableTool: true,
        },
        {
          state: 'a temporary table',
          change: 'CREATE TEMP TABLE dbhub_session_probe (id int)',
          read: "SELECT to_regclass('pg_temp.dbhub_session_probe') IS NOT NULL AS v",
          changed: 'true',
          leftByWritableTool: true,
        },
      ],
    };
    super(config);
  }

  createContainer(): Promise<StartedPostgreSqlContainer> {
    return new PostgreSqlContainer('postgres:15-alpine')
      .withDatabase('testdb')
      .withUsername('testuser')
      .withPassword('testpass')
      .start();
  }

  createConnector(): Connector {
    return new PostgresConnector();
  }

  protected async expectSessionEncryption(connector: Connector, encrypted: boolean): Promise<void> {
    const result = await connector.executeSQL('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()', {});
    expect(result.resultSets[0].rows).toEqual([{ ssl: encrypted }]);
  }

  async setupTestData(connector: Connector): Promise<void> {
    // Create test schema
    await connector.executeSQL('CREATE SCHEMA IF NOT EXISTS test_schema', {});
    
    // Create users table
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        email VARCHAR(100) UNIQUE NOT NULL,
        age INTEGER
      )
    `, {});

    // Create orders table
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        total DECIMAL(10,2),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `, {});

    // Create products table in test_schema
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS test_schema.products (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        price DECIMAL(10,2)
      )
    `, {});

    // Add table and column comments
    await connector.executeSQL(`COMMENT ON TABLE users IS 'Application users'`, {});
    await connector.executeSQL(`COMMENT ON COLUMN users.name IS 'Full name of the user'`, {});
    await connector.executeSQL(`COMMENT ON COLUMN users.email IS 'Unique email address'`, {});

    // Insert test data
    await connector.executeSQL(`
      INSERT INTO users (name, email, age) VALUES
      ('John Doe', 'john@example.com', 30),
      ('Jane Smith', 'jane@example.com', 25),
      ('Bob Johnson', 'bob@example.com', 35)
      ON CONFLICT (email) DO NOTHING
    `, {});

    await connector.executeSQL(`
      INSERT INTO orders (user_id, total) VALUES 
      (1, 99.99),
      (1, 149.50),
      (2, 75.25)
      ON CONFLICT DO NOTHING
    `, {});

    await connector.executeSQL(`
      INSERT INTO test_schema.products (name, price) VALUES
      ('Widget A', 19.99),
      ('Widget B', 29.99)
      ON CONFLICT DO NOTHING
    `, {});

    // Create schema with special name (spaces, uppercase) for search_path quoting tests
    await connector.executeSQL('CREATE SCHEMA IF NOT EXISTS "My Schema"', {});
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS "My Schema".items (
        id SERIAL PRIMARY KEY,
        label VARCHAR(100) NOT NULL
      )
    `, {});
    await connector.executeSQL(`
      INSERT INTO "My Schema".items (label) VALUES ('Item A'), ('Item B')
      ON CONFLICT DO NOTHING
    `, {});

    // Create a view with a comment (for view comment test)
    await connector.executeSQL(`
      CREATE OR REPLACE VIEW active_users AS SELECT id, name, email FROM users WHERE age >= 25
    `, {});
    await connector.executeSQL(`COMMENT ON VIEW active_users IS 'Users aged 25 or older'`, {});

    // Create a foreign table (for foreign table discovery tests, #418). A
    // handler-less FDW is enough: the catalog entries exist and can be
    // enumerated/described, the table just can't be scanned.
    await connector.executeSQL('CREATE FOREIGN DATA WRAPPER dummy_fdw', {});
    await connector.executeSQL('CREATE SERVER IF NOT EXISTS dummy_server FOREIGN DATA WRAPPER dummy_fdw', {});
    await connector.executeSQL(`
      CREATE FOREIGN TABLE IF NOT EXISTS remote_users (
        id INTEGER,
        name VARCHAR(100),
        email VARCHAR(100),
        age INTEGER
      ) SERVER dummy_server
    `, {});
    await connector.executeSQL(`COMMENT ON FOREIGN TABLE remote_users IS 'Users on a remote server'`, {});

    // Create test stored procedures using SQL language to avoid dollar quoting
    await connector.executeSQL(`
      CREATE OR REPLACE FUNCTION get_user_count()
      RETURNS INTEGER
      LANGUAGE SQL
      AS 'SELECT COUNT(*)::INTEGER FROM users'
    `, {});

    await connector.executeSQL(`
      CREATE OR REPLACE FUNCTION calculate_total_age()
      RETURNS INTEGER
      LANGUAGE SQL  
      AS 'SELECT COALESCE(SUM(age), 0)::INTEGER FROM users WHERE age IS NOT NULL'
    `, {});
  }
}


const postgresTest = new PostgreSQLIntegrationTest();

describe('PostgreSQL Connector Integration Tests', () => {
  postgresTest.registerLifecycle();

  postgresTest.createCommonTests();
  postgresTest.createRandomSeedTest();
  postgresTest.createSSLTests();

  it('connects directly through ConnectorManager without an SSH tunnel', async () => {
    const manager = new ConnectorManager();
    try {
      await manager.start({ sources: [{ id: 'test', type: 'postgres', dsn: postgresTest.connectionString }] });
      const result = await manager.getConnector().executeSQL('SELECT 1 AS test', {});
      expect(result.resultSets[0].rows).toEqual([{ test: 1 }]);
    } finally {
      await manager.disconnect();
    }
  });

  describe('index metadata', () => {
    it.each([
      ['composite', 'PRIMARY KEY (c, a, b)', '', ['c', 'a', 'b'], undefined, true],
      ['covering', 'PRIMARY KEY (c, a) INCLUDE (b)', '', ['c', 'a'], ['b'], true],
      ['expression', '', 'CREATE INDEX expression_idx ON index_metadata_expression ((a + b), c) INCLUDE (b, a)', ['(a + b)', 'c'], ['b', 'a'], false],
    ] as const)('preserves key order and included columns: %s', async (name, constraint, indexSql, keys, included, primary) => {
      const table = `index_metadata_${name}`;
      await postgresTest.connector.executeSQL(
        `CREATE TABLE ${table} (a int, b int, c int${constraint ? `, ${constraint}` : ''})`, {}
      );
      try {
        if (indexSql) await postgresTest.connector.executeSQL(indexSql, {});
        const indexes = await postgresTest.connector.getTableIndexes(table, 'public');
        const names = await postgresTest.connector.getIndexNames!('public', [table, 'users', 'missing']);
        expect(names.get(table)).toEqual(indexes.map(index => index.index_name));
        expect(names.get('users')).toEqual((await postgresTest.connector.getTableIndexes('users')).map(index => index.index_name));
        expect(names.has('missing')).toBe(false);
        expect(indexes).toEqual([{
          index_name: primary ? `${table}_pkey` : 'expression_idx',
          column_names: [...keys],
          ...(included ? { included_columns: [...included] } : {}),
          is_unique: primary,
          is_primary: primary,
        }]);
      } finally {
        await postgresTest.connector.executeSQL(`DROP TABLE ${table}`, {});
      }
    });
  });

  describe('query_timeout', () => {
    /** Statements carrying `probe` that the server is running, as `observer` sees them. */
    const runningProbeCount = async (observer: Connector, probe: string): Promise<number> => {
      const result = await observer.executeSQL(
        `SELECT count(*)::int AS count
         FROM pg_stat_activity
         WHERE state = 'active'
           AND query LIKE '%${probe}%'
           AND query NOT LIKE '%pg_stat_activity%'`,
        {}
      );
      return result.resultSets[0].rows[0].count;
    };

    it('should cancel a timed-out query on the PostgreSQL server', async () => {
      const probe = 'dbhub_query_timeout_probe';
      await postgresTest.withConnector({ queryTimeoutSeconds: 1 }, (timedConnector) =>
        postgresTest.withConnector(undefined, async (observer) => {
          const settled = settle(timedConnector.executeSQL(
            `SELECT pg_sleep(10), '${probe}'`,
            { readonly: true }
          ));

          expect(await waitFor(async () => (await runningProbeCount(observer, probe)) === 1, 5_000)).toBe(true);

          const { error } = await settled;
          expect(error).toBeInstanceOf(Error);
          expect(error?.code).toBe('57014');
          expect(await waitFor(async () => (await runningProbeCount(observer, probe)) === 0, 2_000)).toBe(true);

          const after = await timedConnector.executeSQL('SELECT 1 AS ok', { readonly: true });
          expect(after.resultSets[0].rows[0].ok).toBe(1);
        })
      );
    }, 20_000);

    it('should fall back to the client-side timeout and cancel the statement when the server limit is cleared', async () => {
      const probe = 'dbhub_client_timeout_probe';
      // A pool of one: the cancel has to reuse the slot of the client it replaces.
      await postgresTest.withConnector({ queryTimeoutSeconds: 1, poolMaxConnections: 1 }, (timedConnector) =>
        postgresTest.withConnector(undefined, async (observer) => {
          // The batch clears statement_timeout first, so only the client-side
          // fallback is left to bound the SELECT.
          const result = await settle(
            timedConnector.executeSQL(
              `SET statement_timeout = 0; SELECT pg_sleep(30), '${probe}'`,
              {}
            )
          );

          expect(result.error?.message).toBe('Query read timeout');
          expect(result.elapsedMs).toBeGreaterThanOrEqual(1000 + CLIENT_QUERY_TIMEOUT_GRACE_MS - 100);
          // Not twice the deadline: the ROLLBACK is skipped rather than queued
          // behind the abandoned statement.
          expect(result.elapsedMs).toBeLessThan(10_000);
          expect(await waitFor(async () => (await runningProbeCount(observer, probe)) === 0, 2_000)).toBe(true);

          // The abandoned client was discarded; a fresh one carries the limit again.
          const after = await timedConnector.executeSQL(
            "SELECT current_setting('statement_timeout') AS statement_timeout",
            { readonly: true }
          );
          expect(after.resultSets[0].rows[0].statement_timeout).toBe('1s');
        })
      );
    }, 30_000);
  });

  describe('PostgreSQL-specific Features', () => {
    it('should report the row count of a partitioned table from its partitions', async () => {
      // Autovacuum analyzes the partitions but never the partitioned table itself
      await postgresTest.connector.executeSQL(`
        CREATE TABLE measurements (id integer, taken_on date) PARTITION BY RANGE (taken_on);
        COMMENT ON TABLE measurements IS 'Partitioned readings';
        CREATE TABLE measurements_2024 PARTITION OF measurements FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
        CREATE TABLE measurements_2025 PARTITION OF measurements FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
        INSERT INTO measurements SELECT g, DATE '2024-06-01' FROM generate_series(1, 20) g;
        INSERT INTO measurements SELECT g, DATE '2025-06-01' FROM generate_series(1, 10) g;
        ANALYZE measurements_2024;
        ANALYZE measurements_2025;
      `, {});
      const manager = new ConnectorManager();
      try {
        await manager.start({ sources: [{ id: 'pg', type: 'postgres', dsn: postgresTest.connectionString }] });
        const response = await liveToolHandler(manager, 'pg', 'search_objects')(
          { object_type: 'table', pattern: 'measurements%', detail_level: 'summary' },
          null
        );
        const results = JSON.parse(response.content[0].text).data.results;

        expect(results[0]).toMatchObject({ comment: 'Partitioned readings', column_count: 2 });
        expect(await postgresTest.connector.getRelationSummaries!('public', 'table')).toContainEqual({
          name: 'measurements', comment: 'Partitioned readings', column_count: 2, row_count: 30,
        });
        expect(await postgresTest.connector.getTableMetadata!('measurements', 'public', false)).toEqual({
          rowCount: 30, columnCount: 2, comment: 'Partitioned readings', indexes: [],
        });
        expect(results.map((r: { name: string; row_count: number | null }) => [r.name, r.row_count])).toEqual([
          ['measurements', 30],
          ['measurements_2024', 20],
          ['measurements_2025', 10],
        ]);
      } finally {
        await manager.disconnect();
        await postgresTest.connector.executeSQL('DROP TABLE measurements', {});
      }
    });

    it('should leave the temporary schemas of other sessions out of getSchemas', async () => {
      // The session's pg_temp_N / pg_toast_temp_N stay in pg_namespace after it ends
      const other = new PostgresConnector();
      await other.connect(postgresTest.connectionString);
      try {
        await other.executeSQL('CREATE TEMP TABLE scratch (id integer)', {});
      } finally {
        await other.disconnect();
      }

      const schemas = await postgresTest.connector.getSchemas();
      expect(schemas).toEqual(expect.arrayContaining(['public', 'test_schema']));
      expect(schemas.filter((name) => name.startsWith('pg_'))).toEqual([]);
    });

    it('should execute multiple statements with transaction support', async () => {
      const result = await postgresTest.connector.executeSQL(`
        INSERT INTO users (name, email, age) VALUES ('Multi User 1', 'multi1@example.com', 30);
        INSERT INTO users (name, email, age) VALUES ('Multi User 2', 'multi2@example.com', 35);
        SELECT COUNT(*) as total FROM users WHERE email LIKE 'multi%';
        SELECT name FROM users WHERE email LIKE 'multi%' ORDER BY name;
      `, { maxRows: 1 });

      expect(result.resultSets).toHaveLength(4);
      expect(result.resultSets[0]).toEqual({
        sql: "INSERT INTO users (name, email, age) VALUES ('Multi User 1', 'multi1@example.com', 30)",
        rows: [],
        rowCount: 1,
      });
      expect(result.resultSets[1]).toEqual({
        sql: "INSERT INTO users (name, email, age) VALUES ('Multi User 2', 'multi2@example.com', 35)",
        rows: [],
        rowCount: 1,
      });
      expect(result.resultSets[2].rows).toHaveLength(1);
      expect(result.resultSets[2].rows[0].total).toBe('2');
      // maxRows leaves the writes alone and caps a SELECT that shares their
      // batch, which still reports the statement as it was written
      expect(result.resultSets[3]).toMatchObject({
        sql: "SELECT name FROM users WHERE email LIKE 'multi%' ORDER BY name",
        rows: [{ name: 'Multi User 1' }],
        truncated: true,
      });
    });

    it('should run an EXPLAIN that is followed by a comment as one statement', async () => {
      const result = await postgresTest.connector.executeSQL('EXPLAIN SELECT 1; -- note', {});

      expect(result.resultSets).toHaveLength(1);
      expect(result.resultSets[0].rows[0]).toHaveProperty('QUERY PLAN');
    });

    // A LIMIT appended after the parentheses is "multiple LIMIT clauses not allowed".
    it.each([
      '(SELECT n FROM generate_series(1, 5) AS g(n) LIMIT 10) ORDER BY 1 DESC',
      'WITH g(n) AS (SELECT generate_series(1, 5)) (SELECT n FROM g ORDER BY n DESC LIMIT 10)',
    ])('should cap a query whose parentheses hold a LIMIT of their own: %s', async (sql) => {
      const result = await postgresTest.connector.executeSQL(sql, { maxRows: 2 });

      expect(result.resultSets[0]).toMatchObject({ sql, rows: [{ n: 5 }, { n: 4 }], truncated: true });
    });

    it('should roll the whole batch back when one of its statements fails', async () => {
      await expect(
        postgresTest.connector.executeSQL(`
          BEGIN;
          INSERT INTO users (name, email, age) VALUES ('Transaction Test', 'trans@example.com', 40);
          INSERT INTO users (name, email, age) VALUES ('Transaction Test', 'trans@example.com', 40); -- This should fail due to unique constraint
          COMMIT;
        `, {})
      ).rejects.toThrow();
      
      // Verify rollback worked
      const result = await postgresTest.connector.executeSQL(
        "SELECT COUNT(*) as count FROM users WHERE email = 'trans@example.com'",
        {}
      );
      expect(result.resultSets[0].rows[0].count).toBe('0');
    });

    it('should return the rows of a write with a RETURNING clause', async () => {
      const result = await postgresTest.connector.executeSQL(
        "INSERT INTO users (name, email, age) VALUES ('Returning Test', 'returning@example.com', 40) RETURNING id, name",
        {}
      );
      
      expect(result.resultSets[0].rows).toHaveLength(1);
      expect(result.resultSets[0].rows[0].id).toBeDefined();
      expect(result.resultSets[0].rows[0].name).toBe('Returning Test');
    });

    it('should keep integers above 2^53 inside json and jsonb exact', async () => {
      const result = await postgresTest.connector.executeSQL(
        `SELECT
           '{"id": 9007199254740993}'::json AS j,
           '{"id": 9007199254740993, "n": 1}'::jsonb AS b,
           ARRAY['{"id": 9007199254740993}'::jsonb, NULL] AS arr`,
        {}
      );
      expect(result.resultSets[0].rows).toEqual([
        {
          j: { id: '9007199254740993' },
          b: { id: '9007199254740993', n: 1 },
          arr: [{ id: '9007199254740993' }, null],
        },
      ]);
    });

    it('should keep every digit of numeric[] elements, as of a scalar numeric', async () => {
      const result = await postgresTest.connector.executeSQL(
        `SELECT
           12345678901234567890.12::numeric AS amount,
           ARRAY[12345678901234567890.12, 0.10, NULL]::numeric[] AS amounts`,
        {}
      );
      expect(result.resultSets[0].rows).toEqual([
        { amount: '12345678901234567890.12', amounts: ['12345678901234567890.12', '0.10', null] },
      ]);
    });

    it('should return arrays of built-in types without a pg-types parser as arrays', async () => {
      const result = await postgresTest.connector.executeSQL(
        `SELECT
           ARRAY['pg_catalog', 'my schema']::name[] AS schemas,
           ARRAY['[1,5)', '[7,9)']::int4range[] AS ranges,
           ARRAY[B'101', NULL]::bit(3)[] AS flags`,
        {}
      );
      expect(result.resultSets[0].rows).toEqual([
        { schemas: ['pg_catalog', 'my schema'], ranges: ['[1,5)', '[7,9)'], flags: ['101', null] },
      ]);
    });

    it('should name the type of array, enum and other user-defined columns', async () => {
      const { connector } = postgresTest;
      await connector.executeSQL(`
        CREATE TYPE ticket_status AS ENUM ('open', 'closed');
        CREATE TYPE test_schema.address AS (street text, city text);
        CREATE TABLE tickets (
          id bigint,
          title varchar(200),
          status ticket_status,
          tags text[],
          codes varchar(20)[],
          history ticket_status[],
          address test_schema.address
        );
      `, {});

      const columns = await connector.getTableSchema('tickets');
      expect(columns.map((c) => [c.column_name, c.data_type])).toEqual([
        ['id', 'bigint'],
        ['title', 'character varying'],
        ['status', 'ticket_status'],
        ['tags', 'text[]'],
        ['codes', 'character varying(20)[]'],
        ['history', 'ticket_status[]'],
        ['address', 'test_schema.address'],
      ]);
    });

    it('keeps intervals and date/time array literals as server text', async () => {
      const result = await postgresTest.connector.executeSQL(
        `SELECT ARRAY[TIMESTAMP '2026-01-01 12:00:00'] AS stamps,
                INTERVAL '1 year 2 mons 3 days 04:05:06' AS span,
                INTERVAL '0 seconds' AS zero,
                ARRAY[INTERVAL '1 day', INTERVAL '-01:30:00'] AS spans`,
        {}
      );
      expect(result.resultSets[0].rows).toEqual([{
        stamps: '{"2026-01-01 12:00:00"}',
        span: '1 year 2 mons 3 days 04:05:06',
        zero: '00:00:00',
        spans: '{"1 day",-01:30:00}',
      }]);
    });

    it('known gap: date and time text follows the session DateStyle and IntervalStyle', async () => {
      // The value-format contract (see createValueFormatTests) fixes the
      // format whatever the session is set to. The connector passes the
      // server's text through, so these settings still change it. Once the
      // format is pinned, expect '2024-03-01' and '1 day 02:00:00' here.
      const result = await postgresTest.connector.executeSQL(
        `SET LOCAL datestyle TO 'SQL, DMY';
         SET LOCAL intervalstyle TO 'iso_8601';
         SELECT DATE '2024-03-01' AS d, INTERVAL '1 day 2 hours' AS span`,
        {}
      );

      expect(result.resultSets.at(-1)!.rows).toEqual([{ d: '01/03/2024', span: 'P1DT2H' }]);
    });

    it('includes indexes only for full table metadata and preserves unknown counts', async () => {
      const { connector } = postgresTest;
      const summary = await connector.getTableMetadata!('users', 'public', false);
      expect(summary).toMatchObject({ comment: 'Application users', indexes: [] });
      expect(await connector.getTableMetadata!('users', 'public', true)).toEqual({
        rowCount: summary?.rowCount, comment: summary?.comment, indexes: await connector.getTableIndexes('users'),
      });
      expect(await connector.getTableMetadata!('missing', 'public', false)).toEqual({
        rowCount: null, comment: null, indexes: [],
      });
    });

    it('should return comment for views via getTableComment', async () => {
      const comment = await postgresTest.connector.getTableComment!('active_users');
      expect(comment).toBe('Users aged 25 or older');
    });

    it('should list and describe materialized views as views', async () => {
      const { connector } = postgresTest;
      await connector.executeSQL(`
        CREATE MATERIALIZED VIEW user_ages AS SELECT id, name, ARRAY[age] AS ages FROM users;
        CREATE UNIQUE INDEX user_ages_id_idx ON user_ages (id);
        COMMENT ON COLUMN user_ages.name IS 'Name at refresh time';
      `, {});

      expect(await connector.getViews()).toEqual(['active_users', 'user_ages']);
      expect(await connector.getRelationSummaries!('public', 'view')).toEqual([
        { name: 'active_users', column_count: 3, comment: 'Users aged 25 or older' },
        { name: 'user_ages', column_count: 3 },
      ]);
      expect(await connector.getTables()).not.toContain('user_ages');
      expect(await connector.getTablesAndViews!()).toEqual({
        tables: await connector.getTables(), views: ['active_users', 'user_ages'],
      });

      const column = { is_nullable: 'YES', column_default: null, description: null };
      expect(await connector.getTableSchema('user_ages')).toEqual([
        { ...column, column_name: 'id', data_type: 'integer' },
        { ...column, column_name: 'name', data_type: 'character varying', description: 'Name at refresh time' },
        { ...column, column_name: 'ages', data_type: 'integer[]' },
      ]);

      expect(await connector.getIndexNames!('public', ['user_ages'])).toEqual(new Map([['user_ages', ['user_ages_id_idx']]]));
      expect(await connector.getTableIndexes('user_ages')).toEqual([
        { index_name: 'user_ages_id_idx', column_names: ['id'], is_unique: true, is_primary: false },
      ]);
    });

    it('keys batched names by the table filter as the caller spelled it', async () => {
      // PostgreSQL cuts a name to 63 bytes, so a longer filter still matches the table.
      const table = 't'.repeat(63);
      const filter = `${table}t`;
      const { connector } = postgresTest;
      await connector.executeSQL(`CREATE TABLE ${table} (id int PRIMARY KEY, v text)`, {});
      try {
        expect(await connector.getColumnNames!('public', [filter])).toEqual(new Map([[filter, ['id', 'v']]]));
        expect(await connector.getIndexNames!('public', [filter])).toEqual(
          new Map([[filter, [`${'t'.repeat(58)}_pkey`]]])
        );
        expect((await connector.getTableSchema(filter, 'public')).map(column => column.column_name)).toEqual(['id', 'v']);
        const columns = await connector.getColumns!('public', [filter]);
        expect([...columns.keys()]).toEqual([filter]);
        expect(columns.get(filter)).toEqual(await connector.getTableSchema(table, 'public'));
      } finally {
        await connector.executeSQL(`DROP TABLE ${table}`, {});
      }
    });

    it('reads the columns of many relations as it reads each alone', async () => {
      const { connector } = postgresTest;
      const { tables, views } = await connector.getTablesAndViews!();
      const relations = [...tables, ...views];
      expect(relations.length).toBeGreaterThan(5);
      for (const size of [2, 5, relations.length]) {
        const group = relations.slice(0, size);
        const columns = await connector.getColumns!('public', group);
        for (const relation of group) {
          expect(columns.get(relation) ?? [], relation).toEqual(await connector.getTableSchema(relation, 'public'));
        }
        expect(columns.size).toBeLessThanOrEqual(size);
      }
      expect(await connector.getColumns!('public', [])).toEqual(new Map());
    });

    // Runs `run` with a connector signed in as `role`, created with the password 'testpass'.
    async function withRole(role: string, run: (limited: PostgresConnector) => Promise<void>): Promise<void> {
      const uri = new URL(postgresTest.connectionString);
      uri.username = role;
      uri.password = 'testpass';
      const limited = new PostgresConnector();
      try {
        await limited.connect(uri.toString());
        await run(limited);
      } finally {
        await limited.disconnect();
      }
    }

    it('should leave out materialized views the user cannot read', async () => {
      const { connector } = postgresTest;
      await connector.executeSQL(`
        CREATE SCHEMA reports;
        CREATE MATERIALIZED VIEW reports.payroll AS SELECT 1 AS salary;
        CREATE ROLE no_reports LOGIN PASSWORD 'testpass';
        GRANT USAGE ON SCHEMA reports TO no_reports;
      `, {});

      await withRole('no_reports', async (limited) => {
        expect(await limited.getViews('reports')).toEqual([]);
        expect(await limited.getRelationSummaries('reports', 'view')).toEqual([]);
        expect(await limited.getTablesAndViews!('reports')).toEqual({ tables: [], views: [] });
        expect(await limited.getTableSchema('payroll', 'reports')).toEqual([]);
        expect(await limited.getColumnNames('reports', ['payroll'])).toEqual(new Map());
        expect(await limited.getColumns('reports', ['payroll'])).toEqual(new Map());
      });
      expect(await connector.getViews('reports')).toEqual(['payroll']);
    });

    it('should list a materialized view the user can read some columns of, with those columns', async () => {
      const { connector } = postgresTest;
      await connector.executeSQL(`
        CREATE SCHEMA staffing;
        CREATE TABLE staffing.teams (team_id integer DEFAULT 7 NOT NULL, salary_total integer);
        CREATE MATERIALIZED VIEW staffing.headcount AS SELECT 1 AS team_id, 2 AS salary_total;
        CREATE ROLE team_reader LOGIN PASSWORD 'testpass';
        GRANT USAGE ON SCHEMA staffing TO team_reader;
        GRANT SELECT (team_id) ON staffing.headcount, staffing.teams TO team_reader;
      `, {});

      await withRole('team_reader', async (limited) => {
        // The role can query the granted column, so discovery has to show it
        const read = await limited.executeSQL('SELECT team_id FROM staffing.headcount', {});
        expect(read.resultSets[0].rows).toEqual([{ team_id: 1 }]);

        expect(await limited.getViews('staffing')).toEqual(['headcount']);
        expect(await limited.getRelationSummaries('staffing', 'view')).toEqual([{ name: 'headcount', column_count: 1 }]);
        expect(await limited.getTablesAndViews!('staffing')).toEqual({ tables: ['teams'], views: ['headcount'] });
        expect(await limited.getRelationSummaries('staffing', 'table')).toEqual([
          { name: 'teams', column_count: 1, row_count: null },
        ]);
        expect(await limited.getTableMetadata('teams', 'staffing', false)).toMatchObject({ columnCount: 1 });
        expect(await limited.getTableSchema('teams', 'staffing')).toEqual([
          { column_name: 'team_id', data_type: 'integer', is_nullable: 'NO', column_default: '7', description: null },
        ]);
        expect(await limited.getTableCounts(['staffing'])).toEqual(new Map([['staffing', 1]]));
        expect(await limited.getColumnNames('staffing', ['teams', 'headcount'])).toEqual(
          new Map([['teams', ['team_id']], ['headcount', ['team_id']]])
        );
        const columns = await limited.getTableSchema('headcount', 'staffing');
        expect(columns.map((c) => c.column_name)).toEqual(['team_id']);
        // A group of relations shows what each shows alone, and leaves out one that is not there
        const teamId = { column_name: 'team_id', data_type: 'integer', description: null };
        expect(await limited.getColumns('staffing', ['teams', 'missing', 'headcount'])).toEqual(new Map([
          ['teams', [{ ...teamId, is_nullable: 'NO', column_default: '7' }]],
          ['headcount', [{ ...teamId, is_nullable: 'YES', column_default: null }]],
        ]));
      });

      const columns = await connector.getTableSchema('headcount', 'staffing');
      expect(columns.map((c) => c.column_name)).toEqual(['team_id', 'salary_total']);
    });

    it('should list foreign tables as tables, not views', async () => {
      const tables = await postgresTest.connector.getTables();
      expect(tables).toContain('remote_users');
      const summaries = await postgresTest.connector.getRelationSummaries!('public', 'table');
      expect(summaries?.map(row => row.name)).toEqual(tables);
      expect(summaries).toContainEqual({ name: 'remote_users', column_count: 4, row_count: null, comment: 'Users on a remote server' });
      expect(await postgresTest.connector.getTableCounts!(['public', 'missing'])).toEqual(
        new Map([['public', tables.length]])
      );

      const views = await postgresTest.connector.getViews();
      expect(views).not.toContain('remote_users');
    });

    it('should describe foreign tables like regular tables', async () => {
      const columns = await postgresTest.connector.getTableSchema('remote_users');
      expect(columns.map((c) => c.column_name)).toEqual(['id', 'name', 'email', 'age']);

      const comment = await postgresTest.connector.getTableComment!('remote_users');
      expect(comment).toBe('Users on a remote server');

      // Foreign tables cannot have indexes; this must return empty rather than throw.
      const indexes = await postgresTest.connector.getTableIndexes('remote_users');
      expect(indexes).toEqual([]);
    });

    it('should list the parameters of a routine in order', async () => {
      const { connector } = postgresTest;
      await connector.executeSQL(`
        CREATE FUNCTION monthly_sales(start_date date, end_date date, region text DEFAULT 'all')
          RETURNS numeric LANGUAGE SQL AS 'SELECT 1::numeric';
        CREATE PROCEDURE transfer(from_id integer, INOUT amount numeric)
          LANGUAGE SQL AS 'SELECT amount';
        CREATE FUNCTION add_unnamed(integer, integer)
          RETURNS integer LANGUAGE SQL AS 'SELECT $1 + $2';
        CREATE TYPE mood AS ENUM ('sad', 'happy');
        CREATE FUNCTION moods() RETURNS mood[] LANGUAGE SQL AS 'SELECT ARRAY[]::mood[]';
        CREATE FUNCTION by_mood(ids integer[], m mood, VARIADIC tags text[], OUT total bigint)
          LANGUAGE SQL AS 'SELECT 1::bigint';
      `, {});

      const parameters = async (name: string) =>
        (await connector.getStoredProcedureDetail(name)).parameter_list;
      expect(await parameters('monthly_sales')).toBe('start_date IN date, end_date IN date, region IN text');
      expect(await parameters('transfer')).toBe('from_id IN integer, amount INOUT numeric');
      expect(await parameters('add_unnamed')).toBe('IN integer, IN integer');
      expect(await parameters('by_mood')).toBe('ids IN integer[], m IN mood, tags IN text[], total OUT bigint');
      expect(await parameters('get_user_count')).toBe('');
      expect((await connector.getStoredProcedureDetail('moods')).return_type).toBe('mood[]');
      expect(await connector.getRoutineSummaries!('public', 'function')).toContainEqual({
        name: 'moods', type: 'function', language: 'SQL', return_type: 'mood[]',
      });
    });

    it('should describe one overload when the role cannot use the others', async () => {
      await postgresTest.connector.executeSQL(`
        CREATE FUNCTION overloaded(b integer) RETURNS integer LANGUAGE SQL AS 'SELECT b';
        CREATE FUNCTION overloaded(a text) RETURNS text LANGUAGE SQL AS 'SELECT a';
        REVOKE EXECUTE ON FUNCTION overloaded(integer) FROM PUBLIC;
        CREATE ROLE overload_reader LOGIN PASSWORD 'testpass';
      `, {});
      await withRole('overload_reader', async (connector) => {
        const detail = await connector.getStoredProcedureDetail('overloaded');
        expect(detail).toMatchObject({ parameter_list: 'a IN text', return_type: 'text' });
        expect(detail.definition).toContain('overloaded(a text)');
        const summaries = await connector.getRoutineSummaries!('public', 'function');
        expect(summaries.filter((row) => row.name === 'overloaded')).toEqual([
          { name: 'overloaded', type: 'function', language: detail.language, return_type: 'text' },
        ]);
      });
    });

    it('distinguishes a procedure from a function with the same name', async () => {
      const { connector } = postgresTest;
      await connector.executeSQL(`
        CREATE FUNCTION same_name() RETURNS integer LANGUAGE SQL AS 'SELECT 42';
        CREATE PROCEDURE same_name(i integer) LANGUAGE SQL AS 'SELECT i';
      `, {});
      try {
        for (const type of ['function', 'procedure'] as const) {
          const detail = await connector.getStoredProcedureDetail('same_name', 'public', type);
          expect(detail.procedure_type).toBe(type);
          expect(await connector.getRoutineSummaries!('public', type)).toContainEqual({
            name: 'same_name', type, language: detail.language, return_type: detail.return_type,
          });
        }
      } finally {
        await connector.executeSQL('DROP FUNCTION same_name(); DROP PROCEDURE same_name(integer)', {});
      }
    });

    it('should list an overloaded function once in search_objects', async () => {
      await postgresTest.connector.executeSQL(`
        CREATE FUNCTION area(r numeric) RETURNS numeric LANGUAGE SQL AS 'SELECT r * r';
        CREATE FUNCTION area(w numeric, h numeric) RETURNS numeric LANGUAGE SQL AS 'SELECT w * h';
      `, {});
      const manager = new ConnectorManager();
      try {
        await manager.start({ sources: [{ id: 'pg', type: 'postgres', dsn: postgresTest.connectionString }] });
        const response = await liveToolHandler(manager, 'pg', 'search_objects')(
          { object_type: 'function', pattern: 'area', detail_level: 'names' },
          null
        );
        expect(JSON.parse(response.content[0].text).data.results).toEqual([{ name: 'area', schema: 'public' }]);
      } finally {
        await manager.disconnect();
        await postgresTest.connector.executeSQL('DROP FUNCTION area(numeric), area(numeric, numeric)', {});
      }
    });

    it('should report connection pool state and buffer cache hit ratio via getHealthCheck', async () => {
      const { connections, reads } = await postgresTest.checkHealth();
      expect(connections.total).toBeGreaterThanOrEqual(1);
      expect(connections.max_connections).toBeGreaterThan(0);
      expect(reads).toBeGreaterThan(0);
    });
  });

  describe('SDK-Level Readonly Mode Tests', () => {
    it('should set default_transaction_read_only on the connection: reads work, writes and DDL are rejected', async () => {
      // Connection-level readonly; no execution here passes options.readonly.
      await postgresTest.withConnector({ readonly: true }, async (connector) => {
        const setting = await connector.executeSQL('SHOW default_transaction_read_only', {});
        expect(setting.resultSets[0].rows).toEqual([{ default_transaction_read_only: 'on' }]);

        const read = await connector.executeSQL('SELECT * FROM users ORDER BY id LIMIT 1', {});
        expect(read.resultSets[0].rows).toHaveLength(1);
        expect(read.resultSets[0].rows[0].name).toBe('John Doe');

        await expect(
          connector.executeSQL("INSERT INTO users (name, email) VALUES ('fail', 'fail@test.com')", {})
        ).rejects.toThrow(/read-only/);
        await expect(
          connector.executeSQL('CREATE TABLE should_fail (id INTEGER)', {})
        ).rejects.toThrow(/read-only/);
      });
    });
  });

  describe('Per-tool readonly engine backstop: function-based writes', () => {
    // Read-only is enforced per execution by running inside a READ ONLY
    // transaction. This catches function-based writes that the
    // leading-keyword classifier passes (e.g. SELECT setval()).
    it('should block a sequence write via SELECT setval() when options.readonly is set', async () => {
      await postgresTest.withConnector(undefined, async (connector) => {
        // SELECT setval(...) passes the read-only keyword classifier but writes a
        // sequence; the READ ONLY transaction must reject it at the engine.
        await expect(
          connector.executeSQL(
            "SELECT setval(pg_get_serial_sequence('users','id'), 1, true)",
            { readonly: true }
          )
        ).rejects.toThrow(/read-only transaction/i);
      });
    });
  });

  describe('Search Path Configuration Tests', () => {
    it('should use first schema in search_path as default for discovery', async () => {
      await postgresTest.withConnector({ searchPath: 'test_schema,public' }, async (connector) => {
        // Session search_path should be set
        const result = await connector.executeSQL('SHOW search_path', {});
        expect(result.resultSets[0].rows[0].search_path).toContain('test_schema');

        // Discovery defaults to test_schema (first in search_path)
        const tables = await connector.getTables();
        expect(tables).toContain('products');
        expect(tables).not.toContain('users');

        // Explicit schema override still works
        const publicTables = await connector.getTables('public');
        expect(publicTables).toContain('users');

        // SQL resolves unqualified names via search_path
        const sqlResult = await connector.executeSQL('SELECT * FROM products', {});
        expect(sqlResult.resultSets[0].rows.length).toBeGreaterThan(0);
      });
    });

    it('should handle schema names with spaces and special characters', async () => {
      await postgresTest.withConnector({ searchPath: 'My Schema,public' }, async (connector) => {
        // Discovery defaults to "My Schema"
        const tables = await connector.getTables();
        expect(tables).toContain('items');
        expect(tables).not.toContain('users');

        // SQL resolves unqualified names via quoted search_path
        const result = await connector.executeSQL('SELECT * FROM items', {});
        expect(result.resultSets[0].rows.length).toBeGreaterThan(0);
        expect(result.resultSets[0].rows[0]).toHaveProperty('label');
      });
    });
  });

  describe('statement attribution', () => {
    const sqlComment = "action='execute_sql',application='dbhub',client='vitest'";

    it('identifies the connection as dbhub with its version', async () => {
      const show = "SELECT current_setting('application_name') AS app";
      // The version is only set by the server entry point, never under test.
      const unversioned = await postgresTest.connector.executeSQL(show, {});
      expect(unversioned.resultSets[0].rows).toEqual([{ app: 'dbhub' }]);

      setApplicationVersion('9.8.7');
      try {
        await postgresTest.withConnector(undefined, async (connector) => {
          const result = await connector.executeSQL(show, {});
          expect(result.resultSets[0].rows).toEqual([{ app: 'dbhub/9.8.7' }]);
        });
      } finally {
        setApplicationVersion(undefined);
      }
    });

    it('appends the tag to the statement the server sees', async () => {
      const result = await postgresTest.connector.executeSQL('SELECT current_query() AS q', { sqlComment });
      expect(result.resultSets[0].rows).toEqual([{ q: `SELECT current_query() AS q\n/*${sqlComment}*/` }]);
      expect(result.resultSets[0].sql).toBe('SELECT current_query() AS q');
    });

    it('sends the statement as written without a tag', async () => {
      const result = await postgresTest.connector.executeSQL('SELECT current_query() AS q', {});
      expect(result.resultSets[0].rows).toEqual([{ q: 'SELECT current_query() AS q' }]);
    });

    it('tags every statement of a read-only batch, after the row limit', async () => {
      const first = 'SELECT current_query() AS q FROM generate_series(1, 5)';
      const second = 'SELECT current_query() AS q';
      const result = await postgresTest.connector.executeSQL(
        `${first}; ${second};`,
        { sqlComment, maxRows: 2, readonly: true }
      );

      expect(result.resultSets.map((set) => set.sql)).toEqual([first, second]);
      expect(result.resultSets[0].rows).toHaveLength(2);
      expect(result.resultSets[0].truncated).toBe(true);
      // Each statement is its own query, so each sees only its own text: the
      // row limiter's rewrite first, then the tag as the last thing sent.
      for (const [index, statement] of [first, second].entries()) {
        const seen: string = result.resultSets[index].rows[0].q;
        expect(seen.startsWith(statement)).toBe(true);
        expect(seen.endsWith(`\n/*${sqlComment}*/`)).toBe(true);
      }
      expect(result.resultSets[0].rows[0].q).toMatch(/LIMIT 3\n\/\*/);
    });

    it('works with bound parameters and a trailing line comment', async () => {
      const sql = 'SELECT $1::int AS n, current_query() AS q -- note';
      const result = await postgresTest.connector.executeSQL(sql, { sqlComment }, [7]);
      expect(result.resultSets[0].rows).toEqual([{ n: 7, q: `${sql}\n/*${sqlComment}*/` }]);
    });

    it('reports a statement left open the same way with a tag', async () => {
      // A tag cannot make one of these run: block comments nest, and the tag
      // has an even number of quotes and no `"` or `$`. But its quotes would
      // end an open string early, and the error would then be about the tag.
      const failure = (sql: string, options: ExecuteOptions) =>
        postgresTest.connector.executeSQL(sql, options).then(
          () => 'no error',
          (error: Error) => error.message
        );
      for (const sql of [
        "SELECT 'open",
        "SELECT 'open ; DROP TABLE users",
        'SELECT 1 /* open',
        'SELECT "open',
        'SELECT $$open',
        'SELECT $tag$open$$',
        "SELECT E'open\\'",
      ]) {
        for (const options of [{}, { maxRows: 2 }]) {
          const untagged = await failure(sql, options);
          expect(untagged, sql).toMatch(/unterminated/);
          expect(await failure(sql, { ...options, sqlComment }), sql).toBe(untagged);
        }
      }
    });

    it('keeps the tag out of the tool error and the request trace', async () => {
      // PostgreSQL quotes only the token an error is at, and a statement whose
      // error would quote its whole tail goes untagged (see the test above),
      // so no tag reaches the message to begin with. This holds that in place.
      const addSpy = vi.spyOn(requestStore, 'add').mockClear();
      try {
        for (const sql of ['SELECT 1 /', 'SELECT 1 FROM users WHERE id = = 1', 'SELECT no_such_column FROM users', "SELECT 'open"]) {
          const untagged = await postgresTest.connector.executeSQL(sql, {}).then(
            () => 'no error',
            (error: Error) => error.message
          );
          const response = await runToolRequest(
            { binding: bindTool(postgresTest.connector, { name: 'execute_sql', source: 'default' }), sql, extra: undefined },
            ({ attribution }) => postgresTest.connector.executeSQL(sql, attribution)
          );

          expect(response.isError).toBe(true);
          expect(response.content[0].text).not.toMatch(/application=|\/\*action=|execute_sql/);
          expect(JSON.parse(response.content[0].text).error).toBe(untagged);
          expect(addSpy.mock.lastCall?.[0]).toMatchObject({ success: false, error: untagged });
        }
      } finally {
        addSpy.mockRestore();
      }
    });

    it('leaves a call that defines stored code untagged', async () => {
      const define =
        'CREATE OR REPLACE FUNCTION attribution_probe() RETURNS text AS $$ SELECT current_query() $$ LANGUAGE sql';
      try {
        // The statement after the definition goes untagged too: the whole call does.
        const result = await postgresTest.connector.executeSQL(
          `${define}; SELECT current_query() AS q`,
          { sqlComment }
        );
        expect(result.resultSets[1].rows).toEqual([{ q: 'SELECT current_query() AS q' }]);

        const stored = await postgresTest.connector.executeSQL(
          "SELECT pg_get_functiondef('attribution_probe'::regproc) AS def",
          {}
        );
        expect(stored.resultSets[0].rows[0].def).toContain('attribution_probe');
        expect(stored.resultSets[0].rows[0].def).not.toContain('application=');
      } finally {
        await postgresTest.connector.executeSQL('DROP FUNCTION IF EXISTS attribution_probe()', {});
      }
    });
  });

  describe('[sources.session] settings', () => {
    it('matches parser string semantics in read-only transactions and restores the session', async () => {
      await postgresTest.withConnector(
        { poolMaxConnections: 1, sessionSettings: { standard_conforming_strings: false } },
        async (connector) => {
          const sql = "SHOW standard_conforming_strings";
          expect((await connector.executeSQL(sql, {})).resultSets[0].rows)
            .toEqual([{ standard_conforming_strings: 'off' }]);
          expect((await connector.executeSQL(sql, { readonly: true })).resultSets[0].rows)
            .toEqual([{ standard_conforming_strings: 'on' }]);
          expect((await connector.executeSQL(sql, {})).resultSets[0].rows)
            .toEqual([{ standard_conforming_strings: 'off' }]);
          await expect(connector.executeSQL('SELECT 1 / 0', { readonly: true })).rejects.toThrow();
          expect((await connector.executeSQL(sql, {})).resultSets[0].rows)
            .toEqual([{ standard_conforming_strings: 'off' }]);
        }
      );
    });

    it('should apply each setting to every new connection as its default', async () => {
      await postgresTest.withConnector(
        {
          searchPath: 'test_schema,public',
          sessionSettings: {
            lock_timeout: '5s',
            idle_in_transaction_session_timeout: 60000,
            application_name: 'dbhub agent',
            'dbhub.note': 'a b\\c',
          },
        },
        async (connector) => {
          const show =
            "SELECT current_setting('lock_timeout') AS lock_timeout, " +
            "current_setting('idle_in_transaction_session_timeout') AS idle, " +
            "current_setting('application_name') AS app, " +
            "current_setting('dbhub.note') AS note, " +
            "current_setting('search_path') AS search_path";
          // Concurrent calls check out separate pool connections.
          const results = await Promise.all(
            [0, 1, 2].map(() => connector.executeSQL(show, { readonly: true }))
          );
          for (const result of results) {
            expect(result.resultSets[0].rows[0]).toMatchObject({
              lock_timeout: '5s',
              idle: '1min',
              app: 'dbhub agent',
              note: 'a b\\c',
            });
            expect(result.resultSets[0].rows[0].search_path).toContain('test_schema');
          }
        }
      );
    });

    it('should block writes on a connection whose default is read-only', async () => {
      await postgresTest.withConnector(
        { sessionSettings: { default_transaction_read_only: true } },
        async (connector) => {
          await expect(
            connector.executeSQL('CREATE TABLE dbhub_session_ro (id int)', {})
          ).rejects.toThrow(/read-only transaction/);
        }
      );
    });

    it('should fail to connect when the server rejects a setting', async () => {
      await expect(
        new PostgresConnector().connect(postgresTest.connectionString, undefined, {
          sessionSettings: { lock_timeout: 'soon' },
        })
      ).rejects.toThrow(/lock_timeout/);
    });

    it('should keep connection-level readonly in force over a conflicting session setting', async () => {
      // The server applies startup options in order, so the enforced option
      // must come after the session table to win.
      await postgresTest.withConnector(
        { readonly: true, sessionSettings: { default_transaction_read_only: false } },
        async (connector) => {
          const show = await connector.executeSQL('SHOW default_transaction_read_only', {});
          expect(show.resultSets[0].rows[0].default_transaction_read_only).toBe('on');
          await expect(
            connector.executeSQL('CREATE TABLE dbhub_session_ro_conflict (id int)', {})
          ).rejects.toThrow(/read-only transaction/);
        }
      );
    });
  });
});

describe('PostgreSQL statement attribution and pg_stat_statements', () => {
  // The extension only collects when preloaded, which the shared container is not.
  let container: StartedPostgreSqlContainer;
  let connector: Connector;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine')
      .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements'])
      .start();
    connector = new PostgresConnector();
    await connector.connect(container.getConnectionUri());
    await connector.executeSQL('CREATE EXTENSION pg_stat_statements', {});
  }, 120_000);

  afterAll(async () => {
    try {
      await connector?.disconnect();
    } finally {
      await container?.stop();
    }
  });

  it('counts a tagged and an untagged statement under one query id', async () => {
    const sql = 'SELECT 12345 AS attribution_marker';
    await connector.executeSQL(sql, {});
    await connector.executeSQL(sql, { sqlComment: "action='execute_sql',application='dbhub',client='vitest'" });
    await connector.executeSQL(sql, { sqlComment: "action='other_tool',application='dbhub'" });

    const stats = await connector.executeSQL(
      "SELECT calls::int AS calls, query FROM pg_stat_statements WHERE query LIKE '%attribution_marker%' " +
        "AND query NOT LIKE '%pg_stat_statements%'",
      {}
    );
    // One entry for all three: the tag is a comment, which the query id ignores.
    expect(stats.resultSets[0].rows).toHaveLength(1);
    expect(stats.resultSets[0].rows[0].calls).toBe(3);
  });
});

