import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { Client, type ConnectConfig } from 'ssh2';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SSHTunnel } from '../ssh-tunnel.js';
import type { SSHTunnelConfig } from '../../types/ssh.js';
import { generateEd25519KeyPair } from '../../__fixtures__/ssh-keys.js';

const host = { host: 'ssh.example.com', username: 'testuser' };
const target = { targetHost: 'database.local', targetPort: 5432 };
const password = 'secret';
const keys = generateEd25519KeyPair({ cipher: 'aes256-cbc', passphrase: password, rounds: 16 });
const privateKey = Buffer.from(keys.private).toString('base64');

// Only the existence of the socket paths is checked before ssh2 takes over.
const dir = mkdtempSync(join(tmpdir(), 'dbhub-ssh-'));
const ambient = join(dir, 'ambient.sock');
const agent = join(dir, 'agent.sock');
const missing = join(dir, 'missing.sock');
const publicKey = join(dir, 'id_ed25519.pub');
writeFileSync(ambient, '');
writeFileSync(agent, '');
writeFileSync(publicKey, keys.public);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const calls: ConnectConfig[] = [];
beforeEach(() => {
  calls.length = 0;
  vi.stubEnv('SSH_AUTH_SOCK', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Inspect the real options and exercise ssh2's error event without dialing a host.
  vi.spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client, config) {
    calls.push(config);
    queueMicrotask(() => this.emit('error', new Error('mock connect failure')));
    return this;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function connectWith(config: Partial<SSHTunnelConfig>) {
  await expect(new SSHTunnel().establish({ ...host, ...config }, target)).rejects.toThrow(
    /SSH connection error.*mock connect failure/
  );
  expect(calls).toHaveLength(1);
  return calls[0];
}

describe('SSHTunnel setup', () => {
  it('rejects concurrent establishment and allows retry after failure', async () => {
    const tunnel = new SSHTunnel();
    const config = { ...host, password };
    const first = tunnel.establish(config, target);
    await expect(tunnel.establish(config, target)).rejects.toThrow('SSH tunnel is already established');
    await expect(first).rejects.toThrow('mock connect failure');
    await expect(tunnel.establish(config, target)).rejects.toThrow('mock connect failure');
    expect(calls).toHaveLength(2);
    await expect(tunnel.close()).resolves.toBeUndefined();
  });

  it.each([
    [{}, 'must be provided for SSH authentication'],
    [{ privateKey: 'not-a-file-or-key' }, 'neither a valid file path nor a base64-encoded private key'],
  ] as const)('rejects invalid credentials %j before connecting', async (config, message) => {
    const tunnel = new SSHTunnel();
    await expect(tunnel.establish({ ...host, ...config }, target)).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
    await expect(tunnel.establish({ ...host, password }, target)).rejects.toThrow('mock connect failure');
  });

  it.each([
    [{}, undefined, undefined],
    [{ keepaliveInterval: 0 }, undefined, undefined],
    [{ keepaliveInterval: -1 }, undefined, undefined],
    [{ keepaliveInterval: 5 }, 5000, 3],
    [{ proxyJump: 'jump', keepaliveInterval: 2, keepaliveCountMax: 7 }, 2000, 7],
  ] as const)('passes keepalives to ssh2 for %j', async (config, interval, count) => {
    const call = await connectWith({ password, ...config });
    expect(call.keepaliveInterval).toBe(interval);
    expect(call.keepaliveCountMax).toBe(count);
  });
});

describe('SSH agent and key selection', () => {
  it.each([
    ['', { password }, { password, agent: undefined }],
    [ambient, {}, { agent: ambient, password: undefined }],
    [ambient, { password }, { password, agent: ambient }],
    [ambient, { agent }, { agent }],
    ['', { agent, proxyJump: 'other@jump:2222' }, { host: 'jump', port: 2222, username: 'other', agent }],
  ] as const)('resolves SSH_AUTH_SOCK=%s with %j', async (socket, config, expected) => {
    vi.stubEnv('SSH_AUTH_SOCK', socket);
    const call = await connectWith(config);
    expect(call).toMatchObject(expected);
    expect(call.privateKey).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('rejects a missing configured socket but ignores a stale ambient one', async () => {
    await expect(new SSHTunnel().establish({ ...host, password, agent: missing }, target)).rejects.toThrow(
      `SSH agent socket not found: ${missing}`
    );
    vi.stubEnv('SSH_AUTH_SOCK', missing);
    await expect(new SSHTunnel().establish(host, target)).rejects.toThrow('must be provided for SSH authentication');
    expect((await connectWith({ password })).agent).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring SSH_AUTH_SOCK'));
  });

  it.each([
    ['encrypted key with an agent', privateKey, { agent }],
    ['encrypted key with a password', privateKey, { password }],
    ['public IdentityFile', publicKey, { agent }],
  ] as const)('skips a discovered %s', async (_, key, fallback) => {
    const call = await connectWith({ privateKey: key, privateKeyDiscovered: true, ...fallback });
    expect(call.privateKey).toBeUndefined();
    expect(call).toMatchObject(fallback);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(
      key === publicKey ? 'not a private key' : 'Skipping unusable SSH private key'
    ));
  });

  it('uses the fallback for an unusable jump key even with an explicit target key', async () => {
    const call = await connectWith({
      agent, privateKey, resolvedJumpHosts: [{ host: 'jump', port: 22, privateKey: publicKey }],
    });
    expect(call).toMatchObject({ host: 'jump', agent });
    expect(call.privateKey).toBeUndefined();
  });

  it.each([
    ['explicit', { agent }],
    ['only authentication method', { privateKeyDiscovered: true }],
    ['unlocked', { privateKeyDiscovered: true, agent, passphrase: password }],
    ['inherited by a jump host', { proxyJump: 'jump', agent }],
  ] as const)('passes the decoded private key to ssh2 when %s', async (_, config) => {
    const call = await connectWith({ privateKey, ...config });
    expect(call.privateKey).toEqual(Buffer.from(keys.private));
    if ('passphrase' in config) expect(call).toMatchObject({ agent, passphrase: password });
  });
});
