import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliOptions } from '../cli-options.js';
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

const direct = ['--ssh-host=direct.example.com', '--ssh-user=myuser'];

function resolve(...flags: string[]) {
  return resolveSSHConfig(new CliOptions(flags));
}

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('SSH_')) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('SSH config and command-line overrides', () => {
  it('retains the discovered key until an explicit environment or CLI key overrides it', () => {
    vi.stubEnv('SSH_HOST', 'bastion');
    vi.stubEnv('SSH_KEY', '');
    vi.stubEnv('SSH_PASSPHRASE', '');
    expect(resolve()).toMatchObject({
      ssh_host: 'bastion.example.com', ssh_user: 'ubuntu', ssh_port: 2222, ssh_proxy_jump: 'gateway',
      ssh_key: realpathSync(join(ssh, 'key')), ssh_key_discovered: true, ssh_passphrase: undefined,
    });

    vi.stubEnv('SSH_USER', 'env-user');
    vi.stubEnv('SSH_PORT', '3333');
    vi.stubEnv('SSH_KEY', '~/env-key');
    vi.stubEnv('SSH_PASSPHRASE', 'env-passphrase');
    vi.stubEnv('SSH_PROXY_JUMP', 'env-jump');
    vi.stubEnv('SSH_KEEPALIVE_INTERVAL', '15');
    expect(resolve()).toMatchObject({
      ssh_user: 'env-user', ssh_port: 3333, ssh_key: join(home, 'env-key'), ssh_passphrase: 'env-passphrase',
      ssh_key_discovered: false, ssh_proxy_jump: 'env-jump', ssh_keepalive_interval: 15,
    });
    expect(resolve('--ssh-host=bastion', '--ssh-user=cli', '--ssh-port=22', '--ssh-key=~/key',
      '--ssh-passphrase=cli-passphrase', '--ssh-proxy-jump=none', '--ssh-keepalive-interval=0',
      '--ssh-keepalive-count-max=4')).toMatchObject({
      ssh_host: 'bastion.example.com', ssh_user: 'cli', ssh_port: 22,
      ssh_key: join(home, 'key'), ssh_passphrase: 'cli-passphrase', ssh_key_discovered: false,
      ssh_proxy_jump: 'none', ssh_keepalive_interval: 0, ssh_keepalive_count_max: 4,
    });
  });

  it('skips alias lookup for a direct hostname', () => {
    expect(resolve(...direct, '--ssh-password=mypass')).toMatchObject({
      ssh_host: 'direct.example.com', ssh_user: 'myuser', ssh_password: 'mypass',
    });
  });

  it.each([
    [['--ssh-host=unknown-host'], 'requires at least --ssh-host and --ssh-user'],
    [direct, 'requires either --ssh-password or --ssh-key'],
    [['--ssh-host=bastion', '--ssh-keepalive-interval=2147484'], 'Invalid value for ssh-keepalive-interval'],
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
    const config = resolve(...direct);
    expect(config?.ssh_user).toBe('myuser');
    expect(config?.ssh_password).toBeUndefined();
    expect(config?.ssh_key).toBeUndefined();
    vi.stubEnv('SSH_AUTH_SOCK', undefined);
    const explicit = resolve(...direct, '--ssh-agent=~/agent.sock');
    expect(explicit?.ssh_agent).toBe(join(home, 'agent.sock'));
  });

  it.each(['--ssh-agent', '--ssh-host-key-fingerprint'])('requires a value for %s', flag => {
    vi.spyOn(process, 'exit').mockImplementation(code => { throw new Error(`process.exit: ${code}`); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => resolve(...direct, '--ssh-password=mypass', flag)).toThrow('process.exit: 1');
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${flag} requires a value`));
  });
});
