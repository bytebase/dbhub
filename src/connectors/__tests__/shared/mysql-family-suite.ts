import { describe, it, expect, vi } from 'vitest';
import { IntegrationTestBase, type TestContainer } from './integration-test-base.js';
import type { ConnectStallConfig } from './connect-stall.js';
import { settle, waitFor } from './query-timeout-helpers.js';
import { CLIENT_QUERY_TIMEOUT_GRACE_MS } from '../../../utils/query-timeout.js';
import { setApplicationVersion } from '../../../utils/app-identity.js';
import type { Connector, ExecuteOptions } from '../../interface.js';
import { requestStore } from '../../../requests/index.js';
import { runToolRequest } from '../../../utils/tool-handler-helpers.js';
import { bindTool, parseToolResponse } from '../../../tools/__tests__/helpers.js';
import { createExecuteSqlToolHandler } from '../../../tools/execute-sql.js';
import { classifySQL } from '../../../utils/sql-access-policy.js';

/** Where the MySQL and MariaDB suites differ in what the shared tests expect. */
export interface MySQLFamilyTraits {
  /** Passed to createSSLTests: how `sslmode=require` fails on a container without TLS. */
  ssl?: { requireFailure?: RegExp };
  /** A utf8mb4 collation the server has that is not the driver's default for the charset. */
  collation: string;
}

/**
 * Asserts that connections from `test`'s connector carry DBHub's name, with
 * its version, as the `program_name` connect attribute. Needs a server with
 * performance_schema on, which is where connect attributes are kept.
 */
export async function expectProgramNameAttribute(
  test: IntegrationTestBase<TestContainer>
): Promise<void> {
  const show =
    'SELECT attr_value AS v FROM performance_schema.session_account_connect_attrs ' +
    "WHERE processlist_id = CONNECTION_ID() AND attr_name = 'program_name'";
  // The version is only set by the server entry point, never under test.
  const unversioned = await test.connector.executeSQL(show, {});
  expect(unversioned.resultSets[0].rows).toEqual([{ v: 'dbhub' }]);

  setApplicationVersion('9.8.7');
  try {
    await test.withConnector(undefined, async (connector) => {
      const result = await connector.executeSQL(show, {});
      expect(result.resultSets[0].rows).toEqual([{ v: 'dbhub/9.8.7' }]);
    });
  } finally {
    setApplicationVersion(undefined);
  }
}

/**
 * What the MySQL and MariaDB integration suites have in common, which is
 * nearly everything: the connectors share a base class (see
 * mysql-family-connector.ts), the servers the same SQL and catalog. Each
 * suite adds its container, its connector, and the tests for what its driver
 * does differently.
 */
export abstract class MySQLFamilyIntegrationTest<
  TContainer extends TestContainer,
> extends IntegrationTestBase<TContainer> {
  /** `connectStall`: where this driver's connect is cut off (see connect-stall.ts). */
  constructor(connectStall: ConnectStallConfig) {
    super({
      connectStall,
      expectedSchemas: ['testdb'],
      expectedTables: ['users', 'orders', 'products'],
      supportsStoredProcedures: false, // Disabled due to container privilege restrictions
      supportsComments: true,
      beginTransaction: 'START TRANSACTION',
      readonlyWriteError: /read only|read-only/i,
      valueFormat: {
        expressions: {
          date: "CAST('2024-03-01' AS DATE)",
          timestamp: "CAST('2024-03-01 12:34:56' AS DATETIME)",
          timestampMicros: "CAST('2024-03-01 12:34:56.123456' AS DATETIME(6))",
          // No timezone-aware type: TIMESTAMP is read back as a time of day in
          // the session's time zone, like DATETIME.
          instant: null,
          time: "CAST('12:34:56' AS TIME)",
          bigInteger: 'CAST(9007199254740993 AS SIGNED)',
          binary: "UNHEX('48656c6c6f')",
          nullDate: 'CAST(NULL AS DATE)',
        },
        knownGaps: () => ({
          // Both drivers read DATETIME in the host timezone by default.
          timestamp: new Date(2024, 2, 1, 12, 34, 56).toISOString(),
          timestampMicros: new Date(2024, 2, 1, 12, 34, 56, 123).toISOString(),
        }),
      },
      sessionState: [
        {
          state: 'the default database',
          change: 'USE information_schema',
          read: 'SELECT DATABASE() AS v',
          changed: 'information_schema',
          leftByWritableTool: true,
        },
        {
          state: 'a session variable',
          change: 'SET SESSION group_concat_max_len = 4',
          read: 'SELECT @@SESSION.group_concat_max_len AS v',
          changed: '4',
          leftByWritableTool: true,
        },
        // A SELECT can assign these two, and a READ ONLY transaction lets it.
        // Refusing `:=` would also refuse the `@row := @row + 1` numbering
        // that queries written for servers without window functions rely on.
        {
          state: 'a user variable',
          change: 'SELECT @dbhub_session_probe := 42',
          read: 'SELECT @dbhub_session_probe AS v',
          changed: '42',
          leftByWritableTool: true,
          knownGap: 'a SELECT can assign one with :=',
        },
        {
          state: 'the value of LAST_INSERT_ID()',
          change: 'SELECT LAST_INSERT_ID(42)',
          read: 'SELECT LAST_INSERT_ID() AS v',
          changed: '42',
          leftByWritableTool: true,
          knownGap: 'LAST_INSERT_ID(n) sets it from a SELECT',
        },
      ],
    });
  }

  protected async expectSessionEncryption(connector: Connector, encrypted: boolean): Promise<void> {
    // The cipher is empty when the session is not encrypted.
    const result = await connector.executeSQL("SHOW SESSION STATUS LIKE 'Ssl_cipher'", {});
    expect(result.resultSets[0].rows).toEqual([
      { Variable_name: 'Ssl_cipher', Value: encrypted ? expect.stringMatching(/./) : '' },
    ]);
  }

  async setupTestData(connector: Connector): Promise<void> {
    // Create users table
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        email VARCHAR(100) UNIQUE NOT NULL,
        age INT
      )
    `, {});

    // Create orders table
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT,
        total DECIMAL(10,2),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `, {});

    // Create products table in main database
    await connector.executeSQL(`
      CREATE TABLE IF NOT EXISTS products (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        price DECIMAL(10,2)
      )
    `, {});

    // Add table and column comments
    await connector.executeSQL(`ALTER TABLE users COMMENT = 'Application users'`, {});
    await connector.executeSQL(`ALTER TABLE users MODIFY COLUMN name VARCHAR(100) NOT NULL COMMENT 'Full name of the user'`, {});
    await connector.executeSQL(`ALTER TABLE users MODIFY COLUMN email VARCHAR(100) UNIQUE NOT NULL COMMENT 'Unique email address'`, {});

    // Insert test data
    await connector.executeSQL(`
      INSERT IGNORE INTO users (name, email, age) VALUES
      ('John Doe', 'john@example.com', 30),
      ('Jane Smith', 'jane@example.com', 25),
      ('Bob Johnson', 'bob@example.com', 35)
    `, {});

    await connector.executeSQL(`
      INSERT IGNORE INTO orders (user_id, total) VALUES
      (1, 99.99),
      (1, 149.50),
      (2, 75.25)
    `, {});

    await connector.executeSQL(`
      INSERT IGNORE INTO products (name, price) VALUES
      ('Widget A', 19.99),
      ('Widget B', 29.99)
    `, {});

    // Note: Stored procedures/functions are skipped in tests due to container privilege restrictions
  }

  /** The common connector tests plus everything MySQL and MariaDB share. */
  createFamilyTests(traits: MySQLFamilyTraits): void {
    this.createCommonTests();
    this.createOffsetCountLimitTests();
    this.createSSLTests(traits.ssl);

    describe('MySQL-family Features', () => {
      it('returns a timing plan for a read and refuses an executing plan of a write', async () => {
        const plan = this.connector.id === 'mysql' ? 'EXPLAIN ANALYZE' : 'ANALYZE FORMAT=JSON';
        const handler = createExecuteSqlToolHandler(
          bindTool(this.connector, { name: 'execute_sql', source: 'default', readonly: true })
        );
        const execute = async (target: string) =>
          parseToolResponse(await handler({ sql: `${plan} ${target}` }, null));
        expect(await execute('UPDATE users SET age = 1 WHERE 1 = 0')).toMatchObject({
          code: 'READONLY_VIOLATION',
        });
        expect(await execute('SELECT 1')).toMatchObject({
          success: true,
          data: { statements: [{ count: 1 }] },
        });
      });

      it('should keep integers above 2^53 inside a JSON column exact', async () => {
        const result = await this.connector.executeSQL(
          `CREATE TEMPORARY TABLE json_ids (doc JSON);
           INSERT INTO json_ids VALUES ('{"id": 9007199254740993, "n": 1, "city": "東京"}'), (NULL);
           SELECT doc FROM json_ids ORDER BY doc IS NULL`,
          {}
        );
        expect(result.resultSets.at(-1)?.rows).toEqual([
          { doc: { id: '9007199254740993', n: 1, city: '東京' } },
          { doc: null },
        ]);
      });

      it('lists each composite index once and keeps same-named indexes on different tables', async () => {
        await this.connector.executeSQL('CREATE INDEX idx_pair ON products (name, price)', {});
        try {
          const names = await this.connector.getIndexNames!('testdb', ['users', 'products']);
          for (const table of ['users', 'products']) {
            const indexes = await this.connector.getTableIndexes(table, 'testdb');
            expect(names.get(table)).toEqual(indexes.map(index => index.index_name));
          }
        } finally {
          await this.connector.executeSQL('DROP INDEX idx_pair ON products', {});
        }
      });

      it('should exclude server-level system databases from getSchemas()', async () => {
        const schemas = await this.connector.getSchemas();
        expect(schemas).toContain('testdb');
        expect(schemas).not.toContain('information_schema');
        expect(schemas).not.toContain('performance_schema');
        expect(schemas).not.toContain('mysql');
        expect(schemas).not.toContain('sys');
      });

      it('should report the DSN-configured database as the default schema', async () => {
        expect(await this.connector.getDefaultSchema!()).toBe('testdb');
      });

      it('should report no comment for a view', async () => {
        await this.connector.executeSQL(
          'CREATE OR REPLACE VIEW adult_users AS SELECT name FROM users WHERE age >= 18',
          {}
        );
        try {
          expect(await this.connector.getTableComment!('adult_users', 'testdb')).toBeNull();
          const views = await this.connector.getRelationSummaries!('testdb', 'view');
          expect(views?.map(row => row.name)).toEqual(await this.connector.getViews('testdb'));
          expect(views).toContainEqual({ name: 'adult_users', column_count: 1 });
          const names = await this.connector.getColumnNames!('testdb', ['users', 'adult_users']);
          expect(names).toEqual(new Map([
            ['users', ['id', 'name', 'email', 'age']], ['adult_users', ['name']],
          ]));
          // A group of relations shows what each shows alone, and leaves out one that is not there
          const columns = await this.connector.getColumns!('testdb', ['users', 'missing', 'adult_users']);
          expect([...columns.keys()].sort()).toEqual(['adult_users', 'users']);
          for (const relation of ['users', 'adult_users']) {
            expect(columns.get(relation), relation).toEqual(await this.connector.getTableSchema(relation, 'testdb'));
          }
          expect(columns.get('users')!.map(column => column.column_name)).toEqual(['id', 'name', 'email', 'age']);
          const tables = await this.connector.getRelationSummaries!('testdb', 'table');
          expect(tables?.map(row => row.name)).toEqual(await this.connector.getTables('testdb'));
          expect(tables).toContainEqual({ name: 'users', column_count: 4, comment: 'Application users' });
        } finally {
          await this.connector.executeSQL('DROP VIEW adult_users', {});
        }
      });

      it('should report every parameter of a routine with a long parameter list', async () => {
        const names = Array.from({ length: 60 }, (_, i) => `customer_attribute_${i + 1}`);
        await this.connector.executeSQL('DROP PROCEDURE IF EXISTS save_customer', {});
        await this.connector.executeSQL(
          `CREATE PROCEDURE save_customer(${names.map((name) => `IN ${name} INT`).join(', ')}) SELECT 1`,
          {}
        );
        try {
          const detail = await this.connector.getStoredProcedureDetail('save_customer', 'testdb');
          expect(detail.parameter_list).toBe(names.map((name) => `${name} IN int`).join(', '));
          expect(await this.connector.getStoredProcedureDetail('save_customer')).toEqual(detail);
        } finally {
          await this.connector.executeSQL('DROP PROCEDURE save_customer', {});
        }
      });

      it('should not mix the parameters of a procedure and a function with the same name', async () => {
        await this.connector.executeSQL('DROP PROCEDURE IF EXISTS net_price', {});
        await this.connector.executeSQL('DROP FUNCTION IF EXISTS net_price', {});
        await this.connector.executeSQL('CREATE PROCEDURE net_price(IN order_id INT, OUT total INT) SET total = 1', {});
        await this.connector.executeSQL(
          'CREATE FUNCTION net_price(gross INT) RETURNS INT DETERMINISTIC RETURN gross',
          {}
        );
        try {
          for (const type of ['function', 'procedure'] as const) {
            const summaries = await this.connector.getRoutineSummaries!('testdb', type);
            const routine = await this.connector.getStoredProcedureDetail('net_price', 'testdb', type);
            expect(routine.procedure_type).toBe(type);
            expect(summaries.find(row => row.name === 'net_price')).toEqual({
              name: 'net_price', language: 'sql', type, return_type: routine.return_type,
            });
          }
          const detail = await this.connector.getStoredProcedureDetail('net_price', 'testdb');
          expect(detail.parameter_list).toBe(
            detail.procedure_type === 'procedure' ? 'order_id IN int, total OUT int' : 'gross IN int'
          );
        } finally {
          await this.connector.executeSQL('DROP PROCEDURE net_price', {});
          await this.connector.executeSQL('DROP FUNCTION net_price', {});
        }
      });

      it('should report connection pool state and buffer cache hit ratio via getHealthCheck', async () => {
        // PROCESSLIST can be restricted to the diagnostic connection, which is excluded.
        const { connections, reads } = await this.checkHealth();
        expect(connections.max_connections).toBeGreaterThan(0);
        expect(reads).toBeGreaterThan(0);
      });

      it('should run a batch on one session and return one result set per statement', async () => {
        // INSERT and SELECT LAST_INSERT_ID() in a single call: the id is only
        // visible on the connection that inserted.
        const result = await this.connector.executeSQL(
          "INSERT INTO users (name, email, age) VALUES ('Auto Inc Test', 'autoinc@example.com', 40); SELECT LAST_INSERT_ID() as last_id",
          {}
        );

        // One resultSet per statement, in source order: INSERT then SELECT.
        expect(result.resultSets).toHaveLength(2);
        expect(result.resultSets[0].rows).toHaveLength(0);
        expect(result.resultSets[1].rows).toHaveLength(1);
        expect(Number(result.resultSets[1].rows[0].last_id)).toBeGreaterThan(0);
      });
    });

    describe('statement attribution', () => {
      const sqlComment = "action='execute_sql',application='dbhub',client='vitest'";
      // The statement this session is running, as the server holds it.
      const SELF = 'SELECT info AS q FROM information_schema.processlist WHERE id = CONNECTION_ID()';

      it('appends the tag to the statement the server sees', async () => {
        const result = await this.connector.executeSQL(SELF, { sqlComment });
        expect(result.resultSets[0].rows).toEqual([{ q: `${SELF}\n/*${sqlComment}*/` }]);
        expect(result.resultSets[0].sql).toBe(SELF);
        expect(result.resultSets[0].truncated).toBeUndefined();
      });

      it('keeps the terminating semicolon after the tag', async () => {
        const result = await this.connector.executeSQL(`${SELF};`, { sqlComment });
        expect(result.resultSets[0].rows).toEqual([{ q: `${SELF}\n/*${sqlComment}*/` }]);
      });

      it('sends the statement as written without a tag', async () => {
        const result = await this.connector.executeSQL(`${SELF};`, {});
        expect(result.resultSets[0].rows).toEqual([{ q: SELF }]);
      });

      it('tags each statement of a batch', async () => {
        const result = await this.connector.executeSQL(`${SELF}; ${SELF}`, { sqlComment });
        expect(result.resultSets.map((set) => set.sql)).toEqual([SELF, SELF]);
        for (const resultSet of result.resultSets) {
          expect(resultSet.rows).toEqual([{ q: `${SELF}\n/*${sqlComment}*/` }]);
          expect(resultSet.truncated).toBeUndefined();
        }
      });

      it('tags each statement of a read-only batch, after the row limit', async () => {
        const limited = 'SELECT name FROM users ORDER BY id';
        const result = await this.connector.executeSQL(
          `${limited}; ${SELF};`,
          { sqlComment, maxRows: 2, readonly: true }
        );
        expect(result.resultSets.map((set) => set.sql)).toEqual([limited, SELF]);
        expect(result.resultSets[0].rows).toHaveLength(2);
        expect(result.resultSets[0].truncated).toBe(true);
        expect(result.resultSets[1].truncated).toBeUndefined();
        const seen: string = result.resultSets[1].rows[0].q;
        expect(seen.startsWith(SELF)).toBe(true);
        expect(seen.endsWith(`\n/*${sqlComment}*/`)).toBe(true);
      });

      it('binds only parameter markers outside strings and comments', async () => {
        const result = await this.connector.executeSQL(
          "SELECT '?' AS label, /* ? */ ? AS n",
          { maxRows: 1, sqlComment },
          [7]
        );
        expect(result.resultSets[0].rows[0]).toEqual({ label: '?', n: 7 });
      });

      it('keeps parameter order in batches with literal and commented question marks', async () => {
        const value = "O'Brien?\\path";
        const result = await this.connector.executeSQL(
          "SELECT '?' AS label, ? AS a; SELECT /* ? */ ? AS b -- ok?",
          { sqlComment },
          [value, 2]
        );
        expect(result.resultSets.map((set) => set.rows)).toEqual([
          [{ label: '?', a: value }],
          [{ b: 2 }],
        ]);
      });

      it('binds markers adjacent to comments without asking the driver to scan again', async () => {
        for (const comment of ['/* ? */', '# ?\n', '-- ?\n', '--\x7f ?\n']) {
          const sql = 'SELECT ?' + comment + ' AS a, ? AS b';
          const result = await this.connector.executeSQL(sql, { sqlComment, maxRows: 2 }, [11, 22]);
          expect(result.resultSets[0].rows).toEqual([{ a: 11, b: 22 }]);
          expect(result.resultSets[0].sql).toBe(sql.trim());
        }
      });

      it('caps only the outer count in tagged batches with duplicate columns', async () => {
        const first = "SELECT '😀?' AS label";
        const second = 'SELECT ? AS a, ? AS a LIMIT ? OFFSET ?';
        const third = SELF + ' LIMIT ?, ?';
        const values = [11, 22, 33, 0, 0, 44];
        const { resultSets } = await this.connector.executeSQL(
          [first, second, third].join(';  '), { maxRows: 2, sqlComment }, values
        );
        expect(resultSets.map((set) => set.sql)).toEqual([first, second, third]);
        expect(resultSets[1].rows).toEqual([{ a: 11, a_1: 22 }]);
        expect(resultSets[2].rows[0].q).toContain('LIMIT 0, 3');
        expect(values).toEqual([11, 22, 33, 0, 0, 44]);
      });

      it('caps a bound LIMIT on the server and preserves smaller counts', async () => {
        const sql = 'SELECT id FROM users ORDER BY id LIMIT ? -- how many?';
        const small = await this.connector.executeSQL(sql, { maxRows: 2, sqlComment }, [1]);
        expect(small.resultSets[0].rows).toHaveLength(1);
        expect(small.resultSets[0].truncated).toBeUndefined();

        const large = await this.connector.executeSQL(sql, { maxRows: 1, sqlComment }, [10000000]);
        expect(large.resultSets[0].rows).toHaveLength(1);
        expect(large.resultSets[0].truncated).toBe(true);
        expect(large.resultSets[0].sql).toBe(sql);

        const seen = await this.connector.executeSQL(SELF + ' LIMIT ?', { maxRows: 2 }, [10000000]);
        expect(seen.resultSets[0].rows[0].q).toBe(SELF + ' LIMIT 3');
      });

      it('allows default-mode double quoted literals on read-only calls', async () => {
        for (const sql of ['SHOW TABLES LIKE "use%"', 'SELECT GROUP_CONCAT(name SEPARATOR ",") FROM users']) {
          expect(classifySQL(sql, this.connector.id as 'mysql' | 'mariadb')).toBe('read');
          const result = await this.connector.executeSQL(sql, { readonly: true });
          expect(result.resultSets[0].rows).toHaveLength(1);
        }
      });

      it('works with bound parameters and a trailing line comment', async () => {
        const result = await this.connector.executeSQL(
          `SELECT ? AS n, info AS q FROM information_schema.processlist WHERE id = CONNECTION_ID() -- note`,
          { sqlComment },
          [7]
        );
        expect(Number(result.resultSets[0].rows[0].n)).toBe(7);
        expect(result.resultSets[0].rows[0].q).toMatch(/-- note\n\/\*action='execute_sql'.*\*\/$/);
      });

      it('does not let the tag close a comment the statement left open', async () => {
        // MySQL comments do not nest, so the tag's own terminator would end the
        // statement's comment: a syntax error would start to run, and with the
        // row limit swallowed by the comment at that.
        for (const sql of ['SELECT name FROM users /* open', 'SELECT name FROM users /*+ open']) {
          for (const options of [{}, { maxRows: 1 }, { readonly: true }]) {
            await expect(this.connector.executeSQL(sql, options)).rejects.toThrow(/syntax/i);
            await expect(this.connector.executeSQL(sql, { ...options, sqlComment })).rejects.toThrow(/syntax/i);
          }
        }
      });

      it('does not let the tag close an executable comment the statement left open', async () => {
        // `/*M!` runs on MariaDB and `/*!` on both, but each is an ordinary
        // comment to a server that does not run it (`/*M!` on MySQL, a version
        // the server has not reached). The tag's terminator would close it.
        const outcome = async (sql: string, options: ExecuteOptions) => {
          let result: string;
          try {
            const { resultSets } = await this.connector.executeSQL(sql, options);
            result = `rows: ${resultSets.map((set) => set.rows.length).join(',')}`;
          } catch (error) {
            // The MariaDB driver names the pooled connection in its message.
            result = `error: ${(error as Error).message.replace(/conn:-?\d+/, 'conn')}`;
          }
          const survived = await this.connector
            .executeSQL('SELECT COUNT(*) FROM comment_victim', {})
            .then(() => true, () => false);
          return { result, survived };
        };
        // Every case must leave the table intact, so one setup covers them all.
        await this.connector.executeSQL('CREATE TABLE comment_victim (a INT)', {});
        try {
          for (const sql of [
            'SELECT 1 /*M! ; DROP TABLE comment_victim',
            'SELECT name FROM users /*M!',
            'SELECT 1 /*M!999999 + 1',
            'SELECT 1 /*!999999 ; DROP TABLE comment_victim',
            'SELECT 1 /*!999999 + 1',
          ]) {
            for (const options of [{}, { maxRows: 2 }]) {
              const untagged = await outcome(sql, options);
              const tagged = await outcome(sql, { ...options, sqlComment });
              expect(tagged, `${sql} ${JSON.stringify(options)}`).toEqual(untagged);
              expect(untagged.result).toMatch(/^error: .*syntax/i);
              expect(untagged.survived).toBe(true);
            }
          }
        } finally {
          await this.connector.executeSQL('DROP TABLE IF EXISTS comment_victim', {});
        }
      });

      it.each([
        ['whole', 'SELECT 1 FROM users /'],
        // The server quotes 80 characters from the error on, which ends inside the tag.
        ['cut short', `SELECT 1 FROM users WHERE id = = 1 AND name = '${'a'.repeat(40)}'`],
      ])('keeps a tag the server echoes %s out of the tool error and the request trace', async (_, sql) => {
        // The driver names the pooled connection in its message. MariaDB marks
        // a quote it cut short with an ellipsis, which stays where the tag was.
        const text = (message: string) =>
          message.replace(/conn:-?\d+/, 'conn').replace("...' at line", "' at line");
        const failure = (options: ExecuteOptions) =>
          this.connector.executeSQL(sql, options).then(
            () => 'no error',
            (error: Error) => text(error.message)
          );
        const untagged = await failure({});
        expect(untagged).toMatch(/syntax/i);
        // What the driver reports for the tagged statement does carry the tag.
        expect(await failure({ sqlComment: "action='execute_sql',application='dbhub'" })).toContain("/*action='");

        const addSpy = vi.spyOn(requestStore, 'add').mockClear();
        try {
          const response = await runToolRequest(
            { binding: bindTool(this.connector, { name: 'execute_sql', source: 'default' }), sql, extra: undefined },
            ({ attribution }) => this.connector.executeSQL(sql, attribution)
          );

          expect(response.isError).toBe(true);
          expect(response.content[0].text).not.toMatch(/application=|\/\*action=/);
          expect(text(JSON.parse(response.content[0].text).error)).toBe(untagged);
          const traced = addSpy.mock.calls[0][0];
          expect(traced.success).toBe(false);
          expect(text(traced.error ?? '')).toBe(untagged);
        } finally {
          addSpy.mockRestore();
        }
      });

      it('sends a call that defines stored code as written, untagged', async () => {
        const define = 'CREATE PROCEDURE attribution_probe() SELECT 1';
        await this.connector.executeSQL('DROP PROCEDURE IF EXISTS attribution_probe', {});
        try {
          // The statement after the definition goes untagged too: the whole call does.
          const result = await this.connector.executeSQL(`${define};  ${SELF}`, { sqlComment });
          expect(result.resultSets[1].rows).toEqual([{ q: SELF }]);

          const stored = await this.connector.executeSQL('SHOW CREATE PROCEDURE attribution_probe', {});
          const definition = JSON.stringify(stored.resultSets[0].rows[0]);
          expect(definition).toContain('attribution_probe');
          expect(definition).not.toContain('application=');
        } finally {
          await this.connector.executeSQL('DROP PROCEDURE IF EXISTS attribution_probe', {});
        }
      });

      it('sends a batch whose statement boundaries depend on sql_mode as written', async () => {
        // With NO_BACKSLASH_ESCAPES the string ends at the backslash, and the
        // line comment after it hides the semicolon: one statement, or with the
        // second example a statement and a comment. Tagged statement by
        // statement, as the default reading splits them, the comment would end
        // at the tag's line break and what it hid would run.
        await this.withConnector(undefined, async (connector) => {
          await connector.executeSQL('DROP TABLE IF EXISTS attribution_victim', {});
          await connector.executeSQL('CREATE TABLE attribution_victim (a INT)', {});
          try {
            const mode = "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'";
            for (const options of [{}, { sqlComment }, { maxRows: 2 }, { maxRows: 2, sqlComment }]) {
              const one = await connector.executeSQL(`${mode}; SELECT 'a\\' -- '; x\n FROM dual`, options);
              expect(one.resultSets[one.resultSets.length - 1].rows).toEqual([{ 'a\\': 'a\\' }]);

              await connector.executeSQL(`${mode}; SELECT "a\\" -- "; DROP TABLE attribution_victim\n`, options);
              const survived = await connector.executeSQL('SELECT COUNT(*) AS n FROM attribution_victim', {});
              expect(Number(survived.resultSets[0].rows[0].n)).toBe(0);
            }
          } finally {
            await connector.executeSQL('DROP TABLE IF EXISTS attribution_victim', {});
          }
        });
      });

      // Each batch here splits one way by default and another with
      // NO_BACKSLASH_ESCAPES, so it is sent as written and its result sets are
      // named afterwards, where the text and their number settle the statements.
      it('names the result sets of a batch sent as written when one split fits them', async () => {
        await this.withConnector(undefined, async (connector) => {
          // Two results: only the default reading makes two statements of this.
          const named = await connector.executeSQL(`SELECT 'O\\'Brien' AS name; -- lookup`, {});

          expect(named.resultSets.map((set) => set.sql)).toEqual([`SELECT 'O\\'Brien' AS name`, '-- lookup']);
          expect(named.resultSets[0].rows).toEqual([{ name: "O'Brien" }]);
        });
      });

      it('leaves them unnamed when two splits fit', async () => {
        await this.withConnector(undefined, async (connector) => {
          // Two statements either way, at different semicolons. The server, in
          // its default mode, reads 'C: to don' as one string.
          const result = await connector.executeSQL(`SELECT 'C:\\' AS path; SELECT 2 AS n -- don't; -- note`, {});

          expect(result.resultSets).toHaveLength(2);
          expect(result.resultSets[0].rows).toHaveLength(1);
          expect(result.resultSets.map((set) => set.sql)).toEqual([undefined, undefined]);
        });
      });

      it('leaves them unnamed for a CALL, which returns more than one result', async () => {
        await this.withConnector(undefined, async (connector) => {
          await connector.executeSQL('DROP PROCEDURE IF EXISTS echo_text', {});
          await connector.executeSQL('CREATE PROCEDURE echo_text(IN msg TEXT) SELECT msg', {});
          try {
            // The row and the procedure's OK: two results, which fit only the
            // reading that splits inside the string.
            const result = await connector.executeSQL(`CALL echo_text('it\\'s; ok')`, {});

            expect(result.resultSets[0].rows).toEqual([{ msg: "it's; ok" }]);
            expect(result.resultSets.length).toBeGreaterThan(1);
            expect(result.resultSets.every((set) => set.sql === undefined)).toBe(true);
          } finally {
            await connector.executeSQL('DROP PROCEDURE IF EXISTS echo_text', {});
          }
        });
      });

      it('leaves them unnamed when the batch changes sql_mode', async () => {
        await this.withConnector(undefined, async (connector) => {
          // Four statements only by default, but the last two are read in the
          // mode the second sets: n comes from the SELECT, not from "-- note".
          const result = await connector.executeSQL(
            `SELECT 'O\\'Brien' AS name; SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 'C:\\' AS path; SELECT 2 AS n -- don't; -- note`,
            {}
          );

          expect(result.resultSets).toHaveLength(4);
          expect(result.resultSets[3].rows).toEqual([{ n: 2 }]);
          expect(result.resultSets.map((set) => set.sql)).toEqual([undefined, undefined, undefined, undefined]);
        });
      });

      it('still caps the rows of a batch it has to send as written', async () => {
        await this.withConnector(undefined, async (connector) => {
          // Splits one way by default and another with NO_BACKSLASH_ESCAPES,
          // so no LIMIT is written into it; the default mode runs both.
          const result = await connector.executeSQL(
            `SELECT 'it\\'s' AS s; SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3`,
            { maxRows: 2 }
          );
          expect(result.resultSets).toHaveLength(2);
          expect(result.resultSets[0].rows).toEqual([{ s: "it's" }]);
          expect(result.resultSets[0].truncated).toBeUndefined();
          expect(result.resultSets[1].rows).toHaveLength(2);
          expect(result.resultSets[1].truncated).toBe(true);
        });
      });

      // The server keeps the text of a routine or trigger as it was sent, a
      // trailing comment included, so a definition the detection misses would
      // carry the tag for good.
      it.each([
        [
          'a trigger written the way mysqldump writes it',
          '/*!50003 CREATE*/ /*!50017 DEFINER=CURRENT_USER*/ /*!50003 TRIGGER attribution_probe BEFORE INSERT ON products FOR EACH ROW SET NEW.price = NEW.price */',
          'SHOW CREATE TRIGGER attribution_probe',
          'DROP TRIGGER IF EXISTS attribution_probe',
        ],
        [
          'a function whose definer has a space before its parentheses',
          'CREATE DEFINER=CURRENT_USER ( ) FUNCTION attribution_probe() RETURNS INT DETERMINISTIC RETURN 1',
          'SHOW CREATE FUNCTION attribution_probe',
          'DROP FUNCTION IF EXISTS attribution_probe',
        ],
      ])('stores %s without the tag', async (_, define, show, drop) => {
        await this.connector.executeSQL(drop, {});
        try {
          await this.connector.executeSQL(define, { sqlComment });

          const stored = await this.connector.executeSQL(show, {});
          const definition = JSON.stringify(stored.resultSets[0].rows[0]);
          expect(definition).toContain('attribution_probe');
          expect(definition).not.toContain('application=');
        } finally {
          await this.connector.executeSQL(drop, {});
        }
      });
    });

    // Where a statement starts and ends comes from Omni (readMySQLBatch), and
    // the batch that is sent is the caller's text with only those statements
    // replaced that the row limit or the tag changes.
    describe('statements of a batch', () => {
      const sqlComment = "action='execute_sql',application='dbhub'";
      const THREE = '(SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3) three';

      it('stores a routine body as written, with no row limit in it, and caps what it returns', async () => {
        const body = `BEGIN SELECT n FROM ${THREE} ORDER BY n; SELECT 'done' AS s; END`;
        const define = `CREATE PROCEDURE batch_probe() ${body}`;
        await this.connector.executeSQL('DROP PROCEDURE IF EXISTS batch_probe', {});
        try {
          const created = await this.connector.executeSQL(`DROP PROCEDURE IF EXISTS batch_probe; ${define}; SELECT 7 AS n`, {
            maxRows: 2,
            sqlComment,
          });
          expect(created.resultSets.map((set) => set.sql)).toEqual([
            'DROP PROCEDURE IF EXISTS batch_probe',
            define,
            'SELECT 7 AS n',
          ]);
          expect(created.resultSets[2].rows).toEqual([{ n: 7 }]);

          const stored = await this.connector.executeSQL('SHOW CREATE PROCEDURE batch_probe', {});
          const definition = JSON.stringify(stored.resultSets[0].rows[0]);
          expect(definition).toContain("SELECT 'done' AS s");
          expect(definition).not.toMatch(/LIMIT/i);
          expect(definition).not.toContain('application=');

          // Three rows, a row and the procedure's OK. No LIMIT reaches the
          // procedure's own statements, so the rows are capped on the way out.
          const called = await this.connector.executeSQL('CALL batch_probe()', { maxRows: 2 });
          expect(called.resultSets[0].rows).toEqual([{ n: 1 }, { n: 2 }]);
          expect(called.resultSets[0].truncated).toBe(true);
          expect(called.resultSets[1].rows).toEqual([{ s: 'done' }]);
          expect(called.resultSets[1].truncated).toBeUndefined();
        } finally {
          await this.connector.executeSQL('DROP PROCEDURE IF EXISTS batch_probe', {});
        }
      });

      // A LIMIT inserted inside a routine would become part of its stored definition.
      it('adds no row limit to a routine whose body names a column `end`', async () => {
        const define = `CREATE PROCEDURE batch_end_probe() BEGIN SELECT 1 AS end; SELECT n FROM ${THREE} ORDER BY n; END`;
        await this.connector.executeSQL('DROP PROCEDURE IF EXISTS batch_end_probe', {});
        try {
          await this.connector.executeSQL(define, { maxRows: 1, sqlComment });

          const stored = await this.connector.executeSQL('SHOW CREATE PROCEDURE batch_end_probe', {});
          const definition = JSON.stringify(stored.resultSets[0].rows[0]);
          expect(definition).toContain('ORDER BY n');
          expect(definition).not.toMatch(/LIMIT/i);
          expect(definition).not.toContain('application=');

          const called = await this.connector.executeSQL('CALL batch_end_probe()', {});
          expect(called.resultSets[0].rows).toEqual([{ end: 1 }]);
          expect(called.resultSets[1].rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
        } finally {
          await this.connector.executeSQL('DROP PROCEDURE IF EXISTS batch_end_probe', {});
        }
      });

      // The row limit is appended after the closing parenthesis, next to any
      // LIMIT the query has inside it.
      it.each([
        [`(SELECT n FROM ${THREE})`, [1, 2]],
        [`(SELECT n FROM ${THREE}) UNION ALL (SELECT 4) ORDER BY n DESC`, [4, 3]],
        [`(SELECT n FROM ${THREE} ORDER BY n DESC LIMIT 3) ORDER BY n`, [1, 2]],
        [`((SELECT n FROM ${THREE}) UNION (SELECT 4)) ORDER BY n`, [1, 2]],
        [`WITH c AS (SELECT n FROM ${THREE}) (SELECT n FROM c ORDER BY n LIMIT 3)`, [1, 2]],
        // The words of a write: two functions, a lock and a column.
        [`WITH c AS (SELECT n FROM ${THREE}) (SELECT TRUNCATE(n, 0) AS n FROM c ORDER BY n)`, [1, 2]],
        [`WITH c AS (SELECT n FROM ${THREE}) SELECT INSERT('0', 1, 1, n) AS n FROM c ORDER BY n`, [1, 2]],
        [`WITH c AS (SELECT n FROM ${THREE}) SELECT n FROM c ORDER BY n FOR UPDATE`, [1, 2]],
        [`WITH c AS (SELECT n FROM ${THREE}) (SELECT n FROM c ORDER BY n FOR UPDATE)`, [1, 2]],
        [`WITH c AS (SELECT n, n AS truncate FROM ${THREE}) SELECT n, truncate FROM c ORDER BY n`, [1, 2]],
      ])('runs a parenthesized or WITH query read-only, and caps it: %s', async (sql, expected) => {
        expect(classifySQL(sql, this.connector.id as 'mysql' | 'mariadb')).toBe('read');
        const result = await this.connector.executeSQL(sql, { maxRows: 2, readonly: true, sqlComment });
        expect(result.resultSets).toHaveLength(1);
        const rows = result.resultSets[0].rows.map((row) => Number(row.n));
        // The first query has no ORDER BY, so its rows are compared in any order.
        expect(sql.includes('ORDER BY') ? rows : rows.sort()).toEqual(expected);
        expect(result.resultSets[0].truncated).toBe(true);
      });

      // Regression for bytebase/omni#2438.
      it('keeps the read following CASE with a scalar IF separate', async () => {
        const sql = `SELECT CASE WHEN 1 THEN IF(1,2,3) ELSE 4 END AS a; SELECT n FROM ${THREE} ORDER BY n`;
        expect(classifySQL(sql, this.connector.id as 'mysql' | 'mariadb')).toBe('read');
        const result = await this.connector.executeSQL(sql, { maxRows: 2, readonly: true, sqlComment });
        expect(result.resultSets.map((set) => set.sql)).toEqual(sql.split('; '));
        expect(result.resultSets.map((set) => set.rows)).toEqual([[{ a: 2 }], [{ n: 1 }, { n: 2 }]]);
        expect(result.resultSets[1].truncated).toBe(true);
      });

      it.each([{}, { sqlComment }, { maxRows: 2 }])(
        'leaves out the pieces that hold no SQL, with options %j',
        async (options) => {
          // As written, the servers reject the comment between two delimiters
          // and answer the one at the end with a result of its own.
          const result = await this.connector.executeSQL(
            `/* first */; SELECT 1 AS a; /* note */; SELECT n FROM ${THREE} ORDER BY n;; -- done`,
            options
          );
          expect(result.resultSets.map((set) => set.sql)).toEqual(['SELECT 1 AS a', `SELECT n FROM ${THREE} ORDER BY n`]);
          expect(result.resultSets[0].rows).toEqual([{ a: 1 }]);
          expect(result.resultSets[1].rows).toHaveLength(options.maxRows ?? 3);
          expect(result.resultSets[1].truncated).toBe(options.maxRows ? true : undefined);
        }
      );

      // The second statement ends in a comment that ends in `;`. That one is
      // not its terminator, and must not become one behind the limit.
      it('finds a statement that follows characters outside ASCII and the Basic Multilingual Plane', async () => {
        const result = await this.connector.executeSQL(
          `SELECT CHAR_LENGTH('é;😀') AS a /* 😀; */ ;  SELECT n FROM ${THREE} ORDER BY n -- é;\n; SELECT 9 AS z`,
          { maxRows: 2, sqlComment }
        );
        expect(result.resultSets).toHaveLength(3);
        expect(result.resultSets[1].rows).toEqual([{ n: 1 }, { n: 2 }]);
        expect(result.resultSets[1].truncated).toBe(true);
        expect(result.resultSets[2].rows).toEqual([{ z: 9 }]);
      });

      // Regression for bytebase/omni#2431.
      it('caps and attributes each statement after an alias named begin', async () => {
        const result = await this.connector.executeSQL(
          `SELECT n AS begin, 2 AS b FROM ${THREE} ORDER BY n; SELECT 9 AS z`,
          { maxRows: 2 }
        );
        expect(result.resultSets).toHaveLength(2);
        expect(result.resultSets[1].sql).toBe('SELECT 9 AS z');
        expect(result.resultSets[0].rows).toEqual([{ begin: 1, b: 2 }, { begin: 2, b: 2 }]);
        expect(result.resultSets[0].truncated).toBe(true);
        expect(result.resultSets[1].rows).toEqual([{ z: 9 }]);
      });
    });

    describe('timezone configuration', () => {
      it.each(['+09:00', 'Z', '-08:00'])(
        'should return DATE as stored with timezone %s',
        async (timezone) => {
          await this.withConnector({ timezone }, async (connector) => {
            const result = await connector.executeSQL(
              "SELECT CAST('2024-03-01' AS DATE) AS d, CAST(NULL AS DATE) AS missing",
              {}
            );
            expect(result.resultSets[0].rows).toEqual([{ d: '2024-03-01', missing: null }]);
          });
        }
      );
    });

    describe('charset / collation configuration', () => {
      // The collation is what reaches the driver: it implies its character
      // set, with or without a charset configured beside it.
      it.each([
        ['on its own', {}],
        ['together with a charset', { charset: 'utf8mb4' }],
      ])('should set the connection collation from a collation configured %s', async (_label, charset) => {
        await this.withConnector({ ...charset, collation: traits.collation }, async (connector) => {
          const result = await connector.executeSQL(
            'SELECT @@session.character_set_connection AS charset, @@session.collation_connection AS collation',
            {}
          );

          expect(result.resultSets[0].rows).toEqual([{ charset: 'utf8mb4', collation: traits.collation }]);
        });
      });
    });

    describe('Per-tool readonly engine backstop: stacked statements and DDL', () => {
      // The READ ONLY transaction blocks DML; the session-level READ ONLY set
      // around it blocks DDL, which commits implicitly and would otherwise escape
      // the transaction. (Stacked-DDL payloads such as `SELECT 1--1;DROP TABLE t`
      // are also rejected upstream by the read-only classifier — see the unit
      // tests in allowed-keywords.test.ts.)
      it('should block a stacked UPDATE hidden after -- via the READ ONLY transaction', async () => {
        await this.withConnector(undefined, async (connector) => {
          // multipleStatements is on, so the server sees this as SELECT then
          // UPDATE. The READ ONLY transaction must reject the UPDATE (DML) at
          // the engine.
          await expect(
            connector.executeSQL("SELECT 1--1;UPDATE users SET name='hacked'", { readonly: true })
          ).rejects.toThrow(/read only|read-only/i);

          // No row should have been renamed.
          const check = await connector.executeSQL(
            "SELECT COUNT(*) AS c FROM users WHERE name='hacked'",
            {}
          );
          expect(Number(check.resultSets[0].rows[0].c)).toBe(0);
        });
      });

      it('should stop DDL, which commits implicitly, and leave the connection writable afterward', async () => {
        const table = 'dbhub_readonly_ddl';
        await this.withConnector(undefined, async (connector) => {
          const exists = async (): Promise<boolean> => {
            const result = await connector.executeSQL(
              `SELECT COUNT(*) AS c FROM information_schema.tables
               WHERE table_schema = DATABASE() AND table_name = '${table}'`,
              {}
            );
            return Number(result.resultSets[0].rows[0].c) > 0;
          };
          try {
            // CREATE TABLE performs an implicit COMMIT that ends the READ ONLY
            // transaction, so only the session-level READ ONLY stops it
            // (ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION).
            const blocked = await settle(
              connector.executeSQL(`CREATE TABLE ${table} (id INT)`, { readonly: true })
            );
            expect(blocked.error?.errno).toBe(1792);
            expect(await exists()).toBe(false);

            // The session flag is cleared afterwards: the same pooled connection
            // serves writable tools too.
            await connector.executeSQL(`CREATE TABLE ${table} (id INT)`, {});
            expect(await exists()).toBe(true);
          } finally {
            await settle(connector.executeSQL(`DROP TABLE IF EXISTS ${table}`, {}));
          }
        });
      });
    });

    describe('query_timeout', () => {
      const limitVariable = (connector: Connector) =>
        connector.id === 'mysql' ? 'max_execution_time' : 'max_statement_time';

      async function checkLimit(connector: Connector) {
        const result = await connector.executeSQL(
          `SELECT @@session.${limitVariable(connector)} AS server_limit`,
          { readonly: true }
        );
        expect(Number(result.resultSets[0].rows[0].server_limit)).toBe(connector.id === 'mysql' ? 1000 : 1);
      }

      it('lets the server stop a read and keeps the pool usable', async () => {
        await this.withConnector({ queryTimeoutSeconds: 1 }, async (connector) => {
          await checkLimit(connector);
          const mysql = connector.id === 'mysql';
          const sql = mysql
            ? 'SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c'
            : 'SELECT SLEEP(30) AS slept';
          const result = await settle(connector.executeSQL(sql, { readonly: true }));

          // MariaDB can also signal interruption by returning 1 from SLEEP.
          if (mysql || result.error) {
            expect(result.error?.errno).toBe(mysql ? 3024 : 1969);
          } else {
            expect(Number(result.value?.resultSets[0].rows[0].slept)).toBe(1);
          }
          expect(result.elapsedMs).toBeLessThan(CLIENT_QUERY_TIMEOUT_GRACE_MS);
          await checkLimit(connector);
        });
      }, 20_000);

      it('kills the statement and restores the limit when the session limit is cleared', async () => {
        const probe = 'dbhub_client_timeout_probe';
        const mysql = this.connector.id === 'mysql';
        // MySQL needs the discarded connection's slot for KILL QUERY.
        const pool = mysql ? { poolMaxConnections: 1 } : {};
        await this.withConnector({ queryTimeoutSeconds: 1, ...pool }, (connector) =>
          this.withConnector(undefined, async (observer) => {
            // The batch clears the session limit first, so only the client-side
            // fallback is left to bound the SELECT.
            const result = await settle(
              connector.executeSQL(
                `SET SESSION ${limitVariable(connector)} = 0; SELECT SLEEP(30), '${probe}'`,
                {}
              )
            );

            expect(result.error?.code).toBe(mysql ? 'PROTOCOL_SEQUENCE_TIMEOUT' : 'DBHUB_CLIENT_QUERY_TIMEOUT');
            expect(result.elapsedMs).toBeGreaterThanOrEqual(1000 + CLIENT_QUERY_TIMEOUT_GRACE_MS - 100);
            expect(result.elapsedMs).toBeLessThan(10_000);
            expect(await waitFor(async () => {
              const result = await observer.executeSQL(
                `SELECT COUNT(*) AS count FROM information_schema.processlist
                 WHERE info LIKE '%${probe}%' AND info NOT LIKE '%processlist%'`,
                {}
              );
              return Number(result.resultSets[0].rows[0].count) === 0;
            }, 2_000)).toBe(true);
            await checkLimit(connector);
          })
        );
      }, 30_000);
    });
  }
}
