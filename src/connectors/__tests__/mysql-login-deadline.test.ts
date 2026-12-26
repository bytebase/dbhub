import net from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { closeSocket, LoginDeadline } from '../mysql/login-deadline.js';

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

  it('leaves a connection alone once its login is done', async () => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const socket = open(logins, await listen());
    await connected(socket);

    logins.loggedIn(socket);

    expect(await outcome(socket)).toBe('open');
    expect(socket.destroyed).toBe(false);
  });

  // A pool connection is sent its setup statements once it is logged in, and
  // mysql2 times none of them.
  it('gives a connection setting up the same time again, then ends it', async () => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const socket = open(logins, await listen((server) => server.write('greeting')));
    await connected(socket);
    await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MS / 2));
    logins.loggedIn(socket);
    const started = Date.now();

    logins.settingUp(socket);

    expect(await outcome(socket)).toMatchObject({
      code: 'ETIMEDOUT',
      message: `Logged in, but the server did not answer the session setup within ${TIMEOUT_MS}ms`,
    });
    // Counted from the login, not from when the socket was opened.
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT_MS - 5);
    expect(socket.destroyed).toBe(true);
  });

  it('leaves a connection alone once its setup is answered', async () => {
    const logins = new LoginDeadline(TIMEOUT_MS);
    const socket = open(logins, await listen());
    await connected(socket);
    logins.loggedIn(socket);

    const setUp = logins.settingUp(socket);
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
