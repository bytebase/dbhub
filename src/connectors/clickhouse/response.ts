import { ClickHouseError, parseError, type ResultSet } from "@clickhouse/client";
import type { SQLResultSet } from "../interface.js";
import { parseClickHouseJson } from "../../utils/json-numbers.js";
import { objectRows } from "../../utils/result-columns.js";

/**
 * Row format every statement is read in: one JSON array per line, preceded by
 * a line of column names and a line of column types. Rows arrive positionally,
 * so two columns of the same name both survive (see result-columns.ts), and
 * line by line, so a `max_rows` cap can stop reading without parsing the rest.
 */
export const ROW_FORMAT = "JSONCompactEachRowWithNamesAndTypes";

/**
 * Bytes of response the server holds back before it starts sending
 * (the HTTP interface's `buffer_size` parameter, which is not a setting and so
 * is accepted from read-only users too). A response that fits is sent only
 * once the statement has finished, which gives it two properties a streamed
 * response lacks: an error is reported as an HTTP error instead of being
 * appended to rows already sent, and the `X-ClickHouse-Summary` header holds
 * the final counters instead of the progress at the time of the first flush.
 */
export const RESPONSE_BUFFER_BYTES = 1024 * 1024;

/** Longest piece of an unreadable response quoted back in an error. */
const MAX_ERROR_TEXT = 2000;

/**
 * Counters ClickHouse reports for a statement in the X-ClickHouse-Summary
 * response header. All values are decimal strings; newer servers add fields.
 */
interface QuerySummary {
  read_rows?: string;
  read_bytes?: string;
  written_rows?: string;
  written_bytes?: string;
  elapsed_ns?: string;
}

/** A type with its `Nullable(...)` and `LowCardinality(...)` wrappers removed. */
function unwrapType(type: string): string {
  const wrapped = /^(?:LowCardinality|Nullable)\((.*)\)$/s.exec(type);
  return wrapped ? unwrapType(wrapped[1]) : type;
}

/** Whether a column of this type can hold arbitrary text, such as the text of an error. */
function holdsFreeText(type: string): boolean {
  return /^(?:String|FixedString|Enum|Variant|Dynamic|JSON|Object)/.test(unwrapType(type));
}

/** Whether a row is a single string that reads as a ClickHouse error message. */
function isErrorMessageRow(values: unknown[]): values is [string] {
  return (
    values.length === 1 &&
    typeof values[0] === "string" &&
    parseError(values[0]) instanceof ClickHouseError
  );
}

/** Turn text ClickHouse sent where a row was expected into the error it describes. */
function responseError(text: string): Error {
  const shown = text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}...` : text;
  const parsed = parseError(shown);
  return parsed instanceof Error ? parsed : new Error(shown);
}

/**
 * Parse one line of a ROW_FORMAT response into its array of values, or
 * undefined when the line is not JSON. Such a line starts an error the server
 * appended after it had started sending rows, as text that runs to the end of
 * the response: `Code: N. DB::Exception: ...` on its own, or between
 * `__exception__` marker lines, depending on the server's version. An object
 * is `{"exception": "..."}`, the same error written in the output format.
 */
function parseRowLine(text: string): unknown[] | undefined {
  let value: unknown;
  try {
    value = parseClickHouseJson(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value)) {
    const exception = (value as { exception?: unknown } | null)?.exception;
    throw responseError(typeof exception === "string" ? exception : text);
  }
  return value;
}

/** Parse the X-ClickHouse-Summary header, tolerating its absence or a malformed value. */
function parseSummary(header: unknown): QuerySummary | undefined {
  if (typeof header !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(header);
    return typeof parsed === "object" && parsed !== null ? (parsed as QuerySummary) : undefined;
  } catch {
    return undefined;
  }
}

/** A summary counter as a number, 0 when absent or unreadable. */
function counter(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * One line describing what a statement cost the server, or undefined when it
 * neither read nor wrote rows (DDL, `SELECT 1`-style constants report nothing
 * worth a line).
 */
export function describeSummary(summary: QuerySummary): string | undefined {
  const parts: string[] = [];
  const readRows = counter(summary.read_rows);
  const writtenRows = counter(summary.written_rows);
  if (readRows > 0) {
    parts.push(`read ${readRows} rows (${counter(summary.read_bytes)} bytes)`);
  }
  if (writtenRows > 0) {
    parts.push(`wrote ${writtenRows} rows (${counter(summary.written_bytes)} bytes)`);
  }
  if (parts.length === 0) {
    return undefined;
  }
  const elapsedNs = counter(summary.elapsed_ns);
  const elapsed = elapsedNs > 0 ? ` in ${(elapsedNs / 1e9).toFixed(3)}s` : "";
  const text = parts.join(", ") + elapsed;
  return text[0].toUpperCase() + text.slice(1);
}

/**
 * Read a statement response.
 *
 * The row cap is applied by reading: rows are taken off the response a line
 * at a time, and once `maxRows` are held and one more arrives, the response
 * is closed and the result marked truncated. The statement is sent exactly
 * as written, with no LIMIT spliced in, so the cap is right for every form
 * of query (LIMIT BY, WITH TIES, trailing SETTINGS, SHOW, DESCRIBE, ...).
 *
 * The returned summary is only present when it is known to be final: the
 * whole response was read and it fit the server's buffer (see
 * RESPONSE_BUFFER_BYTES).
 */
export async function readStatementResponse(
  response: ResultSet<typeof ROW_FORMAT>,
  statement: string,
  maxRows: number | undefined,
  errorsAsRows: boolean
): Promise<{ resultSet: SQLResultSet; summary?: QuerySummary }> {
  const summary = parseSummary(response.response_headers["x-clickhouse-summary"]);
  let columnNames: string[] | undefined;
  let columnTypes: string[] | undefined;
  const rows: unknown[][] = [];
  let truncated = false;
  let bytes = 0;
  // A row that reads as an error message, held back until the next line
  // shows it was data or the end of the response shows it was the last.
  let heldBack: [string] | undefined;
  // Text of an error the server appended in place of further rows: every
  // line from the first that is not a row to the end of the response.
  let appendedError: string | undefined;

  /** Take a row into the result; false once the cap says to stop reading. */
  const accept = (values: unknown[]): boolean => {
    if (maxRows && rows.length >= maxRows) {
      truncated = true;
      return false;
    }
    rows.push(values);
    return true;
  };

  try {
    reading: for await (const lines of response.stream()) {
      for (const line of lines) {
        bytes += Buffer.byteLength(line.text) + 1;
        const values = appendedError === undefined ? parseRowLine(line.text) : undefined;
        if (values === undefined) {
          // The message may be several lines in; it is read out of the
          // whole once the response ends. Capped, as only its head is shown.
          if ((appendedError?.length ?? 0) < MAX_ERROR_TEXT) {
            appendedError = `${appendedError ?? ""}${line.text}\n`;
          }
          continue;
        }
        if (columnNames === undefined) {
          columnNames = values.map(String);
          continue;
        }
        if (columnTypes === undefined) {
          columnTypes = values.map(String);
          continue;
        }
        if (values.length !== columnNames.length) {
          // Not a row of this result: an error written as a row is a
          // single string, whatever the number of columns.
          throw responseError(isErrorMessageRow(values) ? values[0] : line.text);
        }
        if (heldBack !== undefined) {
          const wasData = heldBack;
          heldBack = undefined;
          if (!accept(wasData)) {
            break reading;
          }
        }
        if (errorsAsRows && isErrorMessageRow(values)) {
          heldBack = values;
        } else if (!accept(values)) {
          break reading;
        }
      }
    }
  } catch (error) {
    // A server may drop the connection once it has written its error:
    // the error it wrote is the one to report, not the dropped connection.
    if (appendedError === undefined) {
      throw error;
    }
  }
  if (appendedError !== undefined) {
    throw responseError(appendedError.trim());
  }
  if (heldBack !== undefined && !truncated) {
    // The response ended on a one-string row that reads as an error, from
    // a server that writes errors as rows. It is the error when the column
    // could not hold such text, or when the response had outgrown the
    // server's buffer: an error raised before that point is sent as an
    // HTTP error instead, so a row this early is data.
    const isError =
      !holdsFreeText(columnTypes?.[0] ?? "") || bytes >= RESPONSE_BUFFER_BYTES;
    if (isError) {
      throw responseError(heldBack[0]);
    }
    accept(heldBack);
  }

  // Decimal columns always return text. Read-only users can receive bare
  // numbers, and parseClickHouseJson already preserved the inexact ones.
  columnTypes?.forEach((type, column) => {
    if (unwrapType(type).startsWith("Decimal")) {
      for (const row of rows) {
        if (typeof row[column] === "number") {
          row[column] = String(row[column]);
        }
      }
    }
  });

  const summaryIsFinal = !truncated && bytes < RESPONSE_BUFFER_BYTES;
  const resultSet: SQLResultSet = {
    sql: statement,
    rows: columnNames ? objectRows(columnNames, rows) : [],
    // A statement with no result (INSERT ... SELECT, DDL) reports what it wrote.
    rowCount: columnNames ? rows.length : counter(summary?.written_rows),
    ...(truncated ? { truncated: true } : {}),
  };
  return { resultSet, ...(summaryIsFinal && summary && { summary }) };
}
