/**
 * MongoDB connection strings, as far as DBHub reads them.
 *
 * The string goes to the driver as written. DBHub only needs to recognize the
 * scheme, name the hosts, database and user for display, and redact the
 * credentials for logs. A seed list (`mongodb://a:27017,b:27017/db`) is not a
 * WHATWG URL, so SafeURL cannot read these.
 *
 * This module must not import the `mongodb` package: the driver is an optional
 * dependency that loads with the connector, and these helpers run without it.
 */

import { bracketIPv6 } from "./safe-url.js";

export const MONGODB_DSN_PREFIXES = ["mongodb://", "mongodb+srv://"] as const;

export const MONGODB_DEFAULT_PORT = 27017;

export interface MongodbHost {
  host: string;
  port?: number;
}

export interface ParsedMongodbDsn {
  /** `mongodb+srv://`: one DNS name that resolves to the hosts */
  srv: boolean;
  hosts: MongodbHost[];
  user?: string;
  password?: string;
  /** The database the string names, percent-decoded; undefined when it names none */
  database?: string;
  /** The raw option string after `?`, without the `?` */
  query: string;
}

export function isMongodbDsn(dsn: string): boolean {
  return MONGODB_DSN_PREFIXES.some((prefix) => dsn.startsWith(prefix));
}

function decodeLoosely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The pieces of the string, split but not decoded. */
function splitMongodbDsn(dsn: string): {
  scheme: string;
  userinfo: string | null;
  hostList: string;
  path: string;
  /** Whether the string has a `/` after the hosts, even with no database behind it */
  hasPath: boolean;
  query: string;
  hasQuery: boolean;
} {
  const prefix = MONGODB_DSN_PREFIXES.find((candidate) => dsn.startsWith(candidate));
  if (!prefix) {
    throw new Error("a MongoDB connection string starts with mongodb:// or mongodb+srv://");
  }
  const rest = dsn.substring(prefix.length);
  const queryStart = rest.indexOf("?");
  const beforeQuery = queryStart === -1 ? rest : rest.substring(0, queryStart);
  const query = queryStart === -1 ? "" : rest.substring(queryStart + 1);
  const pathStart = beforeQuery.indexOf("/");
  const authority = pathStart === -1 ? beforeQuery : beforeQuery.substring(0, pathStart);
  const path = pathStart === -1 ? "" : beforeQuery.substring(pathStart + 1);
  // A password must percent-encode `/` and `@`. One that does not leaves an
  // `@` after the first `/`, and what looks like the host is part of the
  // credentials.
  if (path.includes("@")) {
    throw new Error("the username and password must percent-encode the characters : / ? # [ ] @");
  }
  const at = authority.lastIndexOf("@");
  return {
    scheme: prefix,
    userinfo: at === -1 ? null : authority.substring(0, at),
    hostList: at === -1 ? authority : authority.substring(at + 1),
    path,
    hasPath: pathStart !== -1,
    query,
    hasQuery: queryStart !== -1,
  };
}

function parseHost(entry: string): MongodbHost {
  // [::1]:27017
  const bracketed = /^(\[[^\]]+\])(?::(\d+))?$/.exec(entry);
  if (bracketed) {
    return bracketed[2] ? { host: bracketed[1], port: Number(bracketed[2]) } : { host: bracketed[1] };
  }
  const colon = entry.lastIndexOf(":");
  if (colon === -1) {
    return { host: decodeLoosely(entry) };
  }
  const port = entry.substring(colon + 1);
  if (!/^\d+$/.test(port)) {
    throw new Error("a host has a port that is not a number");
  }
  return { host: decodeLoosely(entry.substring(0, colon)), port: Number(port) };
}

/** Read a MongoDB connection string. Throws when it is not one. */
export function parseMongodbDsn(dsn: string): ParsedMongodbDsn {
  const { scheme, userinfo, hostList, path, query } = splitMongodbDsn(dsn);
  if (!hostList) {
    throw new Error("the connection string names no host");
  }
  const parsed: ParsedMongodbDsn = {
    srv: scheme === "mongodb+srv://",
    hosts: hostList.split(",").map(parseHost),
    query,
  };
  if (parsed.hosts.some(({ host }) => !host)) {
    throw new Error("the connection string has an empty host");
  }
  if (userinfo !== null) {
    const colon = userinfo.indexOf(":");
    parsed.user = decodeLoosely(colon === -1 ? userinfo : userinfo.substring(0, colon));
    if (colon !== -1) {
      parsed.password = decodeLoosely(userinfo.substring(colon + 1));
    }
  }
  if (path) {
    parsed.database = decodeLoosely(path);
  }
  return parsed;
}

/** The driver's two limits on a connect, by the names its options and the connection string use. */
const CONNECT_TIMEOUT_OPTIONS = ["serverSelectionTimeoutMS", "connectTimeoutMS"] as const;
type ConnectTimeouts = Partial<Record<(typeof CONNECT_TIMEOUT_OPTIONS)[number], number>>;

/**
 * What to set the driver's limits on a connect to, for a connection string
 * with the options `query`. `connectionTimeoutMs` is the source's
 * `connection_timeout`, which sets both. Without one the connection string
 * decides, up to `defaultMs`: a limit it turns off (`0`) or sets longer is
 * replaced by `defaultMs`, and a shorter one, or none, is left to the driver.
 *
 * A connect the driver never ends cannot be ended from outside either: the
 * client is not the connector's until it has connected, so each retry would
 * leave another one trying.
 */
export function mongodbConnectTimeouts(
  query: string,
  connectionTimeoutMs: number | undefined,
  defaultMs: number
): ConnectTimeouts {
  const timeouts: ConnectTimeouts = {};
  for (const option of CONNECT_TIMEOUT_OPTIONS) {
    if (connectionTimeoutMs !== undefined) {
      timeouts[option] = connectionTimeoutMs;
      continue;
    }
    // Option names are case-insensitive. Any occurrence counts: which one
    // the driver takes of a repeated option is its own business.
    const unlimited = query.split("&").some((pair) => {
      const [name, value] = pair.split("=");
      const ms = Number(decodeLoosely(value ?? ""));
      return name.toLowerCase() === option.toLowerCase() && (ms === 0 || ms > defaultMs);
    });
    if (unlimited) {
      timeouts[option] = defaultMs;
    }
  }
  return timeouts;
}

/** The database a connection string names, or undefined (also when it cannot be read). */
export function mongodbDsnDatabase(dsn: string): string | undefined {
  try {
    return parseMongodbDsn(dsn).database;
  } catch {
    return undefined;
  }
}

/**
 * The hosts as one display string: a single host is its name, a seed list is
 * written out with its ports.
 */
export function mongodbHostLabel(hosts: MongodbHost[]): string {
  if (hosts.length === 1) {
    return hosts[0].host;
  }
  return hosts.map(({ host, port }) => (port === undefined ? host : `${host}:${port}`)).join(",");
}

const SECRET_OPTION = /password/i;
// MONGODB-AWS carries a session token as AWS_SESSION_TOKEN:<token> in this option.
const SECRET_MECHANISM_PROPERTY = /(AWS_SESSION_TOKEN:)[^,&]*/gi;

function mask(value: string): string {
  return "*".repeat(Math.min(decodeLoosely(value).length, 8));
}

function maskSecretOptions(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) {
        return pair;
      }
      const key = pair.substring(0, eq);
      const value = pair.substring(eq + 1);
      const decodedKey = decodeLoosely(key);
      if (value && SECRET_OPTION.test(decodedKey)) {
        return `${key}=${mask(value)}`;
      }
      if (decodedKey.toLowerCase() === "authmechanismproperties") {
        const decoded = decodeLoosely(value);
        const masked = decoded.replace(SECRET_MECHANISM_PROPERTY, "$1********");
        return masked === decoded ? pair : `${key}=${masked}`;
      }
      return pair;
    })
    .join("&");
}

/**
 * The connection string with its password and secret options masked, for
 * logs. Throws when the string cannot be read, so the caller can fail closed.
 */
export function obfuscateMongodbDsn(dsn: string): string {
  const { scheme, userinfo, hostList, path, hasPath, query, hasQuery } = splitMongodbDsn(dsn);
  // An unencoded `?` in the password ends the authority early, and the rest of
  // the credentials then reads as options: `mongodb://u:pa?ss@host/db`. An
  // `@` after the `?` cannot be told apart from that, so nothing is echoed.
  if (query.includes("@")) {
    throw new Error("the connection string has an unencoded @ after its ?, which may be part of a password");
  }
  let credentials = "";
  if (userinfo !== null) {
    const colon = userinfo.indexOf(":");
    credentials =
      colon === -1 ? `${userinfo}@` : `${userinfo.substring(0, colon)}:${mask(userinfo.substring(colon + 1))}@`;
  }
  let result = `${scheme}${credentials}${hostList}`;
  if (hasPath) {
    result += `/${path}`;
  }
  if (hasQuery) {
    result += `?${maskSecretOptions(query)}`;
  }
  return result;
}

/**
 * A single-host connection string from separate fields, for
 * `type = "mongodb"` sources and `DB_TYPE=mongodb`. Anything beyond one host
 * (a replica set, `mongodb+srv://`, options) is written as a DSN instead.
 */
export function buildMongodbDSN(params: {
  host: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
}): string {
  let credentials = "";
  if (params.user) {
    credentials = encodeURIComponent(params.user);
    if (params.password) {
      credentials += `:${encodeURIComponent(params.password)}`;
    }
    credentials += "@";
  }
  const database = params.database ? encodeURIComponent(params.database) : "";
  return `mongodb://${credentials}${bracketIPv6(params.host)}:${params.port ?? MONGODB_DEFAULT_PORT}/${database}`;
}
