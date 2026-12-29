import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import pg from 'pg';
import { ConnectorRegistry } from '../interface.js';
import { connectorTypeForDSN, getDefaultPortForType } from '../databases.js';
import { PostgresConnector } from '../postgres/index.js';
import { MySQLConnector } from '../mysql/index.js';
import { MariaDBConnector } from '../mariadb/index.js';
import { SQLServerConnector } from '../sqlserver/index.js';
import { OracleConnector } from '../oracle/index.js';
import { ClickHouseConnector } from '../clickhouse/index.js';
import { buildDSNFromSource } from '../../config/source-dsn.js';

/** Write a PEM fixture into a temp dir and return its path. */
function writeTempPem(dir: string, name: string, pem: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, pem);
  return file;
}

describe('DSN routing and defaults', () => {
  it('uses the registered connector for both PostgreSQL schemes', () => {
    const postgres = ConnectorRegistry.getConnectorForDSN('postgres://localhost/db');
    expect(postgres?.id).toBe('postgres');
    expect(ConnectorRegistry.getConnectorForDSN('postgresql://localhost/db')).toBe(postgres);
  });

  it('redacts credentials when reporting a mismatched scheme', async () => {
    await expect(new PostgresConnector().dsnParser.parse('mysql://u:secret@db/test')).rejects.toThrow(
      'Invalid PostgreSQL DSN format.\nProvided: mysql://u:******@db/test\nExpected: postgres://'
    );
  });

  it('recognizes mixed-case Redis schemes without relaxing other drivers', () => {
    expect(connectorTypeForDSN('REDISS://localhost/0')).toBe('redis');
    expect(connectorTypeForDSN('POSTGRES://localhost/db')).toBeUndefined();
  });

  it.each(['invalid-dsn', 'postgres:localhost/db', 'constructor://localhost/db'])('rejects %s', (dsn) => {
    expect(ConnectorRegistry.getConnectorForDSN(dsn)).toBeNull();
  });

  it('ignores sslmode for databases without a separate TLS port', () => {
    expect(getDefaultPortForType('postgres', 'require')).toBe(5432);
    expect(getDefaultPortForType('sqlite', 'require')).toBeUndefined();
    expect(getDefaultPortForType('duckdb', 'require')).toBeUndefined();
  });
});

describe('DSN Parser - IPv6 hosts', () => {
  it.each([
    [new PostgresConnector(), 'postgres', 5432],
    [new MySQLConnector(), 'mysql', 3306],
    [new MariaDBConnector(), 'mariadb', 3306],
  ] as const)('passes an IPv6 host and port to the %s driver', async (connector, scheme, defaultPort) => {
    const explicit = await connector.dsnParser.parse(`${scheme}://user:pass@[::1]:15432/db`);
    expect(explicit).toMatchObject({ host: '::1', port: 15432, database: 'db' });
    const implicit = await connector.dsnParser.parse(`${scheme}://user:pass@[::1]/db`);
    expect(implicit).toMatchObject({ host: '::1', port: defaultPort, database: 'db' });
  });
});

describe('DSN Parser - database name', () => {
  it.each([
    ['postgres', new PostgresConnector()],
    ['mysql', new MySQLConnector()],
    ['mariadb', new MariaDBConnector()],
    ['sqlserver', new SQLServerConnector()],
    ['clickhouse', new ClickHouseConnector()],
  ] as const)('decodes a percent-encoded database name for the %s driver', async (type, connector) => {
    // A TOML source with separate fields encodes the name into the DSN.
    const dsn = buildDSNFromSource({ id: 'reports', type, host: 'localhost', user: 'user', password: 'pass', database: 'Sales Reports' });
    expect(dsn).toContain('/Sales%20Reports');

    const config = await connector.dsnParser.parse(dsn);
    expect(config).toMatchObject({ database: 'Sales Reports' });
  });
});

describe.each([
  ['postgres', new PostgresConnector().dsnParser],
  ['mysql', new MySQLConnector().dsnParser],
  ['mariadb', new MariaDBConnector().dsnParser],
] as const)('%s TLS options', (scheme, parser) => {
  const base = `${scheme}://user:pass@db/test`;
  const verifyFull = scheme === 'mysql' ? { rejectUnauthorized: true, verifyIdentity: true } : { rejectUnauthorized: true };

  it.each([
    ['', undefined],
    ['?application_name=app', undefined],
    ['?sslmode=disable', scheme === 'postgres' ? false : undefined],
    ['?sslmode=require', { rejectUnauthorized: false }],
    ['?sslmode=disable&sslmode=require', { rejectUnauthorized: false }],
    ['?sslmode=verify-full', verifyFull],
  ])('maps TLS options for "%s"', async (query, ssl) => {
    expect((await parser.parse(base + query)).ssl).toStrictEqual(ssl);
  });

  it('checks the chain but skips hostname verification for verify-ca', async () => {
    const { ssl } = await parser.parse(`${base}?sslmode=verify-ca`);
    if (scheme === 'mysql') {
      expect(ssl).toStrictEqual({ rejectUnauthorized: true });
    } else {
      expect(ssl).toMatchObject({ rejectUnauthorized: true });
      const { checkServerIdentity } = ssl as { checkServerIdentity: (host: string) => unknown };
      expect(checkServerIdentity('other.example.com')).toBeUndefined();
    }
  });

  it('creates fresh TLS settings because drivers mutate them', async () => {
    const dsn = `${base}?sslmode=verify-full`;
    expect((await parser.parse(dsn)).ssl).not.toBe((await parser.parse(dsn)).ssl);
  });
});

describe('PostgreSQL certificates and pool connections', () => {
  const parser = new PostgresConnector().dsnParser;
  const base = 'postgres://user:pass@localhost:5432/db';
  const ca = 'sslrootcert=~/ca.pem';
  const pair = 'sslcert=~/client.crt&sslkey=~/client.key';
  const dsn = `${base}?sslmode=verify-full&${ca}&${pair}`;
  const encrypted = '-----BEGIN ENCRYPTED PRIVATE KEY-----';
  let dir: string;
  let caPath: string;
  let certPath: string;
  let keyPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbhub-pg-tls-'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    caPath = writeTempPem(dir, 'ca.pem', 'ca');
    certPath = writeTempPem(dir, 'client.crt', 'cert');
    keyPath = writeTempPem(dir, 'client.key', 'key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    [`require&${pair}`, { rejectUnauthorized: false, cert: 'cert', key: 'key' }],
    [`verify-ca&${pair}`, { rejectUnauthorized: true, checkServerIdentity: expect.any(Function), cert: 'cert', key: 'key' }],
    [`verify-full&${ca}`, { rejectUnauthorized: true, ca: 'ca' }],
    [`verify-full&${ca}&${pair}`, { rejectUnauthorized: true, ca: 'ca', cert: 'cert', key: 'key' }],
  ])('loads PEM files for %s', async (params, expected) => {
    expect((await parser.parse(`${base}?sslmode=${params}`)).ssl).toEqual(expected);
  });

  it.each([
    [ca, "sslrootcert requires sslmode 'verify-ca' or 'verify-full' (got 'not set')"],
    [`sslmode=disable&${ca}`, "sslrootcert requires sslmode 'verify-ca' or 'verify-full' (got 'disable')"],
    [`sslmode=require&${ca}`, "sslrootcert requires sslmode 'verify-ca' or 'verify-full' (got 'require')"],
    [pair, "sslcert/sslkey require sslmode to be one of require, verify-ca, verify-full (got 'not set')"],
    [`sslmode=disable&${pair}`, "sslcert/sslkey require sslmode to be one of require, verify-ca, verify-full (got 'disable')"],
    ['sslmode=require&sslcert=~/client.crt', 'sslcert and sslkey must be set together'],
    ['sslmode=require&sslkey=~/client.key', 'sslcert and sslkey must be set together'],
  ])('rejects inconsistent parameters (%s)', async (query, message) => {
    await expect(parser.parse(`${base}?${query}`)).rejects.toMatchObject({
      name: 'FailedToReadCertificate', message: expect.stringContaining(message),
    });
  });

  type ClientCtor = new (config: pg.PoolConfig) => pg.Client;
  const newPoolClient = (config: pg.PoolConfig) => new (config.Client as unknown as ClientCtor)(config);

  it.each([
    ['ca.pem', 'root certificate'],
    ['client.crt', 'client certificate'],
    ['client.key', 'client key'],
  ])('names missing %s at startup and rotation without publishing partial changes', async (name, label) => {
    const config = await parser.parse(dsn);
    const connect = vi.spyOn(pg.Client.prototype, 'connect');
    const file = path.join(dir, name);
    fs.writeFileSync(caPath, 'new ca');
    fs.writeFileSync(keyPath, 'new key');
    fs.rmSync(file);
    const error = { name: 'FailedToReadCertificate', message: expect.stringContaining(`Failed to read SSL ${label} at '${file}'`) };
    await expect(parser.parse(dsn)).rejects.toMatchObject(error);
    await expect(newPoolClient(config).connect()).rejects.toMatchObject(error);
    expect(await new Promise<Error>(resolve => newPoolClient(config).connect(resolve))).toMatchObject(error);
    expect(connect).not.toHaveBeenCalled();
    expect(config.ssl).toMatchObject({ ca: 'ca', cert: 'cert', key: 'key' });
  });

  it.each([encrypted, 'Proc-Type: 4,ENCRYPTED'])('rejects encrypted keys at startup and rotation (%s)', async marker => {
    const config = await parser.parse(dsn);
    fs.writeFileSync(keyPath, marker);
    await expect(parser.parse(dsn)).rejects.toThrow('encrypted private keys are not supported');
    await expect(newPoolClient(config).connect()).rejects.toThrow('encrypted private keys are not supported');
  });

  it('does not start a connection if the pool closes its socket during a PEM reload', async () => {
    const client = newPoolClient(await parser.parse(dsn));
    const connect = vi.spyOn(pg.Client.prototype, 'connect');
    const pending = new Promise<Error>(resolve => client.connect(resolve));
    client.connection.stream.destroy();
    expect((await pending).message).toContain('Connection terminated before TLS setup');
    expect(connect).not.toHaveBeenCalled();
  });

  it('reloads rotated PEM files before opening a socket', async () => {
    const config = await parser.parse(dsn);
    const connect = vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(() => Promise.resolve());
    fs.writeFileSync(caPath, 'new ca');
    fs.writeFileSync(certPath, 'new cert');
    fs.writeFileSync(keyPath, 'new key');
    const client = newPoolClient(config);
    await client.connect();
    expect(client.ssl).toMatchObject({ ca: 'new ca', cert: 'new cert', key: 'new key' });
    expect(Object.keys(client.ssl)).not.toContain('key');
    expect(connect).toHaveBeenCalledOnce();
  });

  it.each([dsn, `${base}?sslmode=require`])('keeps the default timeout on the client and preserves the pool password (%s)', async url => {
    const config = await parser.parse(url);
    expect(config.connectionTimeoutMillis).toBeUndefined();
    const options = new pg.Pool(config).options;
    expect(Object.keys(options)).not.toContain('password');
    const client = newPoolClient(options);
    expect(client).toMatchObject({ password: 'pass', _connectionTimeoutMillis: 30_000 });
    expect(client.ssl).toBe(options.ssl);
  });

  it('with an explicit timeout only PEM files require a custom client', async () => {
    const timeout = { connectionTimeoutSeconds: 5 };
    const withPems = await parser.parse(dsn, timeout);
    expect(withPems.Client).toBeDefined();
    const withoutPems = await parser.parse(`${base}?sslmode=require`, timeout);
    expect(withoutPems.connectionTimeoutMillis).toBe(5000);
    expect(withoutPems.Client).toBeUndefined();
  });
});

describe('DSN Parser - query timeout and pool size', () => {
  it('PostgreSQL sets a server-side statement timeout before the client fallback, and pg PoolConfig.max', async () => {
    const parser = new PostgresConnector().dsnParser;
    const dsn = 'postgres://user:pass@localhost:5432/db';
    const config = await parser.parse(dsn, { queryTimeoutSeconds: 30, poolMaxConnections: 5 });

    expect(config.statement_timeout).toBe(30_000);
    expect(config.query_timeout).toBe(35_000);
    expect(config.max).toBe(5);
    // pg's default pool size stays in place when no maximum is configured
    expect((await parser.parse(dsn)).max).toBeUndefined();
  });

  it('MySQL maps the configured maximum to mysql2 connectionLimit', async () => {
    const parser = new MySQLConnector().dsnParser;
    const dsn = 'mysql://user:pass@localhost:3306/db';

    expect((await parser.parse(dsn, { poolMaxConnections: 5 })).connectionLimit).toBe(5);
    // mysql2's default pool size stays in place when no maximum is configured
    expect((await parser.parse(dsn)).connectionLimit).toBeUndefined();
  });
});

const awsToken = 'db:3306/?Action=connect&X-Amz-Credential=example/20240101/us-east-1/rds-db/aws4_request';
const iamDsn = (scheme: string) => `${scheme}://user:${encodeURIComponent(awsToken)}@db:3306/mydb`;

describe.each([
  ['mysql', 'MySQL', new MySQLConnector().dsnParser],
  ['mariadb', 'MariaDB', new MariaDBConnector().dsnParser],
] as const)('%s DSN', (scheme, label, parser) => {
  const base = `${scheme}://user:hunter2@db:3306`;
  const verifyFull = scheme === 'mysql' ? { rejectUnauthorized: true, verifyIdentity: true } : { rejectUnauthorized: true };

  it.each(['', '/', '/?sslmode=disable'])('requires a database and redacts credentials for path "%s"', async (path) => {
    const result = parser.parse(base + path);
    await expect(result).rejects.toThrow(`${label} DSN must name a database`);
    await expect(result).rejects.toThrow('https://dbhub.ai/docs/config/toml');
    await expect(result).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2') }));
  });

  it.each([
    ['', { rejectUnauthorized: false }],
    ['?sslmode=disable', { rejectUnauthorized: false }],
    ['?sslmode=verify-full', verifyFull],
  ])('requires TLS for IAM and preserves stronger verification for "%s"', async (query, ssl) => {
    const supplied = await parser.parse(iamDsn(scheme) + query);
    const generated = await parser.parse(`${base}/db${query}`, { iamToken: 'generated/+?=' });
    expect(supplied.ssl).toStrictEqual(ssl);
    expect(generated.ssl).toStrictEqual(ssl);
    expect(supplied.password).toBe(awsToken);
    expect(generated.password).toBe('generated/+?=');
  });
});

it('configures the mysql2 cleartext plugin only for IAM and sends the NUL-terminated token', async () => {
  const parser = new MySQLConnector().dsnParser;
  for (const config of [
    await parser.parse(iamDsn('mysql')),
    await parser.parse('mysql://user@localhost/db', { iamToken: 'generated/+?=' }),
  ]) {
    const plugin = config.authPlugins!.mysql_clear_password({} as any);
    expect(plugin(Buffer.alloc(0))).toEqual(Buffer.from(config.password + '\0'));
  }
  expect((await parser.parse('mysql://user:regularpassword@localhost/db')).authPlugins).toBeUndefined();
});

const standardModes = '. Valid values: disable, require, verify-ca, verify-full';
describe.each([
  ['postgres', new PostgresConnector().dsnParser, standardModes],
  ['mysql', new MySQLConnector().dsnParser, standardModes],
  ['mariadb', new MariaDBConnector().dsnParser, standardModes],
  ['oracle', new OracleConnector().dsnParser, ' for Oracle. Supported: disable, require, verify-full'],
  ['clickhouse', new ClickHouseConnector().dsnParser, ' for ClickHouse. Supported: disable, require, verify-full'],
] as const)('%s sslmode validation', (scheme, parser, suffix) => {
  it.each([
    ['sslmode=', ''],
    ['sslmode', ''],
    ['application_name=app&sslmode=&foo=bar', ''],
    ['sslmode=require&sslmode=', ''],
    ['sslmode=&sslmode=require', ''],
    ['%73slmode=prefer&sslmode=require', 'prefer'],
    ['sslmode=disable&sslmode=verify_full', 'verify_full'],
    ['sslmode=VERIFY_IDENTITY', 'VERIFY_IDENTITY'],
  ])('rejects invalid values in %s', async (query, invalid) => {
    await expect(parser.parse(`${scheme}://user:pass@db/test?${query}`)).rejects.toThrow(
      `Unsupported sslmode '${invalid}'${suffix}`
    );
  });
});

describe('DSN Parser - SQL Server SSL/TLS Configuration', () => {
  const parser = new SQLServerConnector().dsnParser;

  it.each([
    ['no sslmode (defaults to unencrypted)', '', false, false],
    ['sslmode=disable', '?sslmode=disable', false, false],
    ['sslmode=require', '?sslmode=require', true, true],
    ['sslmode=verify-full', '?sslmode=verify-full', true, false],
  ])('should map %s to encrypt=%s / trustServerCertificate=%s', async (_label, query, encrypt, trust) => {
    const config = await parser.parse(`sqlserver://user:pass@localhost:1433/db${query}`);

    expect(config.options?.encrypt).toBe(encrypt);
    expect(config.options?.trustServerCertificate).toBe(trust);
    // No instanceName in the DSN: must stay unset (backward compatibility)
    expect(config.options?.instanceName).toBeUndefined();
    expect(config.server).toBe('localhost');
    expect(config.port).toBe(1433);
    // Plain SQL authentication: credentials at the top level, no NTLM block
    expect(config.user).toBe('user');
    expect(config.password).toBe('pass');
    expect(config.authentication).toBeUndefined();
  });

  it.each([
    'sslmode=verify_ful',
    'sslmode=verify-ca',
    'sslmode=%20',
    'sslmode',
    'sslmode=',
    'sslmode=verify-full=extra',
    'sslmode=verify%3Dfull',
    'sslmode=%',
    'sslmode=%C3%28',
    '%73slmode=',
    '%73slmode=verify_ful',
    'sslmode=verify-full&sslmode=verify-full',
    'sslmode=verify-full&sslmode=disable',
    'sslmode=verify_ful&sslmode=disable',
    'sslmode=verify-full&sslmode=',
    'sslmode=&sslmode=verify-full',
    'sslmode=verify-full&%73slmode=disable',
    '%73slmode=verify%2Dfull&sslmode=disable',
  ])('should reject invalid sslmode query %s with a fixed error', async (query) => {
    await expect(
      parser.parse(`sqlserver://user:pass@localhost:1433/db?${query}`)
    ).rejects.toMatchObject({
      message: 'Failed to parse SQL Server DSN: Invalid sslmode. Specify exactly one value: disable, require, verify-full',
    });
  });

  it.each([
    ['p@ss#word:&=+', 'p@ss#word:&=+'],
    ['p%3Fsslmode%3Ddisable%26sslmode%3Dverify_ful', 'p?sslmode=disable&sslmode=verify_ful'],
  ])('should preserve password %s with an encoded sslmode and a named instance', async (password, decodedPassword) => {
    const config = await parser.parse(
      `sqlserver://user%40domain:${password}@localhost:1433/db?%73slmode=verify%2Dfull&instanceName=ENV1`,
      { connectionTimeoutSeconds: 15, queryTimeoutSeconds: 30 }
    );

    expect(config).toMatchObject({
      user: 'user@domain',
      password: decodedPassword,
      server: 'localhost',
      port: 1433,
      database: 'db',
      options: {
        encrypt: true,
        trustServerCertificate: false,
        instanceName: 'ENV1',
        connectTimeout: 15000,
        requestTimeout: 30000,
      },
    });
  });
});

describe('DSN Parser - SQL Server applicationIntent', () => {
  const parser = new SQLServerConnector().dsnParser;

  it.each([
    ['ReadOnly', true],
    ['readonly', true],
    ['ReadWrite', false],
    ['READWRITE', false],
  ])('should map applicationIntent=%s to readOnlyIntent=%s', async (intent, expected) => {
    const config = await parser.parse(
      `sqlserver://user:pass@mi.database.windows.net:1433/db?sslmode=verify-full&applicationIntent=${intent}`
    );

    expect(config.options?.readOnlyIntent).toBe(expected);
    expect(config.options?.encrypt).toBe(true);
  });

  it.each(['ApplicationIntent', 'APPLICATIONINTENT'])('should accept the %s key spelling', async (key) => {
    const config = await parser.parse(`sqlserver://user:pass@localhost:1433/db?${key}=ReadOnly`);

    expect(config.options?.readOnlyIntent).toBe(true);
  });

  it('should leave readOnlyIntent unset when applicationIntent is absent', async () => {
    const config = await parser.parse('sqlserver://user:pass@localhost:1433/db');

    expect(config.options).not.toHaveProperty('readOnlyIntent');
  });

  it.each(['applicationIntent=', 'applicationIntent=Read-Only', 'applicationIntent=secondary', 'applicationIntent=ReadOnly&applicationIntent=ReadWrite', 'applicationIntent=ReadOnly&ApplicationIntent=ReadOnly'])('should reject %j', async (intent) => {
    await expect(
      parser.parse(`sqlserver://user:pass@localhost:1433/db?${intent}`)
    ).rejects.toThrow(/Invalid applicationIntent/);
  });
});

const getAzureToken = vi.hoisted(() => vi.fn());
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: class { getToken = getAzureToken; },
}));

describe('SQL Server authentication', () => {
  const parser = new SQLServerConnector().dsnParser;
  const base = 'sqlserver://jsmith:secret@server:1433/db?';
  const azure = 'azure-active-directory-access-token';
  const principal = 'entra-service-principal';

  afterEach(() => {
    vi.unstubAllEnvs();
    getAzureToken.mockReset();
  });

  it.each([
    ['ntlm&domain=CORP', { type: 'ntlm', options: { domain: 'CORP', userName: 'jsmith', password: 'secret' } }],
    [azure, { type: azure, options: { token: 'access-token' } }],
    [principal, {
      type: 'azure-active-directory-service-principal-secret',
      options: { clientId: 'client-id', clientSecret: 'client-secret', tenantId: 'tenant-id' },
    }],
  ] as const)('uses only the selected credentials for %s and preserves connection options', async (method, expected) => {
    vi.stubEnv('AZURE_CLIENT_ID', 'client-id');
    vi.stubEnv('AZURE_CLIENT_SECRET', 'client-secret');
    vi.stubEnv('AZURE_TENANT_ID', 'tenant-id');
    getAzureToken.mockResolvedValue({ token: 'access-token' });
    const config = await parser.parse(`${base}authentication=${method}&sslmode=require&instanceName=PROD`);
    expect(config.authentication).toEqual(expected);
    expect(config.user).toBeUndefined();
    expect(config.password).toBeUndefined();
    expect(config.options).toMatchObject({ encrypt: true, trustServerCertificate: true, instanceName: 'PROD' });
    expect(config.options?.abortTransactionOnError).toBe(method === principal ? null : undefined);
    if (method === azure) expect(getAzureToken).toHaveBeenCalledWith('https://database.windows.net/');
    else expect(getAzureToken).not.toHaveBeenCalled();
  });

  it('propagates Azure failures and retries the next login without falling back to the DSN password', async () => {
    getAzureToken.mockRejectedValueOnce(new Error('login required')).mockResolvedValueOnce({ token: 'fresh' });
    const dsn = `${base}%61uthentication=${azure}`;
    await expect(parser.parse(dsn)).rejects.toThrow('Failed to get Azure AD token: login required');
    expect((await parser.parse(dsn)).authentication).toEqual({ type: azure, options: { token: 'fresh' } });
  });

  it('reports all missing or blank service-principal settings by name', async () => {
    vi.stubEnv('AZURE_CLIENT_ID', 'client-id');
    vi.stubEnv('AZURE_CLIENT_SECRET', '   ');
    vi.stubEnv('AZURE_TENANT_ID', undefined);
    await expect(parser.parse(`${base}authentication=${principal}`)).rejects.toThrow(
      'requires environment variables: AZURE_CLIENT_SECRET, AZURE_TENANT_ID'
    );
  });

  it.each([
    ['authentication=', 'Invalid authentication'],
    ['authentication=unknown', 'Invalid authentication'],
    [`authentication=${azure}&Authentication=ntlm`, 'Specify authentication only once'],
    ['authentication=ntlm', "NTLM authentication requires 'domain'"],
    ['authentication=ntlm&domain=CORP&domain=OTHER', 'Specify domain only once'],
    ['domain=CORP', "Parameter 'domain' requires 'authentication=ntlm'"],
    [`authentication=${azure}&domain=CORP`, "Parameter 'domain' requires 'authentication=ntlm'"],
  ])('rejects %s before requesting credentials', async (query, message) => {
    await expect(parser.parse(base + query)).rejects.toThrow(message);
    expect(getAzureToken).not.toHaveBeenCalled();
  });
});

describe('DSN Parser - ClickHouse', () => {
  const parser = new ClickHouseConnector().dsnParser;

  it('points the client at the HTTP interface, with credentials decoded', async () => {
    expect(await parser.parse('clickhouse://reader:p%40ss%3Aw%2Frd@ch.example.com:8124/analytics')).toEqual({
      url: 'http://ch.example.com:8124',
      username: 'reader',
      password: 'p@ss:w/rd',
      database: 'analytics',
      sslmode: 'disable',
    });
  });

  it("falls back to the server's defaults: user default, no password, database default, port 8123", async () => {
    expect(await parser.parse('clickhouse://localhost')).toEqual({
      url: 'http://localhost:8123',
      username: 'default',
      password: '',
      database: 'default',
      sslmode: 'disable',
    });
    expect(await parser.parse('clickhouse://default:@localhost/')).toMatchObject({
      username: 'default',
      password: '',
      database: 'default',
    });
  });

  it.each([
    ['require', 'https://x.clickhouse.cloud:8443'],
    ['verify-full', 'https://x.clickhouse.cloud:8443'],
    ['disable', 'http://x.clickhouse.cloud:8123'],
  ])('uses the port that goes with sslmode=%s when none is given', async (sslmode, url) => {
    expect(await parser.parse(`clickhouse://default:pw@x.clickhouse.cloud/default?sslmode=${sslmode}`)).toMatchObject({
      url,
      sslmode,
    });
  });

  it('keeps an explicit port whatever the sslmode, and the last sslmode given', async () => {
    expect(
      await parser.parse('clickhouse://default:pw@ch:9000/default?sslmode=disable&sslmode=verify-full')
    ).toMatchObject({ url: 'https://ch:9000', sslmode: 'verify-full' });
  });

  it('brackets an IPv6 host in the URL', async () => {
    expect(await parser.parse('clickhouse://default:pw@[::1]:8123/default')).toMatchObject({
      url: 'http://[::1]:8123',
    });
  });

  it.each([
    ['verify-ca, which the HTTP client cannot do', 'clickhouse://u:p@ch/db?sslmode=verify-ca', "Unsupported sslmode 'verify-ca' for ClickHouse"],
    ['an unknown sslmode', 'clickhouse://u:p@ch/db?sslmode=on', "Unsupported sslmode 'on' for ClickHouse"],
    ['another scheme', 'https://u:p@ch:8443/db', 'Invalid ClickHouse DSN format'],
  ])('rejects %s', async (_label, dsn, message) => {
    await expect(parser.parse(dsn)).rejects.toThrow(message);
  });

  it('does not echo the password when the DSN is rejected', async () => {
    await expect(parser.parse('clickhous://reader:hunter2@ch/db')).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('hunter2') })
    );
  });
});

describe('DSN Parser - Oracle', () => {
  const parser = new OracleConnector().dsnParser;

  it('builds an Easy Connect string from host, port and service name', async () => {
    // The password is URL-encoded in the DSN and handed to the driver decoded
    const config = await parser.parse('oracle://app:p%40ss%3Aw%2Frd@db.example.com:1521/FREEPDB1');
    expect(config.pool).toMatchObject({
      user: 'app',
      password: 'p@ss:w/rd',
      connectString: 'db.example.com:1521/FREEPDB1',
      program: 'dbhub',
      poolMin: 0,
      poolMax: 4,
    });
    // node-oracledb's own default limits only the TCP connect.
    expect(config.pool.connectTimeout).toBe(30);
    expect(config.pool.sslServerDNMatch).toBeUndefined();
    expect(config.callTimeoutMs).toBeUndefined();
  });

  it('defaults the port to 1521', async () => {
    const config = await parser.parse('oracle://app:secret@db/FREEPDB1');
    expect(config.pool.connectString).toBe('db:1521/FREEPDB1');
  });

  it('brackets an IPv6 host in the Easy Connect string only', async () => {
    const service = await parser.parse('oracle://app:secret@[::1]:1521/FREEPDB1');
    expect(service.pool.connectString).toBe('[::1]:1521/FREEPDB1');
    const sid = await parser.parse('oracle://app:secret@[::1]:1521/?sid=ORCL');
    expect(sid.pool.connectString).toContain('(HOST=::1)');
  });

  it('uses a connect descriptor for ?sid=', async () => {
    const config = await parser.parse('oracle://app:secret@db:1522/?sid=ORCL');
    expect(config.pool.connectString).toBe(
      '(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db)(PORT=1522))(CONNECT_DATA=(SID=ORCL)))'
    );
  });

  it('switches to TCPS for sslmode=require without DN matching', async () => {
    const config = await parser.parse('oracle://app:secret@db:2484/PROD?sslmode=require');
    expect(config.pool.connectString).toBe('tcps://db:2484/PROD');
    expect(config.pool.sslServerDNMatch).toBe(false);
    // Wallet attributes stay unset when not given
    expect(config.pool.walletLocation).toBeUndefined();
    expect(config.pool.walletPassword).toBeUndefined();
  });

  it('switches to TCPS with DN matching for sslmode=verify-full, including the SID form', async () => {
    const service = await parser.parse('oracle://app:secret@db:2484/PROD?sslmode=verify-full');
    expect(service.pool.connectString).toBe('tcps://db:2484/PROD');
    expect(service.pool.sslServerDNMatch).toBe(true);

    const sid = await parser.parse('oracle://app:secret@db:2484/?sid=ORCL&sslmode=verify-full');
    expect(sid.pool.connectString).toContain('(PROTOCOL=TCPS)');
    expect(sid.pool.sslServerDNMatch).toBe(true);
  });

  it('maps connection timeout, query timeout and pool size from ConnectorConfig', async () => {
    const config = await parser.parse('oracle://app:secret@db:1521/FREEPDB1', {
      connectionTimeoutSeconds: 15,
      queryTimeoutSeconds: 30,
      poolMaxConnections: 8,
    });
    expect(config.pool.connectTimeout).toBe(15);
    expect(config.pool.poolMax).toBe(8);
    expect(config.callTimeoutMs).toBe(30000);
  });

  it('passes a PEM wallet for mutual TLS', async () => {
    const config = await parser.parse(
      'oracle://app:secret@adb.example.com:1522/svc_tp?sslmode=require&wallet_location=%2Fopt%2Fwallet&wallet_password=w%40llet'
    );
    expect(config.pool.connectString).toBe('tcps://adb.example.com:1522/svc_tp');
    expect(config.pool.walletLocation).toBe('/opt/wallet');
    expect(config.pool.walletPassword).toBe('w@llet');
    expect(config.pool.sslServerDNMatch).toBe(false);
    expect(config.pool.sslServerCertDN).toBeUndefined();
  });

  it('expands ~/ in wallet_location', async () => {
    const config = await parser.parse(
      'oracle://app:secret@adb.example.com:1522/svc_tp?sslmode=require&wallet_location=~%2Fwallets%2Fmydb'
    );
    expect(config.pool.walletLocation).toBe(path.join(os.homedir(), 'wallets/mydb'));
  });

  it('accepts a server certificate DN and wallet password written without percent-encoding', async () => {
    const config = await parser.parse(
      'oracle://app:secret@10.0.0.5:1522/svc_tp?sslmode=require&wallet_location=%2Fw&wallet_password=abc==&ssl_server_cert_dn=CN=db,O=Acme'
    );
    expect(config.pool.walletPassword).toBe('abc==');
    expect(config.pool.sslServerCertDN).toBe('CN=db,O=Acme');
  });

  it('checks an explicit server certificate DN even with sslmode=require', async () => {
    const dn = 'CN=adb.eu-frankfurt-1.oraclecloud.com, O=Oracle Corporation, L=Redwood City, ST=California, C=US';
    const config = await parser.parse(
      `oracle://app:secret@10.0.0.5:1522/svc_tp?sslmode=require&ssl_server_cert_dn=${encodeURIComponent(dn)}`
    );
    expect(config.pool.sslServerCertDN).toBe(dn);
    expect(config.pool.sslServerDNMatch).toBe(true);
  });

  it.each([
    ['oracle://app:secret@db:1522/X?wallet_location=%2Fw', 'require sslmode=require or sslmode=verify-full'],
    ['oracle://app:secret@db:1522/X?sslmode=disable&ssl_server_cert_dn=CN%3Dx', 'require sslmode=require or sslmode=verify-full'],
    ['oracle://app:secret@db:1522/X?sslmode=require&wallet_password=x', 'wallet_password requires wallet_location'],
  ])('rejects invalid wallet options in %s', async (dsn, message) => {
    await expect(parser.parse(dsn)).rejects.toThrow(message);
  });

  it.each([
    ['oracle://app:secret@db:1521/X?sslmode=verify-ca', "Unsupported sslmode 'verify-ca'"],
    ['oracle://app:secret@db:1521/', 'must include a service name'],
    ['postgres://app:secret@db:5432/X', 'Invalid Oracle DSN format'],
  ])('rejects %s', async (dsn, message) => {
    await expect(parser.parse(dsn)).rejects.toThrow(message);
  });

  it('applies the last sslmode when it is given more than once', async () => {
    const config = await parser.parse('oracle://app:secret@db:2484/PROD?sslmode=disable&sslmode=require');
    expect(config.pool.connectString).toContain('tcps://');
  });
});
