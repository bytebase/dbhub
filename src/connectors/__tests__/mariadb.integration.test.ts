import net from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import { MariaDbContainer, type StartedMariaDbContainer } from '@testcontainers/mariadb';
import { MariaDBConnector } from '../mariadb/index.js';
import { MySQLFamilyIntegrationTest, expectProgramNameAttribute } from './shared/mysql-family-suite.js';
import { settle } from './shared/query-timeout-helpers.js';
import { classifyConnectionError } from '../../utils/error-classifier.js';
import { CLIENT_QUERY_TIMEOUT_GRACE_MS } from '../../utils/query-timeout.js';
import type { Connector } from '../interface.js';

class MariaDBIntegrationTest extends MySQLFamilyIntegrationTest<StartedMariaDbContainer> {
  constructor(private readonly serverOptions: string[] = []) {
    super();
  }

  createContainer(): Promise<StartedMariaDbContainer> {
    return new MariaDbContainer('mariadb:10.11')
      .withDatabase('testdb')
      .withRootPassword('rootpass')
      .withCommand(this.serverOptions)
      .start();
  }

  createConnector(): Connector {
    return new MariaDBConnector();
  }
}

const mariadbTest = new MariaDBIntegrationTest();

describe('MariaDB Connector Integration Tests', () => {
  mariadbTest.registerLifecycle();

  // Everything shared with MySQL, including the common connector tests.
  mariadbTest.createFamilyTests({
    // The driver's own words for a server without TLS.
    ssl: { requireFailure: /ssl not enabled in the server/ },
    // Neither the server default (utf8mb4_unicode_ci) nor the default of the
    // utf8mb4 charset (utf8mb4_general_ci), so it shows the option took effect
    collation: 'utf8mb4_bin',
    queryTimeout: {
      sessionVariable: 'max_statement_time',
      oneSecond: 1,
      clientTimeoutCode: 'DBHUB_CLIENT_QUERY_TIMEOUT',
    },
  });

  describe('system-versioned tables', () => {
    it('lists a table created WITH SYSTEM VERSIONING', async () => {
      // INFORMATION_SCHEMA.TABLES reports its TABLE_TYPE as 'SYSTEM VERSIONED'.
      const table = 'dbhub_versioned_probe';
      try {
        await mariadbTest.connector.executeSQL(
          `CREATE TABLE ${table} (id INT PRIMARY KEY, price DECIMAL(10, 2)) WITH SYSTEM VERSIONING`,
          {}
        );

        expect(await mariadbTest.connector.getTables()).toContain(table);
      } finally {
        await mariadbTest.connector.executeSQL(`DROP TABLE IF EXISTS ${table}`, {});
      }
    });
  });

  describe('query_timeout: server-side limit', () => {
    it('should let the server stop a statement and keep the connection usable', async () => {
      await mariadbTest.withConnector({ queryTimeoutSeconds: 1 }, async (connector) => {
        const result = await settle(
          connector.executeSQL('SELECT SLEEP(30) AS slept', { readonly: true })
        );

        // The server ends the statement at max_statement_time (ER_STATEMENT_TIMEOUT,
        // or SLEEP() returning early), well before the client-side fallback.
        if (result.error) {
          expect(result.error.errno).toBe(1969);
        }
        expect(result.elapsedMs).toBeLessThan(CLIENT_QUERY_TIMEOUT_GRACE_MS);

        const after = await connector.executeSQL('SELECT 1 AS ok', { readonly: true });
        expect(Number(after.resultSets[0].rows[0].ok)).toBe(1);
      });
    }, 20_000);
  });

  // The driver's pool, left to connect on its own, keeps trying for 10 s and
  // then reports a "pool timeout" that hides why. connect() opens one
  // connection first, so a source that cannot connect says so at once.
  describe('a connect that cannot succeed', () => {
    const dsnWith = (change: (url: URL) => void): string => {
      const url = new URL(mariadbTest.connectionString);
      change(url);
      return url.toString();
    };
    const failedLogins = async (): Promise<number> => {
      const status = await mariadbTest.connector.executeSQL("SHOW GLOBAL STATUS LIKE 'Aborted_connects'", {});
      return Number(status.resultSets[0].rows[0].Value);
    };

    it('makes one login attempt with a wrong password, and reports what the server said', async () => {
      const before = await failedLogins();

      const result = await settle(
        new MariaDBConnector().connect(dsnWith((url) => (url.password = 'not-the-password')))
      );

      expect(result.error).toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 });
      expect(result.elapsedMs).toBeLessThan(3000);
      // Ten of these in a row is what locks an account.
      expect((await failedLogins()) - before).toBe(1);
    }, 20_000);

    it('reports a refused port without waiting for the pool to give up', async () => {
      const result = await settle(new MariaDBConnector().connect(dsnWith((url) => (url.port = '1'))));

      expect(result.error).toMatchObject({ code: 'ECONNREFUSED' });
      expect(result.elapsedMs).toBeLessThan(3000);
    }, 20_000);
  });

  // A server that takes the login and then goes quiet, or goes away. Each
  // case must end in a failed connect and nothing else: the driver has
  // rejected promises nothing held in these spots, and Node ends the process
  // on an unhandled rejection, which took every other source down with it.
  describe('a server that stops answering after the login', () => {
    /**
     * A proxy to the test server that forwards everything until the client
     * sends a packet containing `from`. From then on it forwards nothing to
     * the server. `closeAfterMs` then closes the connection, and `reset`
     * resets it at once (a TCP RST, where closing sends a FIN). The first
     * `spare` connections are left alone.
     */
    const stallingProxy = async (
      from: string,
      { closeAfterMs, reset = false, spare = 0 }: { closeAfterMs?: number; reset?: boolean; spare?: number } = {}
    ) => {
      const target = new URL(mariadbTest.connectionString);
      const sockets = new Set<net.Socket>();
      let accepted = 0;
      const server = net.createServer((client) => {
        const spared = ++accepted <= spare;
        const upstream = net.connect(Number(target.port), target.hostname);
        let holding = false;
        for (const socket of [client, upstream]) {
          sockets.add(socket);
          socket.on('error', () => {});
        }
        client.on('data', (chunk) => {
          if (!spared && !holding && chunk.includes(from)) {
            holding = true;
            if (reset) {
              client.resetAndDestroy();
              upstream.destroy();
            } else if (closeAfterMs !== undefined) {
              setTimeout(() => {
                client.destroy();
                upstream.destroy();
              }, closeAfterMs);
            }
          }
          if (!holding) {
            upstream.write(chunk);
          }
        });
        upstream.on('data', (chunk) => client.write(chunk));
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = new URL(mariadbTest.connectionString);
      url.hostname = '127.0.0.1';
      url.port = String((server.address() as net.AddressInfo).port);
      return {
        dsn: url.toString(),
        close: () => {
          sockets.forEach((socket) => socket.destroy());
          server.close();
        },
      };
    };

    /** Connect through `proxy`, and collect what was rejected with nothing holding it. */
    const connectThrough = async (
      proxy: Awaited<ReturnType<typeof stallingProxy>>,
      config: { connectionTimeoutSeconds: number; queryTimeoutSeconds: number }
    ) => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const result = await settle(new MariaDBConnector().connect(proxy.dsn, undefined, config));
        // Long enough for a rejection the driver left behind to be reported.
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { result, unhandled };
      } finally {
        process.off('unhandledRejection', unhandled);
        proxy.close();
      }
    };

    // The driver reports each of the next three as a failed session setup
    // statement and quotes what went wrong in the message, so a tool call
    // answered EXECUTION_ERROR, as if the server had refused the statement.
    const expectUnreachable = (error: unknown) => {
      expect(classifyConnectionError(error, 'mariadb', 'test')?.code).toBe('SOURCE_UNREACHABLE');
    };

    it('fails the connect when the connection closes before the session limit is set', async () => {
      const proxy = await stallingProxy('max_statement_time', { closeAfterMs: 200 });

      const { result, unhandled } = await connectThrough(proxy, {
        connectionTimeoutSeconds: 5,
        queryTimeoutSeconds: 30,
      });

      expect(result.error).toMatchObject({ code: 'ER_INITIAL_SQL_ERROR' });
      expectUnreachable(result.error);
      expect(unhandled).not.toHaveBeenCalled();
    }, 20_000);

    it('fails the connect when the connection is reset before the session limit is set', async () => {
      const proxy = await stallingProxy('max_statement_time', { reset: true });

      const { result, unhandled } = await connectThrough(proxy, {
        connectionTimeoutSeconds: 5,
        queryTimeoutSeconds: 30,
      });

      expect(result.error).toMatchObject({ code: 'ER_INITIAL_SQL_ERROR' });
      expect(result.error.message).toContain('ECONNRESET');
      expectUnreachable(result.error);
      expect(unhandled).not.toHaveBeenCalled();
    }, 20_000);

    // The first connection, the one opened and closed before the pool, gets
    // through: the server went away right after it. The pool then tries for
    // its 10 s `acquireTimeout` and reports its own timeout, with the failed
    // setup as the cause.
    it('fails the connect when only the pool\'s connections are closed before the session limit is set', async () => {
      const proxy = await stallingProxy('max_statement_time', { closeAfterMs: 100, spare: 1 });

      const { result, unhandled } = await connectThrough(proxy, {
        connectionTimeoutSeconds: 5,
        queryTimeoutSeconds: 30,
      });

      expect(result.error).toMatchObject({
        code: 'ER_GET_CONNECTION_TIMEOUT',
        cause: { code: 'ER_INITIAL_SQL_ERROR' },
      });
      expectUnreachable(result.error);
      expect(unhandled).not.toHaveBeenCalled();
    }, 30_000);

    it('fails the connect at connection_timeout when the session limit is never answered', async () => {
      const proxy = await stallingProxy('max_statement_time');

      const { result, unhandled } = await connectThrough(proxy, {
        connectionTimeoutSeconds: 1,
        queryTimeoutSeconds: 30,
      });

      expect(result.error).toMatchObject({ code: 'ER_CONNECTION_TIMEOUT' });
      expect(result.elapsedMs).toBeLessThan(3000);
      expect(unhandled).not.toHaveBeenCalled();
    }, 20_000);

    it('fails the connect at connection_timeout when the first query is never answered', async () => {
      const proxy = await stallingProxy('SELECT 1');

      const { result, unhandled } = await connectThrough(proxy, {
        connectionTimeoutSeconds: 1,
        queryTimeoutSeconds: 30,
      });

      expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
      expect(result.error.message).toContain('did not answer the first query within 1000ms');
      expect(result.elapsedMs).toBeLessThan(3000);
      expect(unhandled).not.toHaveBeenCalled();
    }, 20_000);
  });
});

describe('MariaDB connection identity', () => {
  // Connect attributes are kept in performance_schema, which MariaDB leaves
  // off by default (the shared container above included).
  const instrumentedTest = new MariaDBIntegrationTest(['--performance-schema=ON']);
  instrumentedTest.registerLifecycle();

  it('identifies the connection as dbhub with its version', async () => {
    await expectProgramNameAttribute(instrumentedTest);
  });
});
