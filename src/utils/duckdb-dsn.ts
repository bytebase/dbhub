/**
 * DuckDB DSN handling.
 *
 * DBHub embeds the DuckDB engine (@duckdb/node-api) and reaches every target
 * through it, so a DuckDB DSN names *what DuckDB opens*, not a host to dial:
 *
 *   duckdb:///abs/path.duckdb          local database file (absolute)
 *   duckdb:///./rel/path.duckdb        local file, relative to the working directory
 *                                      (to the config file when set in TOML)
 *   duckdb:///~/path.duckdb            local file under the home directory
 *   duckdb:///:memory:                 in-memory database
 *
 *   duckdb://<scheme>:<target>         anything DuckDB's own ATTACH can open,
 *                                      by the extension that owns <scheme>:
 *     duckdb://quack:host:9494           a DuckDB server over the Quack protocol
 *     duckdb://s3://bucket/db.duckdb     a database file in object storage
 *     duckdb://https://host/db.duckdb    a database file over HTTP(S)
 *     duckdb://ducklake:catalog.ducklake a DuckLake catalog
 *
 * Local file paths follow the SQLite DSN rules exactly (see sqlite-dsn.ts);
 * the two connectors share the parser by swapping the scheme.
 *
 * Query parameters (both forms):
 *   token  the Quack server token, for `quack:` only (stored as a `TYPE quack`
 *          secret scoped to the endpoint). Other schemes take their
 *          credentials from DuckDB secrets created in the source's
 *          init_script (it runs before the ATTACH).
 *   alias  catalog name the remote target is attached under (default `remote`).
 *
 * MotherDuck (`md:`) is not supported: without a token its extension starts
 * an interactive browser sign-in and blocks the connection, which a server
 * cannot complete.
 *
 * The target itself is percent-decoded, so a `?` or `%` that belongs to it
 * (a signed URL's own query string) is written `%3F` / `%25`; a TOML
 * `database` field or DB_NAME holds the target as DuckDB reads it and is
 * escaped by buildDuckdbDSN.
 *
 * Unknown parameters are rejected rather than ignored, so a typo in `token`
 * cannot silently connect without credentials.
 */

import {
  SQLITE_DSN_PREFIX,
  SQLITE_MEMORY_PATH,
  buildSqliteDSN,
  parseSqliteDsnPath,
  resolveSqliteFilePath,
} from "./sqlite-dsn.js";

export const DUCKDB_DSN_PREFIX = "duckdb://";
export const DUCKDB_MEMORY_PATH = SQLITE_MEMORY_PATH;

/** Catalog name a remote target is attached under when the DSN names none. */
export const DUCKDB_DEFAULT_REMOTE_ALIAS = "remote";

const KNOWN_PARAMS = new Set(["token", "alias"]);

/**
 * `scheme:` at the start of what follows `duckdb://`. Two characters at least,
 * so a Windows drive letter (`C:`) never reads as one.
 */
const REMOTE_TARGET = /^([a-z][a-z0-9+.-]+):/i;

/**
 * Schemes whose ATTACH only works read-only: database files fetched over
 * HTTP(S) or from object storage cannot be written in place.
 */
const READ_ONLY_SCHEMES = new Set(["http", "https", "s3", "s3a", "s3n", "gcs", "gs", "r2", "az", "azure", "abfss", "hf"]);

/** Schemes whose extension DBHub hands the `token` parameter to. */
const TOKEN_SCHEMES = new Set(["quack"]);

/** Schemes DBHub refuses to attach, with the reason given to the user. */
const UNSUPPORTED_SCHEMES: Record<string, string> = {
  md:
    "MotherDuck (md:) targets are not supported: without a token MotherDuck starts an " +
    "interactive browser sign-in that blocks the connection",
  motherduck:
    "MotherDuck (motherduck:) targets are not supported: without a token MotherDuck starts an " +
    "interactive browser sign-in that blocks the connection",
};

/** A plain identifier, usable unquoted as a catalog alias. */
const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type DuckDBTarget =
  | { kind: "memory" }
  | { kind: "file"; path: string }
  | {
      kind: "remote";
      /** The ATTACH path, as DuckDB reads it (`quack:host:9494`, `s3://...`, `ducklake:...`) */
      target: string;
      /** Lowercased scheme (`md`, `quack`, `s3`, ...) */
      scheme: string;
      /** Catalog alias the target is attached under */
      alias: string;
      /** Whether the scheme can only be attached read-only */
      readOnlyOnly: boolean;
      token?: string;
    };

/** Split a DuckDB DSN into what follows `duckdb://` and its query string. */
function splitDsn(dsn: string): { body: string; params: URLSearchParams; rawQuery: string } {
  const rest = dsn.substring(DUCKDB_DSN_PREFIX.length);
  const queryStart = rest.indexOf("?");
  const body = queryStart === -1 ? rest : rest.substring(0, queryStart);
  const rawQuery = queryStart === -1 ? "" : rest.substring(queryStart + 1);
  // URLSearchParams reads `+` as a space; a literal `+` (base64 tokens) is kept.
  return { body, params: new URLSearchParams(rawQuery.replace(/\+/g, "%2B")), rawQuery };
}

/** Whether a DSN body (what follows `duckdb://`) names a remote target. */
function remoteScheme(body: string): string | null {
  const match = REMOTE_TARGET.exec(body);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Parse a DuckDB DSN. Local paths are resolved against `baseDir`; the result
 * names the file that is opened.
 *
 * @throws if the DSN is malformed or carries an unknown parameter
 */
export function parseDuckdbDsn(dsn: string, baseDir: string = process.cwd()): DuckDBTarget {
  if (!dsn.startsWith(DUCKDB_DSN_PREFIX)) {
    throw new Error(`not a DuckDB DSN (expected it to start with "${DUCKDB_DSN_PREFIX}")`);
  }
  const { body, params } = splitDsn(dsn);

  for (const key of params.keys()) {
    if (!KNOWN_PARAMS.has(key)) {
      throw new Error(
        `unknown DuckDB DSN parameter '${key}' (supported: ${[...KNOWN_PARAMS].join(", ")})`
      );
    }
  }
  const token = params.get("token") ?? undefined;
  if (token === "") {
    // Most likely an unset ${VAR}: connecting without the secret would fail later and less clearly.
    throw new Error("the DuckDB DSN parameter 'token' is empty");
  }
  const aliasParam = params.get("alias") ?? undefined;

  const scheme = remoteScheme(body);
  if (scheme && UNSUPPORTED_SCHEMES[scheme]) {
    throw new Error(UNSUPPORTED_SCHEMES[scheme]);
  }
  if (scheme) {
    if (token !== undefined && !TOKEN_SCHEMES.has(scheme)) {
      throw new Error(
        `'token' is not used by ${scheme}: targets (only quack:). ` +
          "Create the credentials as a DuckDB secret in the source's init_script, " +
          "e.g. CREATE SECRET (TYPE s3, KEY_ID '...', SECRET '...')"
      );
    }
    let target: string;
    try {
      target = decodeURIComponent(body);
    } catch {
      throw new Error("the remote target has an invalid percent escape (write a literal % as %25)");
    }
    if (target.length <= scheme.length + 1 && scheme !== "quack") {
      throw new Error(`the DSN names no ${scheme}: target`);
    }
    const alias = aliasParam ?? DUCKDB_DEFAULT_REMOTE_ALIAS;
    if (!ALIAS_PATTERN.test(alias)) {
      throw new Error(`alias '${alias}' must be a plain identifier (letters, digits, underscore)`);
    }
    return {
      kind: "remote",
      target,
      scheme,
      alias,
      readOnlyOnly: READ_ONLY_SCHEMES.has(scheme),
      token,
    };
  }

  if (token !== undefined || aliasParam !== undefined) {
    throw new Error("'token' and 'alias' only apply to a remote target (duckdb://<scheme>:...)");
  }

  const written = parseSqliteDsnPath(SQLITE_DSN_PREFIX + body);
  if (written === SQLITE_MEMORY_PATH) {
    return { kind: "memory" };
  }
  return { kind: "file", path: resolveSqliteFilePath(written, baseDir) };
}

/**
 * Rewrite a DuckDB DSN so a local path is absolute, resolving a relative path
 * against `baseDir`. Remote targets and the query string are kept as written.
 */
export function normalizeDuckdbDsn(dsn: string, baseDir: string = process.cwd()): string {
  const target = parseDuckdbDsn(dsn, baseDir);
  if (target.kind !== "file") {
    return dsn;
  }
  const { rawQuery } = splitDsn(dsn);
  return buildDuckdbDSN(target.path) + (rawQuery ? `?${rawQuery}` : "");
}

/**
 * Whether a TOML `database` value names a remote target (`ducklake:x`,
 * `quack:host:9494`, `s3://...`) rather than a local path.
 */
export function isDuckdbRemoteTarget(database: string): boolean {
  return remoteScheme(database) !== null;
}

/**
 * Build a DuckDB DSN for a local file path, `:memory:`, or a remote target as
 * written in a TOML `database` field.
 */
export function buildDuckdbDSN(database: string): string {
  if (isDuckdbRemoteTarget(database)) {
    // The DSN parser splits at `?` and percent-decodes the target, so escape
    // both for the target to reach ATTACH exactly as written.
    return DUCKDB_DSN_PREFIX + database.replace(/%/g, "%25").replace(/\?/g, "%3F").replace(/#/g, "%23");
  }
  return DUCKDB_DSN_PREFIX + buildSqliteDSN(database).substring(SQLITE_DSN_PREFIX.length);
}

/**
 * The database a DuckDB DSN names, for display: a path, `:memory:` or the
 * remote target with any credential in it masked (see redactDuckdbTarget).
 */
export function duckdbDsnDatabase(dsn: string): string | undefined {
  const { body } = splitDsn(dsn);
  if (remoteScheme(body)) {
    try {
      return redactDuckdbTarget(decodeURIComponent(body));
    } catch {
      // Undecodable: an encoded credential could hide in it, so show nothing.
      return MASK;
    }
  }
  try {
    // A local path can still carry something credential-shaped
    // (`duckdb:///https://user:secret@host/x`, read as a local path).
    return redactDuckdbTarget(parseSqliteDsnPath(SQLITE_DSN_PREFIX + body));
  } catch {
    return undefined;
  }
}

/** Parameter names whose value is a credential. */
const SECRET_PARAM = /token|password|passwd|pwd|secret|signature|credential|key|auth|sig$/i;

const MASK = "********";

/** Decode a query parameter name the way the DSN parser does, or keep it as written. */
function decodeParamName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Mask the values of credential-bearing `name=value` pairs of a query string. */
function maskQuery(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1 || !SECRET_PARAM.test(decodeParamName(pair.substring(0, eq)))) {
        return pair;
      }
      return `${pair.substring(0, eq)}=${MASK}`;
    })
    .join("&");
}

/**
 * Mask credentials a remote ATTACH target can carry itself: URL userinfo
 * (`https://user:pass@host`), a query string of its own (a signed URL), and
 * `key=value` settings in a connection string (`ducklake:postgres:dbname=x
 * password=y`). The format of a target is up to its extension, so anything
 * shaped like a credential is masked.
 */
export function redactDuckdbTarget(target: string): string {
  let redacted = maskUserinfo(target);
  const queryStart = redacted.indexOf("?");
  if (queryStart !== -1) {
    redacted = `${redacted.substring(0, queryStart)}?${maskQuery(redacted.substring(queryStart + 1))}`;
  }
  // libpq-style `key=value` settings: a value is quoted (with `\'` escapes)
  // or runs to the next whitespace, `&` and `;` included.
  return redacted.replace(
    /(^|[\s;:?&])([a-z_]*(?:password|passwd|pwd|token|secret|key|credential)[a-z_]*\s*=\s*)('(?:\\.|[^'\\])*'?|"(?:\\.|[^"\\])*"?|(?:\\.|\S)+)/gi,
    `$1$2${MASK}`
  );
}

/**
 * Mask the password of every URL authority (`scheme://user:pass@host`), or
 * the whole userinfo when it has no password (`scheme://TOKEN@host`). The
 * authority ends at the first `/`, `?` or `#`, and its userinfo at the last
 * `@` before that, so a password holding `@` is masked whole and an `@` in
 * the path is left alone. Resolving a mistyped URL as a relative file path
 * can collapse :// to :/ on POSIX or :\ on Windows.
 */
function maskUserinfo(text: string): string {
  // Require at least two scheme characters before a single separator so
  // a drive prefix such as C:\ does not consume an embedded URL.
  const authorityPattern = /(\/\/|(?<=[a-z0-9+.-]{2}):[/\\]{1,2})([^/?#\s]*)/gi;
  return text.replace(authorityPattern, (whole, prefix: string, authority: string) => {
    const at = authority.lastIndexOf("@");
    if (at === -1) {
      return whole;
    }
    const userinfo = authority.substring(0, at);
    const colon = userinfo.indexOf(":");
    if (colon === -1) {
      // The whole userinfo can be the credential (`https://TOKEN@host`).
      return `${prefix}${MASK}${authority.substring(at)}`;
    }
    return `${prefix}${userinfo.substring(0, colon + 1)}${MASK}${authority.substring(at)}`;
  });
}

/**
 * Mask credentials in a DuckDB DSN for logging: credential-bearing query
 * parameters (names decoded as the parser decodes them) and any credential
 * inside a remote target.
 */
export function obfuscateDuckdbDsn(dsn: string): string {
  const queryStart = dsn.indexOf("?");
  const head = queryStart === -1 ? dsn : dsn.substring(0, queryStart);
  const body = head.substring(DUCKDB_DSN_PREFIX.length);
  let safeHead = head;
  if (head.startsWith(DUCKDB_DSN_PREFIX) && remoteScheme(body)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(body);
    } catch {
      // Undecodable: an encoded credential could hide in it, so show nothing.
      return `${DUCKDB_DSN_PREFIX}${MASK}`;
    }
    const redacted = redactDuckdbTarget(decoded);
    safeHead = redacted === decoded ? head : DUCKDB_DSN_PREFIX + redacted;
  } else if (head.startsWith(DUCKDB_DSN_PREFIX)) {
    // A local or malformed body can still carry something credential-shaped.
    let decoded: string;
    try {
      decoded = decodeURIComponent(body);
    } catch {
      decoded = body;
    }
    const redacted = redactDuckdbTarget(decoded);
    safeHead = redacted === decoded ? head : DUCKDB_DSN_PREFIX + redacted;
  }
  return queryStart === -1 ? safeHead : `${safeHead}?${maskQuery(dsn.substring(queryStart + 1))}`;
}
