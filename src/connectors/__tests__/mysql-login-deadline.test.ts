import net from 'node:net';
import tls from 'node:tls';

import mysql from 'mysql2';
import { afterEach, describe, expect, it } from 'vitest';

import { closeSocket, LoginDeadline } from '../mysql/login-deadline.js';
import { classifyConnectionError } from '../../utils/error-classifier.js';

/**
 * mysql2 times a connection only until the server's first packet. These run
 * the limit DBHub puts on the whole login against real sockets: a server
 * that says nothing, one that greets and goes quiet, and one that never
 * closes its end.
 */
describe('LoginDeadline', () => {
  const TIMEOUT_MS = 80;
  const servers: net.Server[] = [];
  const sockets: net.Socket[] = [];

  /** A server whose connections are handled by `onConnection`, and never closed by it. */
  const listen = async (onConnection: (socket: net.Socket) => void = () => {}): Promise<number> => {
    // Half open, as a server that has gone quiet is: it does not answer the
    // client's FIN with its own.
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.resume();
      onConnection(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as net.AddressInfo).port;
  };

  const open = (logins: LoginDeadline, port: number): net.Socket => {
    const socket = logins.open({ config: { host: '127.0.0.1', port } });
    sockets.push(socket);
    return socket;
  };

  /** The error the socket is destroyed with, or 'open' when it outlives the deadline. */
  const outcome = (socket: net.Socket): Promise<Error | 'open'> =>
    new Promise((resolve) => {
      socket.once('error', resolve);
      setTimeout(() => resolve('open'), TIMEOUT_MS * 3);
    });

  const connected = (socket: net.Socket): Promise<void> => new Promise((resolve) => socket.once('connect', () => resolve()));

  /** What a connection has as its `stream` by the time it is logged in, from the socket opened for it. */
  const streams: [string, (socket: net.Socket) => net.Socket][] = [
    ['', (socket) => socket],
    // From 3.14.4 on, mysql2 puts the TLS session in the socket's place.
    [' over TLS', (socket) => tls.connect({ socket }).on('error', () => {})],
  ];

  afterEach(() => {
    sockets.splice(0).forEach((socket) => socket.destroy());
    servers.splice(0).forEach((server) => server.close());
  });

  it('ends a login the server never starts, saying it sent nothing', async () => {
    const socket = open(new LoginDeadline(TIMEOUT_MS), await listen());

    // ETIMEDOUT: reported to a caller as a source that cannot be reached.
    expect(await outcome(socket)).toMatchObject({
      code: 'ETIMEDOUT',
      message: `The server accepted the connection, but sent nothing within ${TIMEOUT_MS}ms`,
    });
    expect(socket.destroyed).toBe(true);
  });

  // mysql2's own connectTimeout stops at the first packet: this is the case it misses.
  it('ends a login the server starts and never finishes', async () => {
    const port = await listen((server) => server.write('greeting'));
    const socket = open(new LoginDeadline(TIMEOUT_MS), port);

    expect(await outcome(socket)).toMatchObject({
      code: 'ETIMEDOUT',
      message: `The server accepted the connection, but did not finish the login within ${TIMEOUT_MS}ms`,
    });
    expect(socket.destroyed).toBe(true);
  });

  it.each(streams)('leaves a connection alone once its login%s is done', async (_name, streamOn) => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const socket = open(logins, await listen());
    await connected(socket);

    logins.loggedIn(streamOn(socket));

    expect(await outcome(socket)).toBe('open');
    expect(socket.destroyed).toBe(false);
  });

  // A pool connection is sent its setup statements once it is logged in, and
  // mysql2 times none of them.
  it.each(streams)('gives a connection setting up%s the same time again, then ends it', async (_name, streamOn) => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const socket = open(logins, await listen());
    await connected(socket);
    await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MS / 2));
    const stream = streamOn(socket);
    logins.loggedIn(stream);
    const started = Date.now();

    logins.settingUp(stream);

    expect(await outcome(socket)).toMatchObject({
      code: 'ETIMEDOUT',
      message: `Logged in, but the server did not answer the session setup within ${TIMEOUT_MS}ms`,
    });
    // Counted from the login, not from when the socket was opened.
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT_MS - 5);
    expect(socket.destroyed).toBe(true);
  });

  it.each(streams)('leaves a connection alone once its setup%s is answered', async (_name, streamOn) => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const socket = open(logins, await listen());
    await connected(socket);
    const stream = streamOn(socket);
    logins.loggedIn(stream);

    const setUp = logins.settingUp(stream);
    setUp();

    expect(await outcome(socket)).toBe('open');
    expect(socket.destroyed).toBe(false);
  });

  it('sets no limit on a socket it did not open', async () => {
    const socket = net.connect(await listen(), '127.0.0.1');
    sockets.push(socket);
    await connected(socket);

    new LoginDeadline(TIMEOUT_MS).settingUp(socket);

    expect(await outcome(socket)).toBe('open');
  });

  it('does not take the login of one connection for another', async () => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const port = await listen();
    const stalled = open(logins, port);
    const other = open(logins, port);
    await Promise.all([connected(stalled), connected(other)]);

    logins.loggedIn(other);

    expect(await outcome(stalled)).toMatchObject({ code: 'ETIMEDOUT' });
    expect(other.destroyed).toBe(false);
  });

  // A server that never closes its end must not keep the client's socket: a
  // client that only ended its side would stay half open, one for each retry.
  it('closes the socket outright when the server never closes its end', async () => {
    let serverSide: net.Socket | undefined;
    const port = await listen((socket) => (serverSide = socket));
    const socket = open(new LoginDeadline(TIMEOUT_MS), port);

    await outcome(socket);
    expect(socket.destroyed).toBe(true);

    // What the server finds when it speaks again: nobody there. A socket
    // only half closed would go on taking what it is sent. The first write
    // after the client is gone still succeeds; the reset it draws fails the next.
    const gone = new Promise<void>((resolve) => serverSide!.once('close', () => resolve()));
    const speaking = setInterval(() => serverSide!.write('late answer'), 20);
    try {
      await gone;
    } finally {
      clearInterval(speaking);
    }
  });

  it('forgets a socket that closes before its deadline', async () => {
    const socket = open(new LoginDeadline(TIMEOUT_MS), await listen());
    await connected(socket);
    socket.destroy();

    // No timer left to fire on it.
    expect(await outcome(socket)).toBe('open');
  });
});

// While TLS is negotiating, mysql2 gives whatever ended the connection the code
// HANDSHAKE_SSL_ERROR, by assigning it on the error. With the real driver,
// against a server that offers TLS in its greeting.
describe('a login over TLS', () => {
  const TIMEOUT_MS = 200;
  const servers: net.Server[] = [];

  /** A MySQL 8 greeting (protocol 10) that offers TLS and native-password authentication. */
  const greeting = (): Buffer => {
    const payload = Buffer.concat([
      Buffer.from([10]),
      Buffer.from('8.0.36\0'),
      Buffer.from([1, 0, 0, 0]), // thread id
      Buffer.from('abcdefgh\0'), // scramble, first part
      Buffer.from([0xff, 0xff]), // capabilities, low: CLIENT_SSL among them
      Buffer.from([0xff]), // character set
      Buffer.from([2, 0]), // status
      Buffer.from([0x0f, 0x00]), // capabilities, high: CLIENT_PLUGIN_AUTH
      Buffer.from([21]), // scramble length
      Buffer.alloc(10),
      Buffer.from('ijklmnopqrst\0'), // scramble, second part
      Buffer.from('mysql_native_password\0'),
    ]);
    const header = Buffer.alloc(4);
    header.writeUIntLE(payload.length, 0, 3);
    return Buffer.concat([header, payload]);
  };

  /** A server that greets, then answers the client's next packets with `answer`, or with nothing. */
  const listen = async (answer?: string): Promise<number> => {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('error', () => {});
      socket.write(greeting());
      socket.on('data', () => answer !== undefined && socket.write(answer));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as net.AddressInfo).port;
  };

  /** The error a connection over TLS to `port` fails with. */
  const loginError = async (port: number): Promise<Error & { code?: string }> => {
    const connection = mysql.createConnection({
      host: 'localhost',
      port,
      user: 'u',
      password: 'p',
      ssl: { rejectUnauthorized: false },
      stream: new LoginDeadline(TIMEOUT_MS).open,
    } as mysql.ConnectionOptions);
    try {
      return await new Promise((resolve) => connection.once('error', resolve));
    } finally {
      closeSocket(connection as unknown as Parameters<typeof closeSocket>[0]);
    }
  };

  afterEach(() => {
    servers.splice(0).forEach((server) => server.close());
  });

  it('that runs out of time is still a timeout, not a TLS failure', async () => {
    const error = await loginError(await listen());

    expect(error).toMatchObject({
      code: 'ETIMEDOUT',
      message: `The server accepted the connection, but did not finish the login within ${TIMEOUT_MS}ms`,
    });
    expect(classifyConnectionError(error, 'mysql', 'test')?.code).toBe('SOURCE_UNREACHABLE');
  });

  it('that fails on its own keeps the code of a TLS failure', async () => {
    const error = await loginError(await listen('this is not a TLS handshake'));

    expect(error.code).toBe('HANDSHAKE_SSL_ERROR');
    expect(classifyConnectionError(error, 'mysql', 'test')?.code).not.toBe('SOURCE_UNREACHABLE');
  });
});

describe('closeSocket', () => {
  // mysql2's destroy() ends the write side and waits for the server's end.
  it("destroys the socket, which mysql2's own destroy() only half-closes", async () => {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => socket.resume());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    try {
      const connection = { destroy: () => socket.end(), stream: socket };
      connection.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Still there, waiting for a FIN the server will not send.
      expect(socket.destroyed).toBe(false);

      closeSocket(connection);

      expect(socket.destroyed).toBe(true);
    } finally {
      socket.destroy();
      server.close();
    }
  });
});
