import type { SQLResultSet } from "./interface.js";
import type { OmniDialect } from "../utils/omni-runtime.js";
import { objectRows } from "../utils/result-columns.js";
import { readBatchEveryWay } from "../utils/sql-parser.js";

// mysql2 exposes a name property and MariaDB a name() method.
function columnName(field: { name?: string | (() => string) }): string {
  const name = typeof field?.name === "function" ? field.name() : field?.name;
  return String(name ?? "");
}

function isWrite(result: unknown): result is { affectedRows?: number } {
  return (
    result !== null &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    ("affectedRows" in result ||
      "insertId" in result ||
      "fieldCount" in result ||
      "warningStatus" in result)
  );
}

function resultSet(result: unknown, fields: unknown): SQLResultSet {
  if (!Array.isArray(result)) {
    return { rows: [], rowCount: isWrite(result) ? result.affectedRows || 0 : 0 };
  }
  const rows =
    Array.isArray(fields) && result.some(Array.isArray)
      ? objectRows(fields.map(columnName), result)
      : result;
  return { rows, rowCount: rows.length };
}

/**
 * Both drivers return a single result directly. A leading array can be
 * either a positional row or the first set of a batch. Only a single set
 * has a flat list of fields. In a batch each entry is a list or a missing
 * value for a write (undefined in mysql2, null in MariaDB).
 */
export function parseQueryResultSets(results: unknown, fields?: unknown): SQLResultSet[] {
  if (Array.isArray(results)) {
    const first = results[0];
    const columns = Array.isArray(fields) ? fields : [];
    const batch =
      isWrite(first) ||
      (Array.isArray(first) && columns.every((entry) => entry == null || Array.isArray(entry)));
    if (batch) return results.map((result, i) => resultSet(result, columns[i]));
  }
  return [resultSet(results, fields)];
}

// CALL and EXECUTE can return several sets. SET can change how the rest
// of the batch splits. Only rely on counts for known single-result statements.
const ONE_RESULT_STATEMENTS = new Set([
  "select",
  "with",
  "values",
  "table",
  "insert",
  "replace",
  "update",
  "delete",
  "show",
  "describe",
  "desc",
  "explain",
  "start",
  "commit",
  "rollback",
]);

/** `stripped` is a statement without its comments and strings. One that is only a comment is answered with an OK. */
function returnsOneResult(stripped: string): boolean {
  const text = stripped.trim();
  if (text === "") return true;
  const firstWord = /^[(\s]*([a-z_][\w$]*)/i.exec(text)?.[1].toLowerCase();
  return firstWord !== undefined && ONE_RESULT_STATEMENTS.has(firstWord);
}

/** For SQL sent as written, all readings that fit the result count must agree. */
export function statementsOfResults(
  sql: string,
  resultCount: number,
  dialect: OmniDialect
): string[] | undefined {
  let match: string[] | undefined;
  for (const { statements, stripped } of readBatchEveryWay(sql, dialect)) {
    // Even a reading with a different count might have run a CALL or SET.
    if (!stripped.every(returnsOneResult)) return undefined;
    if (statements.length !== resultCount) continue;
    if (match?.some((text, i) => text !== statements[i])) return undefined;
    match = statements;
  }
  return match;
}
