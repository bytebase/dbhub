import { describe, it, expect, beforeEach, afterEach, afterAll, vi, type MockInstance } from 'vitest';
import { Client, type ConnectConfig } from 'ssh2';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SSHTunnel } from '../ssh-tunnel.js';
import type { SSHTunnelConfig } from '../../types/ssh.js';
import { generateEd25519KeyPair } from '../../__fixtures__/ssh-keys.js';

const host = { host: 'ssh.example.com', username: 'testuser' };
const connectCalls: ConnectConfig[] = [];
const options = {
  targetHost: 'database.local',
  targetPort: 5432,
};

async function connectWith(config: Partial<SSHTunnelConfig>): Promise<ConnectConfig> {
  await expect(new SSHTunnel().establish({ ...host, ...config }, options)).rejects.toThrow(/SSH connection error.*mock connect failure/);
  expect(connectCalls).toHaveLength(1);
  return connectCalls[0];
}

describe('SSHTunnel', () => {
  beforeEach(() => {
    // Exercise ssh2's real event handling and key parser without opening a socket.
    connectCalls.length = 0;
    vi.spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client, config) {
      connectCalls.push(config);
      queueMicrotask(() => this.emit('error', new Error('mock connect failure')));
      return this;
    });
    // An agent socket exported in the developer's shell would satisfy SSH auth
    vi.stubEnv('SSH_AUTH_SOCK', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('Tunnel State Management', () => {
    const config = { ...host, password: 'testpass' };

    it('should reject concurrent establish calls', async () => {
      const tunnel = new SSHTunnel();

      const first = tunnel.establish(config, options);
      await expect(tunnel.establish(config, options)).rejects.toThrow('SSH tunnel is already established');
      await expect(first).rejects.toThrow('mock connect failure');
    });

    it('should reset connection state after a failed establish', async () => {
      const tunnel = new SSHTunnel();

      await expect(tunnel.establish(host, options)).rejects.toThrow(
        'Either password, privateKey, or an SSH agent (agent or SSH_AUTH_SOCK) must be provided for SSH authentication'
      );
      expect(connectCalls).toHaveLength(0);
      await expect(tunnel.establish(config, options)).rejects.toThrow('mock connect failure');
    });

    it('should handle close when not connected', async () => {
      await expect(new SSHTunnel().close()).resolves.toBeUndefined();
    });
  });

  describe('Private Key Resolution', () => {
    it('should accept base64-encoded private key', async () => {
      // A minimal PEM private key structure, base64-encoded
      const fakeKey = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg==\n-----END PRIVATE KEY-----\n';
      const base64Key = Buffer.from(fakeKey).toString('base64');

      const call = await connectWith({ privateKey: base64Key });
      expect(call.privateKey).toEqual(Buffer.from(fakeKey));
    });

    it('should reject invalid private key that is neither file nor base64', async () => {
      const config: SSHTunnelConfig = {
        ...host,
        privateKey: 'not-a-file-and-not-base64-key',
      };

      await expect(new SSHTunnel().establish(config, options)).rejects.toThrow(
        'SSH key is neither a valid file path nor a base64-encoded private key'
      );

      // Fails during local key resolution — ssh2 is never asked to connect.
      expect(connectCalls).toHaveLength(0);
    });
  });

  describe('SSH Agent', () => {
    // The tunnel only checks that the socket path exists, so plain files stand in
    // for agent sockets.
    const sockDir = mkdtempSync(join(tmpdir(), 'dbhub-ssh-agent-'));
    const ambientSock = join(sockDir, 'agent.sock');
    const configuredSock = join(sockDir, 'configured.sock');
    const missingSock = join(sockDir, 'missing.sock');
    writeFileSync(ambientSock, '');
    writeFileSync(configuredSock, '');

    let warnSpy: MockInstance;

    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterAll(() => {
      rmSync(sockDir, { recursive: true, force: true });
    });

    it('should authenticate with the agent alone when SSH_AUTH_SOCK is set', async () => {
      vi.stubEnv('SSH_AUTH_SOCK', ambientSock);

      const call = await connectWith({});

      expect(call.agent).toBe(ambientSock);
      expect(call.password).toBeUndefined();
      expect(call.privateKey).toBeUndefined();
    });

    it('should offer the agent alongside an explicit password', async () => {
      vi.stubEnv('SSH_AUTH_SOCK', ambientSock);

      const call = await connectWith({ password: 'secret' });

      expect(call).toMatchObject({ password: 'secret', agent: ambientSock });
    });

    it('should prefer a configured agent over SSH_AUTH_SOCK', async () => {
      vi.stubEnv('SSH_AUTH_SOCK', ambientSock);

      const call = await connectWith({ agent: configuredSock });

      expect(call.agent).toBe(configuredSock);
    });

    // Windows agents are named pipes, so socket paths are not checked there
    it.skipIf(process.platform === 'win32')('should reject a configured agent socket that does not exist', async () => {
      await expect(
        new SSHTunnel().establish(
          { ...host, password: 'secret', agent: missingSock },
          options
        )
      ).rejects.toThrow(`SSH agent socket not found: ${missingSock}`);

      expect(connectCalls).toHaveLength(0);
    });

    // Windows agents are named pipes, so socket paths are not checked there
    it.skipIf(process.platform === 'win32')('should ignore a stale SSH_AUTH_SOCK', async () => {
      vi.stubEnv('SSH_AUTH_SOCK', missingSock);

      // With another auth method the connection proceeds without the agent...
      const call = await connectWith({ password: 'secret' });
      expect(call.agent).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Ignoring SSH_AUTH_SOCK'));

      // ...and on its own it does not count as an auth method.
      await expect(
        new SSHTunnel().establish(host, options)
      ).rejects.toThrow('must be provided for SSH authentication');
    });

    it('should offer the configured agent to jump hosts', async () => {
      const call = await connectWith({ agent: configuredSock, proxyJump: 'jump.example.com' });
      expect(call).toMatchObject({ host: 'jump.example.com', agent: configuredSock });
    });

    describe('with an encrypted private key', () => {
      const { private: encryptedKey, public: publicKey } = generateEd25519KeyPair({
        cipher: 'aes256-cbc', passphrase: 'secret', rounds: 16,
      });
      const base64Key = Buffer.from(encryptedKey).toString('base64');

      it.each([
        ['the agent', { agent: configuredSock }],
        ['the password', { password: 'secret' }],
      ])('should skip an undecryptable key from ~/.ssh/config and use %s', async (_method, fallback) => {
        const call = await connectWith({
          privateKey: base64Key,
          privateKeyDiscovered: true,
          ...fallback,
        });

        expect(call.privateKey).toBeUndefined();
        expect(call).toMatchObject(fallback);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping unusable SSH private key'));
      });

      it('should skip an undecryptable jump host key', async () => {
        const call = await connectWith({
          agent: configuredSock,
          resolvedJumpHosts: [{ host: 'jump.example.com', port: 22, privateKey: base64Key }],
        });
        expect(call).toMatchObject({ host: 'jump.example.com', agent: configuredSock });
        expect(call.privateKey).toBeUndefined();
      });

      it('should skip a public key from ~/.ssh/config and use the agent', async () => {
        // e.g. `IdentityFile ~/.ssh/id_ed25519.pub`, which 1Password uses to pick an agent key
        const publicKeyPath = join(sockDir, 'id_ed25519.pub');
        writeFileSync(publicKeyPath, publicKey);

        const call = await connectWith({
          privateKey: publicKeyPath,
          privateKeyDiscovered: true,
          agent: configuredSock,
        });

        expect(call.privateKey).toBeUndefined();
        expect(call.agent).toBe(configuredSock);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not a private key'));
      });

      // Handed to ssh2 as-is, which rejects the connection with a parse error.
      it.each([
        ['an explicitly configured key', { privateKey: base64Key, agent: configuredSock }],
        ['a key from ~/.ssh/config that is the only method', { privateKey: base64Key, privateKeyDiscovered: true }],
      ])('should still hand %s to ssh2', async (_desc, auth) => {
        const call = await connectWith(auth);

        expect(Buffer.isBuffer(call.privateKey)).toBe(true);
      });

      it('should keep a key from ~/.ssh/config that the passphrase decrypts', async () => {
        const call = await connectWith({
          privateKey: base64Key,
          privateKeyDiscovered: true,
          passphrase: 'secret',
          agent: configuredSock,
        });

        expect(Buffer.isBuffer(call.privateKey)).toBe(true);
        expect(call).toMatchObject({ passphrase: 'secret', agent: configuredSock });
      });
    });

    it('should not set agent when SSH_AUTH_SOCK is unset', async () => {
      const call = await connectWith({ password: 'secret' });

      expect(call.agent).toBeUndefined();
    });
  });
});
