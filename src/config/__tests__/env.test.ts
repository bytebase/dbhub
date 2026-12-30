import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { SSH_FINGERPRINTS } from '../../__fixtures__/ssh-keys.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildDSNFromEnvParams, resolveDSN, resolveSourceConfigs } from '../env.js';
import { CliOptions } from '../cli-options.js';
import { buildSqliteDSN } from '../../utils/sqlite-dsn.js';

describe('Environment Configuration Tests', () => {
  const originalEnv = { ...process.env };
  async function load(...flags: string[]) {
    return resolveSourceConfigs(new CliOptions(flags));
  }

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
    for (const name of Object.keys(process.env)) {
      if (/^(DB_|DBHUB_|SSH_)/.test(name) || ['DSN', 'ID', 'PORT', 'TRANSPORT', 'READONLY', 'MAX_ROWS'].includes(name)) {
        delete process.env[name];
      }
    }
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit: ${code}`);
    }) as never);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    // Restore original environment
    process.env = { ...originalEnv };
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
        const result = await load();
        expect(result!.sources[0]).toMatchObject({
          type: protocol,
          port,
          dsn: `${protocol}://user:pass@localhost:${port}/${database}`,
        });
      }
    );

    it.each(['0', '65536', '5432oops', '1.5'])('rejects DB_PORT=%s', DB_PORT => {
      Object.assign(process.env, baseEnv, { DB_PORT });
      expect(() => buildDSNFromEnvParams()).toThrow('Invalid value for DB_PORT');
    });

    it('should use custom port when provided', () => {
      Object.assign(process.env, baseEnv, { DB_PORT: '9999' });

      const result = buildDSNFromEnvParams();

      expect(result?.dsn).toBe('postgres://user:pass@localhost:9999/db');
    });

    it.each(['redis', 'mongodb'])('encodes credentials and IPv6 once for %s', DB_TYPE => {
      Object.assign(process.env, baseEnv, {
        DB_TYPE, DB_NAME: '2', DB_HOST: '[::1]', DB_PORT: '9999', DB_USER: 'a@b', DB_PASSWORD: 'p/ss',
      });
      expect(buildDSNFromEnvParams()?.dsn).toBe(`${DB_TYPE}://a%40b:p%2Fss@[::1]:9999/2`);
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

      const result = resolveDSN(new CliOptions([]));

      expect(result).toEqual({
        dsn: 'postgres://direct:dsn@localhost:5432/directdb',
        source: 'environment variable'
      });
    });

    it('should fall back to individual parameters when DSN is not provided', () => {
      Object.assign(process.env, baseEnv);

      const result = resolveDSN(new CliOptions([]));

      expect(result).toEqual({
        dsn: 'postgres://user:pass@localhost:5432/db',
        source: 'individual environment variables'
      });
    });
  });

  describe('resolveSourceConfigs with a DSN', () => {
    it.each([
      ['postgres://user:my@pass:word@localhost:5432/testdb', 'postgres'],
      ['postgresql://localhost/db', 'postgres'],
      ['mongodb+srv://cluster.example.com/shop', 'mongodb'],
      ['redis://localhost:6379/1', 'redis'],
      ['rediss://cache.example.com/0', 'redis'],
      ['ReDiS://localhost/1', 'redis'],
    ])('preserves %s and resolves its canonical type', async (dsn, type) => {
      process.env.DSN = dsn;
      const result = await load();
      expect(result!.sources).toMatchObject([{ dsn, type }]);
    });

    it('keeps the endpoint and TLS scheme for uppercase Redis command-line DSNs', async () => {
      const dsn = 'REDISS://cache:6380/3';
      const result = await load('--dsn', dsn);
      expect(result!.sources[0]).toMatchObject({ type: 'redis', host: 'cache', port: 6380, database: '3', dsn });
      await expect(load('--dsn', 'POSTGRES://db/shop')).rejects.toThrow(/Unsupported database type/);
    });

    it('accepts a MongoDB seed list on the command line', async () => {
      const dsn = 'mongodb://u:p@a:27017,b:27017/shop?replicaSet=rs0';
      const result = await load('--dsn', dsn);
      expect(result!.sources[0]).toMatchObject({
        id: 'default', type: 'mongodb', host: 'a:27017,b:27017', database: 'shop', user: 'u', dsn,
      });
    });

    it('should not leak the password when the DSN is malformed', async () => {
      // A scheme-less DSN fails SafeURL parsing; the resulting fatal error is
      // printed to stderr, so the raw value must never be interpolated into it.

      let message = '';
      try {
        await load('--dsn=user:hunter2@localhost/db');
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
      const result = await load(...sshArgs, '--ssh-proxy-jump=bastion.example.com');

      expect(result!.sources[0]).toMatchObject({
        ssh_host: 'target.internal',
        ssh_proxy_jump: 'bastion.example.com',
      });
    });

    it('should carry SSH_PROXY_JUMP onto the source', async () => {
      process.env.SSH_PROXY_JUMP = 'jump1.example.com,admin@jump2.example.com:2222';

      const result = await load(...sshArgs);

      expect(result!.sources[0].ssh_proxy_jump).toBe('jump1.example.com,admin@jump2.example.com:2222');
    });

    async function resolvePin(...flags: string[]) {
      return (await load(...sshArgs, ...flags))!.sources[0].ssh_host_key_fingerprint;
    }

    it('normalizes the CLI fingerprint and gives it precedence over the environment', async () => {
      process.env.SSH_HOST_KEY_FINGERPRINT = 'invalid';
      const [pin] = SSH_FINGERPRINTS;
      await expect(resolvePin(`--ssh-host-key-fingerprint=${pin}=`)).resolves.toBe(pin);
    });

    it('normalizes multiple fingerprints from the environment', async () => {
      process.env.SSH_HOST_KEY_FINGERPRINT = SSH_FINGERPRINTS.join('=, ');
      await expect(resolvePin()).resolves.toBe(SSH_FINGERPRINTS.join(','));
    });

    it('rejects a malformed CLI fingerprint even with a valid environment value', async () => {
      process.env.SSH_HOST_KEY_FINGERPRINT = SSH_FINGERPRINTS[0];
      await expect(resolvePin('--ssh-host-key-fingerprint=MD5:16:27:ac:a5')).rejects.toThrow('Invalid SSH host key fingerprint');
    });

    it('rejects an empty SSH_HOST_KEY_FINGERPRINT for a tunnel', async () => {
      process.env.SSH_HOST_KEY_FINGERPRINT = '';
      await expect(resolvePin()).rejects.toThrow('Expected at least one SSH host key fingerprint');
    });

    it('should ignore an empty SSH_HOST_KEY_FINGERPRINT when no SSH tunnel is configured', async () => {
      process.env.SSH_HOST_KEY_FINGERPRINT = '';

      const result = await load('--dsn=postgres://user:pass@db.internal:5432/app');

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
      process.env[name] = value;

      await expect(load('--dsn=sqlite:///:memory:')).rejects.toThrow('process.exit: 1');

      const output = errorSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain(`${name} environment variable is no longer supported`);
      expect(output).toContain(tomlLine);
    });

    it.each([
      ['--readonly', '--readonly flag', 'readonly = true'],
      ['--max-rows=100', '--max-rows flag', 'max_rows = 1000'],
    ])('should reject the %s flag', async (flag, label, tomlLine) => {

      await expect(load('--dsn=sqlite:///:memory:', flag)).rejects.toThrow('process.exit: 1');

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
      const expected = path.resolve(process.cwd(), 'shop.db');

      const result = await load(`--dsn=${dsn}`);

      // The source carries the absolute path, so the startup table and API
      // responses name the file that is actually opened.
      expect(result!.sources[0]).toMatchObject({
        type: 'sqlite',
        dsn: buildSqliteDSN(expected),
        database: expected,
      });
    });

    it.each(['sqlite:///var/lib/app.db', 'sqlite:///:memory:'])('leaves %s alone', async dsn => {
      expect((await load(`--dsn=${dsn}`))!.sources[0].dsn).toBe(dsn);
    });

    it('should reject a DSN that names no file', async () => {
      await expect(load('--dsn=sqlite://')).rejects.toThrow(/Invalid SQLite DSN.*does not name a database file/);
    });
  });

  describe('CLI and environment options', () => {
    const cli = 'command line argument';
    const env = 'environment variable';
    it.each([
      ['id', {}, [], undefined, 'default'],
      ['id', { ID: 'shop' }, [], 'shop', env],
      ['id', { ID: 'shop' }, ['--id', 'other'], 'other', cli],
      ['host', { HOST: 'ignored' }, [], '0.0.0.0', 'default'],
      ['host', { DBHUB_HOST: '   ' }, [], '0.0.0.0', 'default'],
      ['host', { DBHUB_HOST: ' ::1 ' }, [], '::1', env],
      ['host', { DBHUB_HOST: '::1' }, ['--host', ' 127.0.0.1 '], '127.0.0.1', cli],
      ['host', {}, ['--host=localhost', '--host=true'], 'true', cli],
      ['port', {}, [], 8080, 'default'],
      ['port', { PORT: '9090' }, [], 9090, env],
      ['port', { PORT: '9090' }, ['--port', ''], 9090, env],
      ['ssh-user', { SSH_USER: 'user' }, ['--ssh-user', ''], 'user', env],
      ['ssh-password', { SSH_PASSWORD: '  secret  ' }, [], '  secret  ', env],
      ['port', { PORT: '9090' }, ['--port=0'], 0, cli],
      ['ssh-port', { SSH_PORT: '65535' }, [], 65535, env],
      ['allowed-hosts', {}, [], [], 'default'],
      ['allowed-hosts', { DBHUB_ALLOWED_HOSTS: 'a, , b,' }, [], ['a', 'b'], env],
      ['allowed-hosts', { DBHUB_ALLOWED_HOSTS: 'a' }, ['--allowed-hosts=*'], ['*'], cli],
      ['auth-token', {}, [], [], 'default'],
      ['auth-token', { DBHUB_AUTH_TOKEN: ' a, b ,,' }, [], ['a', 'b'], env],
      ['auth-token', { DBHUB_AUTH_TOKEN: 'env' }, ['--auth-token=AbC==,XyZ'], ['AbC==', 'XyZ'], cli],
      ['transport', {}, [], 'stdio', 'default'],
      ['transport', { TRANSPORT: 'Http' }, [], 'http', env],
      ['transport', { TRANSPORT: 'smtp' }, [], 'stdio', env],
      ['transport', { TRANSPORT: 'stdio' }, ['--transport', 'HTTP'], 'http', cli],
      ['oracle-thick', {}, [], false, 'default'],
      ['oracle-thick', { DBHUB_ORACLE_THICK: '  ' }, [], false, 'default'],
      ['oracle-thick', { DBHUB_ORACLE_THICK: ' TRUE ' }, [], true, env],
      ['oracle-thick', { DBHUB_ORACLE_THICK: 'false' }, [], false, env],
      ['oracle-thick', { DBHUB_ORACLE_THICK: '1' }, [], true, env],
      ['oracle-thick', { DBHUB_ORACLE_THICK: '0' }, [], false, env],
      ['oracle-thick', {}, ['--oracle-thick'], true, cli],
      ['oracle-thick', {}, ['--oracle-thick', '--demo'], true, cli],
      ['oracle-thick', {}, ['--oracle-thick=true'], true, cli],
      ['oracle-thick', { DBHUB_ORACLE_THICK: 'true' }, ['--oracle-thick=false'], false, cli],
    ] as const)('resolves %s with %j and %j', (name, vars, argv, value, source) => {
      Object.assign(process.env, vars);
      expect(new CliOptions(argv).resolve(name)).toEqual({ value, source });
    });

    it.each([
      ['port', 'PORT', '8080oops'],
      ['port', 'PORT', '65536'],
      ['port', 'PORT', ' '],
      ['ssh-port', 'SSH_PORT', '0'],
      ['ssh-port', 'SSH_PORT', '22.5'],
      ['ssh-port', 'SSH_PORT', '22oops'],
    ] as const)('rejects invalid %s values from flags and %s (%j)', (flag, variable, value) => {
      process.env[variable] = value;
      expect(() => new CliOptions([]).get(flag)).toThrow(`Invalid value for ${variable}`);
      expect(() => new CliOptions([`--${flag}=${value}`]).get(flag)).toThrow(`Invalid value for --${flag}`);
    });

    describe.each(['host', 'allowed-hosts', 'auth-token', 'config'] as const)('--%s requires a value', name => {
      const flag = `--${name}`;
      it.each([
        [[flag]], [[flag, '']], [[flag, '--port=8080']], [[flag + '=']], [[flag + '=', 'value']], [[flag + '=  ']],
        [[flag, 'value', flag]], [[flag, flag + '=value']],
      ])('rejects %j', argv => {
        expect(() => new CliOptions(argv).resolve(name)).toThrow('process.exit: 1');
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`${flag} requires a value`));
      });
    });

    it.each(['--transport=streamable-http', '--transport'])('rejects %s', flag => {
      expect(() => new CliOptions([flag]).resolve('transport')).toThrow('process.exit: 1');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --transport value'));
    });

    it.each([
      ['DBHUB_ORACLE_THICK', { DBHUB_ORACLE_THICK: 'yes' }, []],
      ['--oracle-thick', {}, ['--oracle-thick=thick']],
      ['--oracle-thick', {}, ['--oracle-thick', 'oracle://app@db/FREEPDB1']],
      ['--oracle-thick', {}, ['--oracle-thick', '']],
      ['--oracle-thick', {}, ['--oracle-thick=']],
      ['--oracle-thick', { DBHUB_ORACLE_THICK: 'false' }, ['--oracle-thick=', '--dsn=oracle://app@db/PROD']],
      ['--oracle-thick', {}, ['--oracle-thick=', 'true']],
      ['--oracle-thick', {}, ['--oracle-thick=', '--oracle-thick=true']],
      ['--oracle-thick', {}, ['--oracle-thick=  ']],
    ])('rejects an invalid %s value with %j and %j', (label, vars, argv) => {
      Object.assign(process.env, vars);
      expect(() => new CliOptions(argv).resolve('oracle-thick')).toThrow(`Invalid value for ${label}`);
    });
  });

  describe('source selection', () => {
    const cwd = process.cwd();
    const argv = process.argv;
    let dir: string;
    const config = '--config=dbhub.toml';

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbhub-cli-'));
      process.chdir(dir);
      // A Vitest worker path can contain "tsx", which selects .env.local
      // from the package root even in production. Simulate the packaged CLI.
      process.argv = ['node', 'dbhub'];
      process.env.NODE_ENV = 'production';
      fs.writeFileSync('.env', '');
      fs.writeFileSync('dbhub.toml', '[[sources]]\nid="db1"\ndsn="${DSN}"\n');
    });

    afterEach(() => {
      process.argv = argv;
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('ignores an ambient dbhub.toml and incomplete DB_* variables', async () => {
      process.env.DB_TYPE = 'postgres';
      await expect(load()).resolves.toBeNull();
    });

    it.each([
      ['--dsn=sqlite:///:memory:', '--dsn flag cannot be used with TOML configuration (dbhub.toml)'],
      ['--id=other', '--id flag cannot be used with TOML configuration'],
    ])('rejects %s alongside TOML', async (flag, message) => {
      process.env.DSN = 'sqlite:///:memory:';
      await expect(load(config, flag)).rejects.toThrow(message);
    });

    it('uses exported values before .env and loads .env before TOML interpolation and server options', async () => {
      process.env.DSN = 'sqlite:///:memory:';
      fs.writeFileSync('.env', 'DSN=sqlite:///other.db\nDBHUB_HOST=127.0.0.1\n');
      const args = new CliOptions([config]);
      await expect(resolveSourceConfigs(args)).resolves.toMatchObject({
        source: 'dbhub.toml', configPath: 'dbhub.toml', sources: [{ id: 'db1', dsn: 'sqlite:///:memory:' }],
      });
      expect(args.resolve('host').value).toBe('127.0.0.1');
    });

    it('interpolates a DSN supplied only by .env', async () => {
      fs.writeFileSync('.env', 'DSN=sqlite:///:memory:\n');
      await expect(load('--config', 'dbhub.toml')).resolves.toMatchObject({
        sources: [{ id: 'db1', dsn: 'sqlite:///:memory:' }],
      });
    });

    it.each([
      ['DSN=sqlite:///:memory:', '.env file'],
      ['DB_TYPE=sqlite\nDB_NAME=:memory:', '.env file (individual parameters)'],
    ])('reports the origin of %s', (file, source) => {
      fs.writeFileSync('.env', file);
      expect(resolveDSN(new CliOptions([]))).toEqual({ dsn: 'sqlite:///:memory:', source });
    });

    it('prefers .env.local in development', () => {
      process.env.NODE_ENV = 'development';
      fs.writeFileSync('.env.local', 'DSN=sqlite:///:memory:');
      fs.writeFileSync('.env', 'DSN=sqlite:///other.db');
      expect(resolveDSN(new CliOptions([]))).toEqual({ dsn: 'sqlite:///:memory:', source: '.env.local file' });
    });

    it('prefers a complete exported DB_* group to a file DSN', () => {
      Object.assign(process.env, baseEnv);
      fs.writeFileSync('.env', 'DSN=sqlite:///:memory:');
      expect(resolveDSN(new CliOptions([]))).toEqual({ dsn: 'postgres://user:pass@localhost:5432/db', source: 'individual environment variables' });
    });

    it('prefers the CLI DSN to an exported DSN, preserving equals signs', async () => {
      process.env.DSN = 'sqlite:///:memory:';
      const dsn = 'postgres://localhost/db?x=a=b';
      await expect(load(`--dsn=${dsn}`)).resolves.toMatchObject({
        source: 'command line argument', sources: [{ dsn }],
      });
    });

    it('rejects removed settings from a file before loading TOML', async () => {
      fs.writeFileSync('.env', 'READONLY=false');
      await expect(load(config)).rejects.toThrow('process.exit: 1');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('READONLY environment variable'));
    });
  });
});
