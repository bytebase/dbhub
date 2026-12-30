import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import SSHConfig from 'ssh-config';
import {
  getDefaultSSHConfigPath, looksLikeSSHAlias, parseJumpHost, parseJumpHosts, parseSSHConfig,
  resolveJumpHosts, resolveSymlink,
} from '../ssh-config-parser.js';

describe('SSH config files', () => {
  let home: string;
  let config: string;

  beforeEach(() => {
    // Isolate both Host lookups and the fallback scan for ~/.ssh/id_*.
    home = mkdtempSync(join(tmpdir(), 'dbhub-ssh-config-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    mkdirSync(join(home, '.ssh'));
    config = getDefaultSSHConfigPath();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function key(name: string) {
    const path = join(home, '.ssh', name);
    writeFileSync(path, 'fixture');
    return realpathSync(path);
  }

  function parse(content: string, alias = 'db') {
    writeFileSync(config, content);
    return parseSSHConfig(alias, config);
  }

  it.each(['22oops', '22.5', '0', '65536'])('rejects invalid alias Port %s without falling back to 22', port => {
    writeFileSync(config, `Host db\n  User deploy\n  Port ${port}`);
    expect(() => parseSSHConfig('db', config)).toThrow(/SSH config Port/);
    expect(() => resolveJumpHosts('db', config)).toThrow(/SSH config Port/);
  });

  it.each([
    ['Host db\n  HostName 10.0.0.1\n  User deploy\n  Port 2222', { host: '10.0.0.1', username: 'deploy', port: 2222 }],
    ['Host db\n  User deploy', { host: 'db', username: 'deploy' }],
    ['Host d*\n  HostName %h.internal\n  User deploy', { host: 'db.internal', username: 'deploy' }],
    ['Host db\n  HostName 100%%.example.com\n  User deploy', { host: '100%.example.com', username: 'deploy' }],
    ['Host db\n  hostname db.example.com\n  user deploy\nHost *\n  HostName fallback\n  User nobody',
      { host: 'db.example.com', username: 'deploy' }],
    ['Host *\n  User deploy\n  Port 2222\nHost db\n  HostName 10.0.0.1',
      { host: '10.0.0.1', username: 'deploy', port: 2222 }],
    ['Host db\n  User deploy\n  ProxyJump a,admin@b:2222',
      { host: 'db', username: 'deploy', proxyJump: 'a,admin@b:2222' }],
    ['Host other\n  User deploy', null],
    ['Host db\n  HostName db.example.com', null],
  ])('applies matching directives from %j', (content, expected) => {
    expect(parse(content)).toEqual(expected);
  });

  it.each(['Hostname', 'lowercase', 'uppercase'])('normalizes %s keywords before matching', spelling => {
    const privateKey = key('id_db-key');
    const content = `Host db
  HostName db.example.com
  Port 2222
  IdentityFile ~/.ssh/missing
  IdentityFile ~/.ssh/id_%k
  HostKeyAlias db-key
  ProxyJump gateway
Match host db.example.com
  User ubuntu`.replace(/^( *)(\w+)/gm, (_, indent, keyword) => {
      if (spelling === 'Hostname') return indent + keyword.replace('HostName', 'Hostname');
      return indent + (spelling === 'lowercase' ? keyword.toLowerCase() : keyword.toUpperCase());
    });
    expect(parse(content)).toEqual({
      host: 'db.example.com', username: 'ubuntu', port: 2222, proxyJump: 'gateway',
      privateKey, privateKeyDiscovered: true,
    });
  });

  it('warns about unsupported ProxyCommand regardless of case', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    parse('Host db\n  User deploy\n  proxycommand nc %h %p');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ProxyCommand in SSH config is not supported'));
  });

  it.each([
    ['~/.ssh/explicit', 'explicit'],
    ['%d/.ssh/%r@%h', 'deploy@db.example.com'],
    ['~/.ssh/%n-%p-%u-100%%', `db-2222-${userInfo().username}-100%`],
    ['~/.ssh/%k_%l_%L_%i', `db-key_${hostname()}_${hostname().split('.')[0]}_${userInfo().uid}`],
  ])('expands IdentityFile %s', (path, name) => {
    const privateKey = key(name);
    expect(parse(`Host db
  HostName db.example.com
  User deploy
  Port 2222
  HostKeyAlias db-key
  IdentityFile ${path}`)).toMatchObject({ privateKey, privateKeyDiscovered: true });
  });

  it.each([
    ['IdentityFile ~/.ssh/first\n  IdentityFile ~/.ssh/second', 'first'],
    ['IdentityFile ~/.ssh/missing\nHost *\n  IdentityFile ~/.ssh/second', 'second'],
    ['IdentityFile ~/.ssh/missing', 'id_ed25519'],
    ['', 'id_ed25519'],
  ])('chooses the first existing identity before defaults for %j', (directives, expected) => {
    for (const name of ['id_ed25519', 'first', 'second']) key(name);
    expect(parse(`Host db\n  User deploy\n  ${directives}`)).toMatchObject({
      privateKey: realpathSync(join(home, '.ssh', expected)), privateKeyDiscovered: true,
    });
  });

  it.each([
    ['bastion.example.com', 'key-bastion.example.com'],
    ['alice@bastion:2222', 'key-bastion'],
    ['ssh://bastion', 'key-bastion'],
    ['ssh://alice@bastion:2222', 'key-bastion'],
    ['a@first:22,ssh://b@second:2200', 'key-second'],
    ['none', 'key-'],
    ['NONE', 'key-'],
    [undefined, 'key-'],
    ['ssh://bastion/path', 'fallback'],
  ])('expands %%j from the final hop in %s', (jump, expected) => {
    for (const name of ['key-', 'key-none', 'key-first', 'fallback', expected]) key(name);
    const result = parse(`Host db
  User deploy
  ${jump ? 'ProxyJump ' + jump : ''}
  IdentityFile ~/.ssh/key-%j
  IdentityFile ~/.ssh/fallback`);
    expect(result?.privateKey).toBe(realpathSync(join(home, '.ssh', expected)));
  });

  it('handles missing files and expands ~ even when the path does not exist', () => {
    expect(parseSSHConfig('db', config)).toBeNull();
    expect(resolveSymlink('~/missing')).toBe(join(home, 'missing'));
    expect(resolveJumpHosts('unknown', config)).toEqual([{ host: 'unknown', port: 22 }]);
  });

  it('reads config and identities through a symlinked directory', ({ skip }) => {
    const link = join(home, 'linked');
    try {
      symlinkSync(join(home, '.ssh'), link, 'dir');
    } catch (error) {
      if (['EPERM', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return skip();
      throw error;
    }
    const privateKey = key('key');
    writeFileSync(config, 'Host db\n  User deploy\n  IdentityFile ~/linked/key');
    expect(resolveSymlink(config)).toBe(realpathSync(config));
    expect(resolveSymlink(join(link, 'config'))).toBe(realpathSync(config));
    expect(parseSSHConfig('db', join(link, 'config'))).toMatchObject({ username: 'deploy', privateKey });
  });

  it.each([
    ['bastion', 'ubuntu', 2200],
    ['ssh://bastion', 'ubuntu', 2200],
    ['admin@bastion', 'admin', 2200],
    ['bastion:2022', 'ubuntu', 2022],
    ['bastion:22', 'ubuntu', 22],
    ['ssh://admin@bastion:22/', 'admin', 22],
  ])('applies explicit user and port overrides for %s', (token, username, port) => {
    const privateKey = key('jump');
    writeFileSync(config, 'Host bastion\n  HostName jump.example.com\n  User ubuntu\n  Port 2200\n  IdentityFile ~/.ssh/jump');
    expect(resolveJumpHosts(token, config)).toEqual([{ host: 'jump.example.com', username, port, privateKey }]);
  });

  it('allows a jump alias to inherit the username and use the alias as its host', () => {
    const privateKey = key('jump');
    writeFileSync(config, 'Host bastion\n  Port 2200\n  IdentityFile ~/.ssh/jump');
    expect(resolveJumpHosts('bastion', config)).toEqual([{ host: 'bastion', port: 2200, privateKey }]);
  });

  it('expands jump aliases and skips a key that needs a missing User', () => {
    const privateKey = key('bastion-eu.example.com.key');
    writeFileSync(config, `Host bastion-*
  HostName %h.example.com
  IdentityFile ~/.ssh/%r.key
  IdentityFile ~/.ssh/%h.key`);
    expect(resolveJumpHosts('bastion-eu', config)).toEqual([{ host: 'bastion-eu.example.com', port: 22, privateKey }]);
  });

  it('reads a nested chain once, allows shared ancestors and picks up later edits', () => {
    const read = vi.spyOn(SSHConfig, 'parse');
    writeFileSync(config, `Host gate
  HostName gateway.example.com
  User ubuntu
  Port 2200
Host a
  ProxyJump first.example.com,ssh://admin@gate:22/
Host b
  ProxyJump gate`);
    expect(resolveJumpHosts('a,b', config)).toEqual([
      { host: 'first.example.com', port: 22 },
      { host: 'gateway.example.com', username: 'admin', port: 22 },
      { host: 'a', port: 22 },
      { host: 'gateway.example.com', username: 'ubuntu', port: 2200 },
      { host: 'b', port: 22 },
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    writeFileSync(config, 'Host a\n  Port 2022');
    expect(resolveJumpHosts('a', config)).toEqual([{ host: 'a', port: 2022 }]);
  });

  it('detects a cycle in a nested jump chain', () => {
    writeFileSync(config, 'Host a\n  ProxyJump b\nHost b\n  ProxyJump a');
    expect(() => resolveJumpHosts('a', config)).toThrow(/cycle/i);
  });

  it('does not read the file for literal hosts', () => {
    const read = vi.spyOn(SSHConfig, 'parse');
    writeFileSync(config, 'Host *\n  User ignored');
    expect(resolveJumpHosts('bastion.example.com:2222', config)).toEqual([{ host: 'bastion.example.com', port: 2222 }]);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('looksLikeSSHAlias', () => {
  it.each(['myserver', 'dev-box', 'prod_server', 'face'])('accepts %s', host => {
    expect(looksLikeSSHAlias(host)).toBe(true);
  });
  it.each(['example.com', 'sub.example.com', 'my.local.dev', '192.168.1.1', '10.0.0.1', '::1', '2001:db8::1', '123'])(
    'skips %s', host => expect(looksLikeSSHAlias(host)).toBe(false)
  );
});

describe('parseJumpHost', () => {
  it.each([
    ['bastion.example.com', 'bastion.example.com', 22, undefined],
    ['bastion.example.com:2222', 'bastion.example.com', 2222, undefined],
    ['admin@bastion.example.com', 'bastion.example.com', 22, 'admin'],
    ['admin@bastion.example.com:2222', 'bastion.example.com', 2222, 'admin'],
    ['admin@[2001:db8::1]:2222', '2001:db8::1', 2222, 'admin'],
    ['ssh://bastion.example.com', 'bastion.example.com', 22, undefined],
    ['ssh://admin@bastion.example.com:2222', 'bastion.example.com', 2222, 'admin'],
    ['SSH://admin@[2001:db8::1]:2222/', '2001:db8::1', 2222, 'admin'],
    // Decode URI usernames exactly once and leave plain usernames literal.
    ['ssh://alice%40corp.example@bastion:2222', 'bastion', 2222, 'alice@corp.example'],
    ['ssh://alice%2540corp.example@bastion', 'bastion', 22, 'alice%40corp.example'],
    ['alice%40corp.example@bastion', 'bastion', 22, 'alice%40corp.example'],
    // Surrounding whitespace is trimmed
    ['  admin@bastion.example.com:2222  ', 'bastion.example.com', 2222, 'admin'],
    // A leading @ without a username is treated as part of the host form, not a user
    ['@bastion.example.com', 'bastion.example.com', 22, undefined],
    // Upper bound of the valid port range, hostname and IPv6
    ['host:65535', 'host', 65535, undefined],
    ['2001:db8::1', '2001:db8::1', 22, undefined],
    ['[::1]:8080', '::1', 8080, undefined],
    // The user name ends at the last @, as in OpenSSH
    ['alice@corp.example@bastion.example.com', 'bastion.example.com', 22, 'alice@corp.example'],
    ['alice@corp.example@bastion.example.com:2222', 'bastion.example.com', 2222, 'alice@corp.example'],
  ])('should parse %j', (input, host, port, username) => {
    expect(parseJumpHost(input)).toEqual({ host, port, username });
  });

  it.each([
    ['', /Jump host string cannot be empty/],
    ['   ', /Jump host string cannot be empty/],
    ['user@:22', /host cannot be empty/],
    ['@', /host cannot be empty/],
    [':22', /host cannot be empty/],
    ['host:22oops', /ProxyJump port/],
    ['host:', /ProxyJump port/],
    ['[::1]:22oops', /ProxyJump port/],
    ['[::1]:22.5', /ProxyJump port/],
    ['[::1]oops', /expected :port/],
    ['host:0', /ProxyJump port.*between 1 and 65535/],
    ['host:99999', /ProxyJump port.*between 1 and 65535/],
    ['[::1]:0', /ProxyJump port.*between 1 and 65535/],
    ['[2001:db8::1]:99999', /ProxyJump port.*between 1 and 65535/],
    ['[::1', /missing closing bracket/],
    ['user@[2001:db8::1', /missing closing bracket/],
    ['ssh://', /host cannot be empty/],
    ['ssh://bastion:65536/', /ProxyJump port/],
    ['ssh://bastion/path', /Invalid ProxyJump URI/],
    ['ssh://alice%ZZ@bastion', /Invalid percent-encoding in ProxyJump URI username/],
  ])('should throw for %j', (input, message) => {
    expect(() => parseJumpHost(input)).toThrow(message);
  });
});

describe('ProxyJump lists', () => {
  it.each(['', 'none', 'NONE', ' none ', ',,'])('ignores %j', chain => {
    expect(parseJumpHosts(chain)).toEqual([]);
    expect(resolveJumpHosts(chain, 'unused')).toEqual([]);
  });

  it.each([',', ' , ', ',,'])('parses multiple hosts separated by %j', separator => {
    expect(parseJumpHosts(`jump1.example.com${separator}admin@jump2.example.com:2222`)).toEqual([
      { host: 'jump1.example.com', port: 22 },
      { host: 'jump2.example.com', port: 2222, username: 'admin' },
    ]);
  });
});
