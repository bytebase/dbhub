import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'net';
import ssh2 from 'ssh2';
import { SSHTunnel } from '../ssh-tunnel.js';
import { fingerprintHostKey } from '../ssh-host-key.js';
import type { SSHTunnelConfig } from '../../types/ssh.js';
import { generateEd25519KeyPair } from '../../__fixtures__/ssh-keys.js';

// Real loopback SSH handshakes and forwarding to an echo server standing in for the database.
const keys = generateEd25519KeyPair();
const passphrase = 'unlock';
const identity = generateEd25519KeyPair({ cipher: 'aes256-cbc', passphrase, rounds: 4 });
const privateKey = Buffer.from(identity.private).toString('base64');
const publicKey = ssh2.utils.parseKey(identity.public);
if (publicKey instanceof Error) throw publicKey;
const pin = fingerprintHostKey(Buffer.from(keys.public.split(' ')[1], 'base64'));
const otherPin = fingerprintHostKey(Buffer.from('other key'));

function listen(server: { listen: Server['listen'] }): Promise<void> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
}

describe('SSHTunnel lifecycle', () => {
  let sshServer: ssh2.Server;
  let sshPort: number;
  let database: Server;
  let databasePort: number;
  let tunnel: SSHTunnel;
  let rejectForward = false;
  const authAttempts: { connection: number; method: string }[] = [];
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

    sshServer = new ssh2.Server({ hostKeys: [keys.private] }, (client) => {
      sshConnections.push(client);
      client.on('error', () => {});
      const connectionNumber = sshConnections.length;
      client.on('authentication', (ctx) => {
        authAttempts.push({ connection: connectionNumber, method: ctx.method });
        if (connectionNumber === unansweredLogin) return;
        if (onLogin === 'disconnect') return client.end();
        if (onLogin === 'accept' && ctx.username === 'dbhub') {
          if (ctx.method === 'password' && ctx.password === 'secret') return ctx.accept();
          if (ctx.method === 'publickey' && ctx.key.data.equals(publicKey.getPublicSSH())) {
            if (!ctx.signature || (ctx.blob && publicKey.verify(ctx.blob, ctx.signature))) return ctx.accept();
          }
        }
        ctx.reject(['password', 'publickey']);
      });
      client.on('ready', () => {
        client.on('tcpip', (accept, reject, info) => {
          if (rejectForward) return reject();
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
    authAttempts.length = 0;
    rejectForward = false;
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

  function jumpHost() {
    return { host: '127.0.0.1', port: sshPort };
  }

  async function establish(overrides: Partial<SSHTunnelConfig> = {}, localPort = 0): Promise<number> {
    const config: SSHTunnelConfig = {
      host: '127.0.0.1',
      port: sshPort,
      username: 'dbhub',
      password: 'secret',
      ...overrides,
    };
    const info = await tunnel.establish(config, { targetHost: '127.0.0.1', targetPort: databasePort, localPort });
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

  it('authenticates with an encrypted key through a jump host', async () => {
    await establish({ password: undefined, privateKey, passphrase, resolvedJumpHosts: [jumpHost()] });
    for (const connection of [1, 2]) {
      expect(authAttempts).toContainEqual({ connection, method: 'publickey' });
    }
  });

  it('rejects an explicit locked key but allows password fallback for a discovered key', async () => {
    await expect(establish({ privateKey })).rejects.toThrow('Cannot parse privateKey');
    expect(sshConnections).toHaveLength(0);
    await establish({ privateKey, privateKeyDiscovered: true });
    expect(authAttempts).toContainEqual({ connection: 1, method: 'password' });
  });

  it.each([
    [undefined, 'SSH host key for', `${pin} (not verified)`],
    [[pin], 'SSH host key verified for', pin],
    [[otherPin, pin], 'SSH host key verified for', pin],
  ] as const)('logs the host key and authenticates with pins %j', async (pins, message, fingerprint) => {
    const port = await establish({ hostKeyFingerprints: pins });
    expect(port).toBeGreaterThan(0);
    expect(authAttempts).toContainEqual({ connection: 1, method: 'password' });
    expect(console.error).toHaveBeenCalledWith(`${message} 127.0.0.1:${sshPort}: ${fingerprint}`);
  });

  it.each([
    [0, [otherPin]],
    [1, [otherPin]],
    [0, []],
  ] as const)('rejects the target before authentication after %i jumps with pins %j', async (hops, pins) => {
    await expect(establish({
      resolvedJumpHosts: hops ? [jumpHost()] : [],
      hostKeyFingerprints: pins,
    })).rejects.toThrow(`the server presented ${pin}, which does not match ssh_host_key_fingerprint`);
    expect(sshConnections).toHaveLength(hops + 1);
    // Only the jump host should see authentication attempts.
    expect(authAttempts.filter(attempt => attempt.connection === hops + 1)).toEqual([]);
  });

  it('releases the SSH connection after a bind failure and allows retry', async () => {
    await expect(establish({}, databasePort)).rejects.toThrow('Local server error');
    await vi.waitFor(() => expect(transport(sshConnections[0]).destroyed).toBe(true));
    (await openConnection(await establish())).destroy();
  });

  it('closes only the affected database socket when forwarding is refused', async () => {
    const port = await establish();
    rejectForward = true;
    await expect(openConnection(port)).rejects.toThrow();
    rejectForward = false;
    (await openConnection(port)).destroy();
    expect(sshConnections).toHaveLength(1);
  });

  it('can reopen while the previous login is being cancelled', async () => {
    unansweredLogin = 1;
    const cancelled = expect(establish()).rejects.toThrow();
    await vi.waitFor(() => expect(sshConnections).toHaveLength(1));
    await expect(establish()).rejects.toThrow('SSH tunnel is already established');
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
    const localPort = await establish({ resolvedJumpHosts: [jumpHost()], hostKeyFingerprints: [pin] });
    await dropConnection(localPort, 'reset');
    vi.mocked(console.error).mockClear();

    (await openConnection(localPort)).destroy();
    expect(sshConnections).toHaveLength(4);
    expect(console.error).toHaveBeenCalledWith(`SSH host key for jump host 1: ${pin} (not verified)`);
    expect(console.error).toHaveBeenCalledWith(`SSH host key verified for target host: ${pin}`);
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
    const localPort = await establish({ resolvedJumpHosts: jumpHosts ? [jumpHost()] : [] });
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
