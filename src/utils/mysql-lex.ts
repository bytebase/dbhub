import { lexMySQL, splitMySQL, OmniError, type OmniDialect } from "./omni-runtime.js";

export function isOmniDialect(type?: string): type is OmniDialect {
  return type === "mysql" || type === "mariadb";
}

// Bits shared with omni/lex.go. Without a backslash, identifier vs string
// quotes can affect the AST but cannot change a token's extent.
const NO_BACKSLASH_ESCAPES = 1;
export const ANSI_QUOTES = 2;
export function quotingModes(sql: string): number[] {
  return sql.includes("\\")
    ? [0, NO_BACKSLASH_ESCAPES, ANSI_QUOTES, NO_BACKSLASH_ESCAPES | ANSI_QUOTES]
    : [0];
}

// Checked against the entire range reported by Omni. These modifiers are
// harmless whether the server executes the comment or ignores it.
const modifier =
  /^\/\*M?!\d*\s*(?:(?:sql_no_cache|sql_cache|sql_small_result|sql_big_result|sql_buffer_result|sql_calc_found_rows|straight_join|high_priority)\b\s*)+\*\/$/i;

const QUOTE = 1,
  EXECUTABLE = 2,
  PARAMETER = 3;

export function mysqlLex(sql: string, dialect: OmniDialect, mode = 0) {
  const tokens = lexMySQL(dialect, sql, mode);
  if (!tokens) return null;

  const parameters: number[] = [];
  const quotes: { start: number; end: number; quote: string }[] = [];
  const masked: string[] = [];
  const stripped: string[] = [];
  let conditional = false;
  let conditionalParameter = false;
  let unstable = false;
  let at = 0;
  for (const [start, end, kind] of tokens.spans) {
    if (kind === PARAMETER) {
      parameters.push(start);
      continue;
    }
    if (kind === QUOTE) quotes.push({ start, end, quote: sql[start] });
    if (kind === EXECUTABLE) {
      const raw = sql.slice(start, end);
      if (!modifier.test(raw)) {
        // A different server version can treat the body as raw bytes.
        // Never splice text when that changes where a statement ends.
        conditional = true;
        if (raw.includes("?")) conditionalParameter = true;
        if (/[;'"\x60#]|--|\/\*|\*\//.test(raw.slice(3, -2))) unstable = true;
        continue;
      }
    }
    const before = sql.slice(at, start);
    masked.push(before, " ".repeat(end - start));
    stripped.push(before, " ");
    at = end;
  }
  const tail = sql.slice(at);
  return {
    first: tokens.first,
    definition: tokens.definition,
    complete: tokens.complete,
    parameters,
    quotes,
    conditional,
    conditionalParameter,
    unstable,
    masked: masked.join("") + tail,
    stripped: stripped.join("") + tail,
  };
}

/** A missing lexical reply must never look like SQL with no keywords or markers. */
export function requireMySQLLex(sql: string, dialect: OmniDialect, mode = 0) {
  const reading = mysqlLex(sql, dialect, mode);
  if (!reading) {
    throw new OmniError("SQL exceeds the MySQL/MariaDB lexer limits.", "INVALID_INPUT");
  }
  return reading;
}

export function mysqlReadings(sql: string, dialect: OmniDialect) {
  return quotingModes(sql).map((mode) => mysqlLex(sql, dialect, mode));
}

export function mysqlPieces(sql: string, dialect: OmniDialect, mode = 0) {
  return (
    splitMySQL(dialect, sql, mode)
      ?.map(({ start, end }) => sql.slice(start, end).trim())
      .filter(Boolean) ?? []
  );
}

/** Every mode must agree about what the server sees outside quoted regions. */
export function consistentReading(sql: string, dialect: OmniDialect) {
  const readings = mysqlReadings(sql, dialect);
  const first = readings[0];
  return first &&
    readings.every(
      (r) =>
        r?.masked === first.masked &&
        r.complete === first.complete &&
        r.conditional === first.conditional
    )
    ? first
    : undefined;
}
