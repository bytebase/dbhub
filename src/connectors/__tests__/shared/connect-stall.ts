import net from 'node:net';
import { describe, it, expect } from 'vitest';
import type { Connector, ConnectorType } from '../../interface.js';
import { classifyConnectionError } from '../../../utils/error-classifier.js';
import { CONNECT_DEADLINE_GRACE_MS, connectWithinLimit } from '../../../utils/connect-timeout.js';
import { settle } from './query-timeout-helpers.js';

/**
 * The connect-stall contract: a server that stops answering while a source
 * connects must fail that connect at `connection_timeout`, as a source that
 * cannot be reached, and leave nothing behind. A tool call waits for its
 * source's connect, so a connect that never ends holds every call on it.
 *
 * Checked for every network engine by describeConnectStall, through
 * connectWithinLimit: how ConnectorManager opens every connection.
 */

export interface StallingProxy {
  /** `dsn` with the proxy's address in place of the server's. */
  dsn: string;
  /** How many connections the proxy has stopped forwarding. */
  stalled(): number;
  close(): void;
}

export interface StallingProxyOptions {
  /** Close a stalled connection after this long. Default: hold it open. */
  closeAfterMs?: number;
  /** Reset a stalled connection at once (a TCP RST, where closing sends a FIN). */
  reset?: boolean;
  /** Leave the first `spare` connections alone. */
  spare?: number;
}

/**
 * A proxy to the server of `dsn` that forwards everything until the point
 * `stallAt` names, and nothing after it, in either direction:
 *
 * - text: the first packet from the client that contains it. That packet is
 *   not forwarded.
 * - a number: that many packets from the client are forwarded, and the next
 *   one is not. For protocols whose packets are binary or encrypted. `0` is a
 *   server that accepts the connection and never speaks.
 */
export async function stallingProxy(
  dsn: string,
  stallAt: string | number,
  { closeAfterMs, reset = false, spare = 0 }: StallingProxyOptions = {}
): Promise<StallingProxy> {
  const target = new URL(dsn);
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  let stalled = 0;
  const server = net.createServer((client) => {
    const spared = ++accepted <= spare;
    const upstream = net.connect(Number(target.port), target.hostname);
    let holding = !spared && stallAt === 0;
    let packets = 0;
    if (holding) {
      stalled++;
    }
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }
    client.on('data', (chunk) => {
      const reached = typeof stallAt === 'number' ? packets++ >= stallAt : chunk.includes(stallAt);
      if (!spared && !holding && reached) {
        holding = true;
        stalled++;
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
    upstream.on('data', (chunk) => {
      if (!holding) {
        client.write(chunk);
      }
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => {
      // A server that hangs up on a stalled connection must not end the stall.
      if (!holding) {
        client.destroy();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(dsn);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    dsn: url.toString(),
    stalled: () => stalled,
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    },
  };
}

/** Run `connect`, and collect what was rejected with nothing holding it. */
export async function settleWatchingRejections<T>(
  connect: () => Promise<T>
): Promise<{ result: Awaited<ReturnType<typeof settle<T>>>; unhandled: unknown[] }> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const result = await settle(connect());
    // Long enough for a rejection a driver left behind to be reported.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { result, unhandled };
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

export interface ConnectStallConfig {
  /** The source type, as the classifier takes it. */
  type: ConnectorType;
  /**
   * Where to cut a connect off partway, as stallingProxy takes it: text the
   * client sends in the clear (a statement the connector runs once logged
   * in, an authentication method's name), or a count of client packets for a
   * protocol that is binary or encrypted by then.
   *
   * Omit for an engine whose connect is a single request (ClickHouse over
   * HTTP): a server that never answers it is the only stall there is.
   */
  stallAt?: string | number;
}

const CONNECTION_TIMEOUT_SECONDS = 1;
/** connection_timeout, the manager's grace after it, and room for a loaded machine. */
const CONNECT_ENDS_WITHIN_MS = CONNECTION_TIMEOUT_SECONDS * 1000 + CONNECT_DEADLINE_GRACE_MS + 1500;

/**
 * The contract's tests for one engine, against the running server `dsn()`
 * names. Call inside the engine's describe, once the server is up.
 */
export function describeConnectStall(options: {
  config: ConnectStallConfig;
  dsn: () => string;
  createConnector: () => Connector;
}): void {
  const { config, dsn, createConnector } = options;

  const connectThrough = async (proxy: StallingProxy) => {
    const connector = createConnector();
    try {
      return await settleWatchingRejections(() =>
        connectWithinLimit(connector, proxy.dsn, undefined, {
          connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS,
        })
      );
    } finally {
      proxy.close();
      await connector.disconnect().catch(() => {});
    }
  };

  const expectFailedInTime = (outcome: Awaited<ReturnType<typeof connectThrough>>): void => {
    const { result, unhandled } = outcome;
    expect(result.error, 'the connect must fail').toBeDefined();
    expect(result.elapsedMs).toBeLessThan(CONNECT_ENDS_WITHIN_MS);
    expect(classifyConnectionError(result.error, config.type, 'stall')?.code).toBe('SOURCE_UNREACHABLE');
    expect(unhandled).toEqual([]);
  };

  describe('a server that stops answering while connecting', () => {
    // The proxy itself: a connect it does not stall goes through.
    it('connects through the proxy when nothing is stalled', async () => {
      const proxy = await stallingProxy(dsn(), Number.MAX_SAFE_INTEGER);
      const connector = createConnector();
      try {
        await connector.connect(proxy.dsn, undefined, { connectionTimeoutSeconds: 5 });
        expect(proxy.stalled()).toBe(0);
      } finally {
        await connector.disconnect().catch(() => {});
        proxy.close();
      }
    }, 20_000);

    it('fails the connect at connection_timeout when the server never speaks', async () => {
      const proxy = await stallingProxy(dsn(), 0);

      const outcome = await connectThrough(proxy);

      expect(proxy.stalled()).toBeGreaterThan(0);
      expectFailedInTime(outcome);
    }, 20_000);

    const { stallAt } = config;
    if (stallAt !== undefined) {
      it('fails the connect at connection_timeout when the server goes quiet partway', async () => {
        const proxy = await stallingProxy(dsn(), stallAt);

        const outcome = await connectThrough(proxy);

        // Zero means the connect never reached `stallAt`: the test checked nothing.
        expect(proxy.stalled()).toBeGreaterThan(0);
        expectFailedInTime(outcome);
      }, 20_000);
    }
  });
}
