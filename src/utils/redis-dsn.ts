/**
 * Redis connection strings: `redis://` and, for TLS, `rediss://`, with an
 * optional ACL user and password, host, port and the logical database as the
 * path. Both are ordinary URLs, so SafeURL reads them.
 *
 * This module must not import the `@redis/client` package: the config loader
 * uses it, and the driver is an optional dependency.
 */

import { SafeURL, bracketIPv6, decodedQuery } from "./safe-url.js";
import { DATABASES, connectorTypeForDSN } from "../connectors/databases.js";

export interface ParsedRedisDsn {
  host: string;
  port: number;
  /** The logical database the path names; 0 when it names none. */
  database: number;
  tls: boolean;
  user?: string;
  password?: string;
}

export function isRedisDsn(dsn: string): boolean {
  return connectorTypeForDSN(dsn) === "redis";
}

/** Redis decides which databases exist. Never round a database number before SELECT. */
export function parseRedisDatabase(value: string, label: string): number {
  const database = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(database)) {
    throw new Error(`${label}: a Redis database is a number between 0 and ${Number.MAX_SAFE_INTEGER}.`);
  }
  return database;
}

/** Read a Redis DSN, throwing on one the connector could not connect with as written. */
export function parseRedisDsn(dsn: string, parsed?: SafeURL): ParsedRedisDsn {
  if (!isRedisDsn(dsn)) {
    throw new Error("expected redis:// or rediss://");
  }
  const url = parsed ?? new SafeURL(dsn);
  if (!url.hostname) {
    throw new Error("the host is missing");
  }
  // DBHub's sslmode is not a Redis option; the scheme carries TLS.
  if ([...decodedQuery(dsn).keys()].some((key) => key.toLowerCase() === "sslmode")) {
    throw new Error("sslmode is not a Redis option. Use the rediss:// scheme for TLS.");
  }
  const path = url.pathname.replace(/^\//, "");
  const database = path === "" ? 0 : parseRedisDatabase(path, "Invalid logical database number in DSN path");
  const port = url.portNumber ?? DATABASES.redis.port;
  // The client sends AUTH only with a password. Without one the connection
  // would run as the default user, under that user's permissions.
  if (url.username && !url.password) {
    throw new Error(
      `user '${url.username}' has no password, so the connection would run as the default user. ` +
        `Add the password (any text for a user created with nopass)`
    );
  }
  return {
    host: url.hostname,
    port,
    database,
    tls: url.protocol.toLowerCase() === `${DATABASES.redis.alias}:`,
    ...(url.username ? { user: url.username } : {}),
    ...(url.password ? { password: url.password } : {}),
  };
}

/** Build a `redis://` DSN from a source's individual fields. Only the host is required. */
export function buildRedisDSN(params: {
  host: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
}): string {
  let credentials = "";
  if (params.user || params.password) {
    // A password alone authenticates the default user
    credentials = `${encodeURIComponent(params.user ?? "")}:${encodeURIComponent(params.password ?? "")}@`;
  }
  if (params.database !== undefined) parseRedisDatabase(params.database, "Invalid database");
  const database = params.database ? `/${encodeURIComponent(params.database)}` : "";
  return `redis://${credentials}${bracketIPv6(params.host)}:${params.port ?? DATABASES.redis.port}${database}`;
}
