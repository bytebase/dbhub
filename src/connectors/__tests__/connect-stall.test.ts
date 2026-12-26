import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connector, ConnectorType } from '../interface.js';
import { PostgresConnector } from '../postgres/index.js';
import { MySQLConnector } from '../mysql/index.js';
import { MariaDBConnector } from '../mariadb/index.js';
import { SQLServerConnector } from '../sqlserver/index.js';
import { OracleConnector } from '../oracle/index.js';
import { ClickHouseConnector } from '../clickhouse/index.js';
import { MongoDBConnector } from '../mongodb/index.js';
import { RedisConnector } from '../redis/index.js';
import { classifyConnectionError } from '../../utils/error-classifier.js';
import { CONNECT_DEADLINE_GRACE_MS, connectWithinLimit } from '../../utils/connect-timeout.js';
import { settleWatchingRejections } from './shared/connect-stall.js';

/**
 * Every network driver against a server that accepts the connection and never
 * speaks, which needs no database. The integration suites run the same
 * contract against a real server that goes quiet partway (see
 * shared/connect-stall.ts).
 *
 * A new network connector gets a row here: ENGINES is keyed by every type
 * that is not embedded, so a missing one fails the typecheck.
 */
type NetworkConnectorType = Exclude<ConnectorType, 'sqlite' | 'duckdb'>;

const ENGINES: Record<NetworkConnectorType, { create: () => Connector; dsn: (port: number) => string }> = {
  postgres: { create: () => new PostgresConnector(), dsn: (port) => `postgres://u:p@127.0.0.1:${port}/db?sslmode=disable` },
  mysql: { create: () => new MySQLConnector(), dsn: (port) => `mysql://u:p@127.0.0.1:${port}/db` },
  mariadb: { create: () => new MariaDBConnector(), dsn: (port) => `mariadb://u:p@127.0.0.1:${port}/db` },
  sqlserver: { create: () => new SQLServerConnector(), dsn: (port) => `sqlserver://u:p@127.0.0.1:${port}/db?sslmode=disable` },
  oracle: { create: () => new OracleConnector(), dsn: (port) => `oracle://u:p@127.0.0.1:${port}/FREEPDB1` },
  clickhouse: { create: () => new ClickHouseConnector(), dsn: (port) => `clickhouse://u:p@127.0.0.1:${port}/db` },
  mongodb: { create: () => new MongoDBConnector(), dsn: (port) => `mongodb://127.0.0.1:${port}/db` },
  redis: { create: () => new RedisConnector(), dsn: (port) => `redis://127.0.0.1:${port}/0` },
};

const CONNECTION_TIMEOUT_SECONDS = 1;

describe('a server that accepts the connection and never speaks', () => {
  let server: net.Server;
  const sockets = new Set<net.Socket>();
  const outcomes = new Map<string, Awaited<ReturnType<typeof settleWatchingRejections<void>>>>();
  const connectors: Connector[] = [];

  beforeAll(async () => {
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      // Read and discard, so the client's writes go through.
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    // All at once: each takes connection_timeout to fail.
    await Promise.all(
      Object.entries(ENGINES).map(async ([type, engine]) => {
        const connector = engine.create();
        connectors.push(connector);
        outcomes.set(
          type,
          await settleWatchingRejections(() =>
            connectWithinLimit(connector, engine.dsn(port), undefined, {
              connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS,
            })
          )
        );
      })
    );
  }, 30_000);

  afterAll(async () => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
    await Promise.all(connectors.map((connector) => connector.disconnect().catch(() => {})));
  });

  it.each(Object.keys(ENGINES) as NetworkConnectorType[])('%s fails the connect at connection_timeout', (type) => {
    const { result, unhandled } = outcomes.get(type)!;

    expect(result.error, 'the connect must fail').toBeDefined();
    // connection_timeout, the grace after it, and room for a loaded machine.
    expect(result.elapsedMs).toBeLessThan(CONNECTION_TIMEOUT_SECONDS * 1000 + CONNECT_DEADLINE_GRACE_MS + 1500);
    // What a tool call on the source answers.
    expect(classifyConnectionError(result.error, type, 'stall')?.code).toBe('SOURCE_UNREACHABLE');
    expect(unhandled).toEqual([]);
  });
});
