/**
 * Per-source session settings (`[sources.session]` in TOML).
 *
 * Each entry is a server setting name and a scalar value, applied once to
 * every new physical connection so it becomes that connection's default:
 * - MySQL: one `SET SESSION a = 1, b = 'x'` statement in the pool's
 *   'connection' hook, queued ahead of the first caller's statement.
 * - PostgreSQL: `-c name=value` startup options, the same path search_path uses.
 * - ClickHouse: its HTTP interface keeps no connection state, so the settings
 *   are sent as query-string settings with every request.
 *
 * Validation is deliberately minimal. Names must look like identifiers and
 * values must be scalars, so nothing but a value assignment reaches the server;
 * whether a setting exists and accepts the value is left to the server, which
 * rejects it when the connection opens. Settings DBHub already manages through
 * a dedicated option are rejected so the two cannot disagree.
 */

// TOML integers beyond Number.MAX_SAFE_INTEGER are parsed as bigint.
export type SessionSettingValue = string | number | bigint | boolean;
export type SessionSettings = Record<string, SessionSettingValue>;

interface SessionRules {
  name: { pattern: RegExp; description: string };
  // Lower-cased setting name to the source option DBHub uses instead.
  managed: Record<string, string>;
  checkReservedName?: (name: string) => string | undefined;
  strings: { forbidden: RegExp; description: string };
}

const IDENTIFIER = { pattern: /^[A-Za-z_][A-Za-z0-9_]*$/, description: "letters, digits and underscores" };
// A NUL would end a value early in PostgreSQL's startup packet.
const NO_NUL = { forbidden: /\0/, description: "NUL characters" };

const SESSION_RULES = {
  mysql: {
    name: IDENTIFIER,
    managed: { max_execution_time: "query_timeout" },
    // Whether a backslash escapes depends on the server's NO_BACKSLASH_ESCAPES mode.
    strings: { forbidden: /[\\\0]/, description: "backslashes or NUL characters" },
  },
  postgres: {
    name: {
      pattern: /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/,
      description: `${IDENTIFIER.description}, optionally prefixed like 'ext.name'`,
    },
    managed: { statement_timeout: "query_timeout", search_path: "search_path" },
    strings: NO_NUL,
  },
  clickhouse: {
    name: IDENTIFIER,
    managed: { max_execution_time: "query_timeout" },
    checkReservedName: checkClickHouseName,
    strings: NO_NUL,
  },
} satisfies Record<string, SessionRules>;

export type SessionSettingsEngine = keyof typeof SESSION_RULES;
export const SESSION_SETTINGS_ENGINES = Object.keys(SESSION_RULES) as readonly SessionSettingsEngine[];

/**
 * Names ClickHouse's HTTP interface reads from the query string as something
 * other than a setting. Sent as a "setting" they would change how the request
 * itself is handled (who it runs as, which session it joins, what it executes).
 */
const CLICKHOUSE_HTTP_PARAMETERS = new Set([
  "query", "query_id", "database", "default_format",
  "user", "password", "quota_key", "role",
  "session_id", "session_timeout", "session_check", "close_session",
  "compress", "decompress", "stacktrace", "client_protocol_version",
]);

function checkClickHouseName(name: string): string | undefined {
  if (name === "readonly") {
    return "sets 'readonly', which DBHub manages through each tool's 'readonly' option. Use a tool's 'readonly' option, or a read-only database user, instead.";
  }
  if (name === "http_write_exception_in_output_format") {
    return `sets '${name}', which DBHub turns off itself: with it on, an error raised part-way through a result could not be told from a row.`;
  }
  // `param_<name>` binds a query parameter rather than changing a setting.
  if (CLICKHOUSE_HTTP_PARAMETERS.has(name) || name.startsWith("param_")) {
    return `sets '${name}', which is a parameter of ClickHouse's HTTP interface rather than a setting.`;
  }
}

function isScalar(value: unknown): value is SessionSettingValue {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Check a `[sources.session]` table. Returns an error message describing the
 * first problem found, or undefined when the table is valid.
 */
export function validateSessionSettings(
  settings: unknown,
  engine: SessionSettingsEngine
): string | undefined {
  // Only a plain table will do. The TOML parser returns a Date for a datetime
  // value, which is an object with no enumerable entries and would otherwise
  // pass as an empty table.
  if (
    typeof settings !== "object" ||
    settings === null ||
    Array.isArray(settings) ||
    settings instanceof Date
  ) {
    return "must be a table of setting names and values (e.g. [sources.session] followed by lock_timeout = \"5s\")";
  }

  const rules: SessionRules = SESSION_RULES[engine];
  for (const [name, value] of Object.entries(settings)) {
    if (!rules.name.pattern.test(name)) {
      return `has invalid setting name '${name}'. Names must be identifiers (${rules.name.description}).`;
    }
    const managedBy = rules.managed[name.toLowerCase()];
    if (managedBy !== undefined) {
      return `sets '${name}', which DBHub manages through the '${managedBy}' source option. Use '${managedBy}' instead.`;
    }
    const problem = rules.checkReservedName?.(name);
    if (problem) return problem;

    if (!isScalar(value)) {
      return `has invalid value for '${name}'. Values must be a string, a number or a boolean.`;
    }
    if (typeof value === "string" && rules.strings.forbidden.test(value)) {
      return `has invalid value for '${name}'. String values must not contain ${rules.strings.description}.`;
    }
  }
  return undefined;
}

/**
 * Build the single statement that applies the settings to a MySQL connection,
 * or undefined when there is nothing to apply. Names are validated identifiers;
 * strings are quoted by doubling single quotes, which means the same in every
 * sql_mode because validation refuses backslashes.
 */
export function buildMySQLSessionStatement(settings: SessionSettings): string | undefined {
  const assignments = Object.entries(settings).map(([name, value]) => {
    const literal =
      typeof value === "boolean"
        ? value ? "TRUE" : "FALSE"
        : typeof value === "number" || typeof value === "bigint"
          ? String(value)
          : `'${value.replace(/'/g, "''")}'`;
    return `${name} = ${literal}`;
  });
  return assignments.length > 0 ? `SET SESSION ${assignments.join(", ")}` : undefined;
}

/**
 * Build the `-c name=value` startup options that apply the settings to a
 * PostgreSQL connection (empty string when there is nothing to apply).
 * Backslashes and whitespace are escaped for the server's options parser, which
 * splits on whitespace, so a value cannot add another option.
 */
export function buildPostgresSessionOptions(settings: SessionSettings): string {
  return Object.entries(settings)
    .map(([name, value]) => {
      const text = typeof value === "boolean" ? (value ? "on" : "off") : String(value);
      return ` -c ${name}=${text.replace(/\\/g, "\\\\").replace(/(\s)/g, "\\$1")}`;
    })
    .join("");
}

/**
 * The settings as ClickHouse query-string settings: booleans as 1/0 and
 * integers beyond a double's range as their decimal text. The client
 * URL-encodes each value, so no quoting is involved.
 */
export function toClickHouseSettings(settings: SessionSettings): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(settings).map(([name, value]) => [
      name,
      typeof value === "boolean" ? (value ? 1 : 0) : typeof value === "bigint" ? String(value) : value,
    ])
  );
}
