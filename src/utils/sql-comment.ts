import type { ConnectorType } from "../connectors/interface.js";
import { APPLICATION_NAME } from "./app-identity.js";
import { stripCommentsAndStrings, stripCommentsAndStringsAppendReadings } from "./sql-parser.js";

/** What a statement tag says about the tool call it belongs to. */
export interface SqlCommentFields {
  /** Tool name as the client called it */
  action: string;
  /** MCP client name, when known */
  client?: string;
}

const MAX_VALUE_LENGTH = 64;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

/** RFC 3986 unreserved: A-Z a-z 0-9 - . _ ~ */
function isUnreserved(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d || byte === 0x2e || byte === 0x5f || byte === 0x7e
  );
}

/**
 * Stricter than encodeURIComponent, which leaves ' * ! ( ) alone: a value is
 * client-controlled and must not be able to close the comment, open a nested
 * one, or look like a parameter placeholder.
 */
function encodeValue(value: string): string {
  const cleaned = value.replace(CONTROL_CHARACTERS, "").slice(0, MAX_VALUE_LENGTH);
  let encoded = "";
  for (const byte of new TextEncoder().encode(cleaned)) {
    encoded += isUnreserved(byte)
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

/**
 * The body of a sqlcommenter tag (https://google.github.io/sqlcommenter/spec/):
 * sorted `key='value'` pairs joined by commas. The comment delimiters are added
 * by appendSqlComment; ClickHouse sends the body as its `log_comment` setting.
 */
export function buildSqlComment(fields: SqlCommentFields): string {
  const pairs: [string, string | undefined][] = [
    ["action", fields.action],
    ["application", APPLICATION_NAME],
    ["client", fields.client],
  ];
  return pairs
    .filter((pair): pair is [string, string] => typeof pair[1] === "string" && pair[1] !== "")
    .map(([key, value]) => `${key}='${encodeValue(value)}'`)
    .sort()
    .join(",");
}

/**
 * Appends the tag to one statement, on its own line so a trailing `--` comment
 * cannot swallow it, and ahead of the statement's terminating semicolon.
 */
export function appendSqlComment(statement: string, comment: string | undefined): string {
  if (!comment) {
    return statement;
  }
  const trimmed = statement.trimEnd();
  const terminated = trimmed.endsWith(";");
  const body = terminated ? trimmed.slice(0, -1).trimEnd() : trimmed;
  return `${body}\n/*${comment}*/${terminated ? ";" : ""}`;
}

// The words skipped between CREATE/ALTER and the object kind (OR REPLACE,
// DEFINER = user@host, MATERIALIZED, ...) cannot open a parenthesis, so the
// match never reaches into a column list: `CREATE TABLE t (id int, event text)`.
// An empty `()` is allowed for `DEFINER = CURRENT_USER()`.
const STORED_CODE =
  /^\s*(?:create|alter)\s+(?:(?:[^\s(]|\(\))+\s+){0,6}?(?:proc|procedure|function|trigger|view|event|package)\b/i;

/**
 * Whether the statement creates or alters stored code. Such a statement is
 * never tagged: SQL Server (and MySQL for routines) stores the text it was
 * sent, comment included, as the object's definition. Erring towards true is
 * harmless — the statement just goes untagged.
 */
export function definesStoredCode(statement: string, dialect?: ConnectorType): boolean {
  return STORED_CODE.test(stripCommentsAndStrings(statement, dialect));
}

// Plain SQL text that survives stripping only if nothing before it is still open.
const END_MARKER = "dbhub_end_of_statement";

/**
 * Whether the text ends inside a comment, string or quoted name that it never
 * closes, under any reading of the dialect. The server rejects such a
 * statement, and a tag must not change that: where block comments do not nest
 * (MySQL, MariaDB), the tag's own terminator would close the open comment and
 * let the statement run, with anything appended before the tag (a row limit)
 * left inside the comment. A call containing one is sent untagged.
 *
 * The readings include those a server setting or version selects: MySQL runs
 * what follows `/*!50000` and MariaDB what follows `/*M!`, but to a server
 * that does not (MySQL for `/*M!`, either for a version it has not reached)
 * it is a comment like any other.
 */
export function endsUnterminated(statement: string, dialect?: ConnectorType): boolean {
  return stripCommentsAndStringsAppendReadings(`${statement}\n${END_MARKER}`, dialect).some(
    (text) => !text.endsWith(END_MARKER)
  );
}
