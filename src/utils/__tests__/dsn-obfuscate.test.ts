import { describe, it, expect } from 'vitest';
import {
  obfuscateDSNPassword,
  REDACTED_DSN,
  getDatabaseTypeFromDSN,
  getDefaultPortForType,
  parseConnectionInfoFromDSN,
} from '../dsn-obfuscate.js';

describe('DSN Obfuscation Utilities', () => {
  describe('obfuscateDSNPassword', () => {
    it.each([
      ['postgres://user:secretpass@localhost:5432/db', 'postgres://user:********@localhost:5432/db'],
      // Nothing to mask: no password, SQLite path, empty string
      ['postgres://user@localhost:5432/db', 'postgres://user@localhost:5432/db'],
      ['sqlite:///path/to/database.db', 'sqlite:///path/to/database.db'],
      ['', ''],
      // Query parameters and a missing database path are preserved
      ['postgres://user:secretpass@localhost:5432/db?sslmode=require', 'postgres://user:********@localhost:5432/db?sslmode=require'],
      ['postgres://user:pass@localhost:5432/db?sslmode=require&connect_timeout=10', 'postgres://user:****@localhost:5432/db?sslmode=require&connect_timeout=10'],
      ['postgres://user:pass@localhost:5432', 'postgres://user:****@localhost:5432'],
      ['postgres://user:pass@localhost:5432?sslmode=require', 'postgres://user:****@localhost:5432?sslmode=require'],
      // Password without a username
      ['postgres://:pass@localhost:5432/db', 'postgres://****@localhost:5432/db'],
      ['postgres://:pass@localhost:5432', 'postgres://****@localhost:5432'],
      // The whole password is masked when it contains '@' or '#': splitting the
      // authority on the first '@' would leave the tail of the password in the
      // string, which DBHub prints per source at startup.
      ['postgres://user:pa@ss@localhost:5432/db', 'postgres://user:*****@localhost:5432/db'],
      ['postgres://user:pa#ss@localhost:5432/db', 'postgres://user:*****@localhost:5432/db'],
      // A bracketed IPv6 host keeps its brackets: SafeURL hands back the bare
      // address, and without the brackets its colons would read as a port.
      ['postgres://user:pass@[::1]:5432/db', 'postgres://user:****@[::1]:5432/db'],
      ['mysql://user:pass@[2001:db8::1]/db?sslmode=require', 'mysql://user:****@[2001:db8::1]/db?sslmode=require'],
      ['postgres://:pass@[::1]', 'postgres://****@[::1]'],
      // Secret query parameters (Oracle wallet_password) are masked too,
      // also when the authority carries no password
      ['oracle://app:pass@db:1522/svc?sslmode=require&wallet_location=%2Fw&wallet_password=w%40llet', 'oracle://app:****@db:1522/svc?sslmode=require&wallet_location=%2Fw&wallet_password=******'],
      ['oracle://app@db:1522/svc?wallet_password=secret', 'oracle://app@db:1522/svc?wallet_password=******'],
      ['oracle://db:1522/svc?wallet_password=secret', 'oracle://db:1522/svc?wallet_password=******'],
      // A secret value with an unescaped '=' (which SafeURL cannot parse) is
      // still masked; other pairs are kept exactly as written
      ['oracle://app@db:1522/svc?sslmode=require&wallet_password=secret==', 'oracle://app@db:1522/svc?sslmode=require&wallet_password=********'],
      ['oracle://app@db:1522/svc?ssl_server_cert_dn=CN=db&wallet_password=s%3D=', 'oracle://app@db:1522/svc?ssl_server_cert_dn=CN=db&wallet_password=***'],
      ['oracle://app@db:1522/svc?wallet%5Fpassword=secret', 'oracle://app@db:1522/svc?wallet%5Fpassword=******'],
      ['oracle://app@db:1522/svc?wallet_password=hunter2==', 'oracle://app@db:1522/svc?wallet_password=********'],
      ['oracle://app@db:1522/svc?wallet_password=hunter2=&sslmode=require', 'oracle://app@db:1522/svc?wallet_password=********&sslmode=require'],
      ['oracle://app@db:1522/svc?WALLET_PASSWORD=hunter2', 'oracle://app@db:1522/svc?WALLET_PASSWORD=*******'],
      ['postgres://user:pass@localhost:5432/db?sslrootcert=~/.ssl/ca.pem&flag', 'postgres://user:****@localhost:5432/db?sslrootcert=~/.ssl/ca.pem&flag'],
      ['postgres://user:50%off@localhost:5432/db', 'postgres://user:******@localhost:5432/db'],
      ['oracle://app:p%@db:1522/svc?wallet_password=50%off', 'oracle://app:**@db:1522/svc?wallet_password=******'],
      // An unknown scheme is still obfuscated
      ['db2://user:hunter2@localhost:50000/db', 'db2://user:*******@localhost:50000/db'],
    ])('should obfuscate %s as %s', (dsn, expected) => {
      expect(obfuscateDSNPassword(dsn)).toBe(expected);
    });

    it.each([
      // SafeURL rejects input without "://", so nothing can be parsed out of
      // it — but it may still carry a password, so the original must not
      // be returned.
      ['a scheme-less DSN', 'user:hunter2@localhost/db'],
      // "user:secret" without a host parses as host "user", port "secret",
      // so there is no password field to mask — the whole string must be
      // withheld instead.
      ['an authority with no @, where a credential lands in the port', 'postgres://user:secret/db'],
      ['an authority with no @ and no path, where a credential lands in the port', 'postgres://user:secret?sslmode=require'],
    ])('should fail closed on %s instead of echoing it', (_label, dsn) => {
      expect(obfuscateDSNPassword(dsn)).toBe(REDACTED_DSN);
    });
  });

  describe('getDatabaseTypeFromDSN', () => {
    // The scheme-to-type mapping of every supported scheme is asserted through
    // parseConnectionInfoFromDSN below, which returns it as `type`.
    it.each([
      ['db2://user:pass@localhost:50000/db', 'unknown protocol'],
      ['', 'empty DSN'],
    ])('should return undefined for %s', (dsn) => {
      expect(getDatabaseTypeFromDSN(dsn)).toBeUndefined();
    });
  });

  describe('parseConnectionInfoFromDSN', () => {
    it.each([
      ['postgres://pguser:secret@db.example.com:5433/mydb', { type: 'postgres', host: 'db.example.com', port: 5433, database: 'mydb', user: 'pguser' }],
      ['postgresql://user:pass@localhost:5432/testdb', { type: 'postgres', host: 'localhost', port: 5432, database: 'testdb', user: 'user' }],
      ['mysql://root:password@mysql.local:3307/appdb', { type: 'mysql', host: 'mysql.local', port: 3307, database: 'appdb', user: 'root' }],
      ['mariadb://admin:pass123@maria.server:3306/production', { type: 'mariadb', host: 'maria.server', port: 3306, database: 'production', user: 'admin' }],
      ['sqlserver://sa:StrongPass@sqlserver.local:1433/master', { type: 'sqlserver', host: 'sqlserver.local', port: 1433, database: 'master', user: 'sa' }],
      ['oracle://app:secret@ora.local:1521/FREEPDB1', { type: 'oracle', host: 'ora.local', port: 1521, database: 'FREEPDB1', user: 'app' }],
      ['clickhouse://reader:secret@ch.local:8123/analytics', { type: 'clickhouse', host: 'ch.local', port: 8123, database: 'analytics', user: 'reader' }],
      // Edge cases: no port, query parameters, no user credentials
      ['postgres://user:pass@localhost/db', { type: 'postgres', host: 'localhost', database: 'db', user: 'user' }],
      ['postgres://user:pass@localhost:5432/db?sslmode=require', { type: 'postgres', host: 'localhost', port: 5432, database: 'db', user: 'user' }],
      ['postgres://localhost:5432/db', { type: 'postgres', host: 'localhost', port: 5432, database: 'db' }],
      // SQLite has only a path, read by parseSqliteDsnPath; every path form it
      // accepts is covered in sqlite-dsn.test.ts
      ['sqlite:///path/to/database.db', { type: 'sqlite', database: '/path/to/database.db' }],
    ])('should parse %s correctly', (dsn, expected) => {
      expect(parseConnectionInfoFromDSN(dsn)).toEqual(expected);
    });

    it.each([
      ['', 'empty'],
      ['not-a-valid-dsn', 'invalid'],
    ])('should return null for %s DSN', (dsn) => {
      expect(parseConnectionInfoFromDSN(dsn)).toBeNull();
    });
  });
});

describe('getDefaultPortForType', () => {
  it('gives ClickHouse its HTTP port, or its HTTPS port when the sslmode asks for TLS', () => {
    expect(getDefaultPortForType('clickhouse')).toBe(8123);
    expect(getDefaultPortForType('clickhouse', 'disable')).toBe(8123);
    expect(getDefaultPortForType('clickhouse', 'require')).toBe(8443);
    expect(getDefaultPortForType('clickhouse', 'verify-full')).toBe(8443);
  });

  it('ignores sslmode for databases with one port', () => {
    expect(getDefaultPortForType('postgres', 'require')).toBe(5432);
    expect(getDefaultPortForType('sqlite', 'require')).toBeUndefined();
  });
});
