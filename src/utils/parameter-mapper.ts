/**
 * Parameter mapping utilities for custom tools
 * Maps tool parameters to connector-specific parameter syntax
 */

import type { SqlConnectorType } from "../connectors/interface.js";
import type { BoundParameterConfig, ParameterConfig } from "../types/config.js";
import { isBoundParameter } from "../tools/builtin-tools.js";
import { countQuestionMarkOperators } from "./postgres-sql.js";
import { blankCommentsAndStrings } from "./sql-parser.js";

/**
 * Parameter placeholder styles for different database connectors
 */
const PARAMETER_STYLES = {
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

// Capture the index once for validation and preview. A placeholder cannot be
// part of a name (col$1, users@p1, @p1_copy). ClickHouse includes the type.
const PLACEHOLDERS: Record<ParameterStyle, RegExp> = {
  numbered: /(?<![\p{L}\p{N}_$])\$(\d+)/u,
  positional: /\?/,
  named: /(?<![\p{L}\p{N}_$])@p(\d+)(?![\p{L}\p{N}_$#@])/u,
  colon: /(?<!:):(\d+)/,
  braced: /\{p(\d+)\s*:[^{}]*\}/,
};

/**
 * Blank balanced bracket and brace groups, including nested ones.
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

/** Check for other styles before accepting positional parameters. Some
 * placeholder syntax has a different meaning in the source dialect. */
function detectParameterStyle(
  statement: string,
  blanked: string,
  dialect: SqlConnectorType
): ParameterStyle | "none" {
  // ClickHouse uses ? and : for conditionals, SQL Server uses $ for money,
  // and MySQL and MariaDB use @ for user variables.
  if (dialect === "clickhouse") return PLACEHOLDERS.braced.test(blanked) ? "braced" : "none";
  if (dialect !== "sqlserver" && PLACEHOLDERS.numbered.test(blanked)) return "numbered";
  if (dialect !== "mysql" && dialect !== "mariadb" && PLACEHOLDERS.named.test(blanked)) return "named";

  // Exclude array slices (tags[1:2]) and DuckDB struct literals ({'n':1}).
  const colonText =
    dialect === "postgres" || dialect === "duckdb" ? blankBracketGroups(blanked) : blanked;
  if (PLACEHOLDERS.colon.test(colonText)) return "colon";

  if (!PLACEHOLDERS.positional.test(blanked)) return "none";
  if (dialect === "postgres" && countQuestionMarkOperators(statement) === blanked.split("?").length - 1) {
    return "none";
  }
  return "positional";
}

/** Offsets in the original statement and zero-based parameter positions. */
export function findPlaceholders(statement: string, dialect: SqlConnectorType) {
  return matchPlaceholders(blankCommentsAndStrings(statement, dialect), PARAMETER_STYLES[dialect]);
}

function matchPlaceholders(blanked: string, style: ParameterStyle) {
  const pattern = new RegExp(PLACEHOLDERS[style], "gu");
  return Array.from(blanked.matchAll(pattern), (match, order) => ({
    start: match.index,
    end: match.index + match[0].length,
    index: style === "positional" ? order : Number(match[1]) - 1,
  }));
}

/** Repeated indices bind the same value. Gaps and index zero are invalid. */
function countParameters(statement: string, dialect: SqlConnectorType): number {
  const blanked = blankCommentsAndStrings(statement, dialect);
  const style = detectParameterStyle(statement, blanked, dialect);
  if (style === "none") return 0;
  const expected = PARAMETER_STYLES[dialect];
  if (style !== expected) {
    throw new Error(
      `Invalid parameter syntax for ${dialect}. ` +
        `Expected ${expected} style (${PARAMETER_EXAMPLES[expected]}), ` +
        `but found ${style} style in statement.`
    );
  }

  const matches = matchPlaceholders(blanked, style);
  if (style === "positional") return matches.length;
  const indices = new Set(matches.map(({ index }) => index + 1));
  const sigil = { numbered: "$", named: "@p", colon: ":", braced: "{p" }[style];
  const styleName = style === "colon" ? "colon-numbered" : style;
  if (indices.has(0)) {
    throw new Error(
      `Invalid ${styleName} parameter ${sigil}0. Parameters must be sequential starting from ${sigil}1.`
    );
  }
  for (let i = 1; i <= indices.size; i++) {
    if (!indices.has(i)) {
      const found = Array.from(indices).sort((a, b) => a - b).map((n) => `${sigil}${n}`).join(", ");
      throw new Error(
        `Non-sequential ${styleName} parameters detected. Found placeholders: ${found}. ` +
        `Parameters must be sequential starting from ${sigil}1 (missing ${sigil}${i}).`
      );
    }
  }
  return indices.size;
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
