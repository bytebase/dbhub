import net from 'node:net';
import { BSON } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
import {
  clientClosedConnections,
  clientSocketsTo,
  settleWatchingRejections,
  stillOpen,
} from './shared/connect-stall.js';
import { settle, waitFor } from './shared/query-timeout-helpers.js';

// The time a source without a connection_timeout gets, which is 30 s: too long
// to wait out here. Only a connector reads this export; connectWithinLimit
// keeps the real one, and every other test here sets a connection_timeout.
const DEFAULT_SECONDS_HERE = vi.hoisted(() => 1);
vi.mock('../../utils/connect-timeout.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/connect-timeout.js')>()),
  DEFAULT_CONNECTION_TIMEOUT_SECONDS: DEFAULT_SECONDS_HERE,
}));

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

/** A server that closes no connection itself, and counts the sockets its clients still have open. */
async function listen(onConnection: (socket: net.Socket) => void) {
  const sockets = new Set<net.Socket>();
  // Half open: like a server that has gone quiet, it does not answer a
  // client's FIN with its own. A client that only ended its side of a
  // connection keeps the socket, and that is counted too.
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const clients = clientSocketsTo(port);
  return {
    port,
    opened: () => clients.size,
    open: () => stillOpen(clients),
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    },
  };
}

describe('a server that accepts the connection and never speaks', () => {
  type Outcome = Awaited<ReturnType<typeof settleWatchingRejections<void>>> & { opened: number; leftOpen: number };
  const outcomes = new Map<string, Outcome>();
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    // All at once: each takes connection_timeout to fail. One server each, so
    // a connection left open is the engine's own.
    await Promise.all(
      Object.entries(ENGINES).map(async ([type, engine]) => {
        // Read and discard, so the client's writes go through.
        const server = await listen((socket) => socket.resume());
        const connector = engine.create();
        // The server is closed only after the check that the client closed
        // its connections: closing it first would hide one left behind.
        cleanups.push(() => server.close(), () => connector.disconnect().catch(() => {}));
        const outcome = await settleWatchingRejections(() =>
          connectWithinLimit(connector, engine.dsn(server.port), undefined, {
            connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS,
          })
        );
        await clientClosedConnections(server);
        outcomes.set(type, { ...outcome, opened: server.opened(), leftOpen: server.open() });
      })
    );
  }, 30_000);

  afterAll(async () => {
    for (const cleanup of cleanups) {
      await cleanup();
    }
  });

  it.each(Object.keys(ENGINES) as NetworkConnectorType[])('%s fails the connect at connection_timeout', (type) => {
    const { result, unhandled, opened, leftOpen } = outcomes.get(type)!;

    expect(result.error, 'the connect must fail').toBeDefined();
    // connection_timeout, the grace after it, and room for a loaded machine.
    expect(result.elapsedMs).toBeLessThan(CONNECTION_TIMEOUT_SECONDS * 1000 + CONNECT_DEADLINE_GRACE_MS + 1500);
    // What a tool call on the source answers.
    expect(classifyConnectionError(result.error, type, 'stall')?.code).toBe('SOURCE_UNREACHABLE');
    expect(unhandled).toEqual([]);
    // Zero means the driver's sockets were not seen, and the next check checked nothing.
    expect(opened, "the driver's sockets to the server").toBeGreaterThan(0);
    expect(leftOpen, 'connections the failed connect left open').toBe(0);
  });
});

// MongoDB's connect() ends with a ping, the one command that proves the
// deployment answers, and the driver puts no timer on a command. The
// integration suite runs this against a real server; this one needs none.
describe('a MongoDB server that answers the handshake and never the ping', () => {
  const OP_REPLY = 1;
  const OP_QUERY = 2004;
  const OP_MSG = 2013;
  const HELLO = {
    ok: 1,
    helloOk: true,
    ismaster: true,
    isWritablePrimary: true,
    minWireVersion: 0,
    maxWireVersion: 21,
    maxBsonObjectSize: 16 * 1024 * 1024,
    maxMessageSizeBytes: 48_000_000,
    maxWriteBatchSize: 100_000,
  };

  const header = (length: number, responseTo: number, opCode: number): Buffer => {
    const buffer = Buffer.alloc(16);
    buffer.writeInt32LE(length, 0);
    buffer.writeInt32LE(0, 4);
    buffer.writeInt32LE(responseTo, 8);
    buffer.writeInt32LE(opCode, 12);
    return buffer;
  };
  /** A reply in the format the request came in: the driver's first hello is a legacy OP_QUERY. */
  const reply = (requestId: number, opCode: number, document: Record<string, unknown>): Buffer => {
    const body = Buffer.from(BSON.serialize(document));
    if (opCode === OP_QUERY) {
      const fields = Buffer.alloc(20);
      fields.writeInt32LE(1, 16); // numberReturned
      return Buffer.concat([header(36 + body.length, requestId, OP_REPLY), fields, body]);
    }
    return Buffer.concat([header(21 + body.length, requestId, OP_MSG), Buffer.alloc(5), body]);
  };

  /** Answers every command but `ping`, which it reads and never answers. */
  const fakeMongoDB = async () => {
    let pings = 0;
    const server = await listen((socket) => {
      let pending = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 16 && pending.length >= pending.readInt32LE(0)) {
          const message = pending.subarray(0, pending.readInt32LE(0));
          pending = pending.subarray(message.length);
          const requestId = message.readInt32LE(4);
          const opCode = message.readInt32LE(12);
          if (opCode === OP_MSG) {
            const command = BSON.deserialize(message.subarray(21, 21 + message.readInt32LE(21)));
            if ('ping' in command) {
              pings++;
              continue;
            }
            socket.write(reply(requestId, opCode, 'hello' in command || 'ismaster' in command ? HELLO : { ok: 1 }));
          } else {
            socket.write(reply(requestId, opCode, HELLO));
          }
        }
      });
    });
    return { ...server, pings: () => pings, dsn: `mongodb://127.0.0.1:${server.port}/db?directConnection=true` };
  };

  let server: Awaited<ReturnType<typeof fakeMongoDB>>;
  const connectors: Connector[] = [];

  afterEach(async () => {
    server.close();
    await Promise.all(connectors.splice(0).map((connector) => connector.disconnect().catch(() => {})));
  });

  it('fails the connect at connection_timeout, and closes every connection it opened', async () => {
    server = await fakeMongoDB();
    const connector = new MongoDBConnector();
    connectors.push(connector);

    const { result, unhandled } = await settleWatchingRejections(() =>
      connectWithinLimit(connector, server.dsn, undefined, { connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS })
    );

    expect(server.pings()).toBe(1);
    expect(result.error, 'the connect must fail').toBeDefined();
    expect(result.elapsedMs).toBeLessThan(CONNECTION_TIMEOUT_SECONDS * 1000 + CONNECT_DEADLINE_GRACE_MS + 1500);
    expect(classifyConnectionError(result.error, 'mongodb', 'stall')?.code).toBe('SOURCE_UNREACHABLE');
    expect(unhandled).toEqual([]);
    // The connection the ping went out on, and the monitor's.
    await clientClosedConnections(server);
    expect(server.opened()).toBe(2);
    expect(server.open()).toBe(0);
  }, 20_000);

  it('leaves no connection open after two failed attempts', async () => {
    server = await fakeMongoDB();
    for (let attempt = 0; attempt < 2; attempt++) {
      const connector = new MongoDBConnector();
      connectors.push(connector);
      await settle(
        connectWithinLimit(connector, server.dsn, undefined, { connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS })
      );
    }

    await clientClosedConnections(server);
    expect(server.pings()).toBe(2);
    expect(server.open()).toBe(0);
  }, 30_000);
});

// Without a connection_timeout the connection string's own limits apply. It
// can turn them off: the driver then never gave up, and the manager's limit
// could not close the client, which is not the connector's until it has
// connected. It can also give server selection less time than a socket: the
// client then closed with a handshake still under way, which kept its socket
// for the rest of the longer limit. Either way every retry left one behind.
describe("a MongoDB connection string that sets the driver's limits", () => {
  it.each([
    ['turns them off', 'serverSelectionTimeoutMS=0&connectTimeoutMS=0'],
    // The driver decodes the names. Read undecoded, neither was seen.
    ['turns them off, the names percent-encoded', 'serverSelectionTimeout%4DS=0&connectTimeout%4DS=0'],
    ['gives server selection less time than a socket', 'serverSelectionTimeoutMS=200'],
  ])('that %s: each connect ends in time, and two failed attempts leave no connection open', async (_name, options) => {
    const server = await listen((socket) => socket.resume());
    const dsn = `mongodb://127.0.0.1:${server.port}/db?directConnection=true&${options}`;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { error, elapsedMs } = await settle(connectWithinLimit(new MongoDBConnector(), dsn, undefined, {}));

        expect(error, 'the connect must fail').toBeDefined();
        // By the driver, at the limit it was given: the manager's own is the real default.
        expect(elapsedMs).toBeLessThan(DEFAULT_SECONDS_HERE * 1000 + 1500);
        expect(classifyConnectionError(error, 'mongodb', 'stall')?.code).toBe('SOURCE_UNREACHABLE');
      }

      // Closed with the connect that failed, not when a socket's own, longer
      // limit runs out: that would be most of a second from now.
      expect(await waitFor(async () => server.open() === 0, 500)).toBe(true);
      expect(server.opened(), "the driver's sockets to the server").toBeGreaterThan(0);
      expect(server.open(), 'connections the failed connects left open').toBe(0);
    } finally {
      server.close();
    }
  }, 20_000);
});
