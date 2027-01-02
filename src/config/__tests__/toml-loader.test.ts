import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { SSH_FINGERPRINTS } from '../../__fixtures__/ssh-keys.js';
import { loadTomlConfig, parseTomlConfig } from '../toml-loader.js';
import { buildDSNFromSource } from '../source-dsn.js';
import type { SourceConfig } from '../../types/config.js';
import { sourceConfigEquals } from '../prepare.js';
import { CONNECTOR_TYPES, DATABASES, type ConnectorType } from '../../connectors/databases.js';
import { parseSqliteDsn } from '../../connectors/sqlite/index.js';
import { MAX_CONNECTION_TIMEOUT_SECONDS } from '../../utils/connect-timeout.js';
import { MAX_QUERY_TIMEOUT_SECONDS } from '../../utils/query-timeout.js';
import { parseSqlServerDsn } from '../../connectors/sqlserver/index.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

describe('TOML Configuration Tests', () => {
  let tempDir: string;
  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbhub-test-'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const loadToml = (text: string) => parseTomlConfig(text, path.join(tempDir, 'dbhub.toml'));

  // A single connection-parameter source of the given type with `extra`
  // appended after the standard fields.
  const sourceToml = (type: string, extra = ''): string =>
    type === 'sqlite'
      ? `
[[sources]]
id = "test_db"
type = "sqlite"
database = "/path/to/database.db"
${extra}
`
      : `
[[sources]]
id = "test_db"
type = "${type}"
host = "localhost"
database = "testdb"
user = "user"
password = "pass"
${extra}
`;

  const loadSource = (extra: string, type = 'postgres') =>
    loadToml(sourceToml(type, extra));

  const loadDsnSource = (type: ConnectorType, extra: string) =>
    loadToml(`[[sources]]\nid = "test_db"\ndsn = "${DATABASES[type].sampleDSN}"\n${extra}`);

  describe('loadTomlConfig', () => {
    it('should load valid TOML config from dbhub.toml', () => {
      const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://user:pass@localhost:5432/testdb"
`);

      expect(result?.sources).toHaveLength(1);
      // DSN should be parsed to populate connection fields. toEqual also pins
      // down that nothing else is set: every optional field (sslmode,
      // connection_timeout, description, ...) stays undefined when omitted.
      expect(result?.sources[0]).toEqual({
        id: 'test_db',
        dsn: 'postgres://user:pass@localhost:5432/testdb',
        type: 'postgres',
        host: 'localhost',
        port: 5432,
        database: 'testdb',
        user: 'user',
      });
      expect(result?.source).toBe('dbhub.toml');
    });

    it('should load a config file that starts with a UTF-8 BOM', () => {
      const result = loadToml('\uFEFF[[sources]]\nid = "test_db"\ndsn = "sqlite:///:memory:"\n');

      expect(result?.sources).toHaveLength(1);
      expect(result?.sources[0].id).toBe('test_db');
    });

    it('should parse DSN and populate connection fields for sqlite', () => {
      const result = loadToml(`
[[sources]]
id = "sqlite_dsn"
dsn = "sqlite:///path/to/database.db"
`);

      // Exact match: SQLite gets no host/port/user
      expect(result?.sources[0]).toEqual({
        id: 'sqlite_dsn',
        dsn: 'sqlite:///path/to/database.db',
        type: 'sqlite',
        database: '/path/to/database.db',
      });
    });

    // Exercise file I/O with a config outside the working directory.
    const loadFromConfDir = (connection: string): { confDir: string; source: SourceConfig } => {
      const confDir = path.join(tempDir, 'conf');
      fs.mkdirSync(confDir, { recursive: true });
      const configPath = path.join(confDir, 'dbhub.toml');
      fs.writeFileSync(configPath, `\n[[sources]]\nid = "rel"\n${connection}\n`);
      return { confDir, source: loadTomlConfig(configPath).sources[0] };
    };

    it('should resolve a relative sqlite database against the config file directory', () => {
      const { confDir, source } = loadFromConfDir('type = "sqlite"\ndatabase = "data/app.db"');

      expect(source.database).toBe(path.join(confDir, 'data', 'app.db').replace(/\\/g, '/'));
    });

    it.each([
      ['sqlite:///./data/app.db'],
      ['sqlite://./data/app.db'],
      ['sqlite://data/app.db'],
    ])('should resolve the relative path in dsn = "%s" against the config file directory', (dsn) => {
      const { confDir, source } = loadFromConfDir(`dsn = "${dsn}"`);
      const expected = path.join(confDir, 'data', 'app.db');

      expect(source.database).toBe(expected);
      // What matters is the file the connector ends up opening
      expect(parseSqliteDsn(buildDSNFromSource(source))).toBe(expected);
    });

    it('should expand ~ in a sqlite dsn', () => {
      const source = loadToml(`
[[sources]]
id = "home"
dsn = "sqlite:///~/databases/local.db"
`)!.sources[0];
      const expected = path.join(os.homedir(), 'databases', 'local.db');

      expect(source.database).toBe(expected);
      expect(parseSqliteDsn(buildDSNFromSource(source))).toBe(expected);
    });

    it('should reject a sqlite dsn that names no file', () => {
      expect(() => loadToml(`
[[sources]]
id = "empty"
dsn = "sqlite://"
`)).toThrow(/source 'empty' has an invalid SQLite DSN/);
    });

    describe('DuckDB sources', () => {
      it('should resolve a relative duckdb database and dsn against the config file directory', () => {
        const { confDir, source } = loadFromConfDir('type = "duckdb"\ndatabase = "data/app.duckdb"');
        expect(source.database).toBe(path.join(confDir, 'data', 'app.duckdb').replace(/\\/g, '/'));
        expect(buildDSNFromSource(source)).toBe(`duckdb://${path.join(confDir, 'data', 'app.duckdb').replace(/\\/g, '/')}`);
      });

      it('should resolve the relative path in a duckdb dsn against the config file directory', () => {
        const { confDir, source } = loadFromConfDir('dsn = "duckdb:///./data/app.duckdb"');
        expect(source.type).toBe('duckdb');
        expect(source.dsn).toBe(`duckdb://${path.join(confDir, 'data', 'app.duckdb')}`);
      });

      it('should keep a remote target as written, in the database field and the dsn', () => {
        const fromField = loadToml('\n[[sources]]\nid = "q"\ntype = "duckdb"\ndatabase = "quack:h:9494"\n')!.sources[0];
        expect(buildDSNFromSource(fromField)).toBe('duckdb://quack:h:9494');
        expect(() => loadToml('\n[[sources]]\nid = "md"\ntype = "duckdb"\ndatabase = "md:my_db"\n')).toThrow(
          /MotherDuck \(md:\) targets are not supported/
        );

        const fromDsn = loadToml('\n[[sources]]\nid = "q"\ndsn = "duckdb://quack:localhost:9494?token=t"\n')!.sources[0];
        expect(fromDsn.dsn).toBe('duckdb://quack:localhost:9494?token=t');
        expect(fromDsn.database).toBe('quack:localhost:9494');
      });

      it('should reject sslmode and an invalid dsn', () => {
        expect(() =>
          loadToml('\n[[sources]]\nid = "d"\ntype = "duckdb"\ndatabase = "x.duckdb"\nsslmode = "require"\n')
        ).toThrow(/DuckDB does not use it/);
        expect(() => loadToml('\n[[sources]]\nid = "d"\ndsn = "duckdb://quack:h?tokn=x"\n')).toThrow(
          /invalid DuckDB DSN: unknown DuckDB DSN parameter 'tokn'/
        );
      });

      it('should mark a DuckDB source whose tools are all read-only, :memory: included', () => {
        const tools = '[[tools]]\nname = "execute_sql"\nsource = "db"\nreadonly = true';
        const load = (connection: string): SourceConfig =>
          loadToml(`\n[[sources]]\nid = "db"\n${connection}\n\n${tools}\n`)!.sources[0];
        expect(load('dsn = "duckdb:///./shop.duckdb"').tools_read_only).toBe(true);
        expect(load('dsn = "duckdb://quack:h:9494"').tools_read_only).toBe(true);
        expect(load('dsn = "duckdb:///:memory:"').tools_read_only).toBe(true);
      });

      it('should accept a dsn and a relative database field naming the same file, with no type', () => {
        expect(() => loadToml('\n[[sources]]\nid = "db"\ndsn = "duckdb:///./app.duckdb"\ndatabase = "./app.duckdb"\n')).not.toThrow();
      });

      it('compares local DuckDB paths with consistent separators and redaction', () => {
        const load = (dsn: string, database: string) =>
          loadToml(`\n[[sources]]\nid = "db"\ndsn = '${dsn}'\ndatabase = '${database}'\n`);
        expect(() => load('duckdb:///C:\\data\\db.duckdb', 'C:/data/db.duckdb')).not.toThrow();
        const local = '/https://user:s3cret@host/db.duckdb';
        expect(() => load(`duckdb://${local}`, local)).not.toThrow();
        const conflict = () => load(`duckdb://${local}`, '/https://user:otherpass@host/other.duckdb');
        expect(conflict).toThrow(/conflicting database/);
        expect(conflict).not.toThrow(/s3cret|otherpass/);
      });

      it('compares explicit DuckDB targets before redacting their display values', () => {
        const config = "\n[[sources]]\nid = 'db'\ndsn = 'duckdb:///tmp/db;password=firstSecret'\n";
        expect(loadToml(config)!.sources[0].database).toBe('/tmp/db;password=********');
        expect(() => loadToml(config + "database = '/tmp/db;password=firstSecret'")).not.toThrow();
        const conflict = () => loadToml(config + "database = '/tmp/db;password=secondSecret'");
        expect(conflict).toThrow(/conflicting database/);
        expect(conflict).not.toThrow(/firstSecret|secondSecret/);
      });

      it.skipIf(process.platform === 'win32')('preserves literal backslashes in POSIX DuckDB paths', () => {
        const config = "\n[[sources]]\nid = 'db'\ndsn = 'duckdb:///tmp/a\\b.duckdb'\n";
        expect(() => loadToml(config + "database = '/tmp/a/b.duckdb'")).toThrow(/conflicting database/);
        expect(() => loadToml(config + "database = '/tmp/a\\b.duckdb'")).not.toThrow();
      });

      it('masks credentials after resolving a relative DuckDB path', () => {
        const conflict = () => loadToml("\n[[sources]]\nid = 'db'\ndsn = 'duckdb:///./https://user:s3cret@host/db'\ndatabase = 'other'\n");
        expect(conflict).toThrow(/conflicting database/);
        expect(conflict).not.toThrow(/s3cret/);
      });

      it('should reject a database field naming another target than the DSN, without echoing credentials', () => {
        const load = (connection: string) => () => loadToml(`\n[[sources]]\nid = "db"\n${connection}\n`);
        expect(load('dsn = "duckdb://quack:h:9494"\ndatabase = "quack:other:9494"')).toThrow(/conflicting database/);
        expect(load('dsn = "duckdb:///:memory:"\ndatabase = "./shop.duckdb"')).toThrow(/conflicting database/);
        const secret = load('dsn = "duckdb://https://h/a.duckdb%3Fsig=s3cret"\ndatabase = "https://h/b.duckdb?sig=s3cret"');
        expect(secret).toThrow(/conflicting database/);
        expect(secret).not.toThrow(/s3cret/);
        expect(load('dsn = "duckdb://quack:h:9494"\ndatabase = "quack:h:9494"')).not.toThrow();
      });
    });

    describe('tools_read_only marker', () => {
      const writableTool = '[[tools]]\nname = "execute_sql"\nsource = "db"';
      const readOnlyTool = `${writableTool}\nreadonly = true`;
      const load = (connection: string, tools: string): SourceConfig =>
        loadToml(`\n[[sources]]\nid = "db"\n${connection}\n\n${tools}\n`)!.sources[0];

      it('groups the same tool name independently for each source', () => {
        const config = loadToml(`
[[sources]]
id = "db"
dsn = "sqlite:///./shop.db"
[[sources]]
id = "other"
dsn = "sqlite:///./other.db"
${readOnlyTool}
[[tools]]
name = "execute_sql"
source = "other"
`);
        expect(config.sources.map(source => source.tools_read_only)).toEqual([true, undefined]);
      });

      it('should mark a SQLite source whose tools are all read-only', () => {
        const source = load('dsn = "sqlite:///./shop.db"', `${readOnlyTool}\n\n[[tools]]\nname = "search_objects"\nsource = "db"`);

        expect(source.tools_read_only).toBe(true);
      });

      it.each([
        ['a SQLite source that has no [[tools]] entries', 'dsn = "sqlite:///./shop.db"', ''],
        ['a SQLite source that has a writable execute_sql', 'dsn = "sqlite:///./shop.db"', writableTool],
        ['other databases', 'dsn = "postgres://user:pass@localhost:5432/db"', readOnlyTool],
        ['an in-memory source (DSN)', 'dsn = "sqlite:///:memory:"', readOnlyTool],
        ['an in-memory source (database field)', 'type = "sqlite"\ndatabase = ":memory:"', readOnlyTool],
        // The DSN is what gets opened, whatever `database` says
        ['an in-memory source (DSN beside a database field)', 'dsn = "sqlite:///:memory:"\ndatabase = "shop.db"', readOnlyTool],
        // The marker is internal and never taken from the file
        ['a source that sets tools_read_only in the file', 'dsn = "sqlite:///./shop.db"\ntools_read_only = true', ''],
      ])('should not mark %s', (_label, connection, tools) => {
        expect(load(connection, tools).tools_read_only).toBeUndefined();
      });

      it('should load an in-memory source identically whether or not its tool is read-only', () => {
        const writable = load('dsn = "sqlite:///:memory:"', writableTool);
        const readOnly = load('dsn = "sqlite:///:memory:"', readOnlyTool);

        expect(sourceConfigEquals(writable, readOnly)).toBe(true);
      });
    });

    it('should leave an absolute sqlite database path and the :memory: sentinel unchanged', () => {
      const absolute = path.join(tempDir, 'elsewhere', 'app.db').replace(/\\/g, '/');

      for (const database of [absolute, ':memory:']) {
        const result = loadToml(`
[[sources]]
id = "db"
type = "sqlite"
database = "${database}"
`);

        expect(result?.sources[0].database).toBe(database);
      }
    });

    it.each([
      ['a non-table source', 'sources = [false]', '[[sources]] entry 1 must be a table'],
      ['a single tools table', '[[sources]]\nid = "db"\ndsn = "sqlite:///:memory:"\n[tools]', "'tools' must be an array of tables"],
      ['a non-table tool', 'tools = [1]\n[[sources]]\nid = "db"\ndsn = "sqlite:///:memory:"', '[[tools]] entry 1 must be a table'],
      ['a missing sources array', '[server]\nport = 8080', 'must contain a [[sources]] array'],
      ['an empty sources array', 'sources = []', 'sources array cannot be empty'],
      [
        'duplicate source IDs',
        '[[sources]]\nid = "duplicate"\ndsn = "postgres://user:pass@localhost:5432/db1"\n\n' +
          '[[sources]]\nid = "duplicate"\ndsn = "mysql://user:pass@localhost:3306/db2"',
        'duplicate source IDs found: duplicate',
      ],
      ['a source without id', '[[sources]]\ndsn = "postgres://user:pass@localhost:5432/db"', "each source must have an 'id' field"],
      ['a source without DSN or connection params', '[[sources]]\nid = "invalid"\ndescription = "x"', 'must have either'],
      ['a DSN alias as a type', '[[sources]]\nid = "invalid"\ntype = "postgresql"\nhost = "localhost"', "invalid type 'postgresql'"],
      ['an invalid database type', '[[sources]]\nid = "invalid"\ntype = "db2"\nhost = "localhost"', "invalid type 'db2'"],
    ])('should throw error for %s', (_label, toml, message) => {
      expect(() => loadToml(toml)).toThrow(message);
    });

    it.each(['1', 'false', '"   "'])('rejects invalid source ID %s', id => {
      expect(() => loadToml(`[[sources]]\nid = ${id}\ndsn = "sqlite:///:memory:"`)).toThrow(/'id' field.*non-empty string/);
    });

    it.each(['""', '1', '{ name = "p" }', '[false]', '[2024-01-01T00:00:00Z]'])('rejects malformed parameters = %s', value => {
      expect(() => loadToml(`
[[sources]]
id = "db"
dsn = "sqlite:///:memory:"
[[tools]]
source = "db"
name = "lookup"
description = "Look up a row"
statement = "SELECT 1"
parameters = ${value}
`)).toThrow(/Tool 'lookup': .*tools\.parameters.*must be/);
    });

    it.each(['"false"', '0', '1', '[]'])('rejects non-boolean lazy = %s', value => {
      expect(() => loadSource(`lazy = ${value}`)).toThrow('invalid lazy');
    });

    it.each([true, false])('preserves lazy = %s', value => {
      expect(loadSource(`lazy = ${value}`).sources[0].lazy).toBe(value);
    });

    it.each(['dsn', 'database', 'ssh_key', 'password', 'init_script'])('checks %s before resolving the source', field => {
      expect(() => loadToml(`[[sources]]\nid = "db"\ntype = "sqlite"\n${field} = 17`)).toThrow(`invalid ${field}`);
    });

    it('should accept oracle sources and default the port to 1521', () => {
      const config = loadToml(`
[[sources]]
id = "ora"
type = "oracle"
host = "localhost"
database = "FREEPDB1"
user = "app"
password = "secret"
`);

      expect(config!.sources[0].type).toBe('oracle');
      expect(buildDSNFromSource(config!.sources[0])).toBe('oracle://app:secret@localhost:1521/FREEPDB1');
    });

    it('should expand tilde in ssh_agent paths and not take the internal ssh_key_discovered marker from TOML', () => {
      const result = loadToml(`
[[sources]]
id = "remote_db"
dsn = "postgres://user:pass@10.0.0.5:5432/db"
ssh_host = "bastion.example.com"
ssh_user = "ubuntu"
ssh_key = "~/.ssh/id_rsa"
ssh_key_discovered = true
ssh_agent = "~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
`);

      expect(result?.sources[0].ssh_agent).toBe(
        path.join(os.homedir(), 'Library', 'Group Containers', '2BUA8C4S2C.com.1password', 't', 'agent.sock')
      );
      expect(result?.sources[0].ssh_key_discovered).toBeUndefined();
    });

    const ssh = 'ssh_host = "bastion.example.com"\nssh_user = "ubuntu"\n';

    describe.each(['ssh_keepalive_interval', 'ssh_keepalive_count_max'] as const)('%s', field => {
      it.each([0, 5])('accepts %s', value => {
        expect(loadSource(`${field} = ${value}`).sources[0][field]).toBe(value);
      });

      it.each([-1, 1.5, 'inf', 'nan', '"2"'])('rejects %s', value => {
        expect(() => loadSource(`${field} = ${value}`)).toThrow(`invalid ${field}`);
      });
    });

    it('bounds SSH keepalive intervals by the Node timer limit', () => {
      expect(loadSource('ssh_keepalive_interval = 2147483').sources[0].ssh_keepalive_interval).toBe(2147483);
      expect(() => loadSource('ssh_keepalive_interval = 2147484')).toThrow('invalid ssh_keepalive_interval');
    });

    it('preserves the original SSH fingerprint list after validation', () => {
      const fingerprints = SSH_FINGERPRINTS.join('=, ');
      const result = loadSource(`${ssh}ssh_password = "secret"\nssh_host_key_fingerprint = "${fingerprints}"`);
      expect(result?.sources[0].ssh_host_key_fingerprint).toBe(fingerprints);
    });

    it('should throw error for non-existent config file specified by --config', () => {

      expect(() => loadTomlConfig('/nonexistent/path/config.toml')).toThrow('Configuration file specified by --config flag not found');
    });

    it.each([
      ['description', 'postgres', 'Production read replica for analytics'],
      ['connection_timeout', 'postgres', 60],
      ['query_timeout', 'postgres', 120],
      ['pool_max_connections', 'postgres', 5],
      ['pool_max_connections', 'mysql', 5],
      ['search_path', 'postgres', 'myschema,public'],
      ['timezone', 'mysql', '+09:00'],
      ['timezone', 'mariadb', 'Z'],
      ['charset', 'mysql', 'utf8mb4'],
      ['charset', 'mariadb', 'utf8mb4'],
      ['collation', 'mysql', 'utf8mb4_0900_ai_ci'],
      ['collation', 'mariadb', 'utf8mb4_unicode_ci'],
    ] as const)('preserves %s for %s', (field, type, value) => {
      const result = loadDsnSource(type, `${field} = ${JSON.stringify(value)}`);
      expect(result.sources[0][field]).toBe(value);
    });

    describe.each(['port', 'ssh_port'] as const)('%s', field => {
      it.each([1, 65535])('accepts %s', value => {
        expect(loadSource(`${field} = ${value}`).sources[0][field]).toBe(value);
      });

      it.each([-1, 0, 22.5, 65536, 'nan', 'inf', '"22"'])('rejects %s', value => {
        expect(() => loadSource(`${field} = ${value}`)).toThrow(`invalid ${field}`);
      });
    });

    // Node clamps non-finite or overflowing timer delays to 1 ms.
    describe.each([
      ['connection_timeout', MAX_CONNECTION_TIMEOUT_SECONDS],
      ['query_timeout', MAX_QUERY_TIMEOUT_SECONDS],
    ] as const)('%s', (field, max) => {
      it('accepts the largest delay a timer can hold', () => {
        expect(loadDsnSource('postgres', `${field} = ${max}`).sources[0][field]).toBe(max);
      });

      it.each([-1, 0, 'inf', 'nan', max + 1])('rejects %s', value => {
        expect(() => loadDsnSource('postgres', `${field} = ${value}`)).toThrow(`invalid ${field}`);
      });
    });

    // Exercise each restriction in isolation, including options that need
    // companion fields on their own engine (covered by the suites below).
    describe.each<[string, ConnectorType[], string]>([
      ['pool_max_connections = 5', ['postgres', 'mysql'], "'pool_max_connections' but it is only supported for PostgreSQL and MySQL"],
      ['sslrootcert = "ca.pem"', ['postgres'], 'sslrootcert but it is only supported for PostgreSQL'],
      ['sslcert = "client.crt"', ['postgres'], 'sslcert/sslkey but they are only supported for PostgreSQL'],
      ['sslkey = "client.key"', ['postgres'], 'sslcert/sslkey but they are only supported for PostgreSQL'],
      ['authentication = "ntlm"', ['sqlserver'], 'authentication but it is only supported for SQL Server'],
      ['domain = "CORP"', ['sqlserver'], 'domain but it is only supported for SQL Server'],
      ['instanceName = "PROD"', ['sqlserver'], 'instanceName but it is only supported for SQL Server'],
      ['applicationIntent = "ReadOnly"', ['sqlserver'], 'applicationIntent but it is only supported for SQL Server'],
      ['allowPublicKeyRetrieval = true', ['mysql'], 'allowPublicKeyRetrieval but it is only supported for MySQL'],
      ['wallet_location = "/opt/wallet"', ['oracle'], 'wallet_location but it is only supported for Oracle'],
      ['wallet_password = "secret"', ['oracle'], 'wallet_password but it is only supported for Oracle'],
      ['ssl_server_cert_dn = "CN=db"', ['oracle'], 'ssl_server_cert_dn but it is only supported for Oracle'],
      ['search_path = "public"', ['postgres'], "'search_path' but it is only supported for PostgreSQL"],
      ['timezone = "Z"', ['mysql', 'mariadb'], "'timezone' but it is only supported for MySQL and MariaDB"],
      ['charset = "utf8mb4"', ['mysql', 'mariadb'], "'charset' but it is only supported for MySQL and MariaDB"],
      ['collation = "utf8mb4_bin"', ['mysql', 'mariadb'], "'collation' but it is only supported for MySQL and MariaDB"],
      ['[sources.session]\nx = 1', ['mysql', 'postgres', 'clickhouse'], '[sources.session] but it is only supported for MySQL, PostgreSQL and ClickHouse'],
      ['aws_iam_auth = true\naws_region = "eu-west-1"', ['postgres', 'mysql', 'mariadb'], 'only supported for postgres, mysql, and mariadb'],
    ])('%s', (fields, supported, message) => {
      it.each(CONNECTOR_TYPES.filter(type => !supported.includes(type)))('is rejected for %s', type => {
        expect(() => loadDsnSource(type, fields)).toThrow(message);
      });
    });

    it('rejects sslmode for SQLite', () => {
      expect(() => loadSource('sslmode = "require"', 'sqlite')).toThrow('SQLite does not support SSL');
    });

    describe('Oracle wallet options', () => {
      const base = 'oracle://app:pw@db/svc?';
      const load = (query: string, fields = '') =>
        loadToml(`[[sources]]\nid = "adb"\ndsn = "${base}${query}"\n${fields}`)!.sources[0];

      it('builds the same wallet query from fields and a partially configured DSN', () => {
        const fields = 'wallet_password = "p&w"\nssl_server_cert_dn = "CN=adb"';
        const query = `sslmode=require&wallet_location=${encodeURIComponent(tempDir)}`;
        const source = loadSource(`sslmode = "require"\nwallet_location = '${tempDir}'\n${fields}`, 'oracle')!.sources[0];
        const mixed = load(query, fields);
        for (const config of [source, mixed]) {
          expect(config).toMatchObject({ wallet_location: tempDir, wallet_password: 'p&w', ssl_server_cert_dn: 'CN=adb' });
          expect(buildDSNFromSource(config).split('?')[1]).toBe(`${query}&wallet_password=p%26w&ssl_server_cert_dn=CN%3Dadb`);
        }
      });

      it.each([
        ['ssl_server_cert_dn = "CN=db"', 'ssl_server_cert_dn=CN=db', "sslmode is 'not set'"],
        ['sslmode = "disable"\nssl_server_cert_dn = "CN=db"', 'sslmode=disable&ssl_server_cert_dn=CN=db', "sslmode is 'disable'"],
        ['sslmode = "require"\nwallet_password = "x"', 'sslmode=require&wallet_password=x', 'wallet_password but no wallet_location'],
        ['sslmode = "require"\nwallet_location = "/nonexistent/dbhub-wallet"', 'sslmode=require&wallet_location=%2Fnonexistent%2Fdbhub-wallet', 'not an accessible directory'],
        ['sslmode = "require"\nssl_server_cert_dn = " "', 'sslmode=require&ssl_server_cert_dn=', 'invalid ssl_server_cert_dn'],
      ])('rejects invalid fields and equivalent DSN options (%s)', (fields, query, message) => {
        expect(() => loadSource(fields, 'oracle')).toThrow(message);
        expect(() => load(query)).toThrow(message);
      });

      it.each([
        ['a+b==', 'a+b=='],
        ['50%25%20off%', '50% off%'],
      ])('preserves the raw DSN and resolves a matching wallet password (%s)', (raw, password) => {
        const query = `sslmode=verify-full&wallet_location=${encodeURIComponent(tempDir)}&wallet_password=${raw}`;
        expect(load(query).wallet_password).toBe(password);
        expect(buildDSNFromSource(load(query, `wallet_password = "${password}"`))).toBe(base + query);
      });

      it('compares expanded wallet paths without rewriting the DSN', () => {
        const query = 'sslmode=require&wallet_location=~%2F';
        const source = load(query, `wallet_location = '${os.homedir()}'`);
        expect(buildDSNFromSource(source)).toBe(base + query);
      });

      it('rejects conflicting passwords without echoing either value', () => {
        const conflict = () => load('sslmode=require&wallet_location=%2Fw&wallet_password=dsnSecret', 'wallet_password = "fieldSecret"');
        expect(conflict).toThrow('conflicting wallet_password');
        expect(conflict).not.toThrow(/dsnSecret|fieldSecret/);
      });

      it.each([
        ['wallet_location=%2Fa&wallet_location=%2Fb', 'lazy = true', 'wallet_location more than once'],
        ['wallet_location=%2Fa', 'wallet_location = true', 'invalid wallet_location'],
        ['wallet_location=%2Fa', 'wallet_location = "/b"', 'conflicting wallet_location'],
        ['ssl_server_cert_dn=CN=a', 'ssl_server_cert_dn = "CN=b"', 'conflicting ssl_server_cert_dn'],
      ])('checks mixed wallet settings (%s, %s)', (query, fields, message) => {
        expect(() => load('sslmode=require&' + query, fields)).toThrow(message);
      });
    });

    it.each([-1, 0, 1.5, '"5"', 1001])('rejects pool_max_connections = %s', value => {
      expect(() => loadDsnSource('postgres', `pool_max_connections = ${value}`)).toThrow('invalid pool_max_connections');
    });

    describe('invalid field values', () => {
      // Empty and non-string values are the two sides of the
      // `typeof !== "string" || trim() === ""` checks, so both stay.
      it.each([
        ['empty ssh_agent', 'postgres', `${ssh}ssh_agent = ""`, 'invalid ssh_agent'],
        ['non-string ssh_agent', 'postgres', `${ssh}ssh_agent = 123`, 'invalid ssh_agent'],
        // An unusable pin must stop startup instead of leaving the tunnel unverified
        ['empty ssh_host_key_fingerprint', 'postgres', `${ssh}ssh_host_key_fingerprint = ""`, 'invalid ssh_host_key_fingerprint'],
        ['non-string ssh_host_key_fingerprint (TOML array)', 'postgres', `${ssh}ssh_host_key_fingerprint = ["${SSH_FINGERPRINTS[0]}"]`, 'invalid ssh_host_key_fingerprint'],
        ['MD5 ssh_host_key_fingerprint', 'postgres', `${ssh}ssh_host_key_fingerprint = "MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48"`, 'Invalid SSH host key fingerprint'],
        ['out-of-range ssh_port', 'postgres', `${ssh}ssh_key = "~/.ssh/id_rsa"\nssh_port = 99999`, 'invalid ssh_port'],
        ['non-boolean aws_iam_auth', 'postgres', 'aws_iam_auth = "true"', 'invalid aws_iam_auth'],
        ['blank aws_region', 'postgres', 'aws_iam_auth = true\naws_region = "  "', 'invalid aws_region'],
        ['non-string aws_profile', 'postgres', 'aws_iam_auth = true\naws_region = "us-east-1"\naws_profile = 42', 'invalid aws_profile'],
        ['blank aws_profile', 'postgres', 'aws_iam_auth = true\naws_region = "us-east-1"\naws_profile = "   "', 'invalid aws_profile'],
        ['aws_profile without aws_iam_auth', 'postgres', 'aws_profile = "development"', 'aws_profile requires aws_iam_auth = true'],
        ['aws_iam_auth without aws_region', 'mysql', 'aws_iam_auth = true', 'aws_region is not specified'],
        ['unknown sslmode', 'postgres', 'sslmode = "invalid"', "invalid sslmode 'invalid'"],
        ['IANA-zone timezone', 'mysql', 'timezone = "Asia/Seoul"', 'invalid timezone'],
        // ["local"] coerces to the string "local" via RegExp.test(), so the
        // typeof guard is required to reject it before it reaches the driver.
        ['non-string timezone (TOML array)', 'mysql', 'timezone = ["local"]', 'invalid timezone'],
        ['empty charset', 'mysql', 'charset = ""', 'invalid charset'],
        ['non-string charset (TOML array)', 'mysql', 'charset = ["utf8mb4"]', 'invalid charset'],
        ['empty collation', 'mysql', 'collation = ""', 'invalid collation'],
        ['non-string collation (TOML array)', 'mysql', 'collation = ["utf8mb4_0900_ai_ci"]', 'invalid collation'],
      ] as const)('should reject %s', (_label, type, extra, message) => {
        expect(() => loadDsnSource(type, extra)).toThrow(message);
      });
    });

    describe('[sources.session]', () => {
      // A row gives the body of the [sources.session] table; `inline` replaces
      // the table with a plain key.
      const sessionToml = (body: string | { inline: string }): string =>
        typeof body === 'string' ? `\n[sources.session]\n${body}` : body.inline;

      it.each([
        ['mysql', 'transaction_read_only = 1\nlock_wait_timeout = 5\ntime_zone = "+09:00"', { transaction_read_only: 1, lock_wait_timeout: 5, time_zone: '+09:00' }],
        ['mysql', 'max_heap_table_size = 9223372036854775807', { max_heap_table_size: 9223372036854775807n }],
        ['postgres', 'lock_timeout = "5s"\n"pg_stat_statements.track" = "all"\njit = false', { lock_timeout: '5s', 'pg_stat_statements.track': 'all', jit: false }],
        ['clickhouse', 'max_rows_to_read = 1000000000\nmax_memory_usage = "10G"\nuse_uncompressed_cache = false', { max_rows_to_read: 1000000000, max_memory_usage: '10G', use_uncompressed_cache: false }],
      ] as const)('should accept a %s session table and echo it back', (type, body, expected) => {
        const result = loadDsnSource(type, sessionToml(body));

        expect(result?.sources[0].session).toEqual(expected);
      });

      it.each([
        ['a non-table value', 'mysql', { inline: 'session = 5' }, 'must be a table'],
        ['a datetime in place of the table', 'postgres', { inline: 'session = 2024-01-01T00:00:00Z' }, 'must be a table'],
        ['a local date in place of the table', 'mysql', { inline: 'session = 1979-05-27' }, 'must be a table'],
        ['a name that is not an identifier', 'mysql', '"lock wait" = 5', "invalid setting name 'lock wait'"],
        ['a dotted name on MySQL', 'mysql', '"a.b" = 1', "invalid setting name 'a.b'"],
        ['a name with more than one dot on PostgreSQL', 'postgres', '"a.b.c" = 1', "invalid setting name 'a.b.c'"],
        ['max_execution_time on MySQL', 'mysql', 'MAX_EXECUTION_TIME = 1000', "Use 'query_timeout' instead"],
        ['statement_timeout on PostgreSQL', 'postgres', 'statement_timeout = "5s"', "Use 'query_timeout' instead"],
        ['search_path on PostgreSQL', 'postgres', 'search_path = "app"', "Use 'search_path' instead"],
        ['max_execution_time on ClickHouse', 'clickhouse', 'max_execution_time = 30', "Use 'query_timeout' instead"],
        ['readonly on ClickHouse', 'clickhouse', 'readonly = 2', "Use a tool's 'readonly' option"],
        ['the errors-as-rows setting on ClickHouse', 'clickhouse', 'http_write_exception_in_output_format = 1', 'which DBHub turns off itself'],
        ['an HTTP interface parameter on ClickHouse', 'clickhouse', 'session_id = "abc"', "a parameter of ClickHouse's HTTP interface"],
        ['a query parameter binding on ClickHouse', 'clickhouse', 'param_tenant = "acme"', "a parameter of ClickHouse's HTTP interface"],
        ['an array value', 'mysql', 'sql_mode = ["ANSI"]', "invalid value for 'sql_mode'"],
        ['a nested table', 'postgres', '[sources.session.lock_timeout]\nx = 1', "invalid value for 'lock_timeout'"],
        ['a date value', 'postgres', 'datestyle = 1979-05-27', "invalid value for 'datestyle'"],
        ['a backslash in a MySQL string', 'mysql', 'sql_mode = "A\\\\B"', 'must not contain backslashes'],
        ['a NUL in a PostgreSQL string', 'postgres', 'application_name = "a\\u0000b"', 'must not contain NUL'],
      ] as const)('should reject %s', (_label, type, body, message) => {
        expect(() => loadDsnSource(type, sessionToml(body))).toThrow(message);
      });
    });

    describe('DSN/field conflicts', () => {
      it.each([
        ['postgres://u:p@db/shop', 5432],
        ['postgres://u:p@db:5555/shop', 5555],
        ['clickhouse://db/shop?sslmode=require', 8443],
        ['clickhouse://db/shop', 8123],
        ['redis://cache/0', 6379],
        ['mongodb://db/shop', 27017],
      ] as const)('checks the effective port of %s', (dsn, port) => {
        const load = (value: number) => loadToml(`[[sources]]\nid = "db"\ndsn = "${dsn}"\nport = ${value}`);
        expect(load(port).sources[0].port).toBe(port);
        expect(() => load(port + 1)).toThrow('conflicting port');
      });

      it.each(['mongodb+srv://cluster.example.com/shop', 'mongodb://a,b/shop'])(
        'rejects a standalone port for %s', dsn => {
          expect(() => loadToml(`[[sources]]\nid = "db"\ndsn = "${dsn}"\nport = 27017`)).toThrow('SRV or seed list');
        }
      );

      // A DSN already encodes the connection identity; setting a field to a
      // different value is silently ignored at connection time, so it must error.
      it.each([
        ['host', 'dsn = "postgres://dsn_user:pass@dsn_host:5432/dsn_db"\ntype = "postgres"\nhost = "explicit_host"', 'conflicting host'],
        ['user', 'dsn = "postgres://dsn_user:pass@localhost:5432/db"\nuser = "other_user"', 'conflicting user'],
        ['database', 'dsn = "postgres://user:pass@localhost:5432/dsn_db"\ndatabase = "other_db"', 'conflicting database'],
        // The field is never injected into the DSN, so accepting this would
        // silently connect without a default database
        ['database (the DSN names none)', 'dsn = "mysql://user:pass@localhost:3306/"\ndatabase = "myapp"', 'the DSN names no database'],
        ['sslmode', 'dsn = "postgres://user:pass@localhost:5432/db?sslmode=disable"\nsslmode = "require"', 'conflicting sslmode'],
        // SafeURL drops `?sslmode=`, but an empty DSN value is still "present"
        ['sslmode against an empty DSN sslmode (?sslmode=)', 'dsn = "postgres://user:pass@localhost:5432/db?sslmode="\nsslmode = "require"', 'conflicting sslmode'],
        ['type = "sqlite" against a non-SQLite DSN', 'type = "sqlite"\ndsn = "postgres://user:pass@localhost:5432/db"', 'conflicting type'],
        ['type = "postgres" against a SQLite DSN', 'type = "postgres"\ndsn = "sqlite:///path/to/db.sqlite"', 'conflicting type'],
        ['instanceName', 'dsn = "sqlserver://sa:pass@localhost:1433/db?instanceName=ENV1"\ninstanceName = "ENV2"', 'conflicting instanceName'],
        ['applicationIntent', 'dsn = "sqlserver://sa:pass@localhost:1433/db?applicationIntent=ReadWrite"\napplicationIntent = "ReadOnly"', 'conflicting applicationIntent'],
        // The SQL Server parser decodes query keys, so an encoded key must still count as present
        ['applicationIntent against an ADO.NET-cased DSN key', 'dsn = "sqlserver://sa:pass@localhost:1433/db?ApplicationIntent=ReadWrite"\napplicationIntent = "ReadOnly"', 'conflicting applicationIntent'],
        ['applicationIntent against a percent-encoded DSN key', 'dsn = "sqlserver://sa:pass@localhost:1433/db?%61pplicationIntent=ReadWrite"\napplicationIntent = "ReadOnly"', 'conflicting applicationIntent'],
        ['sslcert', 'dsn = "postgres://user:pass@localhost:5432/db?sslmode=require&sslcert=%2Fother.crt&sslkey=%2Fclient.key"\nsslcert = "/client.crt"\nsslkey = "/client.key"', 'conflicting sslcert'],
        // Off in the file must not be turned on by the DSN, nor the other way round
        ['allowPublicKeyRetrieval = false', 'dsn = "mysql://user:pass@localhost:3306/db?allowPublicKeyRetrieval=true"\nallowPublicKeyRetrieval = false', 'conflicting allowPublicKeyRetrieval'],
        ['allowPublicKeyRetrieval = true', 'dsn = "mysql://user:pass@localhost:3306/db?allowPublicKeyRetrieval=false"\nallowPublicKeyRetrieval = true', 'conflicting allowPublicKeyRetrieval'],
      ])('should reject a %s field that conflicts with the DSN', (_label, body, message) => {
        expect(() => loadToml(`
[[sources]]
id = "test_db"
${body}
`)).toThrow(message);
      });

      it.each([
        'postgres://db/shop', 'clickhouse://db/shop', 'redis://cache/0',
        'redis://:secret@cache/0', 'mongodb://a,b/shop', 'sqlserver://db/shop',
      ])('rejects a user field ignored by %s', dsn => {
        expect(() => loadToml(`[[sources]]\nid = "db"\ndsn = "${dsn}"\nuser = "alice"`))
          .toThrow('the DSN has no username');
      });

      it('allows IAM to supply a username absent from the DSN', () => {
        const [source] = loadToml(`
[[sources]]
id = "db"
dsn = "postgres://db/shop"
user = "alice"
aws_iam_auth = true
aws_region = "us-east-1"
`).sources;
        expect(source.user).toBe('alice');
      });

      it('should accept identity fields that match the DSN, comparing the host case-insensitively', () => {
        const result = loadToml(`
[[sources]]
id = "redundant"
dsn = "postgres://dsn_user:pass@DSN_HOST:5432/dsn_db"
type = "postgres"
host = "dsn_host"
port = 5432
database = "dsn_db"
user = "dsn_user"
`);

        expect(result?.sources[0]).toMatchObject({
          id: 'redundant',
          type: 'postgres',
          host: 'dsn_host',
          port: 5432,
          database: 'dsn_db',
          user: 'dsn_user',
        });
      });

      it.each([
        ['conflicts with the DSN password', 'postgres://user:dsn_pass@localhost:5432/db', "password' field that conflicts"],
        ['is set but the DSN has no password', 'postgres://user@localhost:5432/db', 'the DSN has no password'],
      ])('should reject a password field that %s without echoing a password', (_label, dsn, message) => {
        const toml = `
[[sources]]
id = "test_db"
dsn = "${dsn}"
password = "field_pass"
`;

        expect(() => loadToml(toml)).toThrow(message);
        // The error must not echo either password value
        expect(() => loadToml(toml)).not.toThrow(/dsn_pass|field_pass/);
      });
    });

    describe('sslmode validation', () => {
      it('reports an unsupported mode before checking for conflicts with the DSN', () => {
        expect(() => loadToml('[[sources]]\nid = "db"\ndsn = "oracle://u:p@db/svc?sslmode=require"\nsslmode = "verify-ca"'))
          .toThrow("sslmode 'verify-ca' which is not supported for oracle");
      });

      it('should preserve a matching encoded SQL Server sslmode', async () => {
        const dsn = 'sqlserver://user:pass@localhost:1433/db?%73slmode=verify%2Dfull';
        const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "${dsn}"
sslmode = "verify-full"
`);
        const builtDSN = buildDSNFromSource(result!.sources[0]);
        expect(builtDSN).toBe(dsn);
        const config = await parseSqlServerDsn(builtDSN);
        expect(config.options?.encrypt).toBe(true);
        expect(config.options?.trustServerCertificate).toBe(false);
      });

      it('should reject a conflicting encoded SQL Server sslmode without reflecting the input', () => {
        expect(() => loadToml(`
[[sources]]
id = "test_db"
dsn = "sqlserver://user:pass@localhost:1433/db?%73slmode=disable"
sslmode = "verify-full"
`)).toThrow(new Error(
          `Failed to load TOML configuration from ${path.join(tempDir, 'dbhub.toml')}: ` +
          'Conflicting SQL Server sslmode. Set sslmode in only one place, or make the two values match.'
        ));
      });

      it.each(['disable', 'verify-full', ''])(
        'should reject duplicate SQL Server modes after TOML processing (%j)',
        async (trailingMode) => {
          const dsn = `sqlserver://user:pass@localhost:1433/db?sslmode=verify-full&sslmode=${trailingMode}`;
          const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "${dsn}"
sslmode = "verify-full"
`);
          const builtDSN = buildDSNFromSource(result!.sources[0]);
          expect(result?.sources[0].sslmode).toBe('verify-full');
          expect(builtDSN).toBe(dsn);
          await expect(parseSqlServerDsn(builtDSN)).rejects.toMatchObject({
            message: 'Failed to parse SQL Server DSN: Invalid sslmode. Specify exactly one value: disable, require, verify-full',
          });
        }
      );

      it.each([
        ['disable', 'postgres', 'postgres://user:pass@localhost:5432/testdb?sslmode=disable'],
        ['require', 'postgres', 'postgres://user:pass@localhost:5432/testdb?sslmode=require'],
        ['verify-ca', 'postgres', 'postgres://user:pass@localhost:5432/testdb?sslmode=verify-ca'],
        ['verify-full', 'postgres', 'postgres://user:pass@localhost:5432/testdb?sslmode=verify-full'],
        ['verify-full', 'sqlserver', 'sqlserver://user:pass@localhost:1433/testdb?sslmode=verify-full'],
        ['verify-full', 'oracle', 'oracle://user:pass@localhost:1521/testdb?sslmode=verify-full'],
        ['verify-ca', 'mysql', 'mysql://user:pass@localhost:3306/testdb?sslmode=verify-ca'],
        ['verify-full', 'mysql', 'mysql://user:pass@localhost:3306/testdb?sslmode=verify-full'],
        ['verify-ca', 'mariadb', 'mariadb://user:pass@localhost:3306/testdb?sslmode=verify-ca'],
        ['verify-full', 'mariadb', 'mariadb://user:pass@localhost:3306/testdb?sslmode=verify-full'],
      ])('should accept sslmode = %j for %s and carry it into the DSN', (sslmode, type, expectedDSN) => {
        const result = loadSource(`sslmode = "${sslmode}"`, type);

        expect(result?.sources[0].sslmode).toBe(sslmode);
        expect(buildDSNFromSource(result!.sources[0])).toBe(expectedDSN);
      });

      it.each([
        ['literal', '', 'disable'],
        ['environment', '${TEST_SSLMODE}', 'require'],
      ])('should reject an empty %s sslmode before DSN fallback', (_name, sslmode, dsnSslmode) => {
        vi.stubEnv('TEST_SSLMODE', '');

        expect(() => loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://fakeuser:fakepass@localhost:5432/testdb?sslmode=${dsnSslmode}"
sslmode = "${sslmode}"
`)).toThrow("invalid sslmode ''");
      });

      it.each([
        ['populate the sslmode field from the DSN query parameter', ''],
        ['accept an sslmode field that matches the DSN', 'sslmode = "require"'],
      ])('should %s', (_label, sslmodeLine) => {
        const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://user:pass@localhost:5432/db?sslmode=require"
${sslmodeLine}
`);

        expect(result?.sources[0].sslmode).toBe('require');
      });

      it.each([
        ['verify-ca', 'sqlserver'],
        ['verify-ca', 'oracle'],
      ])('should reject sslmode = %j for %s', (sslmode, type) => {
        expect(() => loadSource(`sslmode = "${sslmode}"`, type)).toThrow(
          `sslmode '${sslmode}' which is not supported for ${type}`
        );
      });
    });

    describe('PostgreSQL certificate files', () => {
      beforeEach(() => {
        vi.stubEnv('HOME', tempDir);
        vi.stubEnv('USERPROFILE', tempDir);
        for (const name of ['ca.pem', 'client.crt', 'client.key']) {
          fs.writeFileSync(path.join(tempDir, name), name);
        }
      });

      const pair = 'sslcert = "~/client.crt"\nsslkey = "~/client.key"';
      const ca = 'sslrootcert = "~/ca.pem"';

      it.each([
        ['require', pair, ['sslcert', 'sslkey']],
        ['verify-ca', ca, ['sslrootcert']],
        ['verify-ca', pair, ['sslcert', 'sslkey']],
        ['verify-full', pair, ['sslcert', 'sslkey']],
        ['verify-full', `${ca}\n${pair}`, ['sslrootcert', 'sslcert', 'sslkey']],
      ] as const)('expands paths and builds the DSN for %s with %s', (mode, fields, expected) => {
        const source = loadSource(`sslmode = "${mode}"\n${fields}`)!.sources[0];
        const query = new URL(buildDSNFromSource(source)).searchParams;
        const paths = { sslrootcert: 'ca.pem', sslcert: 'client.crt', sslkey: 'client.key' };
        expect([...query.keys()]).toEqual(['sslmode', ...expected]);
        expect(query.get('sslmode')).toBe(mode);
        for (const key of expected) {
          expect(source[key]).toBe(path.join(tempDir, paths[key]));
          expect(query.get(key)).toBe(source[key]);
        }
      });

      it.each(['', pair])('accepts matching paths from an encoded DSN with fields %j', fields => {
        const sslcert = path.join(tempDir, 'client.crt');
        const sslkey = path.join(tempDir, 'client.key');
        const dsn = `postgres://u:p@db/test?%73slmode=require&sslcert=${encodeURIComponent(sslcert)}&sslkey=${encodeURIComponent(sslkey)}`;
        const source = loadToml(`[[sources]]\nid = "db"\ndsn = "${dsn}"\n${fields}`)!.sources[0];
        expect(source).toMatchObject({ sslmode: 'require', sslcert, sslkey });
        expect(buildDSNFromSource(source)).toBe(dsn);
      });

      it.each([
        ['sslmode = "verify-full"\nsslrootcert = 123', 'non-empty path for sslrootcert'],
        ['sslmode = "require"\nsslcert = "~/client.crt"\nsslkey = ""', 'non-empty path for sslkey'],
        [ca, "sslrootcert requires sslmode 'verify-ca' or 'verify-full'"],
        [`sslmode = "require"\n${ca}`, "sslrootcert requires sslmode 'verify-ca' or 'verify-full'"],
        [pair, "sslcert/sslkey require sslmode to be one of require, verify-ca, verify-full (got 'not set')"],
        [`sslmode = "disable"\n${pair}`, "sslcert/sslkey require sslmode to be one of require, verify-ca, verify-full (got 'disable')"],
        ['sslmode = "require"\nsslcert = "~/client.crt"', 'sslcert without sslkey'],
        ['sslmode = "require"\nsslkey = "~/client.key"', 'sslkey without sslcert'],
        ['sslmode = "verify-ca"\nsslrootcert = "~/missing"', 'sslrootcert file not found or not accessible'],
        ['sslmode = "require"\nsslcert = "~/client.crt"\nsslkey = "~/missing"', 'sslkey file not found or not accessible'],
        ['sslmode = "require"\nsslcert = "~/"\nsslkey = "~/client.key"', 'sslcert path is not a regular file'],
      ])('rejects invalid certificate settings (%s)', (fields, error) => {
        expect(() => loadSource(fields)).toThrow(error);
      });
    });

    describe('MySQL allowPublicKeyRetrieval', () => {
      const load = (query: string, fields = '') =>
        loadToml(`[[sources]]\nid = "db"\nlazy = true\ndsn = "mysql://user:pass@localhost:3306/db${query}"\n${fields}`)!.sources[0];

      it.each([
        ['allowPublicKeyRetrieval = "true"'],
        ['allowPublicKeyRetrieval = 1'],
      ])('rejects a value that is not a boolean (%s)', (field) => {
        expect(() => loadSource(field, 'mysql')).toThrow('Invalid allowPublicKeyRetrieval. Must be a boolean');
      });

      it.each([
        ['?allowPublicKeyRetrieval=1', 'Invalid allowPublicKeyRetrieval. Valid values: true, false'],
        ['?allowPublicKeyRetrieval=TRUE', 'Invalid allowPublicKeyRetrieval. Valid values: true, false'],
        ['?allowPublicKeyRetrieval=', 'Invalid allowPublicKeyRetrieval. Valid values: true, false'],
        ['?allowPublicKeyRetrieval=false&allowPublicKeyRetrieval=true', 'Specify allowPublicKeyRetrieval only once'],
      ])('validates the DSN option of a lazy source (%s)', (query, message) => {
        expect(() => load(query)).toThrow(message);
      });

      // The conflict message quotes both values, and either may have been
      // interpolated from a secret: only true and false get that far.
      it.each([
        ['the DSN option', '?allowPublicKeyRetrieval=hunter2', 'allowPublicKeyRetrieval = true', 'Valid values: true, false'],
        ['the field', '?allowPublicKeyRetrieval=true', 'allowPublicKeyRetrieval = "hunter2"', 'Must be a boolean'],
      ])('does not quote an invalid value of %s beside a valid one', (_label, query, fields, message) => {
        const load = () => loadToml(`[[sources]]\nid = "db"\ndsn = "mysql://user:pass@localhost:3306/db${query}"\n${fields}`);
        expect(load).toThrow(message);
        expect(load).not.toThrow(/hunter2|conflicting/);
      });

      it.each([
        ['the field', '', 'allowPublicKeyRetrieval = true', '?allowPublicKeyRetrieval=true'],
        ['the field beside sslmode', '', 'allowPublicKeyRetrieval = true\nsslmode = "disable"', '?allowPublicKeyRetrieval=true&sslmode=disable'],
        ['the DSN', '?allowPublicKeyRetrieval=true', '', '?allowPublicKeyRetrieval=true'],
        ['both, once', '?allowPublicKeyRetrieval=true', 'allowPublicKeyRetrieval = true', '?allowPublicKeyRetrieval=true'],
      ])('passes it to the connector when set in %s', (_label, query, fields, expected) => {
        expect(buildDSNFromSource(load(query, fields))).toBe(`mysql://user:pass@localhost:3306/db${expected}`);
      });

      it.each([
        ['nothing is set', '', ''],
        ['the field is false', '', 'allowPublicKeyRetrieval = false'],
      ])('leaves it out when %s', (_label, query, fields) => {
        expect(buildDSNFromSource(load(query, fields))).toBe('mysql://user:pass@localhost:3306/db');
      });

      it('builds it into a DSN made from connection parameters', () => {
        const source = loadSource('allowPublicKeyRetrieval = true', 'mysql')!.sources[0];
        expect(new URL(buildDSNFromSource(source)).searchParams.get('allowPublicKeyRetrieval')).toBe('true');
      });
    });

    describe('SQL Server authentication validation', () => {
      it.each([
        ['authentication = "ntlm"\ndomain = "CORP"', ''],
        ['authentication = "ntlm"', '?domain=CORP'],
        ['domain = "CORP"', '?authentication=ntlm'],
      ])('accepts NTLM and domain across TOML and DSN (%s)', (fields, query) => {
        const source = loadToml(`[[sources]]\nid = "db"\ndsn = "sqlserver://user:pass@host/db${query}"\n${fields}`)!.sources[0];
        const params = new URL(buildDSNFromSource(source)).searchParams;
        expect(params.getAll('authentication')).toEqual(['ntlm']);
        expect(params.getAll('domain')).toEqual(['CORP']);
      });

      it.each(['azure-active-directory-access-token', 'entra-service-principal'])('builds a passwordless DSN for %s', method => {
        const source = loadToml(`
[[sources]]
id = "db"
type = "sqlserver"
host = "db.example.com"
database = "testdb"
user = "admin@example.com"
authentication = "${method}"
sslmode = "require"
`)!.sources[0];
        expect(source.password).toBeUndefined();
        expect(buildDSNFromSource(source)).toBe(
          `sqlserver://admin%40example.com:@db.example.com:1433/testdb?authentication=${method}&sslmode=require`
        );
      });

      it.each([
        ['authentication = "invalid"', 'Invalid authentication'],
        ['authentication = "ntlm"', "NTLM authentication requires 'domain'"],
        ['domain = "MYDOMAIN"', "requires 'authentication=ntlm'"],
        ['authentication = "azure-active-directory-access-token"\ndomain = "MYDOMAIN"', "requires 'authentication=ntlm'"],
        ['instanceName = 123', 'Invalid instanceName'],
        ['instanceName = "  "', 'Invalid instanceName'],
        ['applicationIntent = "Secondary"', "invalid applicationIntent 'Secondary'"],
        ['applicationIntent = true', "invalid applicationIntent 'true'"],
      ])('rejects invalid SQL Server settings (%s)', (fields, message) => {
        expect(() => loadSource(fields, 'sqlserver')).toThrow(message);
      });

      it.each([
        ['authentication=unknown', 'Invalid authentication'],
        ['authentication=ntlm&%61uthentication=entra-service-principal', 'Specify authentication only once'],
        ['authentication=entra-service-principal&domain=CORP', "requires 'authentication=ntlm'"],
        ['applicationIntent=Secondary', 'Invalid applicationIntent'],
        ['applicationIntent=', 'Invalid applicationIntent'],
        ['applicationIntent=ReadOnly&ApplicationIntent=ReadOnly', 'Invalid applicationIntent'],
      ])('validates SQL Server DSN options in lazy sources (%s)', (query, message) => {
        expect(() => loadToml(`[[sources]]\nid = "db"\nlazy = true\ndsn = "sqlserver://user@host/db?${query}"`)).toThrow(message);
      });

      it.each(['instanceName=', 'instanceName=%20', 'instanceName=EAST&instanceName=WEST', 'instanceName=EAST&%49nstanceName=WEST'])(
        'rejects ambiguous or empty instances before connecting (%s)', async query => {
          const dsn = `sqlserver://user@host/db?${query}`;
          const field = query.includes('EAST') ? '\ninstanceName = "EAST"' : '';
          expect(() => loadToml(`[[sources]]\nid = "db"\nlazy = true\ndsn = "${dsn}"${field}`)).toThrow(/instanceName/);
          await expect(parseSqlServerDsn(dsn)).rejects.toThrow(/instanceName/);
        }
      );

      it('passes the validated instance to the driver once', async () => {
        const dsn = 'sqlserver://user@host/db?InstanceName=E%41ST';
        const source = loadToml(`[[sources]]\nid = "db"\ndsn = "${dsn}"\ninstanceName = "EAST"`)!.sources[0];
        expect(buildDSNFromSource(source)).toBe(dsn);
        expect((await parseSqlServerDsn(dsn)).options?.instanceName).toBe('EAST');
      });

      it.each(['ReadOnly', 'readwrite'])('should accept applicationIntent = "%s"', (intent) => {
        expect(loadSource(`applicationIntent = "${intent}"`, 'sqlserver')?.sources[0].applicationIntent).toBe(intent);
      });

      it('should accept applicationIntent matching the DSN case-insensitively', () => {
        const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "sqlserver://user:pass@localhost:1433/testdb?applicationIntent=readonly"
applicationIntent = "ReadOnly"
`);

        expect(buildDSNFromSource(result!.sources[0])).toBe('sqlserver://user:pass@localhost:1433/testdb?applicationIntent=readonly');
      });
    });

    it.each(['postgres', 'mysql', 'mariadb'])('allows passwordless IAM for %s', type => {
      const result = loadToml(`
[[sources]]
id = "iam"
type = "${type}"
host = "db.example.com"
database = "mydb"
user = "dbuser@example.com"
aws_iam_auth = true
aws_region = "eu-west-1"
aws_profile = "development"
`);
      const source = result!.sources[0];
      expect(source).toMatchObject({ type, aws_iam_auth: true, aws_region: 'eu-west-1', aws_profile: 'development' });
      expect(source.password).toBeUndefined();
      expect(buildDSNFromSource(source)).toContain('dbuser%40example.com:@db.example.com');
    });
  });

  describe('buildDSNFromSource', () => {
    it('should return DSN if already provided', () => {
      // No `type`: a raw source carries only what the file gave it
      const source = { id: 'test', dsn: 'postgres://user:pass@localhost:5432/db' } as SourceConfig;

      expect(buildDSNFromSource(source)).toBe('postgres://user:pass@localhost:5432/db');
    });

    it.each([
      ['bracket an IPv6 host', '2001:db8::10', '[2001:db8::10]:5432'],
      ['keep the brackets of an IPv6 host', '[::1]', '[::1]:5432'],
      ['keep a port written in the host as it is', 'db.example.com:5433', 'db.example.com:5433:5432'],
    ])('should %s', (_label, host, authority) => {
      const source: SourceConfig = { id: 'test', type: 'postgres', host, user: 'user', password: 'pass', database: 'db' };

      expect(buildDSNFromSource(source)).toBe(`postgres://user:pass@${authority}/db`);
    });

    // The part before the query must survive a merge byte for byte.
    it.each<[SourceConfig['type'], string, Partial<SourceConfig>, string]>([
      ['postgres', '', { sslmode: 'require' }, '?sslmode=require'],
      ['postgres', '?', { sslmode: 'require' }, '?sslmode=require'],
      ['postgres', '?x=1&', { sslmode: 'require' }, '?x=1&sslmode=require'],
      ['postgres', '?sslmode=require', { sslmode: 'require' }, '?sslmode=require'],
      ['postgres', '?sslmode=', { sslmode: 'require' }, '?sslmode='],
      ['postgres', '?sslmode', { sslmode: 'require' }, '?sslmode'],
      ['sqlserver', '?instanceName=ENV1', { sslmode: 'require' }, '?instanceName=ENV1&sslmode=require'],
      ['sqlserver', '', { instanceName: 'ENV1' }, '?instanceName=ENV1'],
      ['sqlserver', '', { authentication: 'ntlm', domain: 'CORP' }, '?authentication=ntlm&domain=CORP'],
      ['sqlserver', '?sslmode=require', { applicationIntent: 'ReadOnly' }, '?sslmode=require&applicationIntent=ReadOnly'],
      ['sqlserver', '?ApplicationIntent=ReadOnly', { applicationIntent: 'ReadOnly' }, '?ApplicationIntent=ReadOnly'],
      [
        'postgres', '', { sslmode: 'verify-ca', sslrootcert: '/etc/ssl/ca bundle.pem' },
        '?sslmode=verify-ca&sslrootcert=%2Fetc%2Fssl%2Fca%20bundle.pem',
      ],
      [
        'postgres', '', { sslmode: 'require', sslcert: '/etc/ssl/client cert.crt', sslkey: '/etc/ssl/client.key' },
        '?sslmode=require&sslcert=%2Fetc%2Fssl%2Fclient%20cert.crt&sslkey=%2Fetc%2Fssl%2Fclient.key',
      ],
      [
        'postgres', '?sslmode=require&sslcert=%2Fc.crt&sslkey=%2Fc.key',
        { sslcert: '/c.crt', sslkey: '/c.key' }, '?sslmode=require&sslcert=%2Fc.crt&sslkey=%2Fc.key',
      ],
      ['postgres', '', { sslmode: 'disable', sslcert: '/c.crt', sslkey: '/c.key' }, '?sslmode=disable'],
      ['postgres', '', { sslmode: 'require', sslrootcert: '/etc/ssl/ca.pem' }, '?sslmode=require'],
      ['sqlite', '', { sslmode: 'require' }, ''],
    ])('merges %s query "%s" with %j', (type, query, fields, expected) => {
      const base = type === 'sqlite' ? 'sqlite:///path/to/db.sqlite' : `${type}://user:p%40ss@localhost/db`;
      expect(buildDSNFromSource({ id: 'test', type, dsn: base + query, ...fields })).toBe(base + expected);
    });

    // DSNs built from connection parameters. Default ports per database type
    // are covered by the sslmode table above and the Oracle test.
    it.each<[string, Omit<SourceConfig, 'id'>, string]>([
      [
        'build SQL Server DSN with all parameters',
        { type: 'sqlserver', host: 'sqlserver.corp.local', port: 1433, database: 'appdb', user: 'jsmith', password: 'secret', instanceName: 'PROD', authentication: 'ntlm', domain: 'CORP', applicationIntent: 'ReadOnly', sslmode: 'require' },
        'sqlserver://jsmith:secret@sqlserver.corp.local:1433/appdb?instanceName=PROD&authentication=ntlm&domain=CORP&applicationIntent=ReadOnly&sslmode=require',
      ],
      [
        'encode special characters in credentials',
        { type: 'postgres', host: 'localhost', database: 'db', user: 'user@domain.com', password: 'pass@word#123' },
        'postgres://user%40domain.com:pass%40word%23123@localhost:5432/db',
      ],
      [
        'allow missing password when aws_iam_auth is enabled',
        { type: 'postgres', host: 'mydb.abc123.eu-west-1.rds.amazonaws.com', database: 'mydb', user: 'dbuser@example.com', aws_iam_auth: true, aws_region: 'eu-west-1' },
        'postgres://dbuser%40example.com:@mydb.abc123.eu-west-1.rds.amazonaws.com:5432/mydb',
      ],
      [
        'use custom port when provided',
        { type: 'postgres', host: 'localhost', port: 9999, database: 'db', user: 'user', password: 'pass' },
        'postgres://user:pass@localhost:9999/db',
      ],
    ])('should %s', (_label, source, expectedDSN) => {
      expect(buildDSNFromSource({ id: 'test', ...source })).toBe(expectedDSN);
    });

    it.each<[string, Omit<SourceConfig, 'id'>, string]>([
      [
        'type is missing',
        { host: 'localhost', database: 'db', user: 'user', password: 'pass' } as Omit<SourceConfig, 'id'>,
        "'type' field is required when 'dsn' is not provided",
      ],
      ['SQLite is missing database', { type: 'sqlite' }, "'database' field is required for SQLite"],
      [
        'required connection params (user, database) are missing',
        { type: 'postgres', host: 'localhost' },
        'missing required connection parameters',
      ],
      [
        'password is missing for ordinary PostgreSQL authentication',
        { type: 'postgres', host: 'localhost', database: 'testdb', user: 'user' },
        'password is required',
      ],
      [
        'required connection params (database) are missing for ClickHouse',
        { type: 'clickhouse', host: 'localhost', user: 'default' },
        'missing required connection parameters',
      ],
      [
        'password is missing and aws_iam_auth is set on an unsupported type',
        { type: 'sqlserver', host: 'localhost', database: 'master', user: 'sa', aws_iam_auth: true, aws_region: 'eu-west-1' },
        'password is required',
      ],
    ])('should throw error when %s', (_label, source, message) => {
      expect(() => buildDSNFromSource({ id: 'test', ...source })).toThrow(message);
    });

    // ClickHouse serves HTTP and HTTPS on different ports, and its out-of-the-box
    // `default` user has no password.
    it.each<[string, Omit<SourceConfig, 'id'>, string]>([
      [
        'the HTTP port without sslmode',
        { type: 'clickhouse', host: 'ch.local', database: 'analytics', user: 'reader', password: 'p@ss' },
        'clickhouse://reader:p%40ss@ch.local:8123/analytics',
      ],
      [
        'the HTTPS port with sslmode=require',
        { type: 'clickhouse', host: 'x.clickhouse.cloud', database: 'default', user: 'default', password: 'pw', sslmode: 'require' },
        'clickhouse://default:pw@x.clickhouse.cloud:8443/default?sslmode=require',
      ],
      [
        'the HTTPS port with sslmode=verify-full',
        { type: 'clickhouse', host: 'x.clickhouse.cloud', database: 'default', user: 'default', password: 'pw', sslmode: 'verify-full' },
        'clickhouse://default:pw@x.clickhouse.cloud:8443/default?sslmode=verify-full',
      ],
      [
        'an explicit port over either default',
        { type: 'clickhouse', host: 'ch.local', port: 9443, database: 'default', user: 'default', password: 'pw', sslmode: 'require' },
        'clickhouse://default:pw@ch.local:9443/default?sslmode=require',
      ],
      [
        'no password',
        { type: 'clickhouse', host: 'localhost', database: 'default', user: 'default' },
        'clickhouse://default:@localhost:8123/default',
      ],
    ])('should build a ClickHouse DSN with %s', (_label, source, expectedDSN) => {
      expect(buildDSNFromSource({ id: 'test', ...source })).toBe(expectedDSN);
    });

    // The DSN is only an intermediate encoding; what matters is the path the
    // connector ends up opening. Asserting the DSN string on its own let an
    // encoding that rewrote absolute paths into relative ones pass unnoticed.
    describe('SQLite path round-trip through parseSqliteDsn', () => {
      const roundTrip = (database: string): string => {
        const dsn = buildDSNFromSource({ id: 'test', type: 'sqlite', database });
        return parseSqliteDsn(dsn);
      };

      it.each([
        ['a POSIX absolute path', '/var/lib/app/data.db'],
        ['a Windows drive-letter path', 'C:/Data/app/data.db'],
        ['a path containing spaces', '/var/lib/my app/data.db'],
        ['the :memory: sentinel', ':memory:'],
      ])('preserves %s', (_label, database) => {
        expect(roundTrip(database)).toBe(database);
      });
    });
  });

  describe('Integration scenarios', () => {
    it('should handle complete multi-database config with SSH tunnels', () => {
      const result = loadToml(`
[[sources]]
id = "prod_pg"
dsn = "postgres://user:pass@10.0.0.5:5432/production"
ssh_host = "bastion.example.com"
ssh_port = 22
ssh_user = "ubuntu"
ssh_key = "~/.ssh/prod_key"

[[sources]]
id = "staging_mysql"
type = "mysql"
host = "localhost"
port = 3307
database = "staging"
user = "devuser"
password = "devpass"

[[sources]]
id = "local_sqlite"
type = "sqlite"
database = "~/databases/local.db"
`);

      expect(result?.sources).toHaveLength(3);

      // Verify first source (with SSH) - DSN fields should be parsed
      expect(result?.sources[0]).toMatchObject({
        id: 'prod_pg',
        dsn: 'postgres://user:pass@10.0.0.5:5432/production',
        type: 'postgres',
        host: '10.0.0.5',
        port: 5432,
        database: 'production',
        user: 'user',
        ssh_host: 'bastion.example.com',
        ssh_port: 22,
        ssh_user: 'ubuntu',
      });
      expect(result?.sources[0].ssh_key).toBe(path.join(os.homedir(), '.ssh', 'prod_key'));

      // Verify second source (MySQL with params)
      expect(result?.sources[1]).toEqual({
        id: 'staging_mysql',
        type: 'mysql',
        host: 'localhost',
        port: 3307,
        database: 'staging',
        user: 'devuser',
        password: 'devpass',
      });

      // Verify third source (SQLite). Separators are normalised to forward
      // slashes. On Windows path.join yields backslashes, and
      // `sqlite:///C:\Users\...` does not match the drive-letter branch of
      // parseSqliteDsn, so the expanded path came back out as `/C:\Users\...`
      // and could never be opened.
      expect(result?.sources[2]).toMatchObject({
        id: 'local_sqlite',
        type: 'sqlite',
      });
      expect(result?.sources[2].database).toBe(
        path.join(os.homedir(), 'databases', 'local.db').replace(/\\/g, '/')
      );
    });
  });

  describe('tool configuration', () => {
    const loadTool = (name: string, fields = '') =>
      loadDsnSource('postgres', `
[[tools]]
name = "${name}"
source = "test_db"
${fields}
`)!.tools;

    const customFields = 'description = "Test tool"\nstatement = "SELECT 1"';

    it('loads readonly and max_rows on a custom tool', () => {
      expect(loadTool('test_tool', `${customFields}\nreadonly = true\nmax_rows = 100`)).toEqual([{
        name: 'test_tool',
        source: 'test_db',
        description: 'Test tool',
        statement: 'SELECT 1',
        readonly: true,
        max_rows: 100,
      }]);
    });

    it('preserves parameter order and leaves omitted limits unset', () => {
      const tools = loadTool('update_status', `
description = "Update user status"
statement = "UPDATE users SET status = $1 WHERE id = $2"
[[tools.parameters]]
name = "status"
type = "string"
description = "New status"
required = true
[[tools.parameters]]
name = "user_id"
type = "integer"
description = "User ID"
required = true
`);
      expect(tools).toEqual([{
        name: 'update_status',
        source: 'test_db',
        description: 'Update user status',
        statement: 'UPDATE users SET status = $1 WHERE id = $2',
        parameters: [
          { name: 'status', type: 'string', description: 'New status', required: true },
          { name: 'user_id', type: 'integer', description: 'User ID', required: true },
        ],
      }]);
    });

    it.each([1, Number.MAX_SAFE_INTEGER])('accepts max_rows = %s', (limit) => {
      expect(loadTool('execute_sql', `max_rows = ${limit}`)).toMatchObject([{ max_rows: limit }]);
    });

    it.each([
      ['test_tool', 'readonly = "yes"', 'invalid readonly'],
      ['test_tool', 'max_rows = -50', 'invalid max_rows'],
      ['test_tool', 'max_rows = 0', 'invalid max_rows'],
      ['test_tool', 'max_rows = 1.5', 'invalid max_rows'],
      ['execute_sql', 'max_rows = -100', 'invalid max_rows'],
      ['execute_sql', 'max_rows = nan', 'invalid max_rows'],
      ['execute_sql', 'max_rows = inf', 'invalid max_rows'],
      ['execute_sql', 'max_rows = 9007199254740992.0', 'invalid max_rows'],
      ['execute_sql', 'max_rows = "10"', 'invalid max_rows'],
    ])('rejects %s with %s', (name, field, message) => {
      const fields = name === 'test_tool' ? `${customFields}\n${field}` : field;
      expect(() => loadTool(name, fields)).toThrow(message);
    });

    it.each([
      ['123', '"db"', '"SELECT 1"', "'name' field"],
      ['"find"', '123', '"SELECT 1"', "'source' field"],
      ['"find"', '"db"', '123', "'statement' fields"],
      ['"find"', '"db"', '"   "', "'statement' fields"],
    ])('checks tool name %s, source %s and statement %s', (name, source, statement, message) => {
      expect(() => loadToml(`
[[sources]]
id = "db"
dsn = "sqlite:///:memory:"
[[tools]]
name = ${name}
source = ${source}
description = "Find rows"
statement = ${statement}
`)).toThrow(message);
    });

    // A description is read as text when the tools are built; a number there
    // used to pass the loader and fail later with a TypeError.
    it.each([
      ['source', 'description = 123', '', "source 'test_db' has invalid description. Must be a string."],
      ['custom tool', '', 'description = 123', "tool 'test_tool' has invalid description. Must be a string."],
    ])('rejects a %s description that is not a string', (_label, sourceField, toolField, message) => {
      expect(() => loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://user:pass@localhost:5432/testdb"
${sourceField}

[[tools]]
name = "test_tool"
source = "test_db"
statement = "SELECT 1"
${toolField || 'description = "A tool"'}
`)).toThrow(message);
    });

    describe.each(['explain_sql', 'health_check'])('%s', (name) => {
      it('requires only a name and source', () => {
        expect(loadTool(name)).toEqual([{ name, source: 'test_db' }]);
      });

      it.each(['description = "custom"', 'statement = "SELECT 1"', 'statement = false', 'parameters = []'])(
        'rejects %s', (field) => {
          expect(() => loadTool(name, field)).toThrow(
            `built-in tool '${name}' cannot have description, statement, or parameters fields`
          );
        }
      );

      it.each(['readonly = true', 'max_rows = 1'])('rejects %s', (field) => {
        expect(() => loadTool(name, field)).toThrow(`tool '${name}' cannot have readonly or max_rows fields`);
      });

      it('leaves a custom tool with the same prefix for the registry to validate', () => {
        expect(loadTool(`${name}_foo`, customFields)).toMatchObject([{ name: `${name}_foo` }]);
      });
    });
  });

  describe('environment variable interpolation', () => {
    it.each(['postgres', 'mongodb+srv'])('interpolates credentials in a %s DSN', (scheme) => {
      vi.stubEnv('TEST_DB_USER', 'admin');
      vi.stubEnv('TEST_DB_PASSWORD', 'p%40ss');
      const result = loadToml(`[[sources]]\nid = "db"\ndsn = "${scheme}://\${TEST_DB_USER}:\${TEST_DB_PASSWORD}@db.example.com/shop"`);
      expect(result.sources[0].dsn).toBe(`${scheme}://admin:p%40ss@db.example.com/shop`);
    });

    it('should reject a source that references an unset variable', () => {
      vi.stubEnv('NONEXISTENT_VAR', undefined);
      expect(() => loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://user:\${NONEXISTENT_VAR}@localhost:5432/testdb"
`)).toThrow("source 'test_db' references unset environment variable(s): NONEXISTENT_VAR");
    });

    it('should name every unset variable of a source, not their values', () => {
      vi.stubEnv('MISSING_USER', undefined);
      vi.stubEnv('MISSING_PASSWORD', undefined);
      vi.stubEnv('TEST_DB_HOST', 'db.internal');
      expect(() => loadToml(`
[[sources]]
id = "test_db"
type = "postgres"
host = "\${TEST_DB_HOST}"
database = "testdb"
user = "\${MISSING_USER}"
password = "\${MISSING_PASSWORD}"
`)).toThrow(/unset environment variable\(s\): MISSING_USER, MISSING_PASSWORD$/);
    });

    it('should identify a source without id by its position', () => {
      vi.stubEnv('NONEXISTENT_VAR', undefined);
      expect(() => loadToml(`
[[sources]]
dsn = "postgres://user:\${NONEXISTENT_VAR}@localhost:5432/testdb"
`)).toThrow('source #1 references unset environment variable(s): NONEXISTENT_VAR');
    });

    it('should accept a variable set to an empty string', () => {
      vi.stubEnv('EMPTY_PASSWORD', '');
      const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://user:\${EMPTY_PASSWORD}@localhost:5432/testdb"
`);

      expect(result?.sources[0].dsn).toBe('postgres://user:@localhost:5432/testdb');
    });

    it('should not mistake a resolved value containing ${...} for a missing variable', () => {
      vi.stubEnv('TEST_DB_PASSWORD', 'pa${ss}word');
      const result = loadToml(`
[[sources]]
id = "test_db"
dsn = "postgres://user:\${TEST_DB_PASSWORD}@localhost:5432/testdb"
`);

      expect(result?.sources[0].dsn).toBe('postgres://user:pa${ss}word@localhost:5432/testdb');
    });

    it('reports missing names once across nested tables and arrays', () => {
      vi.stubEnv('MISSING_NAME', undefined);
      const config = sourceToml('postgres', 'nested = { names = ["${MISSING_NAME}"], again = "${MISSING_NAME}" }');
      expect(() => loadToml(config)).toThrow(/unset environment variable\(s\): MISSING_NAME$/);
    });

    it('preserves non-string TOML values and interpolates nested strings once', () => {
      vi.stubEnv('ITEM', 'literal${other}');
      const source = loadSource('nested = { port = 5432, enabled = true, items = ["${ITEM}"], created = 2024-01-01T00:00:00Z }').sources[0];
      expect(source).toMatchObject({
        nested: { port: 5432, enabled: true, items: ['literal${other}'], created: new Date('2024-01-01T00:00:00Z') },
      });
    });
  });
});
