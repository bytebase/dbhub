import { isIPv6 } from "node:net";
import { parsePort } from "../config/port.js";

export function bracketIPv6(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}

// Decode valid runs while preserving literal percent signs and non-UTF-8 bytes.
export function decodePart(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

function splitOnce(value: string, separator: string): [string, string] {
  const i = value.indexOf(separator);
  return i < 0 ? [value, ""] : [value.slice(0, i), value.slice(i + 1)];
}

/** Keep the leading ? so a raw query can be reattached without re-encoding it. */
export function splitQuery(dsn: string) {
  const at = dsn.indexOf("?");
  return at < 0 ? { body: dsn, query: "" } : { body: dsn.slice(0, at), query: dsn.slice(at) };
}

// Split before decoding so SSH rewriting and logging can preserve the original
// spelling of credentials, IPv6 hosts, MongoDB seed lists, paths and options.
export function splitDSN(dsn: string) {
  const scheme = dsn.indexOf("://");
  if (scheme < 0) throw new Error('Invalid URL format: missing protocol (e.g., "mysql://")');
  const start = scheme + 3;
  const { body, query } = splitQuery(dsn);
  const slash = body.indexOf("/", start);
  const hostEnd = slash < 0 ? body.length : slash;
  // Passwords can contain raw '@' and '#'. Ignore '@' in the path and query.
  const at = dsn.lastIndexOf("@", hostEnd - 1);
  const hostStart = at < start ? start : at + 1;
  return {
    protocol: dsn.slice(0, scheme + 1),
    credentials: at < start ? undefined : dsn.slice(start, at),
    host: dsn.slice(hostStart, hostEnd),
    pathname: body.slice(hostEnd),
    query,
    hostStart,
    hostEnd,
  };
}

export function splitHostPort(host: string): [string, string] {
  if (!host.startsWith("[")) return splitOnce(host, ":");
  const match = /^\[([^\]]+)\](?::(.*))?$/.exec(host);
  if (!match) throw new Error("Failed to parse URL: Invalid bracketed IPv6 host");
  return [match[1], match[2] ?? ""];
}

/** Keep empty and repeated options for validation. '+' and extra '=' are literal in DSN values. */
export function* dsnQueryEntries(dsn: string): Generator<[string, string]> {
  const { query } = splitQuery(dsn);
  if (!query) return;
  for (const pair of query.slice(1).split("&")) {
    const [key, value] = splitOnce(pair, "=");
    if (key) yield [key, decodePart(value)];
  }
}

/** TLS mode and SQL Server ApplicationIntent also accept percent-encoded keys. */
export function decodedQuery(dsn: string): URLSearchParams {
  return new URLSearchParams(splitQuery(dsn).query.slice(1));
}

// Keep every occurrence for conflict checks, including empty wallet options.
export function readDsnQuery(dsn: string): Map<string, string[]> {
  const params = new Map<string, string[]>();
  const sqlServer = dsn.startsWith("sqlserver://");
  for (const [rawKey, value] of dsnQueryEntries(dsn)) {
    let key = rawKey;
    if (sqlServer) {
      const name = decodePart(rawKey).toLowerCase();
      if (name === "authentication" || name === "domain") key = name;
      else if (name === "instancename") key = "instanceName";
      else if (name === "applicationintent") key = "applicationIntent";
    }
    const values = params.get(key);
    if (values) values.push(value);
    else params.set(key, [value]);
  }

  // Match the drivers, which accept percent-encoded sslmode keys.
  const modes = decodedQuery(dsn).getAll("sslmode");
  if (modes.length) params.set("sslmode", modes);
  return params;
}

export class SafeURL {
  readonly protocol: string;
  readonly hostname: string;
  readonly port: string;
  readonly pathname: string;
  readonly username: string;
  readonly password: string;
  readonly searchParams = new Map<string, string>();

  constructor(dsn: string) {
    if (!dsn?.trim()) throw new Error("URL string cannot be empty");
    const { protocol, credentials, host, pathname } = splitDSN(dsn);
    this.protocol = protocol;
    const [username, password] = splitOnce(credentials ?? "", ":");
    this.username = decodePart(username);
    this.password = decodePart(password);
    [this.hostname, this.port] = splitHostPort(host);
    this.pathname = pathname;
    for (const [key, value] of dsnQueryEntries(dsn)) {
      if (value) this.searchParams.set(key, value);
    }
  }

  // Only network endpoints consume a port. File and remote DuckDB targets
  // can also have a colon in the part SafeURL reads as the authority.
  get portNumber(): number | undefined {
    return this.port ? parsePort(this.port, "DSN port") : undefined;
  }

  get database(): string {
    return decodePart(this.pathname.slice(1));
  }
}

/** Send the connection through an SSH tunnel without re-encoding credentials, path or options. */
export function replaceDSNHostPort(dsn: string, host: string, port: number): string {
  const { hostStart, hostEnd } = splitDSN(dsn);
  return `${dsn.slice(0, hostStart)}${bracketIPv6(host)}:${port}${dsn.slice(hostEnd)}`;
}
