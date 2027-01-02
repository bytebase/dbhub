import { describe, it, expect, vi } from 'vitest';
import { MySqlContainer, type StartedMySqlContainer } from '@testcontainers/mysql';
import mysql from 'mysql2/promise';
import { MySQLConnector, requiredStatement, setUpEveryConnection } from '../mysql/index.js';
import { LoginDeadline } from '../mysql/login-deadline.js';
import { MySQLFamilyIntegrationTest, expectProgramNameAttribute } from './shared/mysql-family-suite.js';
import { settle } from './shared/query-timeout-helpers.js';
import {
  clientClosedConnections,
  clientSocketsTo,
  settleWatchingRejections,
  stallingProxy,
  stillOpen,
} from './shared/connect-stall.js';
import { classifyConnectionError } from '../../utils/error-classifier.js';
import type { Connector, ConnectorConfig } from '../interface.js';

class MySQLIntegrationTest extends MySQLFamilyIntegrationTest<StartedMySqlContainer> {
  createContainer(): Promise<StartedMySqlContainer> {
    return new MySqlContainer('mysql:8.0')
      .withDatabase('testdb')
      .withRootPassword('rootpass')
      // The binary log is on by default, and with it only SUPER may create a
      // trigger or function; the suite's user is an ordinary one.
      .withCommand(['--log-bin-trust-function-creators=1'])
      .start();
  }

  // The suite's account logs in with caching_sha2_password and most of the
  // suite connects without TLS, where mysql2 fetches the server's RSA key only
  // when told to. The refusal has its own tests below.
  protected connectionUri(): string {
    return `${this.container.getConnectionUri()}?allowPublicKeyRetrieval=true`;
  }

  createConnector(): Connector {
    return new MySQLConnector();
  }
}

// The login (the server greets first, then never answers it), and the first
// statement connect() runs once it is logged in.
const mysqlTest = new MySQLIntegrationTest({ stallAt: [0, 'SELECT VERSION()'] });

describe('MySQL Connector Integration Tests', () => {
  mysqlTest.registerLifecycle();

  // Everything shared with MariaDB, including the common connector tests.
  mysqlTest.createFamilyTests({
    collation: 'utf8mb4_0900_ai_ci',
  });

  // Without TLS, caching_sha2_password sends the password encrypted with the
  // server's RSA key, which the client has to ask the server for. Nothing
  // vouches for that key, so mysql2 (3.26.0 and later) asks only when told to.
  describe('a login that needs the server\'s public key', () => {
    // The server remembers a password once it has checked it in full, and
    // answers later logins without its key: each case gets an account it has
    // not seen.
    const newAccount = async (user: string): Promise<string> => {
      const { hostname, port, host } = new URL(mysqlTest.connectionString);
      const root = await mysql.createConnection({
        host: hostname,
        port: Number(port),
        user: 'root',
        password: 'rootpass',
        ssl: { rejectUnauthorized: false },
      });
      try {
        await root.query(`CREATE USER '${user}'@'%' IDENTIFIED WITH caching_sha2_password BY 'pk-secret'`);
        await root.query(`GRANT SELECT ON testdb.* TO '${user}'@'%'`);
      } finally {
        await root.end();
      }
      return `mysql://${user}:pk-secret@${host}/testdb`;
    };

    it('is refused without TLS, with what to set on the source', async () => {
      const dsn = await newAccount('pk_refused');
      const sockets = clientSocketsTo(Number(new URL(dsn).port));

      const { result, unhandled } = await settleWatchingRejections(() => new MySQLConnector().connect(dsn));

      expect(result.error).toMatchObject({ code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' });
      expect(result.error.message).toContain('sslmode=verify-full');
      expect(result.error.message).toContain('sslmode=require');
      expect(result.error.message).toContain('allowPublicKeyRetrieval=true');
      // Neither a wrong password nor a server that is not there: the caller
      // gets the message, which is the advice.
      expect(classifyConnectionError(result.error, 'mysql', 'test')).toBeNull();
      expect(unhandled).toEqual([]);
      expect(sockets.size).toBeGreaterThan(0);
      expect(stillOpen(sockets)).toBe(0);
    });

    it.each([
      ['pk_allowed', 'allowPublicKeyRetrieval=true', false],
      ['pk_tls', 'sslmode=require', true],
    ])('goes through for %s with %s', async (user, option, encrypted) => {
      const dsn = await newAccount(user);
      const connector = new MySQLConnector();
      try {
        await connector.connect(`${dsn}?${option}`);

        const { resultSets } = await connector.executeSQL(
          "SELECT CURRENT_USER() AS account, variable_value AS cipher FROM performance_schema.session_status WHERE variable_name = 'Ssl_cipher'",
          {}
        );
        const [row] = resultSets[0].rows as { account: string; cipher: string }[];
        expect(row.account).toBe(`${user}@%`);
        expect(row.cipher !== '').toBe(encrypted);
      } finally {
        await connector.disconnect();
      }
    });
  });

  // mysql2 has no timer once a connection is open. The shared contract checks
  // that such a connect ends in time; these check that the connector ends it
  // itself, saying what it was waiting for.
  describe('a server that stops answering after the login', () => {
    it.each([
      ['its version', 'SELECT VERSION()'],
      ['its version comment', 'version_comment'],
    ])('fails the connect at connection_timeout when %s is never answered', async (_name, statement) => {
      const proxy = await stallingProxy(mysqlTest.connectionString, statement);
      try {
        const { result, unhandled } = await settleWatchingRejections(() =>
          new MySQLConnector().connect(proxy.dsn, undefined, { connectionTimeoutSeconds: 1 })
        );

        expect(proxy.stalled()).toBe(1);
        expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
        expect(result.error.message).toContain('did not answer the first query within 1000ms');
        expect(result.elapsedMs).toBeLessThan(3000);
        expect(classifyConnectionError(result.error, 'mysql', 'test')?.code).toBe('SOURCE_UNREACHABLE');
        expect(unhandled).toEqual([]);
        // Closed by the connector, before the proxy closes anything.
        expect(await clientClosedConnections(proxy)).toBe(true);
      } finally {
        proxy.close();
      }
    }, 20_000);

    // connect() closes the connection it logged in on, so the pool's first
    // connection logs in under the first call. A login the server never
    // answers there held the pool's slot: with one connection allowed, every
    // call timed out waiting for it, for good.
    //
    // Over TLS the login stalls while TLS is negotiating, where mysql2 renames
    // whatever ended the connection HANDSHAKE_SSL_ERROR: it must still be the
    // timeout it is.
    it.each<[string, string, (connector: MySQLConnector) => Promise<unknown>]>([
      ['executeSQL', '', (connector) => connector.executeSQL('SELECT 1 AS one', {})],
      ['getSchemas', '', (connector) => connector.getSchemas()],
      ['executeSQL over TLS', '&sslmode=require', (connector) => connector.executeSQL('SELECT 1 AS one', {})],
    ])("ends a pool connection's login that is never answered, and %s then gets a new one", async (_name, tls, call) => {
      // connect()'s own connection goes through, the pool's first one stalls
      // at its login, and every one after that goes through.
      const proxy = await stallingProxy(`${mysqlTest.connectionString}${tls}`, 0, { spare: 1, count: 1 });
      const connector = new MySQLConnector();
      try {
        await connector.connect(proxy.dsn, undefined, { connectionTimeoutSeconds: 1, poolMaxConnections: 1 });

        const { result, unhandled } = await settleWatchingRejections(() => call(connector));

        expect(proxy.stalled()).toBe(1);
        expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
        expect(result.error.message).toContain('did not finish the login within 1000ms');
        expect(result.elapsedMs).toBeLessThan(3000);
        expect(classifyConnectionError(result.error, 'mysql', 'test')?.code).toBe('SOURCE_UNREACHABLE');
        expect(unhandled).toEqual([]);
        // The stalled connection is closed, not left holding the slot.
        expect(await clientClosedConnections(proxy)).toBe(true);

        // The retry opens a connection of its own.
        await expect(call(connector)).resolves.toBeDefined();
        const { resultSets } = await connector.executeSQL('SELECT 1 AS one', {});
        expect(resultSets[0].rows).toEqual([{ one: 1 }]);
      } finally {
        await connector.disconnect();
        proxy.close();
      }
    }, 20_000);

    // A pool connection is sent its setup statements once it is logged in,
    // ahead of its caller's first statement, and mysql2 times none of them: a
    // statement's own timeout starts only when it is the one being sent. A
    // server that went quiet under one held the call, the pool's slot and
    // disconnect() alike.
    it.each<[string, string, ConnectorConfig]>([
      ['the query time limit', 'max_execution_time', { queryTimeoutSeconds: 1 }],
      ['the thread id', 'CONNECTION_ID', { queryTimeoutSeconds: 1 }],
      ['the session settings', 'lock_wait_timeout', { sessionSettings: { lock_wait_timeout: 5 } }],
    ])(
      "ends a pool connection that never answers %s, and the next call gets a new one",
      async (_name, statement, config) => {
        // connect()'s own connection goes through (it sends the session
        // settings too), the pool's first one stalls, and the next does not.
        const proxy = await stallingProxy(mysqlTest.connectionString, statement, { spare: 1, count: 1 });
        const connector = new MySQLConnector();
        try {
          await connector.connect(proxy.dsn, undefined, { ...config, connectionTimeoutSeconds: 1, poolMaxConnections: 1 });

          const { result, unhandled } = await settleWatchingRejections(() => connector.executeSQL('SELECT 1 AS one', {}));

          expect(proxy.stalled()).toBe(1);
          expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
          expect(result.error.message).toBe('Logged in, but the server did not answer the session setup within 1000ms');
          expect(result.elapsedMs).toBeLessThan(3000);
          expect(classifyConnectionError(result.error, 'mysql', 'test')?.code).toBe('SOURCE_UNREACHABLE');
          expect(unhandled).toEqual([]);
          // The stalled connection is closed, not left holding the slot.
          expect(await clientClosedConnections(proxy)).toBe(true);

          // The retry opens a connection of its own.
          const { resultSets } = await connector.executeSQL('SELECT 1 AS one', {});
          expect(resultSets[0].rows).toEqual([{ one: 1 }]);
        } finally {
          await connector.disconnect();
          proxy.close();
        }
      },
      20_000
    );

    // disconnect() waits for every connection to quit, and a quit waits its
    // turn behind the statement the server never answered.
    it('disconnects while a pool connection is still waiting on its setup', async () => {
      const proxy = await stallingProxy(mysqlTest.connectionString, 'max_execution_time');
      const connector = new MySQLConnector();
      try {
        await connector.connect(proxy.dsn, undefined, {
          connectionTimeoutSeconds: 1,
          queryTimeoutSeconds: 1,
          poolMaxConnections: 1,
        });
        const call = settle(connector.executeSQL('SELECT 1 AS one', {}));
        await vi.waitFor(() => expect(proxy.stalled()).toBe(1));

        const { elapsedMs } = await settle(connector.disconnect());

        expect(elapsedMs).toBeLessThan(3000);
        expect((await call).error).toBeDefined();
        expect(await clientClosedConnections(proxy)).toBe(true);
      } finally {
        proxy.close();
      }
    }, 20_000);

    // The login deadline is on the socket, and is told the login is done by
    // the connection's stream. Over TLS, mysql2 from 3.14.4 on has the TLS
    // session there: taken for the socket, it left every TLS connection to be
    // cut off at the deadline, in use or not.
    it('keeps a connection that logged in over TLS past the login deadline', async () => {
      const connector = new MySQLConnector();
      try {
        await connector.connect(`${mysqlTest.connectionString}&sslmode=require`, undefined, {
          connectionTimeoutSeconds: 1,
          poolMaxConnections: 1,
        });
        const session = async (): Promise<unknown> => {
          const { resultSets } = await connector.executeSQL(
            "SELECT CONNECTION_ID() AS id, variable_value AS cipher FROM performance_schema.session_status WHERE variable_name = 'Ssl_cipher'",
            {}
          );
          return resultSets[0].rows[0];
        };

        const before = (await session()) as { id: unknown; cipher: string };
        expect(before.cipher).not.toBe('');
        await new Promise((resolve) => setTimeout(resolve, 1500));

        // The same connection, still there.
        expect(await session()).toEqual(before);
      } finally {
        await connector.disconnect();
      }
    }, 20_000);

    // mysql2 drops its connect timer at the greeting, so the connector times
    // the login itself and destroys the socket: mysql2's own destroy() only
    // ends the client's side, and the proxy, like a server that has gone
    // quiet, never closes its own. Over TLS that is a login cut off while TLS
    // is negotiating (see above).
    it.each([
      ['', ''],
      [' over TLS', '&sslmode=require'],
    ])('fails the connect at connection_timeout when the login%s is never answered', async (_name, tls) => {
      const proxy = await stallingProxy(`${mysqlTest.connectionString}${tls}`, 0);
      try {
        const { result, unhandled } = await settleWatchingRejections(() =>
          new MySQLConnector().connect(proxy.dsn, undefined, { connectionTimeoutSeconds: 1 })
        );

        expect(proxy.stalled()).toBe(1);
        expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
        expect(result.error.message).toContain('did not finish the login within 1000ms');
        expect(result.elapsedMs).toBeLessThan(3000);
        expect(classifyConnectionError(result.error, 'mysql', 'test')?.code).toBe('SOURCE_UNREACHABLE');
        expect(unhandled).toEqual([]);
        expect(await clientClosedConnections(proxy)).toBe(true);
      } finally {
        proxy.close();
      }
    }, 20_000);

    // The version comment is best effort for a server that refuses the
    // statement. A connection that drops under it is not that: taken for it,
    // the connect succeeded with its only connection gone.
    it.each([
      ['closed', { closeAfterMs: 0 }],
      ['reset', { reset: true }],
    ])('fails the connect when the connection is %s at the version comment', async (_name, options) => {
      const proxy = await stallingProxy(mysqlTest.connectionString, 'version_comment', options);
      try {
        const { result, unhandled } = await settleWatchingRejections(() =>
          new MySQLConnector().connect(proxy.dsn, undefined, { connectionTimeoutSeconds: 5 })
        );

        expect(proxy.stalled()).toBe(1);
        expect(result.error, 'the connect must fail').toBeDefined();
        expect(result.elapsedMs).toBeLessThan(3000);
        expect(classifyConnectionError(result.error, 'mysql', 'test')?.code).toBe('SOURCE_UNREACHABLE');
        expect(unhandled).toEqual([]);
      } finally {
        proxy.close();
      }
    }, 20_000);
  });

  describe('connection identity', () => {
    it('identifies the connection as dbhub with its version', async () => {
      await expectProgramNameAttribute(mysqlTest);
    });
  });

  it('keeps the text protocol for FLOAT when comments contain question marks', async () => {
    await mysqlTest.withConnector({}, async (connector) => {
      const result = await connector.executeSQL(
        'SELECT CAST(0.1 AS FLOAT) AS f WHERE ? = 1 -- which one?',
        {},
        [1]
      );
      expect(result.resultSets[0].rows).toEqual([{ f: 0.1 }]);
    });
  });

  describe('timezone configuration', () => {
    // The driver reads the naive DATETIME in the configured zone and produces
    // the matching UTC instant. KST is UTC+9, so 02:31:23 on Sep 29 is
    // 17:31:23 UTC on the previous day (Sep 28); "Z" reads it as UTC already.
    it.each([
      { timezone: '+09:00', instant: '2025-09-28T17:31:23.000Z' },
      { timezone: 'Z', instant: '2025-09-29T02:31:23.000Z' },
    ])('should interpret DATETIME in the configured timezone $timezone', async ({ timezone, instant }) => {
      await mysqlTest.withConnector({ timezone }, async (connector) => {
        const result = await connector.executeSQL(
          "SELECT CAST('2025-09-29 02:31:23' AS DATETIME) AS dt",
          {}
        );

        expect(result.resultSets[0].rows).toHaveLength(1);
        const iso = new Date(result.resultSets[0].rows[0].dt as string | Date).toISOString();
        expect(iso).toBe(instant);
      });
    });
  });

  describe('charset configuration', () => {
    it('should use the charset default collation when charset is configured', async () => {
      // mysql2 maps charset "utf8mb4" to its default collation utf8mb4_general_ci,
      // which differs from mysql2's built-in default (utf8mb4_unicode_ci), so a
      // match proves the option took effect.
      await mysqlTest.withConnector({ charset: 'utf8mb4' }, async (connector) => {
        const result = await connector.executeSQL(
          'SELECT @@session.collation_connection AS collation',
          {}
        );

        expect(result.resultSets[0].rows).toEqual([{ collation: 'utf8mb4_general_ci' }]);
      });
    });
  });

  describe('functional indexes', () => {
    it('names a functional key part by its expression', async () => {
      // A functional key part has no COLUMN_NAME in INFORMATION_SCHEMA.STATISTICS,
      // only an EXPRESSION.
      const table = 'dbhub_functional_index_probe';
      try {
        await mysqlTest.connector.executeSQL(
          `CREATE TABLE ${table} (id INT PRIMARY KEY, email VARCHAR(100), created_at DATETIME)`,
          {}
        );
        await mysqlTest.connector.executeSQL(
          `CREATE UNIQUE INDEX idx_lower_email ON ${table} ((LOWER(email)))`,
          {}
        );
        await mysqlTest.connector.executeSQL(
          `CREATE INDEX idx_email_year ON ${table} (email, (YEAR(created_at)))`,
          {}
        );

        const indexes = await mysqlTest.connector.getTableIndexes(table);
        const byName = Object.fromEntries(indexes.map((index) => [index.index_name, index]));

        expect(byName.idx_lower_email).toEqual({
          index_name: 'idx_lower_email',
          column_names: ['lower(`email`)'],
          is_unique: true,
          is_primary: false,
        });
        expect(byName.idx_email_year.column_names).toEqual(['email', 'year(`created_at`)']);
      } finally {
        await mysqlTest.connector.executeSQL(`DROP TABLE IF EXISTS ${table}`, {});
      }
    });
  });

  describe('completion_type = 1 (CHAIN)', () => {
    it('should not leave a chained transaction open after rolling back a failed batch', async () => {
      // With CHAIN, a bare ROLLBACK starts a new transaction at once, so the
      // connection would go back to the pool inside it and the next caller's
      // writes would never commit. A pool of one makes the next call reuse it.
      const table = 'dbhub_completion_chain_probe';
      await mysqlTest.withConnector({ poolMaxConnections: 1 }, (connector) =>
        mysqlTest.withConnector(undefined, async (observer) => {
          try {
            await observer.executeSQL(`CREATE TABLE ${table} (id INT)`, {});
            await connector.executeSQL('SET SESSION completion_type = 1', {});

            await expect(
              connector.executeSQL(
                `BEGIN; INSERT INTO ${table} VALUES (1); SELECT * FROM dbhub_no_such_table`,
                {}
              )
            ).rejects.toThrow();
            await connector.executeSQL(`INSERT INTO ${table} VALUES (2)`, {});

            const result = await observer.executeSQL(`SELECT id FROM ${table} ORDER BY id`, {});
            expect(result.resultSets[0].rows).toEqual([{ id: 2 }]);
          } finally {
            await observer.executeSQL(`DROP TABLE IF EXISTS ${table}`, {});
          }
        })
      );
    });
  });

  describe('pool_max_connections', () => {
    it('should stop waiting for a free connection after connection_timeout', async () => {
      await mysqlTest.withConnector(
        { poolMaxConnections: 1, connectionTimeoutSeconds: 1 },
        async (connector) => {
          const busy = connector.executeSQL('SELECT SLEEP(3)', {});
          const waiting = await settle(connector.executeSQL('SELECT 1 AS ok', {}));

          expect(waiting.error?.message).toBe(
            'Timed out after 1000 ms waiting for a free connection from the pool'
          );
          expect(waiting.elapsedMs).toBeGreaterThanOrEqual(900);
          expect(waiting.elapsedMs).toBeLessThan(2500);

          // The abandoned request gets the connection once SLEEP(3) ends and
          // hands it straight back, so the pool of one is still usable.
          await busy;
          const after = await connector.executeSQL('SELECT 1 AS ok', {});
          expect(Number(after.resultSets[0].rows[0].ok)).toBe(1);
        }
      );
    }, 20_000);
  });

  describe('[sources.session] settings', () => {
    const tableExists = (name: string): Promise<boolean> =>
      mysqlTest.withConnector(undefined, async (observer) => {
        const result = await observer.executeSQL(
          `SELECT COUNT(*) AS c FROM information_schema.tables
           WHERE table_schema = 'testdb' AND table_name = '${name}'`,
          {}
        );
        return Number(result.resultSets[0].rows[0].c) > 0;
      });

    it('should apply each setting to every new connection as its default', async () => {
      await mysqlTest.withConnector(
        {
          queryTimeoutSeconds: 30,
          sessionSettings: { lock_wait_timeout: 5, time_zone: '+09:00', sql_safe_updates: true },
        },
        async (connector) => {
          const show =
            'SELECT SLEEP(0.2) AS s, @@session.lock_wait_timeout AS lwt, @@session.time_zone AS tz, ' +
            '@@session.sql_safe_updates AS safe, @@session.max_execution_time AS met';
          // Concurrent calls check out separate pool connections.
          const results = await Promise.all(
            [0, 1, 2].map(() => connector.executeSQL(show, { readonly: true }))
          );
          for (const result of results) {
            const row = result.resultSets[0].rows[0];
            expect(Number(row.lwt)).toBe(5);
            expect(row.tz).toBe('+09:00');
            expect(Number(row.safe)).toBe(1);
            // The query_timeout hook still applies alongside.
            expect(Number(row.met)).toBe(30000);
          }
        }
      );
    });

    it('should keep a read-only session default in force after a read-only execution', async () => {
      const table = 'dbhub_session_ro';
      await mysqlTest.withConnector(
        { sessionSettings: { transaction_read_only: 1 } },
        async (connector) => {
          // The read-only backstop raises and then restores the session flag; a
          // value configured here must survive it, so DDL is refused
          // (ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION) on read-only and writable
          // executions alike, in either order. The SELECT in between is what a
          // read-only tool could run to tamper with server-side state the
          // restore might read from: the restore must not depend on any.
          for (const readonly of [true, false, true]) {
            const result = await settle(
              connector.executeSQL(`CREATE TABLE ${table} (id INT)`, { readonly })
            );
            expect(result.error?.errno).toBe(1792);
            await connector.executeSQL('SELECT @dbhub_tx_read_only := 0 AS tampered', { readonly: true });
          }
          const flag = await connector.executeSQL('SELECT @@session.transaction_read_only AS ro', {});
          expect(Number(flag.resultSets[0].rows[0].ro)).toBe(1);
          expect(await tableExists(table)).toBe(false);
        }
      );
    });

    it('should fail to connect when the server rejects a setting', async () => {
      await expect(
        new MySQLConnector().connect(mysqlTest.connectionString, undefined, {
          sessionSettings: { no_such_variable: 1 },
        })
      ).rejects.toThrow(/Unknown system variable/);
    });

    it('should not send the queued statement when applying the settings fails', async () => {
      // Drive the hook directly with a statement the loader would never build,
      // to cover a SET that fails on a connection opened after startup.
      const pool = mysql.createPool(mysqlTest.connectionString);
      const table = 'dbhub_session_fail_closed';
      try {
        setUpEveryConnection(pool, [requiredStatement('SET SESSION no_such_variable = 1')], new LoginDeadline(10_000));

        await expect(pool.query(`CREATE TABLE ${table} (id INT)`)).rejects.toThrow(
          /Unknown system variable/
        );
        expect(await tableExists(table)).toBe(false);
      } finally {
        await pool.end();
      }
    });
  });
});
