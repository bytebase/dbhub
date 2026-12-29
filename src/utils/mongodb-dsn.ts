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

import { bracketIPv6, splitDSN } from "./safe-url.js";
import { DATABASES, connectorTypeForDSN } from "../connectors/databases.js";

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
  return connectorTypeForDSN(dsn) === "mongodb";
}

function decodeLoosely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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
  if (!isMongodbDsn(dsn)) {
    throw new Error("a MongoDB connection string starts with mongodb:// or mongodb+srv://");
  }
  const { protocol, credentials: userinfo, host: hostList, pathname, query } = splitDSN(dsn);
  if (pathname.includes("@")) {
    throw new Error("the username and password must percent-encode the characters : / ? # [ ] @");
  }
  if (!hostList) {
    throw new Error("the connection string names no host");
  }
  const parsed: ParsedMongodbDsn = {
    srv: protocol === `${DATABASES.mongodb.alias}:`,
    hosts: hostList.split(",").map(parseHost),
    query: query.slice(1),
  };
  if (parsed.hosts.some(({ host }) => !host)) {
    throw new Error("the connection string has an empty host");
  }
  if (userinfo !== undefined) {
    const colon = userinfo.indexOf(":");
    parsed.user = decodeLoosely(colon === -1 ? userinfo : userinfo.substring(0, colon));
    if (colon !== -1) {
      parsed.password = decodeLoosely(userinfo.substring(colon + 1));
    }
  }
  if (pathname.length > 1) {
    parsed.database = decodeLoosely(pathname.slice(1));
  }
  return parsed;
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
  return `mongodb://${credentials}${bracketIPv6(params.host)}:${params.port ?? DATABASES.mongodb.port}/${database}`;
}
