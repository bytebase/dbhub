import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import type { AddressInfo } from 'net';
import ssh2 from 'ssh2';
import { SSHTunnel } from '../ssh-tunnel.js';
import type { SSHTunnelConfig } from '../../types/ssh.js';
import { generateEd25519KeyPair } from '../../__fixtures__/ssh-keys.js';

// Exercises host key verification against a real in-process ssh2 server on the
// loopback interface, so the check runs inside an actual SSH handshake.

const USERNAME = 'dbhub';
const PASSWORD = 'tunnel-secret';

const hostKeys = generateEd25519KeyPair();

/** The fingerprint `ssh-keygen -lf` would print for the server's public key. */
const serverFingerprint = `SHA256:${createHash('sha256')
  .update(Buffer.from(hostKeys.public.split(' ')[1], 'base64'))
  .digest('base64')
  .replace(/=+$/, '')}`;

const otherFingerprint = `SHA256:${createHash('sha256')
  .update('a different host key')
  .digest('base64')
  .replace(/=+$/, '')}`;

const tunnelOptions = { targetHost: 'database.internal', targetPort: 5432 };

describe('SSHTunnel host key verification', () => {
  let server: ssh2.Server;
  let port: number;
  /** Authentication attempts the server received, by method. */
  const authAttempts: string[] = [];

  beforeAll(async () => {
    server = new ssh2.Server({ hostKeys: [hostKeys.private] }, (client) => {
      client.on('authentication', (ctx) => {
        authAttempts.push(ctx.method);
        if (ctx.method === 'password' && ctx.username === USERNAME && ctx.password === PASSWORD) {
          ctx.accept();
        } else {
          ctx.reject(['password']);
        }
      });
      client.on('error', () => {
        // A client that aborts the handshake (rejected host key) resets the socket.
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    authAttempts.length = 0;
    vi.stubEnv('SSH_AUTH_SOCK', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function config(hostKeyFingerprints?: string[]): SSHTunnelConfig {
    return { host: '127.0.0.1', port, username: USERNAME, password: PASSWORD, hostKeyFingerprints };
  }

  it('connects when the server presents the expected host key', async () => {
    const tunnel = new SSHTunnel();
    try {
      const info = await tunnel.establish(config([serverFingerprint]), tunnelOptions);
      expect(info.localPort).toBeGreaterThan(0);
    } finally {
      await tunnel.close();
    }
    expect(console.error).toHaveBeenCalledWith(
      `SSH host key verified for 127.0.0.1:${port}: ${serverFingerprint}`
    );
  });

  it('connects when the host key matches any of several expected fingerprints', async () => {
    const tunnel = new SSHTunnel();
    try {
      await expect(
        tunnel.establish(config([otherFingerprint, serverFingerprint]), tunnelOptions)
      ).resolves.toMatchObject({ targetHost: 'database.internal' });
    } finally {
      await tunnel.close();
    }
  });

  it('refuses the connection before sending credentials when the host key does not match', async () => {
    const tunnel = new SSHTunnel();
    await expect(tunnel.establish(config([otherFingerprint]), tunnelOptions)).rejects.toThrow(
      `SSH host key verification failed for 127.0.0.1:${port}: the server presented ${serverFingerprint}, ` +
        'which does not match ssh_host_key_fingerprint.'
    );
    // Host key verification happens before user authentication, so the server
    // must not have seen the password (or any other auth attempt).
    expect(authAttempts).toEqual([]);

    // The tunnel is cleaned up and can be retried.
    await expect(tunnel.close()).resolves.toBeUndefined();
  });

  it('keeps accepting any host key when no fingerprint is configured, logging it', async () => {
    const tunnel = new SSHTunnel();
    try {
      await tunnel.establish(config(), tunnelOptions);
    } finally {
      await tunnel.close();
    }
    expect(authAttempts).toContain('password');
    expect(console.error).toHaveBeenCalledWith(
      `SSH host key for 127.0.0.1:${port}: ${serverFingerprint} (not verified)`
    );
  });
});
