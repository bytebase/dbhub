import net from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import type { Connector } from '../../interface.js';
import { classifyConnectionError } from '../../../utils/error-classifier.js';
import { CONNECT_DEADLINE_GRACE_MS, connectWithinLimit } from '../../../utils/connect-timeout.js';
import { settle, waitFor } from './query-timeout-helpers.js';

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
  /** Stop forwarding at this client message or after this many packets. */
  stallAt: Array<string | number>;
  /** Also exercise login with a script that should never be reached. */
  initScript?: string;
}

const CONNECTION_TIMEOUT_SECONDS = 1;

/** Check the client's sockets before closing the test server or disconnecting. */
export async function expectStalledConnect(
  connector: Connector,
  server: Pick<StallingProxy, 'dsn' | 'opened' | 'open'>,
  initScript?: string
) {
  const opened = server.opened();
  const { result, unhandled } = await settleWatchingRejections(() =>
    connectWithinLimit(connector, server.dsn, initScript, { connectionTimeoutSeconds: CONNECTION_TIMEOUT_SECONDS })
  );
  expect(result.error).toBeDefined();
  expect(result.elapsedMs).toBeLessThan(CONNECTION_TIMEOUT_SECONDS * 1000 + CONNECT_DEADLINE_GRACE_MS + 1500);
  expect(classifyConnectionError(result.error, connector.id, 'stall')?.code).toBe('SOURCE_UNREACHABLE');
  expect(unhandled).toEqual([]);
  expect(server.opened(), 'the driver must reach the server').toBeGreaterThan(opened);
  expect(await clientClosedConnections(server), 'the failed connect left sockets open').toBe(true);
}

export function describeConnectStall(options: {
  config: ConnectStallConfig;
  dsn: () => string;
  createConnector: () => Connector;
}): void {
  const { config, dsn, createConnector } = options;
  describe('a server that stops answering while connecting', () => {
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

    const points: StallPoint[] = [NEVER_SPEAKS, ...config.stallAt];
    const scripts = config.initScript === undefined ? [undefined] : [undefined, config.initScript];
    for (const script of scripts) {
      const suffix = script === undefined ? '' : ' before init_script';
      it.each(points)(`times out${suffix} at stall point %s`, async (point) => {
        const proxy = await stallingProxy(dsn(), point);
        const connector = createConnector();
        try {
          await expectStalledConnect(connector, proxy, script);
          expect(proxy.stalled()).toBeGreaterThan(0);
        } finally {
          proxy.close();
          await connector.disconnect().catch(() => {});
        }
      }, 20_000);
    }

    if (config.initScript !== undefined) {
      it('signals the start of the init script once', async () => {
        const connector = createConnector();
        const onInitScriptStart = vi.fn();
        try {
          await connector.connect(dsn(), config.initScript, { onInitScriptStart });
          expect(onInitScriptStart).toHaveBeenCalledTimes(1);
        } finally {
          await connector.disconnect().catch(() => {});
        }
      }, 20_000);
    }

    it('leaves no connection open after two failed attempts', async () => {
      const proxy = await stallingProxy(dsn(), config.stallAt.at(-1) ?? NEVER_SPEAKS);
      const connectors = [createConnector(), createConnector()];
      try {
        for (const connector of connectors) {
          await expectStalledConnect(connector, proxy);
        }
        expect(proxy.stalled()).toBeGreaterThanOrEqual(2);
      } finally {
        proxy.close();
        await Promise.all(connectors.map((connector) => connector.disconnect().catch(() => {})));
      }
    }, 30_000);
  });
}
