import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateEd25519KeyPair } from '../../__fixtures__/ssh-keys.js';
import type { JumpHost, SSHTunnelConfig } from '../../types/ssh.js';
import { connectionOptions, prepareSSHLogin } from '../ssh-auth.js';

const password = 'secret';
const keys = generateEd25519KeyPair({ cipher: 'aes256-cbc', passphrase: password, rounds: 4 });
const privateKey = Buffer.from(keys.private).toString('base64');
const jump = { host: 'jump', port: 2222, username: 'other' };

const dir = mkdtempSync(join(tmpdir(), 'dbhub-ssh-'));
const ambient = join(dir, 'ambient.sock');
const agent = join(dir, 'agent.sock');
const missing = join(dir, 'missing.sock');
const publicKey = join(dir, 'id_ed25519.pub');
const keyFile = join(dir, 'id_ed25519');
writeFileSync(ambient, '');
writeFileSync(agent, '');
writeFileSync(publicKey, keys.public);
writeFileSync(keyFile, keys.private);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  vi.stubEnv('SSH_AUTH_SOCK', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function options(config: Partial<SSHTunnelConfig>, hop?: JumpHost) {
  const login = prepareSSHLogin({ host: 'ssh.example.com', username: 'testuser', ...config });
  return connectionOptions(login, hop, hop?.host ?? login.host);
}

it.each([
  [{}, 'must be provided for SSH authentication'],
  [{ privateKey: 'not-a-file-or-key', password }, 'neither a valid file path nor a base64-encoded private key'],
] as const)('rejects invalid credentials %j', (config, message) => {
  expect(() => options(config)).toThrow(message);
});

it.each([
  [{}, undefined, undefined],
  [{ keepaliveInterval: 0 }, undefined, undefined],
  [{ keepaliveInterval: -1 }, undefined, undefined],
  [{ keepaliveInterval: Infinity }, undefined, undefined],
  [{ keepaliveInterval: 2, keepaliveCountMax: -1 }, undefined, undefined],
  [{ keepaliveInterval: 5 }, 5000, 3],
  [{ keepaliveInterval: 2, keepaliveCountMax: 7 }, 2000, 7],
] as const)('passes keepalives to ssh2 for %j', (config, interval, count) => {
  const call = options({ password, ...config }, jump);
  expect(call.keepaliveInterval).toBe(interval);
  expect(call.keepaliveCountMax).toBe(count);
});

it.each([
  ['', { password }, { password, agent: undefined }],
  [ambient, {}, { agent: ambient, password: undefined }],
  [ambient, { password }, { password, agent: ambient }],
  [ambient, { agent }, { agent }],
] as const)('resolves SSH_AUTH_SOCK=%s with %j', (socket, config, expected) => {
  vi.stubEnv('SSH_AUTH_SOCK', socket);
  expect(options(config)).toMatchObject(expected);
  expect(options(config, jump)).toMatchObject({ ...expected, ...jump });
});

it.skipIf(process.platform === 'win32')('rejects a missing configured socket but ignores a stale ambient one', () => {
  expect(() => options({ password, agent: missing })).toThrow(`SSH agent socket not found: ${missing}`);
  vi.stubEnv('SSH_AUTH_SOCK', missing);
  expect(() => options({})).toThrow('must be provided for SSH authentication');
  expect(options({ password }).agent).toBeUndefined();
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring SSH_AUTH_SOCK'));
});

it.each([
  ['encrypted key with an agent', { privateKey, privateKeyDiscovered: true, agent }, undefined],
  ['encrypted key with a password', { privateKey, privateKeyDiscovered: true, password }, undefined],
  ['public IdentityFile', { privateKey: publicKey, privateKeyDiscovered: true, agent }, undefined],
  ['inherited key', { privateKey, privateKeyDiscovered: true, password }, jump],
  ['jump IdentityFile with an explicit target key', { privateKey, agent }, { ...jump, privateKey: publicKey }],
] as const)('skips an unusable discovered %s', (_, config, hop) => {
  const call = options(config, hop);
  expect(call.privateKey).toBeUndefined();
  expect(call.passphrase).toBeUndefined();
  expect(call).toMatchObject('agent' in config ? { agent } : { password });
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping unusable SSH private key'));
});

it.each([
  ['explicit', { privateKey, agent }, undefined],
  ['only authentication method', { privateKey, privateKeyDiscovered: true }, undefined],
  ['unlocked file', { privateKey: keyFile, privateKeyDiscovered: true, agent, passphrase: password }, undefined],
  ['inherited explicit key', { privateKey, agent }, jump],
  ['jump passphrase', { privateKey: publicKey, agent, passphrase: 'other' }, { ...jump, privateKey: keyFile, passphrase: password }],
] as const)('passes the decoded private key to ssh2 for %s', (_, config, hop) => {
  const call = options(config, hop);
  expect(call.privateKey).toEqual(Buffer.from(keys.private));
  expect(call.passphrase).toBe('passphrase' in config ? password : undefined);
});
