import net from 'node:net';
import { describe, it, expect } from 'vitest';
import type { Connector, ConnectorType } from '../../interface.js';
import { classifyConnectionError } from '../../../utils/error-classifier.js';
import { CONNECT_DEADLINE_GRACE_MS, connectWithinLimit } from '../../../utils/connect-timeout.js';
import { settle, waitFor } from './query-timeout-helpers.js';

/**
 * The connect-stall contract: a server that stops answering while a source
 * connects must fail that connect at `connection_timeout`, as a source that
 * cannot be reached, and leave nothing behind: no rejection nothing holds, and
 * no connection still open to the server, which each retry would add to. A
 * tool call waits for its source's connect, so a connect that never ends holds
 * every call on it.
 *
 * Checked for every network engine by describeConnectStall, through
 * connectWithinLimit: how ConnectorManager opens every connection.
 */

/** A server that accepts the connection and never sends a byte. */
export const NEVER_SPEAKS = Symbol('never speaks');

/** Where a connect is cut off, as stallingProxy takes it. */
export type StallPoint = string | number | typeof NEVER_SPEAKS;

export interface StallingProxy {
  /** `dsn` with the proxy's address in place of the server's. */
  dsn: string;
  /** How many connections the proxy has stopped forwarding. */
  stalled(): number;
  /** How many sockets the client has connected to the proxy. Zero means `open` saw none of them. */
  opened(): number;
  /** How many of those the client still has open, half closed ones included. */
  open(): number;
  close(): void;
}

const WATCHED = Symbol('connect-stall: client sockets by port');

/**
 * The sockets this process has connected to `port`, every driver's included.
 *
 * Whether a client closed its connection cannot be seen from the server: a
 * client that destroyed its socket and one that only ended its side (mysql2's
 * `destroy()`) send the same FIN, and the second stays open, waiting for a
 * FIN that a server gone quiet never sends. So the client's own sockets are
 * looked at, caught where every one of them passes: `net.Socket.connect`.
 */
export function clientSocketsTo(port: number): Set<net.Socket> {
  const prototype = net.Socket.prototype as net.Socket & { [WATCHED]?: Map<number, Set<net.Socket>> };
  if (!prototype[WATCHED]) {
    const byPort = new Map<number, Set<net.Socket>>();
    prototype[WATCHED] = byPort;
    const connect = prototype.connect;
    prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      // The port is not known from the arguments, which come in many forms.
      this.once('connect', () => byPort.get(this.remotePort ?? -1)?.add(this));
      return (connect as (...all: unknown[]) => net.Socket).apply(this, args);
    } as typeof prototype.connect;
  }
  const sockets = new Set<net.Socket>();
  prototype[WATCHED].set(port, sockets);
  return sockets;
}

/** How many of `sockets` are still open: half closed counts. */
export function stillOpen(sockets: Set<net.Socket>): number {
  return [...sockets].filter((socket) => !socket.destroyed).length;
}

/** How long a client has to close its connections once its connect has failed. */
export const CLIENT_CLOSES_WITHIN_MS = 2000;

/** True once the client has closed every connection it opened to `proxy`. */
export function clientClosedConnections(proxy: Pick<StallingProxy, 'open'>): Promise<boolean> {
  return waitFor(async () => proxy.open() === 0, CLIENT_CLOSES_WITHIN_MS);
}

export interface StallingProxyOptions {
  /** Close a stalled connection after this long. Default: hold it open. */
  closeAfterMs?: number;
  /** Reset a stalled connection at once (a TCP RST, where closing sends a FIN). */
  reset?: boolean;
  /** Leave the first `spare` connections alone. */
  spare?: number;
  /** Stall this many connections after those, and leave the rest alone. Default: all of them. */
  count?: number;
}

/**
 * A proxy to the server of `dsn` that forwards everything until the point
 * `stallAt` names, and nothing after it, in either direction:
 *
 * - text: the first packet from the client that contains it. That packet is
 *   not forwarded.
 * - a number: that many packets from the client are forwarded, and the next
 *   one is not. For protocols whose packets are binary or encrypted. With
 *   `0` the client's first packet is the one withheld: a server that speaks
 *   first (MySQL) sends its greeting and never answers the login.
 * - NEVER_SPEAKS: nothing is forwarded at all.
 *
 * A stalled connection is held open, and the proxy does not close its end
 * when the client ends its own, as a server that has gone quiet does not
 * (unless `closeAfterMs` or `reset` say otherwise). What the client did with
 * its sockets is read from the client (see `open` and clientSocketsTo).
 */
export async function stallingProxy(
  dsn: string,
  stallAt: StallPoint,
  { closeAfterMs, reset = false, spare = 0, count = Infinity }: StallingProxyOptions = {}
): Promise<StallingProxy> {
  const target = new URL(dsn);
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  let stalled = 0;
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const spared = ++accepted <= spare || accepted > spare + count;
    const upstream = net.connect(Number(target.port), target.hostname);
    let holding = !spared && stallAt === NEVER_SPEAKS;
    let packets = 0;
    if (holding) {
      stalled++;
    }
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }
    client.on('data', (chunk) => {
      const reached =
        typeof stallAt === 'number' ? packets++ >= stallAt : typeof stallAt === 'string' && chunk.includes(stallAt);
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
    client.on('end', () => {
      // As a proxy without allowHalfOpen does by itself.
      if (!holding) {
        client.end();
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
  const { port } = server.address() as net.AddressInfo;
  const clients = clientSocketsTo(port);
  const url = new URL(dsn);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return {
    dsn: url.toString(),
    stalled: () => stalled,
    opened: () => clients.size,
    open: () => stillOpen(clients),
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
   * Where to cut a connect off partway, as stallingProxy takes them: text
   * the client sends in the clear (a statement the connector runs once
   * logged in, an authentication method's name), or a count of client
   * packets for a protocol that is binary or encrypted by then. One test
   * each.
   *
   * Empty for an engine whose connect is a single request (ClickHouse over
   * HTTP): a server that never answers it is the only stall there is.
   */
  stallAt: Array<string | number>;
  /**
   * The points of `stallAt` at which the driver leaves its connection open
   * once the connect has failed, and gives the connector nothing to close it
   * with. A known gap, not a pass: the test requires the connection left
   * open, so a fix has to remove the entry.
   */
  leavesOpenAt?: Array<string | number>;
  /**
   * For an engine whose connect() runs an init script on the server: a
   * statement to use as one. The limit on a connect ends where the script
   * starts, so every stall above is run again with it: none reaches the
   * script, and each must still fail in time.
   */
  initScript?: string;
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

  // The proxy holds a stalled connection open, and is closed only after the
  // check that the client closed it: closing the proxy first would end every
  // connection the failed connect left behind, and hide it.
  const connectThrough = async (proxy: StallingProxy, initScript?: string) => {
    const connector = createConnector();
    try {
      const outcome = await settleWatchingRejections(() =>
        connectWithinLimit(connector, proxy.dsn, initScript, {
          connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS,
        })
      );
      await clientClosedConnections(proxy);
      return { ...outcome, opened: proxy.opened(), leftOpen: proxy.open() };
    } finally {
      proxy.close();
      await connector.disconnect().catch(() => {});
    }
  };

  const leavesOpenAt = (point: StallPoint): boolean =>
    typeof point !== 'symbol' && (config.leavesOpenAt ?? []).includes(point);

  const expectFailedInTime = (outcome: Awaited<ReturnType<typeof connectThrough>>, point: StallPoint): void => {
    const { result, unhandled, opened, leftOpen } = outcome;
    expect(result.error, 'the connect must fail').toBeDefined();
    expect(result.elapsedMs).toBeLessThan(CONNECT_ENDS_WITHIN_MS);
    expect(classifyConnectionError(result.error, config.type, 'stall')?.code).toBe('SOURCE_UNREACHABLE');
    expect(unhandled).toEqual([]);
    // Zero means the driver's sockets were not seen, and the next check checked nothing.
    expect(opened, "the driver's sockets to the proxy").toBeGreaterThan(0);
    if (leavesOpenAt(point)) {
      expect(leftOpen, 'a known gap that no longer holds: remove it from leavesOpenAt').toBeGreaterThan(0);
    } else {
      expect(leftOpen, 'connections the failed connect left open').toBe(0);
    }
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
      const proxy = await stallingProxy(dsn(), NEVER_SPEAKS);

      const outcome = await connectThrough(proxy);

      expect(proxy.stalled()).toBeGreaterThan(0);
      expectFailedInTime(outcome, NEVER_SPEAKS);
    }, 20_000);

    const describePoint = (point: StallPoint): string =>
      typeof point === 'symbol'
        ? 'from the start'
        : typeof point === 'string'
          ? `at "${point}"`
          : point === 0
            ? "at the client's first packet"
            : `after ${point} client packet(s)`;

    it.each(config.stallAt.map((point) => [describePoint(point), point] as const))(
      'fails the connect at connection_timeout when the server goes quiet %s',
      async (_name, point) => {
        const proxy = await stallingProxy(dsn(), point);

        const outcome = await connectThrough(proxy);

        // Zero means the connect never reached that point: the test checked nothing.
        expect(proxy.stalled()).toBeGreaterThan(0);
        expectFailedInTime(outcome, point);
      },
      20_000
    );

    const { initScript } = config;
    if (initScript !== undefined) {
      // An init script takes as long as it takes, but only the script: a
      // server that goes quiet before it starts holds every caller otherwise.
      const points: StallPoint[] = [NEVER_SPEAKS, ...config.stallAt];
      it.each(points.map((point) => [describePoint(point), point] as const))(
        'fails the connect at connection_timeout with an init_script it never reaches, quiet %s',
        async (_name, point) => {
          const proxy = await stallingProxy(dsn(), point);

          const outcome = await connectThrough(proxy, initScript);

          expect(proxy.stalled()).toBeGreaterThan(0);
          expectFailedInTime(outcome, point);
        },
        20_000
      );

      it('says when the init script starts, which is where the limit ends', async () => {
        const connector = createConnector();
        const started: number[] = [];
        try {
          await connector.connect(dsn(), initScript, { onInitScriptStart: () => started.push(Date.now()) });

          expect(started).toHaveLength(1);
        } finally {
          await connector.disconnect().catch(() => {});
        }
      }, 20_000);
    }

    // Each attempt must clean up after itself, or a source that is retried
    // by every call piles connections up on the server.
    const lastPoint: StallPoint = config.stallAt.at(-1) ?? NEVER_SPEAKS;
    const twoAttempts = leavesOpenAt(lastPoint)
      ? 'leaves a connection open for each failed attempt (known gap)'
      : 'leaves no connection open after two failed attempts';
    it(twoAttempts, async () => {
      const point = lastPoint;
      const proxy = await stallingProxy(dsn(), point);
      const connectors = [createConnector(), createConnector()];
      try {
        for (const connector of connectors) {
          await settle(
            connectWithinLimit(connector, proxy.dsn, undefined, { connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS })
          );
        }
        await clientClosedConnections(proxy);

        expect(proxy.stalled()).toBeGreaterThan(0);
        // With a known gap, one for each attempt.
        expect(proxy.open()).toBe(leavesOpenAt(point) ? connectors.length : 0);
      } finally {
        proxy.close();
        await Promise.all(connectors.map((connector) => connector.disconnect().catch(() => {})));
      }
    }, 30_000);
  });
}
