/**
 * Parameter mapping utilities for custom tools
 * Maps tool parameters to connector-specific parameter syntax
 */

import type { SqlConnectorType } from "../connectors/interface.js";
import type { ParameterConfig } from "../types/config.js";
import { countQuestionMarkOperators } from "./postgres-sql.js";
import { OmniError } from "./omni-runtime.js";
import { isOmniDialect, requireMySQLLex } from "./mysql-lex.js";
import { blankCommentsAndStrings } from "./sql-parser.js";

// Group 1 captures the one-based index. Positional parameters use match order.
// A placeholder cannot be part of a name (col$1, users@p1, @p1_copy).
const STYLES = {
  numbered: { example: "$1, $2, $3", prefix: "$", pattern: /(?<![\p{L}\p{N}_$])\$(\d+)/u },
  positional: { example: "?, ?, ?", prefix: null, pattern: /\?/ },
  named: { example: "@p1, @p2, @p3", prefix: "@p", pattern: /(?<![\p{L}\p{N}_$])@p(\d+)(?![\p{L}\p{N}_$#@])/u },
  colon: { example: ":1, :2, :3", prefix: ":", pattern: /(?<!:):(\d+)/ },
  braced: { example: "{p1:String}, {p2:UInt32}", prefix: "{p", pattern: /\{p(\d+)\s*:[^{}]*\}/ },
};

type ParameterStyle = keyof typeof STYLES;

const STYLE_BY_DIALECT = {
  postgres: "numbered",
  mysql: "positional",
  mariadb: "positional",
  sqlserver: "named",
  sqlite: "positional",
  oracle: "colon",
  clickhouse: "braced",
  duckdb: "positional", // DuckDB also reads $1, but DBHub uses one style per connector.
} satisfies Record<SqlConnectorType, ParameterStyle>;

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
  if (dialect === "clickhouse") return STYLES.braced.pattern.test(blanked) ? "braced" : "none";
  if (dialect !== "sqlserver" && STYLES.numbered.pattern.test(blanked)) return "numbered";
  if (dialect !== "mysql" && dialect !== "mariadb" && STYLES.named.pattern.test(blanked)) return "named";

  // Exclude array slices (tags[1:2]) and DuckDB struct literals ({'n':1}).
  const colonText =
    dialect === "postgres" || dialect === "duckdb" ? blankBracketGroups(blanked) : blanked;
  if (STYLES.colon.pattern.test(colonText)) return "colon";

  if (!STYLES.positional.pattern.test(blanked)) return "none";
  if (dialect === "postgres" && countQuestionMarkOperators(statement) === blanked.split("?").length - 1) {
    return "none";
  }
  return "positional";
}

/** Offsets in the original statement and zero-based parameter positions. */
export function findPlaceholders(statement: string, dialect: SqlConnectorType) {
  if (isOmniDialect(dialect)) {
    // Only used to annotate SQL in the Workbench. Keep the source list
    // available after parser failure without guessing any offsets.
    try {
      return requireMySQLLex(statement, dialect).parameters.map((start, index) => ({
        start, end: start + 1, index,
      }));
    } catch (error) {
      if (error instanceof OmniError) return [];
      throw error;
    }
  }
  return matchPlaceholders(blankCommentsAndStrings(statement, dialect), STYLE_BY_DIALECT[dialect]);
}

function matchPlaceholders(blanked: string, style: ParameterStyle) {
  const { pattern, prefix } = STYLES[style];
  return Array.from(blanked.matchAll(new RegExp(pattern, "gu")), (match, order) => ({
    start: match.index,
    end: match.index + match[0].length,
    index: prefix === null ? order : Number(match[1]) - 1,
  }));
}

/** Repeated indices bind the same value. Gaps and index zero are invalid. */
function countParameters(statement: string, dialect: SqlConnectorType): number {
  // Use the default quoting mode for both validation and binding. The
  // read-only gate independently checks all possible session modes.
  const reading = isOmniDialect(dialect) ? requireMySQLLex(statement, dialect) : undefined;
  if (reading?.conditionalParameter) {
    throw new Error("Parameters inside version-dependent comments are ambiguous.");
  }
  const blanked = reading?.masked ?? blankCommentsAndStrings(statement, dialect);
  const style = detectParameterStyle(statement, blanked, dialect);
  if (style === "none") return 0;
  const expected = STYLE_BY_DIALECT[dialect];
  if (style !== expected) {
    throw new Error(
      `Invalid parameter syntax for ${dialect}. ` +
        `Expected ${expected} style (${STYLES[expected].example}), ` +
        `but found ${style} style in statement.`
    );
  }

  if (reading) return reading.parameters.length;
  const matches = matchPlaceholders(blanked, style);
  const { prefix } = STYLES[style];
  if (prefix === null) return matches.length;
  const indices = new Set(matches.map(({ index }) => index + 1));
  const styleName = style === "colon" ? "colon-numbered" : style;
  if (indices.has(0)) {
    throw new Error(
      `Invalid ${styleName} parameter ${prefix}0. Parameters must be sequential starting from ${prefix}1.`
    );
  }
  for (let i = 1; i <= indices.size; i++) {
    if (!indices.has(i)) {
      const found = Array.from(indices).sort((a, b) => a - b).map((n) => `${prefix}${n}`).join(", ");
      throw new Error(
        `Non-sequential ${styleName} parameters detected. Found placeholders: ${found}. ` +
        `Parameters must be sequential starting from ${prefix}1 (missing ${prefix}${i}).`
      );
    }
  }
  return indices.size;
}

/** Check that the SQL placeholders match the configured parameters. */
export function validatePlaceholders(
  statement: string,
  parameters: ParameterConfig[] | undefined,
  connectorType: SqlConnectorType
): void {
  const paramCount = countParameters(statement, connectorType);
  const definedCount = parameters?.length || 0;

  if (paramCount !== definedCount) {
    const style = STYLE_BY_DIALECT[connectorType];
    throw new Error(
      `Parameter count mismatch: SQL statement has ${paramCount} parameter(s), ` +
        `but ${definedCount} parameter(s) defined in tool configuration.` +
        (paramCount === 0
          ? ` Placeholders for ${connectorType} are ${STYLES[style].example}.`
          : "")
    );
  }
}

/**
 * Keep the original values for error reporting. node:sqlite binds numbers as
 * REAL and rejects booleans on Node 22. BigInt binds both declared integers
 * and booleans as INTEGER, leaving whole-valued floats alone. Arrays are
 * bound as JSON text so queries can read them with SQLite's `json_each(?)`.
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
    if (type === "array" && Array.isArray(value)) return JSON.stringify(value);
    return value;
  });
}
