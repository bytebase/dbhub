import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'net';
import ssh2 from 'ssh2';
import { SSHTunnel } from '../ssh-tunnel.js';
import type { JumpHost, SSHTunnelConfig } from '../../types/ssh.js';
import { generateEd25519KeyPair } from '../../__fixtures__/ssh-keys.js';

// Drops SSH connections of a real in-process ssh2 server on the loopback
// interface, with an echo server standing in for the database.

const { private: hostKey } = generateEd25519KeyPair();

function listen(server: { listen: Server['listen'] }): Promise<void> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
}

describe('SSHTunnel connection loss', () => {
  let sshServer: ssh2.Server;
  let sshPort: number;
  let database: Server;
  let databasePort: number;
  let tunnel: SSHTunnel;
  let onLogin: 'accept' | 'reject' | 'disconnect' = 'accept';
  /** The SSH connection (counting from 1) whose login is never answered. */
  let unansweredLogin: number | undefined;
  /** Server side of every SSH connection, in the order they were opened. */
  const sshConnections: ssh2.Connection[] = [];

  beforeAll(async () => {
    database = createServer((socket) => {
      socket.on('error', () => {});
      socket.pipe(socket);
    });
    await listen(database);
    databasePort = (database.address() as AddressInfo).port;

    sshServer = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
      sshConnections.push(client);
      client.on('error', () => {});
      const connectionNumber = sshConnections.length;
      client.on('authentication', (ctx) => {
        if (connectionNumber === unansweredLogin) return;
        if (onLogin === 'accept') ctx.accept();
        else if (onLogin === 'reject') ctx.reject();
        else client.end();
      });
      client.on('ready', () => {
        client.on('tcpip', (accept, _reject, info) => {
          const channel = accept();
          const target = connect(info.destPort, info.destIP);
          channel.on('error', () => {});
          target.on('error', () => {});
          channel.on('close', () => target.destroy());
          channel.pipe(target).pipe(channel);
        });
      });
    });
    await listen(sshServer);
    sshPort = (sshServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => sshServer.close(() => resolve()));
    await new Promise<void>((resolve) => database.close(() => resolve()));
  });

  beforeEach(() => {
    sshConnections.length = 0;
    onLogin = 'accept';
    unansweredLogin = undefined;
    vi.stubEnv('SSH_AUTH_SOCK', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tunnel = new SSHTunnel();
  });

  afterEach(async () => {
    await tunnel.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function establish(resolvedJumpHosts?: JumpHost[]): Promise<number> {
    const config: SSHTunnelConfig = {
      host: '127.0.0.1',
      port: sshPort,
      username: 'dbhub',
      password: 'secret',
      resolvedJumpHosts,
    };
    const info = await tunnel.establish(config, { targetHost: '127.0.0.1', targetPort: databasePort });
    return info.localPort;
  }

  /** Open a database connection and wait for its first echo. */
  function openConnection(localPort: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(localPort, '127.0.0.1');
      socket.on('error', reject);
      socket.on('close', () => reject(new Error('connection closed')));
      socket.once('data', () => resolve(socket));
      socket.write('ping');
    });
  }

  function closed(socket: Socket): Promise<void> {
    return new Promise((resolve) => socket.once('close', () => resolve()));
  }

  /** The TCP socket under a server-side SSH connection. */
  function transport(connection: ssh2.Connection): Socket {
    return (connection as unknown as { _sock: Socket })._sock;
  }

  it('can reopen while the previous login is being cancelled', async () => {
    unansweredLogin = 1;
    const cancelled = expect(establish()).rejects.toThrow();
    await vi.waitFor(() => expect(sshConnections).toHaveLength(1));
    await tunnel.close();
    const [port] = await Promise.all([establish(), cancelled]);
    (await openConnection(port)).destroy();
  });

  async function dropConnection(localPort: number, reason: 'reset' | 'close') {
    const socket = await openConnection(localPort);
    const socketClosed = closed(socket);
    if (reason === 'reset') transport(sshConnections[0]).resetAndDestroy();
    else sshConnections[0].end();
    await socketClosed;
  }

  it.each(['reset', 'close'] as const)('reconnects after an SSH %s', async (reason) => {
    const localPort = await establish();
    await dropConnection(localPort, reason);

    const connections = await Promise.all([openConnection(localPort), openConnection(localPort)]);
    connections.forEach((connection) => connection.destroy());
    expect(sshConnections).toHaveLength(2);
  });

  it('reopens the whole chain after a jump host drops', async () => {
    const localPort = await establish([{ host: '127.0.0.1', port: sshPort, username: 'dbhub' }]);
    await dropConnection(localPort, 'reset');

    (await openConnection(localPort)).destroy();
    expect(sshConnections).toHaveLength(4);
  });

  it.each([
    ['is rejected', 'reject' as const],
    ['is cut off during login', 'disconnect' as const],
  ])('tries again when a reconnect %s', async (_name, failure) => {
    const localPort = await establish();
    await dropConnection(localPort, 'close');

    onLogin = failure;
    await expect(openConnection(localPort)).rejects.toThrow();

    onLogin = 'accept';
    (await openConnection(localPort)).destroy();
  });

  it.each([
    ['the SSH server', 0],
    ['the host behind a jump host', 1],
  ])('close() does not wait for %s to answer a reconnect', async (_name, jumpHosts) => {
    const jumpHost = { host: '127.0.0.1', port: sshPort, username: 'dbhub' };
    const localPort = await establish(jumpHosts ? [jumpHost] : undefined);
    await dropConnection(localPort, 'reset');

    // The reconnect stays at the last login of the chain
    const held = 2 * (jumpHosts + 1);
    unansweredLogin = held;
    const reopening = expect(openConnection(localPort)).rejects.toThrow();
    await vi.waitFor(() => expect(sshConnections).toHaveLength(held));
    const reopenedClosed = sshConnections.slice(jumpHosts + 1).map((c) => closed(transport(c)));
    await tunnel.close();

    await reopening;
    await Promise.all(reopenedClosed);
  });
});
