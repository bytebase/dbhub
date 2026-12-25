/**
 * Redis connection strings: `redis://` and, for TLS, `rediss://`, with an
 * optional ACL user and password, host, port and the logical database as the
 * path. Both are ordinary URLs, so SafeURL reads them.
 *
 * This module must not import the `@redis/client` package: the config loader
 * uses it, and the driver is an optional dependency.
 */

import { SafeURL } from "./safe-url.js";

export const REDIS_DEFAULT_PORT = 6379;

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
  return /^rediss?:\/\//i.test(dsn);
}

/** Read a Redis DSN, throwing on one the connector could not connect with as written. */
export function parseRedisDsn(dsn: string): ParsedRedisDsn {
  if (!isRedisDsn(dsn)) {
    throw new Error("expected redis:// or rediss://");
  }
  const url = new SafeURL(dsn);
  if (!url.hostname) {
    throw new Error("the host is missing");
  }
  // DBHub's sslmode is not a Redis option; the scheme carries TLS.
  if ([...url.searchParams.keys()].some((key) => key.toLowerCase() === "sslmode")) {
    throw new Error("sslmode is not a Redis option. Use the rediss:// scheme for TLS.");
  }
  const path = url.pathname.replace(/^\//, "");
  if (path !== "" && !/^\d+$/.test(path)) {
    throw new Error(`the path must be a logical database number (e.g. /0), not "${path}"`);
  }
  const port = url.port ? Number(url.port) : REDIS_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("the port is not a number between 1 and 65535");
  }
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
    database: path === "" ? 0 : Number(path),
    tls: url.protocol.toLowerCase() === "rediss:",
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
  const host = params.host.includes(":") && !params.host.startsWith("[") ? `[${params.host}]` : params.host;
  const database = params.database ? `/${encodeURIComponent(params.database)}` : "";
  return `redis://${credentials}${host}:${params.port ?? REDIS_DEFAULT_PORT}${database}`;
}
