import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSSHConfig } from '../env.js';

const home = mkdtempSync(join(tmpdir(), 'dbhub-ssh-cli-'));
const ssh = join(home, '.ssh');
mkdirSync(ssh);
writeFileSync(join(ssh, 'key'), 'fixture');
writeFileSync(join(ssh, 'config'), `
Host bastion
  HostName bastion.example.com
  User ubuntu
  Port 2222
  IdentityFile ~/.ssh/key
  ProxyJump gateway
Host direct.example.com
  HostName ignored.example.com
  User ignored
`);

const argv = process.argv;
const direct = ['--ssh-host=direct.example.com', '--ssh-user=myuser'];

function resolve(...flags: string[]) {
  process.argv = ['node', 'index.js', ...flags];
  return resolveSSHConfig();
}

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('SSH_')) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('SSH config and command-line overrides', () => {
  it.each(['command line', 'environment'])('reads a Host alias from the %s', source => {
    if (source === 'environment') vi.stubEnv('SSH_HOST', 'bastion');
    const result = source === 'environment' ? resolve() : resolve('--ssh-host=bastion');
    expect(result?.config).toMatchObject({
      host: 'bastion.example.com', username: 'ubuntu', port: 2222, proxyJump: 'gateway',
      privateKey: realpathSync(join(ssh, 'key')), privateKeyDiscovered: true,
    });
    expect(result?.source).toContain("SSH config for host 'bastion'");
  });

  it('applies environment settings over the file and command-line settings over both', () => {
    vi.stubEnv('SSH_HOST', 'bastion');
    vi.stubEnv('SSH_USER', 'env-user');
    vi.stubEnv('SSH_PORT', '3333');
    vi.stubEnv('SSH_KEY', '~/env-key');
    vi.stubEnv('SSH_PROXY_JUMP', 'env-jump');
    vi.stubEnv('SSH_KEEPALIVE_INTERVAL', '15');
    expect(resolve()?.config).toMatchObject({
      username: 'env-user', port: 3333, privateKey: join(home, 'env-key'),
      privateKeyDiscovered: false, proxyJump: 'env-jump', keepaliveInterval: 15,
    });
    expect(resolve('--ssh-user=cli', '--ssh-port=22', '--ssh-key=~/key', '--ssh-proxy-jump=none',
      '--ssh-keepalive-interval=0', '--ssh-keepalive-count-max=4')?.config).toMatchObject({
      host: 'bastion.example.com', username: 'cli', port: 22,
      privateKey: join(home, 'key'), privateKeyDiscovered: false, proxyJump: 'none',
      keepaliveInterval: 0, keepaliveCountMax: 4,
    });
  });

  it('skips alias lookup for a direct hostname', () => {
    const result = resolve(...direct, '--ssh-password=mypass');
    expect(result?.config).toMatchObject({ host: 'direct.example.com', username: 'myuser', password: 'mypass' });
    expect(result?.source).not.toContain('SSH config');
  });

  it.each([
    [['--ssh-host=unknown-host'], 'requires at least --ssh-host and --ssh-user'],
    [direct, 'requires either --ssh-password or --ssh-key'],
    [['--ssh-host=bastion', '--ssh-keepalive-interval=-1'], 'Invalid value for ssh-keepalive-interval'],
  ] as const)('rejects incomplete or invalid options %j', (args, message) => {
    expect(() => resolve(...args)).toThrow(message);
  });

  it('names the environment variable for an invalid keepalive count', () => {
    vi.stubEnv('SSH_KEEPALIVE_COUNT_MAX', '1.5');
    expect(() => resolve('--ssh-host=bastion')).toThrow('Invalid value for SSH_KEEPALIVE_COUNT_MAX');
  });

  it('accepts an ambient agent and expands an explicit socket path', () => {
    vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock');
    const config = resolve(...direct)?.config;
    expect(config?.username).toBe('myuser');
    expect(config?.password).toBeUndefined();
    expect(config?.privateKey).toBeUndefined();
    vi.stubEnv('SSH_AUTH_SOCK', undefined);
    const explicit = resolve(...direct, '--ssh-agent=~/agent.sock');
    expect(explicit?.config.agent).toBe(join(home, 'agent.sock'));
    expect(explicit?.source).toContain('ssh-agent from command line');
  });

  it.each(['--ssh-agent', '--ssh-host-key-fingerprint'])('requires a value for %s', flag => {
    vi.spyOn(process, 'exit').mockImplementation(code => { throw new Error(`process.exit: ${code}`); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => resolve(...direct, '--ssh-password=mypass', flag)).toThrow('process.exit: 1');
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${flag} requires a value`));
  });
});
