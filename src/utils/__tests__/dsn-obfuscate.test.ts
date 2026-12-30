import { describe, it, expect } from 'vitest';
import {
  obfuscateDSNPassword,
  REDACTED_DSN,
  parseConnectionInfoFromDSN,
} from '../dsn-obfuscate.js';

describe('obfuscateDSNPassword', () => {
  it.each([
    '',
    'postgres://user@localhost:5432/db',
    'sqlite:///path/to/database.db',
    'sqlite://C:/data/file.db',
    'duckdb:///x.duckdb',
    'mongodb://localhost:27017',
    'mongodb://localhost:27017/shop',
    'postgres://db/test?sslkey=/client.key&sslmode=require&flag&x=1&x=2',
  ])('preserves %s without credentials', dsn => {
    expect(obfuscateDSNPassword(dsn)).toBe(dsn);
  });

  it.each([
    ['postgres://user:secretpass@localhost:5432/db', 'postgres://user:********@localhost:5432/db'],
    ['redis://inspector:hunter2@cache:6379/0', 'redis://inspector:*******@cache:6379/0'],
    ['rediss://:hunter2@cache:6379/0', 'rediss://*******@cache:6379/0'],
    ['postgres://user:pass@localhost:5432', 'postgres://user:****@localhost:5432'],
    ['postgres://user:pass@localhost:5432?sslmode=require', 'postgres://user:****@localhost:5432?sslmode=require'],
    ['postgres://:pass@localhost/db', 'postgres://****@localhost/db'],
    ['postgres://user:pa@ss@localhost/db', 'postgres://user:*****@localhost/db'],
    ['postgres://user:pa#ss@localhost/db', 'postgres://user:*****@localhost/db'],
    ['postgres://user:pass@[::1]:5432/db', 'postgres://user:****@[::1]:5432/db'],
    ['mysql://user:pass@[2001:db8::1]/db?sslmode=require', 'mysql://user:****@[2001:db8::1]/db?sslmode=require'],
    ['postgres://:pass@[::1]', 'postgres://****@[::1]'],
    ['postgres://us%40er:p%40ss@h/a@b?flag&x=1&x=2', 'postgres://us%40er:****@h/a@b?flag&x=1&x=2'],
    ['oracle://app:p%@db/svc?wallet_password=50%off', 'oracle://app:**@db/svc?wallet_password=******'],
    ['db2://user:hunter2@localhost:50000/db', 'db2://user:*******@localhost:50000/db'],
    ['mongodb://u:averylongpassword@a:27017,b:27017/shop?replicaSet=rs0', 'mongodb://u:********@a:27017,b:27017/shop?replicaSet=rs0'],
    ['mongodb+srv://u:p%40ss@cluster/shop', 'mongodb+srv://u:****@cluster/shop'],
    ['mongodb://u:p@localhost/?tls=true', 'mongodb://u:*@localhost/?tls=true'],
    ['mongodb://u:p@host/db?appName=team%40example', 'mongodb://u:*@host/db?appName=team%40example'],
    ['duckdb:///https://user:secret@host/db', 'duckdb:///https://user:********@host/db'],
    ['duckdb://https:%2F%2Fu:p@h%2Fx.duckdb', 'duckdb://https://u:********@h/x.duckdb'],
    ['duckdb://https://u:p%23ss@h/x', 'duckdb://https://u:********@h/x'],
    ['duckdb://s3://b/x%3Fsession_token=SECRET%Q', 'duckdb://********'],
    ['duckdb:///https%3A%2F%2Fu%3Asecret%40h%Q', 'duckdb://********'],
  ])('masks credentials in %s', (dsn, expected) => {
    expect(obfuscateDSNPassword(dsn)).toBe(expected);
  });

  it.each([
    ['oracle://app:pass@db/svc?sslmode=require&wallet_location=%2Fw&wallet_password=w%40llet',
     'oracle://app:****@db/svc?sslmode=require&wallet_location=%2Fw&wallet_password=******'],
    ['oracle://app@db/svc?ssl_server_cert_dn=CN=db&wallet_password=s%3D=', 'oracle://app@db/svc?ssl_server_cert_dn=CN=db&wallet_password=***'],
    ['oracle://db/svc?wallet%5Fpassword=secret==&flag&WALLET_PASSWORD=abc', 'oracle://db/svc?wallet%5Fpassword=********&flag&WALLET_PASSWORD=***'],
    ['postgres://u:p@h/db?sslrootcert=~/.ssl/ca.pem&flag', 'postgres://u:*@h/db?sslrootcert=~/.ssl/ca.pem&flag'],
    ['redis://cache/0?to%6ben=a+b==&token=xyz', 'redis://cache/0?to%6ben=*****&token=***'],
    ['sqlite:///db?password=secret&key=abc', 'sqlite:///db?password=******&key=***'],
    ['mysql://db?api_key=abc&clientSecret=def&sslkey=/key', 'mysql://db?api_key=***&clientSecret=***&sslkey=/key'],
    ['mongodb://[::1]:27017,db:27017/test?authSource=admin&password=abc', 'mongodb://[::1]:27017,db:27017/test?authSource=admin&password=***'],
    ['duckdb://quack:h?to%6ben=abc&alias=lake', 'duckdb://quack:h?to%6ben=********&alias=lake'],
    ['mongodb://u:p@h/db?tlsCertificateKeyFilePassword=hunter2&tls=true', 'mongodb://u:*@h/db?tlsCertificateKeyFilePassword=*******&tls=true'],
    ['mongodb://key:secret@h/db?authMechanism=MONGODB-AWS&authMechanismProperties=AWS_SESSION_TOKEN:tok123',
     'mongodb://key:******@h/db?authMechanism=MONGODB-AWS&authMechanismProperties=AWS_SESSION_TOKEN:********'],
    ['mongodb://h/db?authMechanismProperties=AWS_SESSION_TOKEN%3Aa%26b%3D%3D&tls=true',
     'mongodb://h/db?authMechanismProperties=AWS_SESSION_TOKEN:********&tls=true'],
  ])('masks every secret option in %s', (dsn, expected) => {
    expect(obfuscateDSNPassword(dsn)).toBe(expected);
  });

  it.each([
    'user:hunter2@localhost/db',
    'postgres://user:secret/db',
    'postgres://user:secret?sslmode=require',
    'postgres://user:secret@[::1/db',
    'duckdb:https://user:pass@host/db',
    'mongodb://user:secret/db',
    'mongodb://u:pa/ss@host/db',
    'mongodb://u:pa?ss@host/db',
    'mongodb://u:pa?ss@a:27017,b:27017/db?replicaSet=rs0',
    'mongodb://:pa?ss@host/db',
  ])('withholds ambiguous input %s', dsn => {
    expect(obfuscateDSNPassword(dsn)).toBe(REDACTED_DSN);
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
    ['redis://inspector:hunter2@cache.example.com/0', { type: 'redis', host: 'cache.example.com', database: '0', user: 'inspector' }],
    ['rediss://inspector:hunter2@cache.example.com/0', { type: 'redis', host: 'cache.example.com', database: '0', user: 'inspector' }],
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
    ['postgres://db:5432oops/app', 'malformed port'],
    ['', 'empty'],
    ['not-a-valid-dsn', 'invalid'],
    ['db2://localhost/db', 'unknown protocol'],
    ['constructor://localhost/db', 'inherited property'],
  ])('should return null for %s DSN', (dsn) => {
    expect(parseConnectionInfoFromDSN(dsn)).toBeNull();
  });
});
