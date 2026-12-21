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
 *     duckdb://md:my_db                  MotherDuck
 *     duckdb://quack:host:9494           a DuckDB server over the Quack protocol
 *     duckdb://s3://bucket/db.duckdb     a database file in object storage
 *     duckdb://https://host/db.duckdb    a database file over HTTP(S)
 *     duckdb://ducklake:catalog.ducklake a DuckLake catalog
 *
 * Local file paths follow the SQLite DSN rules exactly (see sqlite-dsn.ts);
 * the two connectors share the parser by swapping the scheme.
 *
 * Query parameters (both forms):
 *   token  credential for the remote target: the MotherDuck token for `md:`,
 *          the Quack server token (a `TYPE quack` secret scoped to the
 *          endpoint) for `quack:`. Other schemes take their credentials from
 *          DuckDB secrets created in the source's init_script.
 *   alias  catalog name the remote target is attached under (default `remote`;
 *          for `md:` targets, the MotherDuck database name).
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

/** A plain identifier, usable unquoted as a catalog alias. */
const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type DuckDBTarget =
  | { kind: "memory" }
  | { kind: "file"; path: string }
  | {
      kind: "remote";
      /** The ATTACH path, as DuckDB reads it (`md:my_db`, `quack:host:9494`, `s3://...`) */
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
  return { body, params: new URLSearchParams(rawQuery), rawQuery };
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
  const aliasParam = params.get("alias") ?? undefined;

  const scheme = remoteScheme(body);
  if (scheme) {
    const target = decodeURIComponent(body);
    if (target.length <= scheme.length + 1 && scheme !== "md" && scheme !== "quack") {
      throw new Error(`the DSN names no ${scheme}: target`);
    }
    let alias = aliasParam ?? DUCKDB_DEFAULT_REMOTE_ALIAS;
    if (!aliasParam && scheme === "md") {
      // MotherDuck attaches a database under its own name; keep that.
      const name = target.substring(3).split(/[?/]/)[0];
      if (name && ALIAS_PATTERN.test(name)) {
        alias = name;
      }
    }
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
 * Whether a TOML `database` value names a remote target (`md:my_db`,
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
    return DUCKDB_DSN_PREFIX + database;
  }
  return DUCKDB_DSN_PREFIX + buildSqliteDSN(database).substring(SQLITE_DSN_PREFIX.length);
}

/** The database a DuckDB DSN names, as written, for display: a path, `:memory:` or the remote target. */
export function duckdbDsnDatabase(dsn: string): string | undefined {
  const { body } = splitDsn(dsn);
  if (remoteScheme(body)) {
    return decodeURIComponent(body);
  }
  try {
    return parseSqliteDsnPath(SQLITE_DSN_PREFIX + body);
  } catch {
    return undefined;
  }
}

/** Query parameters of a DuckDB DSN whose value is a credential. */
const SECRET_PARAM = /token|password|secret/i;

/** Mask credential-bearing query parameters of a DuckDB DSN, leaving the rest as written. */
export function obfuscateDuckdbDsn(dsn: string): string {
  const queryStart = dsn.indexOf("?");
  if (queryStart === -1) {
    return dsn;
  }
  const masked = dsn
    .substring(queryStart + 1)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1 || !SECRET_PARAM.test(pair.substring(0, eq))) {
        return pair;
      }
      return `${pair.substring(0, eq)}=********`;
    })
    .join("&");
  return `${dsn.substring(0, queryStart)}?${masked}`;
}
