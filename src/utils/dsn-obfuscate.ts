import type { ConnectorType } from '../connectors/interface.js';
import type { SourceConfig } from '../types/config.js';
import { SafeURL } from './safe-url.js';
import { parseSqliteDsnPath } from './sqlite-dsn.js';
import { duckdbDsnDatabase, obfuscateDuckdbDsn } from './duckdb-dsn.js';
import { REDIS_DEFAULT_PORT } from './redis-dsn.js';
import { MONGODB_DEFAULT_PORT, mongodbHostLabel, obfuscateMongodbDsn, parseMongodbDsn } from './mongodb-dsn.js';

/**
 * Parsed connection information from a DSN string
 * Used to populate SourceConfig fields when DSN is provided
 */
export interface ParsedConnectionInfo {
  type?: ConnectorType;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
}

/**
 * Parse connection information from a DSN string
 * Extracts host, port, database, user, and type without exposing password
 *
 * @param dsn - Database connection string
 * @returns Parsed connection info or null if parsing fails
 */
export function parseConnectionInfoFromDSN(dsn: string): ParsedConnectionInfo | null {
  if (!dsn) {
    return null;
  }

  try {
    const type = getDatabaseTypeFromDSN(dsn);
    if (typeof type === 'undefined') {
      return null;
    }

    // Handle SQLite specially - it only has a database path
    if (type === 'sqlite') {
      // The path as written in the DSN; a DSN that names no path yields none
      try {
        return { type, database: parseSqliteDsnPath(dsn) };
      } catch {
        return { type };
      }
    }

    // DuckDB names a file, `:memory:` or a remote target (quack:, s3://, ducklake:, ...)
    if (type === 'duckdb') {
      const database = duckdbDsnDatabase(dsn);
      return database ? { type, database } : { type };
    }

    // MongoDB: a seed list of hosts is not a URL SafeURL can read
    if (type === 'mongodb') {
      const parsed = parseMongodbDsn(dsn);
      const info: ParsedConnectionInfo = { type, host: mongodbHostLabel(parsed.hosts) };
      if (parsed.hosts.length === 1 && parsed.hosts[0].port !== undefined) {
        info.port = parsed.hosts[0].port;
      }
      if (parsed.database) {
        info.database = parsed.database;
      }
      if (parsed.user) {
        info.user = parsed.user;
      }
      return info;
    }

    // Parse other database DSNs using SafeURL
    const url = new SafeURL(dsn);

    const info: ParsedConnectionInfo = { type };

    if (url.hostname) {
      info.host = url.hostname;
    }

    if (url.port) {
      info.port = parseInt(url.port, 10);
    }

    if (url.database) {
      info.database = url.database;
    }

    if (url.username) {
      info.user = url.username;
    }

    return info;
  } catch {
    // If parsing fails, return null
    return null;
  }
}

/**
 * Placeholder returned in place of a DSN that could not be parsed.
 * Unparseable input (e.g. a scheme-less "user:pass@host/db") may still carry a
 * password, so the original string is never echoed back.
 */
export const REDACTED_DSN = '<redacted DSN>';

/** DSN query parameters whose value is a secret and must not be logged. */
const SECRET_QUERY_PARAM = /password/i;

/** decodeURIComponent that hands back the input when it is not valid encoding */
function decodeLoosely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Mask the value of every secret-bearing parameter in a raw DSN query string,
 * leaving everything else byte-for-byte as written.
 *
 * Each pair is split at its first '=', so a secret whose value contains an
 * unescaped '=' (e.g. `wallet_password=secret==`) is still recognised and
 * masked. Keys are matched both raw and percent-decoded.
 */
function maskSecretQueryParams(rawQuery: string): { query: string; hasSecretParam: boolean } {
  let hasSecretParam = false;
  const pairs = rawQuery.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) {
      return pair;
    }
    const key = pair.substring(0, eq);
    const value = pair.substring(eq + 1);
    if (!value || !(SECRET_QUERY_PARAM.test(key) || SECRET_QUERY_PARAM.test(decodeLoosely(key)))) {
      return pair;
    }
    hasSecretParam = true;
    return `${key}=${'*'.repeat(Math.min(decodeLoosely(value).length, 8))}`;
  });
  return { query: pairs.join('&'), hasSecretParam };
}

/**
 * Obfuscates the password in a DSN string for logging purposes.
 * Fails closed: if the DSN cannot be parsed, returns REDACTED_DSN rather than
 * the original string.
 * @param dsn The original DSN string
 * @returns DSN string with password replaced by asterisks
 */
export function obfuscateDSNPassword(dsn: string): string {
  if (!dsn) {
    return dsn;
  }

  try {
    const type = getDatabaseTypeFromDSN(dsn);

    // SQLite has no password to obfuscate
    if (type === 'sqlite') {
      return dsn;
    }

    // DuckDB: credentials in query parameters and inside a remote target.
    // A malformed form (`duckdb:https://...`) has no target to redact safely.
    if (type === 'duckdb') {
      return dsn.startsWith('duckdb://') ? obfuscateDuckdbDsn(dsn) : REDACTED_DSN;
    }

    // MongoDB: throws on a string it cannot read, which fails closed below
    if (type === 'mongodb') {
      return obfuscateMongodbDsn(dsn);
    }

    // Parse DSN using SafeURL
    const url = new SafeURL(dsn);

    // A DSN whose authority lacks an '@' (e.g. "postgres://user:secret/db")
    // parses with "user" as the host and "secret" as the port. A real port is
    // always numeric, so treat anything else as unparseable rather than
    // echoing what is likely a credential.
    if (url.port && !/^\d+$/.test(url.port)) {
      return REDACTED_DSN;
    }

    // Query parameters can carry secrets too (e.g. Oracle wallet_password).
    // They are masked from the raw query string rather than SafeURL's parsed
    // params: a pair SafeURL cannot parse is dropped from the params, and a
    // dropped secret would otherwise be echoed verbatim.
    const queryStart = dsn.indexOf('?');
    const rawQuery = queryStart === -1 ? '' : dsn.substring(queryStart + 1);
    const { query, hasSecretParam } = maskSecretQueryParams(rawQuery);

    // No password to obfuscate
    if (!url.password && !hasSecretParam) {
      return dsn;
    }

    // Reconstruct DSN with obfuscated password
    const protocol = dsn.split(':')[0];

    // SafeURL strips the brackets from an IPv6 literal so drivers get the bare
    // address; a DSN needs them back, or the address's colons read as a port.
    const host = url.hostname.includes(':') ? `[${url.hostname}]` : url.hostname;

    let userinfo = url.username;
    if (url.password) {
      const obfuscatedPassword = '*'.repeat(Math.min(url.password.length, 8));
      userinfo = url.username ? `${url.username}:${obfuscatedPassword}` : obfuscatedPassword;
    }
    let result = userinfo ? `${protocol}://${userinfo}@${host}` : `${protocol}://${host}`;
    if (url.port) {
      result += `:${url.port}`;
    }
    result += url.pathname;

    // Preserve query parameters as written, with secret values masked
    if (rawQuery) {
      result += `?${query}`;
    }

    return result;
  } catch {
    // Fail closed: an unparseable DSN may still contain a password
    return REDACTED_DSN;
  }
}

/**
 * Extracts the database type from a DSN string
 * @param dsn The DSN string to analyze
 * @returns The database type or undefined if cannot be determined
 */
export function getDatabaseTypeFromDSN(dsn: string): ConnectorType | undefined {
  if (!dsn) {
    return undefined;
  }

  const protocol = dsn.split(':')[0];
  return protocolToConnectorType(protocol);
}

/**
 * A source's database type: the configured one, or the one its DSN scheme
 * names. The loader fills in `type` only from a DSN it can parse, so a lazy
 * source with a malformed one is served without it.
 */
export function resolveSourceType(source: Readonly<SourceConfig>): ConnectorType | undefined {
  return source.type ?? (source.dsn ? getDatabaseTypeFromDSN(source.dsn) : undefined);
}

/**
 * Maps a protocol string to a ConnectorType
 */
function protocolToConnectorType(protocol: string): ConnectorType | undefined {
  const mapping: Record<string, ConnectorType> = {
    'postgres': 'postgres',
    'postgresql': 'postgres',
    'mysql': 'mysql',
    'mariadb': 'mariadb',
    'sqlserver': 'sqlserver',
    'sqlite': 'sqlite',
    'oracle': 'oracle',
    'clickhouse': 'clickhouse',
    'duckdb': 'duckdb',
    'mongodb': 'mongodb',
    'mongodb+srv': 'mongodb',
    'redis': 'redis',
    'rediss': 'redis'
  };
  return mapping[protocol];
}

/**
 * Get the default port for a database type
 * @param type The database connector type
 * @param sslmode The source's sslmode, for the one type whose port depends on it:
 *   ClickHouse serves HTTP on 8123 and HTTPS on 8443
 * @returns The default port or undefined for SQLite and DuckDB
 */
export function getDefaultPortForType(type: ConnectorType, sslmode?: string): number | undefined {
  const ports: Record<ConnectorType, number | undefined> = {
    'postgres': 5432,
    'mysql': 3306,
    'mariadb': 3306,
    'sqlserver': 1433,
    'oracle': 1521,
    'clickhouse': sslmode === 'require' || sslmode === 'verify-full' ? 8443 : 8123,
    'sqlite': undefined,
    'duckdb': undefined,
    'mongodb': MONGODB_DEFAULT_PORT,
    'redis': REDIS_DEFAULT_PORT,
  };
  return ports[type];
}