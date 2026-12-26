import type { SqlConnectorType } from "./interface.js";
import { readBatchEveryWay } from "../utils/sql-parser.js";

/**
 * Statements the server answers with exactly one result, and after which it
 * reads the rest of the batch as it read the start. That leaves out:
 * - `CALL` and `EXECUTE`, which return as many results as the procedure does;
 * - `SET`, which can change `sql_mode`, and with it where the statements
 *   after it end;
 * - everything not listed, a statement behind an executable comment
 *   (`/*!50000 CALL ... *\/`) included.
 */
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

/**
 * The statements behind the `resultCount` results of a batch that was sent as
 * written, or undefined when the text does not settle them.
 *
 * Where such a batch splits depends on the server's `sql_mode`, which is not
 * known here, so the number of results has to pick the reading: one with
 * another number of statements is not the server's. That holds only if every
 * statement, under every reading, is one of ONE_RESULT_STATEMENTS. Then, if
 * the readings with `resultCount` statements agree on every boundary, that is
 * the split. If two of them differ, the results cannot be told apart.
 */
export function statementsOfResults(
  sql: string,
  resultCount: number,
  dialect: SqlConnectorType
): string[] | undefined {
  const readings = readBatchEveryWay(sql, dialect);
  if (!readings.every((reading) => reading.stripped.every(returnsOneResult))) {
    return undefined;
  }
  const [first, ...rest] = readings
    .map((reading) => reading.statements)
    .filter((statements) => statements.length === resultCount);
  const agreed = rest.every((other) => other.every((statement, i) => statement === first[i]));
  return agreed ? first : undefined;
}
