import { describe, it, expect } from 'vitest';
import { MariaDbContainer, type StartedMariaDbContainer } from '@testcontainers/mariadb';
import { MariaDBConnector } from '../mariadb/index.js';
import { MySQLFamilyIntegrationTest, expectProgramNameAttribute } from './shared/mysql-family-suite.js';
import { settle } from './shared/query-timeout-helpers.js';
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
