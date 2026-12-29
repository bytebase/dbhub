import { isIPv6 } from "node:net";

export function bracketIPv6(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}

// Decode valid runs while preserving literal percent signs and non-UTF-8 bytes.
function decodePart(value: string): string {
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

// Share the authority boundaries with SSH rewriting. A password can contain
// raw '@' and '#' characters, and the path and query can contain '@' too.
function authority(dsn: string) {
  const scheme = dsn.indexOf("://");
  if (scheme < 0) throw new Error('Invalid URL format: missing protocol (e.g., "mysql://")');
  const start = scheme + 3;
  const end = dsn.slice(start).search(/[/?]/);
  const hostEnd = end < 0 ? dsn.length : start + end;
  const at = dsn.lastIndexOf("@", hostEnd - 1);
  const credentials = at < start ? "" : dsn.slice(start, at);
  const hostStart = at < start ? start : at + 1;
  return { protocol: dsn.slice(0, scheme + 1), credentials, hostStart, hostEnd };
}

/** Keep empty and repeated options for validation. '+' and extra '=' are literal in DSN values. */
export function* dsnQueryEntries(dsn: string): Generator<[string, string]> {
  const start = dsn.indexOf("?");
  if (start < 0) return;
  for (const pair of dsn.slice(start + 1).split("&")) {
    const [key, value] = splitOnce(pair, "=");
    if (key) yield [key, decodePart(value)];
  }
}

/** TLS mode and SQL Server ApplicationIntent also accept percent-encoded keys. */
export function decodedQuery(dsn: string): URLSearchParams {
  const start = dsn.indexOf("?");
  return new URLSearchParams(start < 0 ? "" : dsn.slice(start + 1));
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
    const { protocol, credentials, hostStart, hostEnd } = authority(dsn);
    this.protocol = protocol;
    const [username, password] = splitOnce(credentials, ":");
    this.username = decodePart(username);
    this.password = decodePart(password);
    const host = dsn.slice(hostStart, hostEnd);
    if (host.startsWith("[")) {
      const match = /^\[([^\]]+)\](?::(.*))?$/.exec(host);
      if (!match) throw new Error("Failed to parse URL: Invalid bracketed IPv6 host");
      this.hostname = match[1];
      this.port = match[2] ?? "";
    } else {
      [this.hostname, this.port] = splitOnce(host, ":");
    }
    this.pathname = splitOnce(dsn.slice(hostEnd), "?")[0];
    for (const [key, value] of dsnQueryEntries(dsn)) {
      if (value) this.searchParams.set(key, value);
    }
  }

  get database(): string {
    return decodePart(this.pathname.slice(1));
  }
}

/** Send the connection through an SSH tunnel without re-encoding credentials, path or options. */
export function replaceDSNHostPort(dsn: string, host: string, port: number): string {
  const { hostStart, hostEnd } = authority(dsn);
  return `${dsn.slice(0, hostStart)}${bracketIPv6(host)}:${port}${dsn.slice(hostEnd)}`;
}
