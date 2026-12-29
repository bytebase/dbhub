/**
 * Parameter mapping utilities for custom tools
 * Maps tool parameters to connector-specific parameter syntax
 */

import { SqlConnectorType } from "../connectors/interface.js";
import type { BoundParameterConfig, ParameterConfig } from "../types/config.js";
import { isBoundParameter } from "../tools/builtin-tools.js";
import { countQuestionMarkOperators } from "./postgres-sql.js";
import { blankCommentsAndStrings, stripCommentsAndStrings } from "./sql-parser.js";

/**
 * Parameter placeholder styles for different database connectors
 */
export const PARAMETER_STYLES = {
  postgres: "numbered", // $1, $2, $3
  mysql: "positional", // ?, ?, ?
  mariadb: "positional", // ?, ?, ?
  sqlserver: "named", // @p1, @p2, @p3
  sqlite: "positional", // ?, ?, ?
  oracle: "colon", // :1, :2, :3
  clickhouse: "braced", // {p1:String}, {p2:UInt32}
  duckdb: "positional", // ?, ?, ? (DuckDB also reads $1, but one style per connector)
} as const;

type ParameterStyle = (typeof PARAMETER_STYLES)[SqlConnectorType];

/** Each style as an error message shows it */
const PARAMETER_EXAMPLES: Record<ParameterStyle, string> = {
  numbered: "$1, $2, $3",
  positional: "?, ?, ?",
  named: "@p1, @p2, @p3",
  colon: ":1, :2, :3",
  braced: "{p1:String}, {p2:UInt32}",
};

/**
 * PostgreSQL `$1` and SQL Server `@p1`. Neither is a placeholder at the end of a
 * name: `col$1` is a column, and `users@p1` a table over an Oracle database link.
 * Nor is `@p1` at the start of one: `@p1_copy` is another variable.
 */
const NUMBERED_PARAMETER = /(?<![\p{L}\p{N}_$])\$\d+/u;
const NAMED_PARAMETER = /(?<![\p{L}\p{N}_$])@p\d+(?![\p{L}\p{N}_$#@])/u;

/**
 * ClickHouse placeholder: `{p1:Type}`. The type is part of the placeholder
 * (the server parses the value as that type), so only the `{pN:` head is
 * matched here.
 */
const BRACED_PARAMETER = /\{p\d+\s*:/;

/**
 * Replace every balanced `[...]` group, nested ones included, with spaces.
 * An unmatched bracket is left as it is.
 */
function blankBracketGroups(sql: string): string {
  const chars = sql.split("");
  const opened: number[] = [];
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "[" || sql[i] === "{") {
      opened.push(i);
    } else if ((sql[i] === "]" || sql[i] === "}") && opened.length > 0) {
      const start = opened.pop()!;
      if (opened.length === 0) {
        chars.fill(" ", start, i + 1);
      }
    }
  }
  return chars.join("");
}

/**
 * The text to search for Oracle-style `:N` placeholders. In PostgreSQL and
 * DuckDB a `:N` inside brackets is a list/array slice bound (`tags[1:2]`,
 * `tags[:3]`), and in DuckDB one inside braces a struct or map entry
 * (`{'n': 1}`), never a bind placeholder, so that text is blanked for those
 * connectors.
 */
function colonPlaceholderText(cleanedSQL: string, connectorType?: SqlConnectorType): string {
  return connectorType === "postgres" || connectorType === "duckdb"
    ? blankBracketGroups(cleanedSQL)
    : cleanedSQL;
}

/**
 * Detect the parameter style used in a SQL statement.
 * Strips comments and string literals first to avoid false positives.
 * @param statement SQL statement to analyze
 * @returns The detected parameter style
 */
export function detectParameterStyle(
  statement: string,
  connectorType?: SqlConnectorType
): ParameterStyle | "none" {
  // Strip comments and strings (with the dialect's quoting rules, e.g. Oracle
  // q'[...]' literals) to avoid matching parameters inside them
  const cleanedSQL = stripCommentsAndStrings(statement, connectorType);

  // ClickHouse has only its own placeholder form, and `?` and `:` are
  // operators there (`cond ? a : b`), so the other styles are not looked for.
  if (connectorType === "clickhouse") {
    return BRACED_PARAMETER.test(cleanedSQL) ? "braced" : "none";
  }

  // Check for PostgreSQL-style numbered parameters ($1, $2, etc.).
  // In SQL Server `$100` is a money constant.
  if (connectorType !== "sqlserver" && NUMBERED_PARAMETER.test(cleanedSQL)) {
    return "numbered";
  }

  // Check for SQL Server-style named parameters (@p1, @p2, etc.).
  // In MySQL and MariaDB `@p1` is a user variable.
  if (connectorType !== "mysql" && connectorType !== "mariadb" && NAMED_PARAMETER.test(cleanedSQL)) {
    return "named";
  }

  // Check for Oracle-style colon-numbered bind placeholders (:1, :2, etc.).
  // A PostgreSQL cast (`x::int`) never matches: the character after `::` is a
  // type name, not a digit. A PostgreSQL array slice (`tags[1:2]`) is skipped
  // too, see colonPlaceholderText.
  if (/(?<!:):\d+/.test(colonPlaceholderText(cleanedSQL, connectorType))) {
    return "colon";
  }

  // Check for positional parameters (?)
  if (/\?/.test(cleanedSQL)) {
    // PostgreSQL has operators containing `?` (jsonb), so only a `?` that is
    // not part of one of them is a placeholder.
    if (
      connectorType === "postgres" &&
      countQuestionMarkOperators(statement) === cleanedSQL.split("?").length - 1
    ) {
      return "none";
    }
    return "positional";
  }

  return "none";
}

/**
 * Validate that the SQL statement's parameter style matches the connector type
 * @param statement SQL statement
 * @param connectorType Database connector type
 * @throws Error if parameter style doesn't match connector
 */
export function validateParameterStyle(
  statement: string,
  connectorType: SqlConnectorType
): void {
  const detectedStyle = detectParameterStyle(statement, connectorType);
  const expectedStyle = PARAMETER_STYLES[connectorType];

  if (detectedStyle === "none") {
    // No parameters in statement - this is valid
    return;
  }

  if (detectedStyle !== expectedStyle) {
    throw new Error(
      `Invalid parameter syntax for ${connectorType}. ` +
        `Expected ${expectedStyle} style (${PARAMETER_EXAMPLES[expectedStyle]}), ` +
        `but found ${detectedStyle} style in statement.`
    );
  }
}

/**
 * Count the number of parameters in a SQL statement and validate they are sequential.
 * Strips comments and string literals first to avoid false positives.
 * @param statement SQL statement
 * @returns Number of parameter placeholders required (highest index for numbered/named)
 * @throws Error if numbered/named parameters are not sequential starting from 1
 */
export function countParameters(statement: string, connectorType?: SqlConnectorType): number {
  const style = detectParameterStyle(statement, connectorType);
  // Strip comments and strings to avoid matching parameters inside them
  const cleanedSQL = stripCommentsAndStrings(statement, connectorType);

  switch (style) {
    case "numbered":
      return countIndexedParameters(cleanedSQL, new RegExp(NUMBERED_PARAMETER, "gu"), "$", "numbered");
    case "named":
      return countIndexedParameters(cleanedSQL, new RegExp(NAMED_PARAMETER, "gu"), "@p", "named");
    case "colon":
      return countIndexedParameters(
        colonPlaceholderText(cleanedSQL, connectorType),
        /(?<!:):\d+/g,
        ":",
        "colon-numbered"
      );
    case "braced":
      return countIndexedParameters(
        cleanedSQL,
        new RegExp(BRACED_PARAMETER, "g"),
        "{p",
        "braced"
      );
    case "positional":
      // Count question marks (positional parameters don't have this issue)
      return (cleanedSQL.match(/\?/g) || []).length;
    default:
      return 0;
  }
}

/**
 * Count `<sigil>N` placeholders and require them to be sequential from 1.
 * Returns the highest index (the number of parameter values required).
 */
function countIndexedParameters(
  cleanedSQL: string,
  pattern: RegExp,
  sigil: string,
  styleName: string
): number {
  const matches = cleanedSQL.match(pattern);
  if (!matches) return 0;
  const indices = new Set(matches.map((m) => parseInt(m.slice(sigil.length), 10)));
  if (indices.has(0)) {
    throw new Error(
      `Invalid ${styleName} parameter ${sigil}0. Parameters must be sequential starting from ${sigil}1.`
    );
  }
  const maxIndex = Math.max(...indices);
  for (let i = 1; i <= maxIndex; i++) {
    if (!indices.has(i)) {
      const found = Array.from(indices).sort((a, b) => a - b).map((n) => `${sigil}${n}`).join(", ");
      throw new Error(
        `Non-sequential ${styleName} parameters detected. Found placeholders: ${found}. ` +
        `Parameters must be sequential starting from ${sigil}1 (missing ${sigil}${i}).`
      );
    }
  }
  return maxIndex;
}

/** A whole placeholder of each style, in SQL with its comments and strings blanked */
const PLACEHOLDERS: Record<ParameterStyle, RegExp> = {
  numbered: new RegExp(NUMBERED_PARAMETER, "gu"),
  positional: /\?/g,
  named: new RegExp(NAMED_PARAMETER, "gu"),
  colon: /(?<!:):\d+/g,
  braced: new RegExp(`${BRACED_PARAMETER.source}[^}]*\\}`, "g"),
};

/**
 * Where the placeholders of a statement that passed validateParameters are:
 * [start, end) in the statement, and the position of the parameter each one
 * takes. Only the connector's own style is looked for, so a PostgreSQL `?` is
 * an operator here.
 */
export function findPlaceholders(
  statement: string,
  connectorType: SqlConnectorType
): { start: number; end: number; index: number }[] {
  const style = PARAMETER_STYLES[connectorType];
  const blanked = blankCommentsAndStrings(statement, connectorType);
  return [...blanked.matchAll(PLACEHOLDERS[style])].map((match, order) => ({
    start: match.index!,
    end: match.index! + match[0].length,
    index: style === "positional" ? order : parseInt(match[0].match(/\d+/)![0], 10) - 1,
  }));
}

/**
 * Validate that parameter definitions match the SQL statement
 * @param statement SQL statement
 * @param parameters Parameter definitions
 * @param connectorType Database connector type
 * @throws Error if validation fails
 */
export function validateParameters(
  statement: string,
  parameters: ParameterConfig[] | undefined,
  connectorType: SqlConnectorType
): void {
  // Validate parameter style matches connector
  validateParameterStyle(statement, connectorType);

  const paramCount = countParameters(statement, connectorType);
  const definedCount = parameters?.length || 0;

  if (paramCount !== definedCount) {
    throw new Error(
      `Parameter count mismatch: SQL statement has ${paramCount} parameter(s), ` +
        `but ${definedCount} parameter(s) defined in tool configuration.` +
        (paramCount === 0
          ? ` Placeholders for ${connectorType} are ${PARAMETER_EXAMPLES[PARAMETER_STYLES[connectorType]]}.`
          : "")
    );
  }
}

/**
 * Map user-provided arguments to an array suitable for connector execution
 * Handles default values and validates required parameters
 * @param parameters Parameter definitions
 * @param args User-provided arguments
 * @param resolveBound Gives the value of a parameter with `from`, which is
 *   never read from the arguments, or throws
 * @returns Array of parameter values in order
 */
export function mapArgumentsToArray(
  parameters: ParameterConfig[] | undefined,
  args: Record<string, unknown>,
  resolveBound: (param: BoundParameterConfig) => unknown = (param) => {
    throw new Error(`Parameter '${param.name}' takes its value from the principal, and none was given.`);
  }
): unknown[] {
  return (parameters ?? []).map((param) => {
    if (isBoundParameter(param)) return resolveBound(param);
    const value = args[param.name];
    if (value !== undefined) return value;
    if (param.default !== undefined) return param.default;
    if (param.required === false) return null;
    throw new Error(`Required parameter '${param.name}' is missing and has no default value.`);
  });
}

/**
 * Keep the original values for error reporting. node:sqlite binds numbers as
 * REAL and rejects booleans on Node 22. BigInt binds both declared integers
 * and booleans as INTEGER, leaving whole-valued floats alone.
 */
export function toDriverValues(
  parameters: ParameterConfig[] | undefined,
  values: unknown[],
  connectorType: SqlConnectorType
): unknown[] {
  if (connectorType !== "sqlite") {
    return values;
  }
  return values.map((value, i) => {
    const type = parameters?.[i]?.type;
    if (type === "integer" && typeof value === "number" && Number.isSafeInteger(value)) {
      return BigInt(value);
    }
    if (type === "boolean" && typeof value === "boolean") return BigInt(value);
    return value;
  });
}
