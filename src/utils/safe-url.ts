/**
 * SafeURL utility
 * 
 * Provides a safer alternative to URL constructor for database connections
 * that may contain special characters in passwords or other parts
 */

import { isIPv6 } from "net";

/**
 * A host as written before `:port`: an IPv6 address in brackets, so that its
 * colons are not read as the port separator. Anything else is returned as it
 * is, including a `host:port` pair, which a `host` field has always accepted.
 */
export function bracketIPv6(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}

/**
 * Decode the percent-encoding of a DSN part, and keep a `%` that starts no
 * escape as it is. A password such as `50%off` is accepted the way one with a
 * raw `#` or `@` is, where decodeURIComponent alone would throw.
 */
function decodePart(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes; // Not UTF-8
    }
  });
}

/**
 * SafeURL class implements a parser for handling DSN strings
 * with special characters that might break the standard URL constructor
 */
export class SafeURL {
  protocol: string;
  hostname: string;
  port: string;
  pathname: string;
  username: string;
  password: string;
  searchParams: Map<string, string>;

  /**
   * Parse a URL and handle special characters in passwords
   * This is a safe alternative to the URL constructor
   * 
   * @param urlString - The DSN string to parse
   */
  constructor(urlString: string) {
    // Initialize with defaults
    this.protocol = '';
    this.hostname = '';
    this.port = '';
    this.pathname = '';
    this.username = '';
    this.password = '';
    this.searchParams = new Map<string, string>();

    // Validate URL string
    if (!urlString || urlString.trim() === '') {
      throw new Error('URL string cannot be empty');
    }

    try {
      // Extract protocol
      const protocolSeparator: number = urlString.indexOf('://');
      if (protocolSeparator !== -1) {
        this.protocol = urlString.substring(0, protocolSeparator + 1); // includes the colon
        urlString = urlString.substring(protocolSeparator + 3); // rest after ://
      } else {
        throw new Error('Invalid URL format: missing protocol (e.g., "mysql://")');
      }

      // Extract query params if any
      const questionMarkIndex: number = urlString.indexOf('?');
      let queryParams: string = '';
      if (questionMarkIndex !== -1) {
        queryParams = urlString.substring(questionMarkIndex + 1);
        urlString = urlString.substring(0, questionMarkIndex);

        // Parse query parameters
        // Split each pair at its first '=' only: a value may itself contain
        // '=' (an Oracle certificate DN, a base64-ish password), and dropping
        // such a pair would silently discard the setting.
        queryParams.split('&').forEach(pair => {
          const eq: number = pair.indexOf('=');
          if (eq === -1) {
            return;
          }
          const key: string = pair.substring(0, eq);
          const value: string = pair.substring(eq + 1);
          if (key && value) {
            this.searchParams.set(key, decodePart(value));
          }
        });
      }

      // Extract authentication.
      //
      // The separator is the LAST '@' of the authority, not the first: '@' is a
      // legal password character, and passwords carrying one are common. Taking
      // the first '@' would cut the password short and fold its tail into the
      // hostname, which surfaces as a DNS failure rather than as a bad password.
      //
      // The search is bounded by the start of the path, because the path is
      // still attached at this point and may legitimately contain '@' (a
      // database named "a@b", say) — an unbounded lastIndexOf would then treat
      // that one as the separator.
      const pathStart: number = urlString.indexOf('/');
      const authorityEnd: number = pathStart === -1 ? urlString.length : pathStart;
      const atIndex: number = urlString.lastIndexOf('@', authorityEnd - 1);
      if (atIndex !== -1) {
        const auth: string = urlString.substring(0, atIndex);
        urlString = urlString.substring(atIndex + 1);

        // Split into username and password
        const colonIndex: number = auth.indexOf(':');
        if (colonIndex !== -1) {
          this.username = auth.substring(0, colonIndex);
          this.password = auth.substring(colonIndex + 1);
          
          // Decode username and password
          this.username = decodePart(this.username);
          this.password = decodePart(this.password);
        } else {
          // A user with no password (IAM or trust auth) is percent-encoded the
          // same way, e.g. user%40domain for user@domain.
          this.username = decodePart(auth);
        }
      }

      // Extract pathname
      const pathSeparatorIndex: number = urlString.indexOf('/');
      if (pathSeparatorIndex !== -1) {
        this.pathname = urlString.substring(pathSeparatorIndex);
        urlString = urlString.substring(0, pathSeparatorIndex);
      }

      // Extract hostname and port
      if (urlString.startsWith('[')) {
        // Brackets delimit an IPv6 host; its colons are not port separators.
        const ipv6Host = /^\[([^\]]+)\](?::(.*))?$/.exec(urlString);
        if (!ipv6Host) {
          throw new Error('Invalid bracketed IPv6 host');
        }
        this.hostname = ipv6Host[1];
        this.port = ipv6Host[2] ?? '';
      } else {
        const colonIndex: number = urlString.indexOf(':');
        if (colonIndex !== -1) {
          this.hostname = urlString.substring(0, colonIndex);
          this.port = urlString.substring(colonIndex + 1);
        } else {
          this.hostname = urlString;
        }
      }
      
      // Additional validation
      if (this.protocol === '') {
        throw new Error('Invalid URL: protocol is required');
      }
    } catch (error) {
      throw new Error(`Failed to parse URL: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The database named by the path, without the leading `/` and with its
   * percent-encoding decoded, the way the username and password are. A DSN
   * built from separate fields (TOML `database`, `DB_NAME`) encodes the name
   * with encodeURIComponent, so `Sales Reports` arrives as `Sales%20Reports`.
   * `pathname` itself stays as written, for code that rebuilds the DSN.
   */
  get database(): string {
    return decodePart(this.pathname.substring(1));
  }

  /**
   * Helper method to safely get a parameter from query string
   * 
   * @param name - The parameter name to retrieve
   * @returns The parameter value or null if not found
   */
  getSearchParam(name: string): string | null {
    return this.searchParams.has(name) ? this.searchParams.get(name) as string : null;
  }

  /**
   * Helper method to iterate over all parameters
   * 
   * @param callback - Function to call for each parameter
   */
  forEachSearchParam(callback: (value: string, key: string) => void): void {
    this.searchParams.forEach((value, key) => callback(value, key));
  }
}

/**
 * Point a DSN at a different host and port, leaving every other part exactly
 * as written (credentials, path and query are not decoded or re-encoded).
 *
 * Used to redirect a DSN through a local SSH tunnel endpoint. The authority
 * boundaries follow SafeURL's own rules — the query starts at the first '?',
 * the path at the first '/', and credentials end at the last '@' before the
 * path — so any DSN SafeURL can parse can be rewritten.
 *
 * @param dsn - The DSN to rewrite
 * @param host - The new host (an IPv6 literal is bracketed automatically)
 * @param port - The new port
 * @returns The DSN with its host and port replaced
 */
export function replaceDSNHostPort(dsn: string, host: string, port: number): string {
  const protocolSeparator = dsn.indexOf('://');
  if (protocolSeparator === -1) {
    throw new Error('Invalid URL format: missing protocol (e.g., "mysql://")');
  }
  const authorityStart = protocolSeparator + 3;

  const queryStart = dsn.indexOf('?', authorityStart);
  const beforeQuery = queryStart === -1 ? dsn.length : queryStart;
  const pathStart = dsn.indexOf('/', authorityStart);
  const authorityEnd = pathStart === -1 || pathStart > beforeQuery ? beforeQuery : pathStart;

  const atIndex = dsn.lastIndexOf('@', authorityEnd - 1);
  const hostStart = atIndex >= authorityStart ? atIndex + 1 : authorityStart;

  const bracketedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${dsn.slice(0, hostStart)}${bracketedHost}:${port}${dsn.slice(authorityEnd)}`;
}

/**
 * Every value a DSN gives a query parameter, read from the raw query string,
 * in order. A parameter that is present without a value (`?sslmode=`, or a
 * bare `?sslmode`) yields an empty string.
 *
 * SafeURL's own `searchParams` cannot answer this: it drops a parameter that
 * has no value and keeps only the last of a repeated one. That is fine for
 * most options, but for one where "absent" has a meaning — no `sslmode` means
 * no TLS — a present-but-empty value has to be told apart from an absent one
 * so it can be rejected instead of silently taking the default.
 */
export function rawQueryParamValues(dsn: string, name: string): string[] {
  const queryStart = dsn.indexOf('?');
  if (queryStart === -1) {
    return [];
  }
  return new URLSearchParams(dsn.substring(queryStart + 1)).getAll(name);
}
