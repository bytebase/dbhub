import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parseSSHConfig, looksLikeSSHAlias, resolveSymlink, parseJumpHost, parseJumpHosts, resolveJumpHosts } from '../ssh-config-parser.js';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, mkdirSync, realpathSync, unlinkSync } from 'fs';
import { tmpdir, homedir, hostname, userInfo } from 'os';
import { join } from 'path';

/**
 * Check if symlinks are supported on the current platform.
 * On Windows without admin rights, symlink creation will fail with EPERM.
 */
function checkSymlinkSupport(): boolean {
  const testDir = mkdtempSync(join(tmpdir(), 'symlink-check-'));
  const targetFile = join(testDir, 'target');
  const linkFile = join(testDir, 'link');

  try {
    writeFileSync(targetFile, 'test');
    symlinkSync(targetFile, linkFile);
    unlinkSync(linkFile);
    unlinkSync(targetFile);
    rmSync(testDir, { recursive: true });
    return true;
  } catch (error) {
    rmSync(testDir, { recursive: true, force: true });
    const e = error as NodeJS.ErrnoException;
    return !(e.code === 'EPERM' || e.code === 'ENOTSUP');
  }
}

// Check symlink support once at module load time
const symlinksSupported = checkSymlinkSupport();

// Point HOME (and USERPROFILE on Windows) at an empty fake home directory for
// every test in this file: parseSSHConfig falls back to scanning ~/.ssh/id_*
// when a host has no IdentityFile, so with the real home the results depend on
// whatever keys exist on the developer's machine. os.homedir() reads these env
// vars, so no module mocking is needed. (vi.spyOn(os, 'homedir') does NOT work
// here — ssh-config-parser.ts binds `homedir` via a named import, which the
// namespace spy cannot intercept.)
let fakeHome: string;
let savedHome: { HOME?: string; USERPROFILE?: string };

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'dbhub-fake-home-'));
  savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
});

afterEach(() => {
  for (const key of ['HOME', 'USERPROFILE'] as const) {
    if (savedHome[key] === undefined) delete process.env[key];
    else process.env[key] = savedHome[key];
  }
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('SSH Config Parser', () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    // Create a temporary directory for test config files
    tempDir = mkdtempSync(join(tmpdir(), 'dbhub-ssh-test-'));
    configPath = join(tempDir, 'config');
  });

  afterEach(() => {
    // Clean up temporary directory
    rmSync(tempDir, { recursive: true });
  });

  // Write `content` as the SSH config file and look `hostAlias` up in it.
  const parse = (hostAlias: string, content: string): ReturnType<typeof parseSSHConfig> => {
    writeFileSync(configPath, content);
    return parseSSHConfig(hostAlias, configPath);
  };

  describe('parseSSHConfig', () => {
    it('should parse basic SSH config', () => {
      const result = parse('myserver', `
Host myserver
  HostName 192.168.1.100
  User johndoe
  Port 2222
`);

      expect(result).toEqual({ host: '192.168.1.100', username: 'johndoe', port: 2222 });
    });

    it.each([
      ['Hostname', (keyword: string) => (keyword === 'HostName' ? 'Hostname' : keyword)],
      ['lower case', (keyword: string) => keyword.toLowerCase()],
      ['upper case', (keyword: string) => keyword.toUpperCase()],
    ])('should read keywords in any case: %s', (_, spell) => {
      const missingPath = join(tempDir, 'id_missing');
      const identityPath = join(tempDir, 'id_bastion.example.com');
      writeFileSync(identityPath, 'fake-key');
      const spelled = `
Host bastion
  HostName bastion.example.com
  Port 2222
  IdentityFile ${missingPath}
  IdentityFile ${tempDir}/id_%k
  HostKeyAlias bastion.example.com
  ProxyJump jump.example.com

Match host bastion.example.com
  User ubuntu
`.replace(/^( *)(\w+)/gm, (_line, indent: string, keyword: string) => indent + spell(keyword));

      expect(parse('bastion', spelled)).toEqual({
        host: 'bastion.example.com',
        port: 2222,
        username: 'ubuntu',
        privateKey: realpathSync(identityPath),
        privateKeyDiscovered: true,
        proxyJump: 'jump.example.com',
      });
    });

    it('should use the first value when stanzas spell a keyword differently', () => {
      const result = parse('db', `
Host db
  hostname db.example.com
  user deploy

Host *
  HostName fallback.example.com
  User nobody
`);

      expect(result).toEqual({ host: 'db.example.com', username: 'deploy' });
    });

    it('should warn about a ProxyCommand in any case', () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        parse('db', `
Host db
  User deploy
  proxycommand nc %h %p
`);

        expect(log).toHaveBeenCalledWith(expect.stringContaining('ProxyCommand in SSH config is not supported'));
      } finally {
        log.mockRestore();
      }
    });

    it('should use the first of several identity files and mark it as discovered', () => {
      const identityPath1 = join(tempDir, 'id_rsa');
      const identityPath2 = join(tempDir, 'id_ed25519');
      writeFileSync(identityPath1, 'fake-key-1');
      writeFileSync(identityPath2, 'fake-key-2');

      const result = parse('dev-server', `
Host dev-server
  HostName dev.example.com
  User developer
  IdentityFile ${identityPath1}
  IdentityFile ${identityPath2}
`);

      expect(result).toEqual({
        host: 'dev.example.com',
        username: 'developer',
        // Path is resolved to real path (e.g., on macOS /var -> /private/var)
        privateKey: realpathSync(identityPath1),
        // Marked so the tunnel can tell it from an explicitly configured key
        privateKeyDiscovered: true
      });
    });

    it('should pass over identity files that do not exist', () => {
      // A default key is present too, and must not win over a listed one
      mkdirSync(join(fakeHome, '.ssh'));
      writeFileSync(join(fakeHome, '.ssh', 'id_rsa'), 'fake-default-key');
      const sharedKeyPath = join(tempDir, 'id_shared');
      writeFileSync(sharedKeyPath, 'fake-shared-key');

      const result = parse('dev-server', `
Host dev-server
  HostName dev.example.com
  User developer
  IdentityFile ${join(tempDir, 'id_missing')}

Host *
  IdentityFile ${sharedKeyPath}
`);

      expect(result?.privateKey).toBe(realpathSync(sharedKeyPath));
      expect(result?.privateKeyDiscovered).toBe(true);
    });

    it('should expand %h in HostName to the host alias', () => {
      const result = parse('prod-db1', `
Host prod-*
  HostName %h.internal.example.com
  User deploy
`);

      expect(result?.host).toBe('prod-db1.internal.example.com');
    });

    it('should read %% in HostName as a literal percent sign', () => {
      const result = parse('percent', `
Host percent
  HostName 100%%.example.com
  User deploy
`);

      expect(result?.host).toBe('100%.example.com');
    });

    it('should handle wildcard patterns', () => {
      const result = parse('prod.example.com', `
Host *.example.com
  User defaultuser
  Port 2222

Host prod.example.com
  HostName 10.0.0.100
`);

      expect(result).toEqual({ host: '10.0.0.100', username: 'defaultuser', port: 2222 });
    });

    it('should use host alias as hostname if HostName not specified', () => {
      const result = parse('myalias', `
Host myalias
  User testuser
`);

      expect(result).toEqual({ host: 'myalias', username: 'testuser' });
    });

    it('should return null for non-existent host', () => {
      const result = parse('nonexistent', `
Host myserver
  HostName 192.168.1.100
  User johndoe
`);

      expect(result).toBeNull();
    });

    it('should return null if config file does not exist', () => {
      expect(parseSSHConfig('myserver', '/non/existent/path')).toBeNull();
    });

    it('should return null if required fields are missing', () => {
      const result = parse('incomplete', `
Host incomplete
  HostName 192.168.1.100
`);

      expect(result).toBeNull();
    });

    it('should handle tilde expansion in identity file', () => {
      // Key lives in the (fake) home directory and is referenced with ~/
      const mockKeyPath = join(fakeHome, 'mock_id_rsa');
      writeFileSync(mockKeyPath, 'fake-key');

      const result = parse('tilde-test', `
Host tilde-test
  HostName tilde.example.com
  User tildeuser
  IdentityFile ~/mock_id_rsa
`);

      // Path is resolved to real path (e.g., on macOS /var -> /private/var)
      expect(result?.privateKey).toBe(realpathSync(mockKeyPath));
    });

    it('should expand %d, %r and %h in identity file', () => {
      mkdirSync(join(fakeHome, '.ssh'));
      const keyPath = join(fakeHome, '.ssh', 'deploy@db.example.com');
      writeFileSync(keyPath, 'fake-key');

      const result = parse('db', `
Host db
  HostName db.example.com
  User deploy
  IdentityFile %d/.ssh/%r@%h
`);

      expect(result?.privateKey).toBe(realpathSync(keyPath));
    });

    it('should expand %n, %p, %u and %% in identity file', () => {
      const keyPath = join(tempDir, `db-2222-${userInfo().username}-100%`);
      writeFileSync(keyPath, 'fake-key');

      const result = parse('db', `
Host db
  HostName db.example.com
  User deploy
  Port 2222
  IdentityFile ${tempDir}/%n-%p-%u-100%%
`);

      expect(result?.privateKey).toBe(realpathSync(keyPath));
    });

    // What `ssh -G -o ProxyJump=<value> -o ControlPath=key-%j` prints (OpenSSH 10.5).
    it.each([
      ['bastion.example.com', 'key-bastion.example.com'],
      ['alice@bastion:2222', 'key-bastion'],
      ['ssh://bastion', 'key-bastion'],
      ['ssh://alice@bastion:2222', 'key-bastion'],
      // The hop that connects to the target is the last one
      ['a@first:22,ssh://b@second:2200', 'key-second'],
      ['none', 'key-'],
      ['NONE', 'key-'],
      [undefined, 'key-'],
      // Not a jump host ssh accepts: %j stays, and the entry is passed over
      ['ssh://bastion/path', 'fallback'],
    ])('should expand the jump host token for ProxyJump %s', (proxyJump, expected) => {
      for (const name of ['key-', 'key-none', 'key-first', 'fallback', expected]) {
        writeFileSync(join(tempDir, name), 'fake-key');
      }

      const result = parse('db', `
Host db
  HostName db.example.com
  User deploy
${proxyJump === undefined ? '' : `  ProxyJump ${proxyJump}`}
  IdentityFile ${tempDir}/key-%j
  IdentityFile ${tempDir}/fallback
`);

      expect(result?.privateKey).toBe(realpathSync(join(tempDir, expected)));
    });

    it('should expand %k, %l, %L and %i in identity file', () => {
      const localHost = hostname();
      const keyPath = join(tempDir, `db-key_${localHost}_${localHost.split('.')[0]}_${userInfo().uid}`);
      writeFileSync(keyPath, 'fake-key');

      const result = parse('db', `
Host db
  HostName db.example.com
  User deploy
  HostKeyAlias db-key
  IdentityFile ${tempDir}/%k_%l_%L_%i
`);

      expect(result?.privateKey).toBe(realpathSync(keyPath));
    });

    it('should fall back to a default ~/.ssh key when no IdentityFile is specified', () => {
      mkdirSync(join(fakeHome, '.ssh'));
      const defaultKeyPath = join(fakeHome, '.ssh', 'id_ed25519');
      writeFileSync(defaultKeyPath, 'fake-default-key');

      const result = parse('default-key-test', `
Host default-key-test
  HostName default.example.com
  User defaultkeyuser
`);

      expect(result?.privateKey).toBe(realpathSync(defaultKeyPath));
    });

    // The comma-separated chain is kept verbatim; resolveJumpHosts splits it
    it('should extract a multi-hop ProxyJump from SSH config', () => {
      const result = parse('multi-jump-target', `
Host multi-jump-target
  HostName 10.0.0.6
  User root
  ProxyJump jump1.example.com,admin@jump2.example.com:2222
`);

      expect(result).toEqual({
        host: '10.0.0.6',
        username: 'root',
        proxyJump: 'jump1.example.com,admin@jump2.example.com:2222'
      });
    });
  });

  describe('looksLikeSSHAlias', () => {
    it('should return true for simple hostnames', () => {
      expect(looksLikeSSHAlias('myserver')).toBe(true);
      expect(looksLikeSSHAlias('dev-box')).toBe(true);
      expect(looksLikeSSHAlias('prod_server')).toBe(true);
    });

    it('should return false for domains', () => {
      expect(looksLikeSSHAlias('example.com')).toBe(false);
      expect(looksLikeSSHAlias('sub.example.com')).toBe(false);
      expect(looksLikeSSHAlias('my.local.dev')).toBe(false);
    });

    it('should return false for IP addresses', () => {
      expect(looksLikeSSHAlias('192.168.1.1')).toBe(false);
      expect(looksLikeSSHAlias('10.0.0.1')).toBe(false);
      expect(looksLikeSSHAlias('::1')).toBe(false);
      expect(looksLikeSSHAlias('2001:db8::1')).toBe(false);
    });
  });

  describe('resolveSymlink', () => {
    it('should return the same path for regular files', () => {
      const filePath = join(tempDir, 'regular_file');
      writeFileSync(filePath, 'content');

      const result = resolveSymlink(filePath);
      expect(result).toBe(realpathSync(filePath));
    });

    it('should expand a tilde path even when the file does not exist', () => {
      expect(resolveSymlink('~/non/existent/path')).toBe(join(homedir(), 'non', 'existent', 'path'));
    });

    it.skipIf(!symlinksSupported)('should handle files within symlinked directories', () => {
      const targetDir = join(tempDir, 'ssh_target');
      const linkDir = join(tempDir, 'ssh_link');
      mkdirSync(targetDir);

      const configFile = join(targetDir, 'config');
      writeFileSync(configFile, 'Host test\n  User testuser\n');

      symlinkSync(targetDir, linkDir, 'dir');
      const linkedConfigPath = join(linkDir, 'config');
      const result = resolveSymlink(linkedConfigPath);
      expect(result).toBe(realpathSync(configFile));
    });
  });

  describe.skipIf(!symlinksSupported)('parseSSHConfig with symlinks', () => {
    it('should parse config from symlinked directory', () => {
      const targetDir = join(tempDir, 'ssh_real');
      const linkDir = join(tempDir, 'ssh_symlink');
      mkdirSync(targetDir);

      const configContent = `
Host symlink-test
  HostName symlink.example.com
  User symlinkuser
`;
      writeFileSync(join(targetDir, 'config'), configContent);

      symlinkSync(targetDir, linkDir, 'dir');
      const linkedConfigPath = join(linkDir, 'config');
      const result = parseSSHConfig('symlink-test', linkedConfigPath);
      expect(result).toEqual({
        host: 'symlink.example.com',
        username: 'symlinkuser'
      });
    });
  });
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
    ['host:0', /Invalid port number.*port must be between 1 and 65535/],
    ['host:99999', /Invalid port number.*port must be between 1 and 65535/],
    ['[::1]:0', /Invalid port number.*port must be between 1 and 65535/],
    ['[2001:db8::1]:99999', /Invalid port number.*port must be between 1 and 65535/],
    ['[::1', /missing closing bracket/],
    ['user@[2001:db8::1', /missing closing bracket/],
    ['ssh://', /host cannot be empty/],
    ['ssh://bastion:65536/', /Invalid port number/],
    ['ssh://bastion/path', /Invalid ProxyJump URI/],
    ['ssh://alice%ZZ@bastion', /Invalid percent-encoding in ProxyJump URI username/],
  ])('should throw for %j', (input, message) => {
    expect(() => parseJumpHost(input)).toThrow(message);
  });
});

describe('parseJumpHosts', () => {
  it('should parse multiple jump hosts', () => {
    expect(parseJumpHosts('jump1.example.com,admin@jump2.example.com:2222')).toEqual([
      { host: 'jump1.example.com', port: 22, username: undefined },
      { host: 'jump2.example.com', port: 2222, username: 'admin' },
    ]);
  });

  it.each([
    ['whitespace around commas', 'jump1.example.com , jump2.example.com'],
    ['empty segments', 'jump1.example.com,,jump2.example.com'],
  ])('should tolerate %s', (_label, proxyJump) => {
    expect(parseJumpHosts(proxyJump).map((hop) => hop.host)).toEqual(['jump1.example.com', 'jump2.example.com']);
  });

  it('should return empty array for an empty string or "none"', () => {
    expect(parseJumpHosts('')).toEqual([]);
    expect(parseJumpHosts('none')).toEqual([]);
    expect(parseJumpHosts('NONE')).toEqual([]);
  });
});

describe('resolveJumpHosts', () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dbhub-resolvejump-'));
    configPath = join(tempDir, 'config');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("resolves a ProxyJump alias to the bastion's real host/user/port/key (issue #347)", () => {
    const keyPath = join(tempDir, 'bastion_key');
    writeFileSync(keyPath, '-----BEGIN OPENSSH PRIVATE KEY-----\n');
    writeFileSync(configPath, `
Host mybastion
HostName bastion.example.com
User ubuntu
Port 2200
IdentityFile ${keyPath}

Host target-with-jump
HostName 10.0.0.5
User admin
ProxyJump mybastion
`);
    expect(resolveJumpHosts('mybastion', configPath)).toEqual([
      { host: 'bastion.example.com', port: 2200, username: 'ubuntu', privateKey: realpathSync(keyPath) },
    ]);
  });

  it('expands %h in a jump alias HostName to that alias', () => {
    writeFileSync(configPath, `
Host bastion-*
HostName %h.example.com
User ubuntu
`);
    expect(resolveJumpHosts('bastion-eu', configPath)).toEqual([
      { host: 'bastion-eu.example.com', port: 22, username: 'ubuntu' },
    ]);
  });

  it('expands tokens in a jump alias IdentityFile', () => {
    const keyPath = join(tempDir, 'bastion-eu.example.com.key');
    writeFileSync(keyPath, '-----BEGIN OPENSSH PRIVATE KEY-----\n');
    writeFileSync(configPath, `
Host bastion-*
HostName %h.example.com
IdentityFile ${tempDir}/%r.key
IdentityFile ${tempDir}/%h.key
`);
    // No User in the stanza: %r is left as is, so that entry is passed over.
    expect(resolveJumpHosts('bastion-eu', configPath)).toEqual([
      { host: 'bastion-eu.example.com', port: 22, privateKey: realpathSync(keyPath) },
    ]);
  });

  it('resolves a jump alias defining only Port/IdentityFile (no User, HostName falls back to the alias)', () => {
    const keyPath = join(tempDir, 'bastion_key');
    writeFileSync(keyPath, '-----BEGIN OPENSSH PRIVATE KEY-----\n');
    writeFileSync(configPath, `
Host bastion
Port 2200
IdentityFile ${keyPath}
`);
    const hops = resolveJumpHosts('bastion', configPath);
    // No HostName → OpenSSH uses the alias itself as the hostname.
    expect(hops).toEqual([{ host: 'bastion', port: 2200, privateKey: realpathSync(keyPath) }]);
    // No User in the stanza → username left undefined so the tunnel inherits the target's.
    expect(hops[0].username).toBeUndefined();
  });

  it('expands nested ProxyJump aliases in connection order (x -> a -> b)', () => {
    writeFileSync(configPath, `
Host x
HostName x.example.com
User xu
Host a
HostName a.example.com
User au
ProxyJump x
Host b
HostName b.example.com
User bu
`);
    const hops = resolveJumpHosts('a,b', configPath);
    expect(hops.map((h) => h.host)).toEqual(['x.example.com', 'a.example.com', 'b.example.com']);
  });

  it('throws on a ProxyJump cycle', () => {
    writeFileSync(configPath, `
Host a
HostName a.example.com
User au
ProxyJump b
Host b
HostName b.example.com
User bu
ProxyJump a
`);
    expect(() => resolveJumpHosts('a', configPath)).toThrow(/cycle/i);
  });

  it('passes through literal (non-alias) jump hosts unchanged', () => {
    writeFileSync(configPath, `Host unused\n  HostName u.example.com\n  User uu\n`);
    const hops = resolveJumpHosts('bastion.example.com:2222', configPath);
    expect(hops).toEqual([{ host: 'bastion.example.com', port: 2222, username: undefined }]);
  });

  it('lets an explicit :port on the token override the config Port (incl. :22)', () => {
    writeFileSync(configPath, `
Host mybastion
HostName bastion.example.com
User ubuntu
Port 2200
`);
    // No port on the token → use the alias's Port.
    expect(resolveJumpHosts('mybastion', configPath)[0].port).toBe(2200);
    // Explicit port on the token wins — including an explicit :22.
    expect(resolveJumpHosts('mybastion:2022', configPath)[0].port).toBe(2022);
    expect(resolveJumpHosts('mybastion:22', configPath)[0].port).toBe(22);
  });

  it('lets an explicit user@ on the token override the config User', () => {
    writeFileSync(configPath, `
Host mybastion
HostName bastion.example.com
User ubuntu
`);
    const hops = resolveJumpHosts('admin@mybastion', configPath);
    expect(hops[0].host).toBe('bastion.example.com');
    expect(hops[0].username).toBe('admin');
  });

  it('resolves URI aliases in a mixed chain and respects an explicit :22/', () => {
    writeFileSync(configPath, `
Host bastion
  HostName jump.example.com
  User ubuntu
  Port 2200
Host target
  User db
  ProxyJump gateway.example.com,ssh://admin@bastion:22/
`);
    expect(resolveJumpHosts('target', configPath)).toEqual([
      { host: 'gateway.example.com', port: 22 },
      { host: 'jump.example.com', username: 'admin', port: 22 },
      { host: 'target', username: 'db', port: 22 },
    ]);
    expect(resolveJumpHosts('ssh://bastion', configPath)).toEqual([
      { host: 'jump.example.com', username: 'ubuntu', port: 2200 },
    ]);
  });
});
