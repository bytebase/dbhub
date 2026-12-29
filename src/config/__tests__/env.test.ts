import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildDSNFromEnvParams,
  resolveDSN,
  resolveHost,
  resolveId,
  resolveOracleThick,
  resolveTransport,
  resolveSourceConfigs,
} from '../env.js';
import { loadTomlConfig } from '../toml-loader.js';
import { buildSqliteDSN } from '../../utils/sqlite-dsn.js';

// Mock toml-loader to prevent it from loading dbhub.toml during tests
vi.mock('../toml-loader.js', () => ({
  loadTomlConfig: vi.fn(() => null),
}));

// Make dotenv a no-op by default so tests never pick up a real .env/.env.local
// from the developer's working copy (loadEnvFiles also checks the package root,
// so chdir alone can't isolate it). The one test that genuinely exercises .env
// loading flips `dotenvState.passthrough` to use the real implementation.
const dotenvState = vi.hoisted(() => ({ passthrough: false }));
vi.mock('dotenv', async (importOriginal) => {
  // dotenv is CommonJS: under esModuleInterop its exports are the default import
  const actual = await importOriginal<{ default: typeof import('dotenv') }>();
  return {
    default: {
      ...actual.default,
      config: (options?: Parameters<typeof actual.default.config>[0]) =>
        dotenvState.passthrough ? actual.default.config(options) : { parsed: {} },
    },
  };
});

describe('Environment Configuration Tests', () => {
  // Store original env/argv values to restore after tests
  const originalEnv = { ...process.env };
  const originalArgv = process.argv;

  // Baseline for the non-SQLite env-var path; individual tests override one key.
  const baseEnv = {
    DB_TYPE: 'postgres',
    DB_HOST: 'localhost',
    DB_USER: 'user',
    DB_PASSWORD: 'pass',
    DB_NAME: 'db',
  };

  // process.exit throws instead of exiting, so a test can observe a fatal
  // startup error; what was printed before it is on errorSpy.
  let exitSpy: MockInstance;
  let errorSpy: MockInstance;

  beforeEach(() => {
    // Clear relevant environment variables before each test
    delete process.env.DB_TYPE;
    delete process.env.DB_HOST;
    delete process.env.DB_PORT;
    delete process.env.DB_USER;
    delete process.env.DB_PASSWORD;
    delete process.env.DB_NAME;
    delete process.env.DSN;
    delete process.env.ID;
    process.argv = ['node', 'script.js'];
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit: ${code}`);
    }) as never);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    // Restore original environment
    process.env = { ...originalEnv };
    process.argv = originalArgv;
    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  describe('individual database environment variables', () => {
    it.each([
      ['postgres', 'postgres', 5432],
      ['postgresql', 'postgres', 5432],
      ['POSTGRES', 'postgres', 5432],
      ['mysql', 'mysql', 3306],
      ['mariadb', 'mariadb', 3306],
      ['sqlserver', 'sqlserver', 1433],
      ['oracle', 'oracle', 1521],
      ['clickhouse', 'clickhouse', 8123],
      ['mongodb', 'mongodb', 27017],
      ['redis', 'redis', 6379],
    ])(
      'should build DB_TYPE=%s as a %s:// DSN with default port %i when DB_PORT is not set',
      async (type, protocol, port) => {
        const database = type === 'redis' ? '0' : 'mydb';
        Object.assign(process.env, baseEnv, { DB_TYPE: type, DB_NAME: database });
        const result = await resolveSourceConfigs();
        expect(result!.sources[0]).toMatchObject({
          type: protocol,
          port,
          dsn: `${protocol}://user:pass@localhost:${port}/${database}`,
        });
      }
    );

    it('should use custom port when provided', () => {
      Object.assign(process.env, baseEnv, { DB_PORT: '9999' });

      const result = buildDSNFromEnvParams();

      expect(result?.dsn).toBe('postgres://user:pass@localhost:9999/db');
    });

    it('should bracket an IPv6 DB_HOST', () => {
      Object.assign(process.env, baseEnv, { DB_HOST: '::1' });

      expect(buildDSNFromEnvParams()?.dsn).toBe('postgres://user:pass@[::1]:5432/db');
    });

    it.each([
      ['with only DB_TYPE and DB_NAME', { DB_NAME: '/path/to/database.db' }, 'sqlite:///path/to/database.db'],
      ['with special characters in the file path', { DB_NAME: '/tmp/test_db@#$.db' }, 'sqlite:///tmp/test_db@#$.db'],
      // An inherited DB_PORT used to skip the SQLite branch and produce
      // `sqlite://user:pass@host:5432/shop.db`.
      [
        'ignoring DB_HOST, DB_PORT and credentials left in the environment',
        { DB_NAME: '/path/to/database.db', DB_HOST: 'localhost', DB_PORT: '5432', DB_USER: 'postgres', DB_PASSWORD: 'secret' },
        'sqlite:///path/to/database.db',
      ],
    ])('should build SQLite DSN %s', (_label, env, dsn) => {
      Object.assign(process.env, { DB_TYPE: 'sqlite' }, env);

      expect(buildDSNFromEnvParams()).toEqual({ dsn, source: 'individual environment variables' });
    });

    it('should resolve a relative SQLite DB_NAME against the working directory', () => {
      process.env.DB_TYPE = 'sqlite';
      process.env.DB_NAME = 'data/app.db';

      const result = buildDSNFromEnvParams();

      // Was `sqlite:///data/app.db`, i.e. /data/app.db at the filesystem root
      expect(result?.dsn).toBe(buildSqliteDSN(path.resolve(process.cwd(), 'data', 'app.db')));
    });

    it.each([
      ['DB_PASSWORD', 'test@pass:with/special#chars&more=special',
        'postgres://user:test%40pass%3Awith%2Fspecial%23chars%26more%3Dspecial@localhost:5432/db'],
      ['DB_USER', 'user@domain.com', 'postgres://user%40domain.com:pass@localhost:5432/db'],
      ['DB_NAME', 'my-db@test', 'postgres://user:pass@localhost:5432/my-db%40test'],
      // Cyrillic characters
      ['DB_NAME', 'тест_база_данных',
        'postgres://user:pass@localhost:5432/%D1%82%D0%B5%D1%81%D1%82_%D0%B1%D0%B0%D0%B7%D0%B0_%D0%B4%D0%B0%D0%BD%D0%BD%D1%8B%D1%85'],
    ])('should percent-encode special characters in %s=%s', (key, raw, dsn) => {
      Object.assign(process.env, baseEnv, { [key]: raw });

      const result = buildDSNFromEnvParams();

      expect(result?.dsn).toBe(dsn);
    });

    it.each([
      ['DB_USER, DB_PASSWORD and DB_NAME are missing for a non-SQLite database',
        { DB_TYPE: 'postgres', DB_HOST: 'localhost' }],
      ['DB_TYPE is missing', { DB_HOST: 'localhost', DB_USER: 'user', DB_PASSWORD: 'pass', DB_NAME: 'db' }],
      ['DB_PASSWORD is empty (required field)', { ...baseEnv, DB_PASSWORD: '' }],
      ['SQLite is missing DB_NAME', { DB_TYPE: 'sqlite' }],
    ])('should return null when %s', (_label, env) => {
      Object.assign(process.env, env);

      const result = buildDSNFromEnvParams();

      expect(result).toBeNull();
    });

    it.each(['db2', 'constructor', 'rediss', 'mongodb+srv'])('rejects DB_TYPE=%s', (type) => {
      Object.assign(process.env, baseEnv, { DB_TYPE: type });
      expect(() => buildDSNFromEnvParams()).toThrow(`Unsupported DB_TYPE: ${type}. Supported types: postgres`);
    });
  });

  describe('resolveDSN integration with individual parameters', () => {
    it('should use DSN when both DSN and individual parameters are provided', () => {
      process.env.DSN = 'postgres://direct:dsn@localhost:5432/directdb';
      Object.assign(process.env, baseEnv, { DB_TYPE: 'mysql' });

      const result = resolveDSN();

      expect(result).toEqual({
        dsn: 'postgres://direct:dsn@localhost:5432/directdb',
        source: 'environment variable'
      });
    });

    it('should fall back to individual parameters when DSN is not provided', () => {
      Object.assign(process.env, baseEnv);

      const result = resolveDSN();

      expect(result).toEqual({
        dsn: 'postgres://user:pass@localhost:5432/db',
        source: 'individual environment variables'
      });
    });

    it('should return null when neither DSN nor complete individual parameters are provided', () => {
      process.env.DB_TYPE = 'postgres';
      process.env.DB_HOST = 'localhost';
      // Missing required parameters

      const result = resolveDSN();

      expect(result).toBeNull();
    });
  });

  describe('resolveSourceConfigs with a DSN', () => {
    it.each([
      ['postgres://user:my@pass:word@localhost:5432/testdb', 'postgres'],
      ['postgresql://localhost/db', 'postgres'],
      ['mongodb+srv://cluster.example.com/shop', 'mongodb'],
      ['redis://localhost:6379/1', 'redis'],
      ['rediss://cache.example.com/0', 'redis'],
    ])('preserves %s and resolves its canonical type', async (dsn, type) => {
      process.env.DSN = dsn;
      const result = await resolveSourceConfigs();
      expect(result!.sources).toMatchObject([{ dsn, type }]);
    });

    it('accepts a MongoDB seed list on the command line', async () => {
      const dsn = 'mongodb://u:p@a:27017,b:27017/shop?replicaSet=rs0';
      process.argv = ['node', 'test', '--dsn', dsn];
      const result = await resolveSourceConfigs();
      expect(result!.sources[0]).toMatchObject({
        id: 'default', type: 'mongodb', host: 'a:27017,b:27017', database: 'shop', user: 'u', dsn,
      });
    });

    it('should not leak the password when the DSN is malformed', async () => {
      // A scheme-less DSN fails SafeURL parsing; the resulting fatal error is
      // printed to stderr, so the raw value must never be interpolated into it.
      process.argv = ['node', 'script.js', '--dsn=user:hunter2@localhost/db'];

      let message = '';
      try {
        await resolveSourceConfigs();
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toMatch(/Invalid DSN format/);
      expect(message).toContain('<redacted DSN>');
      expect(message).not.toContain('hunter2');
    });
  });

  describe('resolveSourceConfigs with an SSH tunnel', () => {
    const sshArgs = [
      '--dsn=postgres://user:pass@db.internal:5432/app',
      '--ssh-host=target.internal',
      '--ssh-user=ubuntu',
      '--ssh-password=secret',
    ];

    it('should carry --ssh-proxy-jump onto the source', async () => {
      process.argv = ['node', 'script.js', ...sshArgs, '--ssh-proxy-jump=bastion.example.com'];

      const result = await resolveSourceConfigs();

      expect(result!.sources[0]).toMatchObject({
        ssh_host: 'target.internal',
        ssh_proxy_jump: 'bastion.example.com',
      });
    });

    it('should carry SSH_PROXY_JUMP onto the source', async () => {
      process.argv = ['node', 'script.js', ...sshArgs];
      process.env.SSH_PROXY_JUMP = 'jump1.example.com,admin@jump2.example.com:2222';

      const result = await resolveSourceConfigs();

      expect(result!.sources[0].ssh_proxy_jump).toBe('jump1.example.com,admin@jump2.example.com:2222');
    });

    it('should carry --ssh-host-key-fingerprint onto the source in canonical form', async () => {
      process.argv = [
        'node',
        'script.js',
        ...sshArgs,
        '--ssh-host-key-fingerprint=SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo=',
      ];

      const result = await resolveSourceConfigs();

      expect(result!.sources[0].ssh_host_key_fingerprint).toBe('SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo');
    });

    it('should carry SSH_HOST_KEY_FINGERPRINT onto the source', async () => {
      process.argv = ['node', 'script.js', ...sshArgs];
      process.env.SSH_HOST_KEY_FINGERPRINT =
        'SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo,SHA256:uHtki2pkZT4d2BuULczrQG9tX+r2jFENlykATFpBKFY';

      const result = await resolveSourceConfigs();

      expect(result!.sources[0].ssh_host_key_fingerprint).toBe(
        'SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo,SHA256:uHtki2pkZT4d2BuULczrQG9tX+r2jFENlykATFpBKFY'
      );
    });

    it('should reject a malformed --ssh-host-key-fingerprint', async () => {
      process.argv = ['node', 'script.js', ...sshArgs, '--ssh-host-key-fingerprint=MD5:16:27:ac:a5'];

      await expect(resolveSourceConfigs()).rejects.toThrow('Invalid SSH host key fingerprint');
    });

    // An exported but empty variable (e.g. a deployment secret that failed to
    // inject) must fail instead of silently leaving the tunnel unverified.
    it.each(['', '   ', ','])('should reject SSH_HOST_KEY_FINGERPRINT=%j', async (value) => {
      process.argv = ['node', 'script.js', ...sshArgs];
      process.env.SSH_HOST_KEY_FINGERPRINT = value;

      await expect(resolveSourceConfigs()).rejects.toThrow('Expected at least one SSH host key fingerprint');
    });

    it('should ignore an empty SSH_HOST_KEY_FINGERPRINT when no SSH tunnel is configured', async () => {
      process.argv = ['node', 'script.js', '--dsn=postgres://user:pass@db.internal:5432/app'];
      process.env.SSH_HOST_KEY_FINGERPRINT = '';

      const result = await resolveSourceConfigs();

      expect(result!.sources[0].ssh_host).toBeUndefined();
      expect(result!.sources[0].ssh_host_key_fingerprint).toBeUndefined();
    });
  });

  describe('removed READONLY / MAX_ROWS settings', () => {
    it.each([
      ['READONLY', 'true', 'readonly = true'],
      ['READONLY', 'false', 'readonly = true'],
      ['MAX_ROWS', '100', 'max_rows = 1000'],
    ])('should reject an exported %s=%s even when no .env file is loaded', async (name, value, tomlLine) => {
      // --dsn resolves the source before any .env file is looked for, which
      // used to skip the check and start the server writable.
      process.argv = ['node', 'script.js', '--dsn=sqlite:///:memory:'];
      process.env[name] = value;

      await expect(resolveSourceConfigs()).rejects.toThrow('process.exit: 1');

      const output = errorSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain(`${name} environment variable is no longer supported`);
      expect(output).toContain(tomlLine);
    });

    it.each([
      ['--readonly', '--readonly flag', 'readonly = true'],
      ['--max-rows=100', '--max-rows flag', 'max_rows = 1000'],
    ])('should reject the %s flag', async (flag, label, tomlLine) => {
      process.argv = ['node', 'script.js', '--dsn=sqlite:///:memory:', flag];

      await expect(resolveSourceConfigs()).rejects.toThrow('process.exit: 1');

      const output = errorSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain(`${label} is no longer supported`);
      expect(output).toContain(tomlLine);
    });
  });

  describe('resolveSourceConfigs with a SQLite DSN', () => {
    it.each([
      ['sqlite:///./shop.db'],
      ['sqlite://./shop.db'],
      ['sqlite://shop.db'],
    ])('should resolve the relative path in %s against the working directory', async (dsn) => {
      process.argv = ['node', 'script.js', `--dsn=${dsn}`];
      const expected = path.resolve(process.cwd(), 'shop.db');

      const result = await resolveSourceConfigs();

      // The source carries the absolute path, so the startup table and API
      // responses name the file that is actually opened.
      expect(result!.sources[0]).toMatchObject({
        type: 'sqlite',
        dsn: buildSqliteDSN(expected),
        database: expected,
      });
    });

    it('should leave an absolute path and the in-memory database alone', async () => {
      process.argv = ['node', 'script.js', '--dsn=sqlite:///var/lib/app.db'];
      expect((await resolveSourceConfigs())!.sources[0].dsn).toBe('sqlite:///var/lib/app.db');

      process.argv = ['node', 'script.js', '--dsn=sqlite:///:memory:'];
      expect((await resolveSourceConfigs())!.sources[0].dsn).toBe('sqlite:///:memory:');
    });

    it('should reject a DSN that names no file', async () => {
      process.argv = ['node', 'script.js', '--dsn=sqlite://'];

      await expect(resolveSourceConfigs()).rejects.toThrow(/Invalid SQLite DSN.*does not name a database file/);
    });
  });

  describe('resolveId', () => {
    it('should return null when ID is not provided', () => {
      expect(resolveId()).toBeNull();
    });

    it('should resolve ID from environment variable', () => {
      process.env.ID = 'staging-db-01';

      expect(resolveId()).toEqual({ id: 'staging-db-01', source: 'environment variable' });
    });
  });

  describe('resolveHost', () => {
    const DEFAULT = { host: '0.0.0.0', source: 'default' };
    const fromEnv = (host: string) => ({ host, source: 'environment variable' });
    const fromCli = (host: string) => ({ host, source: 'command line argument' });

    beforeEach(() => {
      delete process.env.HOST;
      delete process.env.DBHUB_HOST;
    });

    it.each([
      ['defaults to 0.0.0.0 when nothing is set', {}, [], DEFAULT],
      ['reads DBHUB_HOST from the environment variable', { DBHUB_HOST: '127.0.0.1' }, [], fromEnv('127.0.0.1')],
      ['ignores the generic HOST env var to avoid shell/CI collisions', { HOST: 'my-laptop.local' }, [], DEFAULT],
      // Without trimming, Node's listen() would be handed "   " verbatim and
      // fail with an obscure bind error. Consistent with the `--host` flag
      // validation, treat blank-after-trim (empty or whitespace-only) as
      // "not set" rather than silently misconfigured.
      ['treats a blank (empty or whitespace-only) DBHUB_HOST as unset and falls back to default',
        { DBHUB_HOST: '   ' }, [], DEFAULT],
      ['trims surrounding whitespace from DBHUB_HOST env var', { DBHUB_HOST: '  127.0.0.1  ' }, [], fromEnv('127.0.0.1')],
      ['reads --host from command line arguments (equals form)', {}, ['--host=10.0.0.5'], fromCli('10.0.0.5')],
      ['reads --host from command line arguments (space form)', {}, ['--host', '192.168.1.10'], fromCli('192.168.1.10')],
      ['prefers --host over DBHUB_HOST environment variable',
        { DBHUB_HOST: '0.0.0.0' }, ['--host=127.0.0.1'], fromCli('127.0.0.1')],
      ['trims surrounding whitespace from --host CLI value', {}, ['--host=  127.0.0.1  '], fromCli('127.0.0.1')],
      // Intentionally not validated here: node's listen() rejects it later.
      ['passes through an explicit --host=true without erroring', {}, ['--host=true'], fromCli('true')],
    ])('%s', (_label, env, argv, expected) => {
      Object.assign(process.env, env);
      process.argv = ['node', 'script.js', ...argv];

      const result = resolveHost();

      expect(result).toEqual(expected);
    });

    describe('--host requires a value', () => {
      it.each([
        ['--host is provided without a value', ['--host']],
        ['--host is followed by another flag', ['--host', '--port=8080']],
        ['--host= is provided with an empty value', ['--host=']],
        ['--host= is followed by another flag', ['--host=', '--port=8080']],
        // `--host= 127.0.0.1` is not the same as `--host=127.0.0.1`: the token
        // is literally the empty string. parseCommandLineArgs has already been
        // observed to bind the positional that follows to --host, silently
        // accepting what the user almost certainly did not intend.
        [
          '--host= is present even if a non-flag token follows (empty value, no concatenation)',
          ['--host=', '127.0.0.1'],
        ],
        // With an early break in the argv scan, only the first --host is
        // inspected — a later duplicate bare --host sneaks through even though
        // it has no value and the user's intent is ambiguous.
        [
          'a later bare --host appears after an earlier valid --host',
          ['--host', '127.0.0.1', '--host'],
        ],
        // Shells can pass a quoted whitespace value through to argv, e.g.
        //   --host="   "
        // The env var path already rejects this; the CLI path should match
        // so the user gets the same friendly error instead of an opaque
        // listen() failure.
        ['--host value is whitespace-only (quoted)', ['--host=   ']],
      ])('exits when %s', (_label, argv) => {
        process.argv = ['node', 'script.js', ...argv];

        expect(() => resolveHost()).toThrow('process.exit: 1');
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--host requires a value'));
      });
    });
  });

  describe('resolveTransport', () => {
    beforeEach(() => {
      delete process.env.TRANSPORT;
    });

    it.each([
      ['--transport in any case', {}, ['--transport', 'HTTP'], 'http'],
      ['TRANSPORT in any case', { TRANSPORT: 'Http' }, [], 'http'],
      // TRANSPORT is a generic name, so another program's value is not an error
      ['an unrecognized TRANSPORT as stdio', { TRANSPORT: 'smtp' }, [], 'stdio'],
    ])('reads %s', (_label, env, argv, type) => {
      Object.assign(process.env, env);
      process.argv = ['node', 'script.js', ...argv];

      expect(resolveTransport().type).toBe(type);
    });

    it.each([
      ['an unknown value', ['--transport=streamable-http']],
      ['no value', ['--transport']],
    ])('exits when --transport has %s', (_label, argv) => {
      process.argv = ['node', 'script.js', ...argv];

      expect(() => resolveTransport()).toThrow('process.exit: 1');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --transport value'));
    });
  });

  describe('resolveOracleThick', () => {
    const THIN = { thick: false, source: 'default' };
    const fromEnv = (thick: boolean) => ({ thick, source: 'environment variable' });
    const fromCli = (thick: boolean) => ({ thick, source: 'command line argument' });

    beforeEach(() => {
      delete process.env.DBHUB_ORACLE_THICK;
    });

    it.each([
      ['defaults to Thin mode when nothing is set', {}, [], THIN],
      ['reads DBHUB_ORACLE_THICK=true', { DBHUB_ORACLE_THICK: 'true' }, [], fromEnv(true)],
      ['reads DBHUB_ORACLE_THICK=false', { DBHUB_ORACLE_THICK: 'false' }, [], fromEnv(false)],
      // `=== "true"` used to leave these in Thin mode with no hint as to why.
      ['ignores letter case and surrounding whitespace', { DBHUB_ORACLE_THICK: ' TRUE ' }, [], fromEnv(true)],
      ['accepts DBHUB_ORACLE_THICK=1', { DBHUB_ORACLE_THICK: '1' }, [], fromEnv(true)],
      ['accepts DBHUB_ORACLE_THICK=0', { DBHUB_ORACLE_THICK: '0' }, [], fromEnv(false)],
      ['treats a blank DBHUB_ORACLE_THICK as unset', { DBHUB_ORACLE_THICK: '  ' }, [], THIN],
      ['reads a bare --oracle-thick', {}, ['--oracle-thick'], fromCli(true)],
      ['reads a bare --oracle-thick followed by another flag', {}, ['--oracle-thick', '--demo'], fromCli(true)],
      ['reads --oracle-thick=true', {}, ['--oracle-thick=true'], fromCli(true)],
      ['lets --oracle-thick=false override the environment variable',
        { DBHUB_ORACLE_THICK: 'true' }, ['--oracle-thick=false'], fromCli(false)],
    ])('%s', (_label, env, argv, expected) => {
      Object.assign(process.env, env);
      process.argv = ['node', 'script.js', ...argv];

      expect(resolveOracleThick()).toEqual(expected);
    });

    // Falling back to Thin mode here would surface only as the NJS-533 the
    // setting exists to fix.
    it.each([
      ['DBHUB_ORACLE_THICK', { DBHUB_ORACLE_THICK: 'yes' }, []],
      ['--oracle-thick', {}, ['--oracle-thick=thick']],
      // A stray positional is bound as the flag's value, not silently dropped.
      ['--oracle-thick', {}, ['--oracle-thick', 'oracle://app@db/FREEPDB1']],
      // An empty assignment is not the bare flag, wherever it sits; the parser
      // alone cannot tell them apart.
      ['--oracle-thick', {}, ['--oracle-thick=']],
      ['--oracle-thick', { DBHUB_ORACLE_THICK: 'false' }, ['--oracle-thick=', '--dsn=oracle://app@db/PROD']],
      ['--oracle-thick', {}, ['--oracle-thick=', 'true']],
      ['--oracle-thick', {}, ['--oracle-thick=  ']],
    ])('throws on an unrecognized %s value', (label, env, argv) => {
      Object.assign(process.env, env);
      process.argv = ['node', 'script.js', ...argv];

      expect(() => resolveOracleThick()).toThrow(`Invalid value for ${label}`);
    });
  });

  describe('resolveSourceConfigs TOML/DSN conflict', () => {
    const originalCwd = process.cwd();
    let tempDir: string;
    let configPath: string;

    beforeEach(() => {
      // Run from an empty directory so an ambient .env cannot reach the
      // .env-before-TOML load that --config now triggers.
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toml-dsn-conflict-'));
      configPath = path.join(tempDir, 'dbhub.toml');
      process.chdir(tempDir);
      // --config is the only way TOML gets loaded, so it has to be present for
      // the mocked loadTomlConfig() to stand for a state reachable at runtime.
      process.argv = ['node', 'script.js', '--config', configPath];
      vi.mocked(loadTomlConfig).mockReturnValue({
        sources: [{ id: 'db1', type: 'sqlite', dsn: 'sqlite://a.db' }],
        source: 'dbhub.toml',
      } as any);
    });

    afterEach(() => {
      process.chdir(originalCwd);
      fs.rmSync(tempDir, { recursive: true, force: true });
      vi.mocked(loadTomlConfig).mockReturnValue(null);
    });

    it('rejects a --dsn flag supplied alongside TOML config', async () => {
      process.argv = ['node', 'script.js', '--config', configPath, '--dsn=sqlite://:memory:'];

      await expect(resolveSourceConfigs()).rejects.toThrow(
        /The --dsn flag cannot be used with TOML configuration \(dbhub.toml\)/
      );
    });

    it('allows a DSN env var alongside TOML config', async () => {
      // TOML interpolation reads process.env, so `dsn = "${DSN}"` in the config
      // file is a supported way to keep credentials out of it. An exported DSN
      // (or DB_* vars) is config material for TOML, not a competing
      // single-database setup — only the --dsn flag is checked.
      process.env.DSN = 'postgres://user:pass@localhost:5432/mydb';

      await expect(resolveSourceConfigs()).resolves.toMatchObject({
        source: 'dbhub.toml',
      });
    });

    it('loads .env before TOML config so ${VAR} interpolation can resolve', async () => {
      // interpolateEnvVars() reads process.env, so the file has to be loaded
      // before the TOML is parsed for `dsn = "${DSN}"` to resolve.
      fs.writeFileSync(path.join(tempDir, '.env'), 'DSN_FROM_ENV_FILE=sqlite://interpolated.db\n');
      dotenvState.passthrough = true;

      // Capture what the env var looked like at the moment the TOML was
      // parsed — if .env were loaded after loadTomlConfig(), interpolation
      // would have seen undefined and this test must fail.
      let dsnSeenAtTomlLoadTime: string | undefined;
      vi.mocked(loadTomlConfig).mockImplementation(() => {
        dsnSeenAtTomlLoadTime = process.env.DSN_FROM_ENV_FILE;
        return {
          sources: [{ id: 'db1', type: 'sqlite', dsn: 'sqlite://a.db' }],
          source: 'dbhub.toml',
        } as any;
      });

      try {
        await resolveSourceConfigs();

        expect(dsnSeenAtTomlLoadTime).toBe('sqlite://interpolated.db');
      } finally {
        dotenvState.passthrough = false;
      }
    });
  });
});
