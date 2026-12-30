import { DATABASES, connectorTypeForDSN, inferDatabaseType, type ConnectorType, type SqlConnectorType } from '../connectors/databases.js';
import type { SourceConfig } from '../types/config.js';
import { SafeURL, splitDSN, splitHostPort } from './safe-url.js';
import { maskPassword, redactQuery } from './credential-redaction.js';
import { parseSqliteDsnPath } from './sqlite-dsn.js';
import { duckdbDsnDatabase, obfuscateDuckdbDsn } from './duckdb-dsn.js';
import { mongodbHostLabel, parseMongodbDsn } from './mongodb-dsn.js';

export function assertDSNScheme(dsn: string, type: SqlConnectorType): void {
  if (connectorTypeForDSN(dsn) !== type) {
    const { name, sampleDSN } = DATABASES[type];
    throw new Error(`Invalid ${name} DSN format.\nProvided: ${obfuscateDSNPassword(dsn)}\nExpected: ${sampleDSN}`);
  }
}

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

/** Public display fields never include the parsed credentials. */
export function parseConnectionInfoFromDSN(dsn: string): ParsedConnectionInfo | null {
  return parseDsnDetails(dsn).info;
}

/** Only validation may use the private fields alongside the display information. */
export interface DsnDetails {
  info: ParsedConnectionInfo | null;
  url?: SafeURL;
  mongoPassword?: string;
  mongoMultipleEndpoints?: boolean;
}

export function parseDsnDetails(dsn: string): DsnDetails {
  let url: SafeURL | undefined;
  try {
    const type = inferDatabaseType(dsn);
    if (type === 'sqlite') {
      try {
        return { info: { type, database: parseSqliteDsnPath(dsn) } };
      } catch {
        return { info: { type } };
      }
    }
    if (type === 'duckdb') {
      const database = duckdbDsnDatabase(dsn);
      return { info: database ? { type, database } : { type } };
    }
    if (type === 'mongodb') {
      const parsed = parseMongodbDsn(dsn);
      const info: ParsedConnectionInfo = { type, host: mongodbHostLabel(parsed.hosts) };
      if (parsed.hosts.length === 1 && parsed.hosts[0].port !== undefined) info.port = parsed.hosts[0].port;
      if (parsed.database) info.database = parsed.database;
      if (parsed.user) info.user = parsed.user;
      return { info, mongoPassword: parsed.password, mongoMultipleEndpoints: parsed.srv || parsed.hosts.length > 1 };
    }

    url = new SafeURL(dsn);
    if (!type) return { info: null, url };
    const info: ParsedConnectionInfo = { type };
    if (url.hostname) info.host = url.hostname;
    if (url.port) info.port = url.portNumber;
    const database = url.database;
    if (database) info.database = database;
    if (url.username) info.user = url.username;
    return { info, url };
  } catch {
    // A malformed lazy source reports its connection error on first use.
    return { info: null, url };
  }
}

export const REDACTED_DSN = '<redacted DSN>';

/** Preserve the raw DSN outside credentials. Never echo an ambiguous or unreadable DSN. */
export function obfuscateDSNPassword(dsn: string): string {
  if (!dsn) return dsn;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(dsn)) return REDACTED_DSN;
  try {
    const type = inferDatabaseType(dsn);
    if (type === 'duckdb') return obfuscateDuckdbDsn(dsn);

    const { protocol, credentials, host, pathname, query } = splitDSN(dsn);
    // A missing @ can make a password look like a nonnumeric port.
    // SQLite names a path, which may start with a Windows drive letter.
    if (type !== 'sqlite') {
      const hosts = type === 'mongodb' ? host.split(',') : [host];
      for (const entry of hosts) {
        const [name, port] = splitHostPort(entry);
        if ((port && !/^\d+$/.test(port)) || (type === 'mongodb' && !name)) return REDACTED_DSN;
      }
    }
    // In MongoDB a raw @ after / or ? may be the tail of a password.
    if (type === 'mongodb' && (pathname.includes('@') || query.includes('@'))) return REDACTED_DSN;

    let userinfo = credentials;
    if (credentials?.includes(':')) {
      const colon = credentials.indexOf(':');
      const password = maskPassword(credentials.slice(colon + 1));
      const user = credentials.slice(0, colon);
      // A password alone is shown as ****@host on SQL and Redis connections.
      userinfo = user || type === 'mongodb' || !password ? `${user}:${password}` : password;
    }
    const prefix = userinfo === undefined ? '' : userinfo + '@';
    return `${protocol}//${prefix}${host}${pathname}${redactQuery(query, type)}`;
  } catch {
    return REDACTED_DSN;
  }
}

/**
 * A source's database type: the configured one, or the one its DSN scheme
 * names. The loader fills in `type` only from a DSN it can parse, so a lazy
 * source with a malformed one is served without it.
 */
export function resolveSourceType(source: Readonly<SourceConfig>): ConnectorType | undefined {
  return source.type ?? (source.dsn ? inferDatabaseType(source.dsn) : undefined);
}
