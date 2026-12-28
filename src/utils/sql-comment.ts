import { toUSVString } from "node:util";
import type { SqlConnectorType } from "../connectors/interface.js";
import { APPLICATION_NAME } from "./app-identity.js";
import { hasConsistentSplit, splitSQLStatements, stripCommentsAndStringsAppendReadings } from "./sql-parser.js";

/** What a statement tag says about the tool call it belongs to. */
export interface SqlCommentFields {
  /** Tool name as the client called it */
  action: string;
  /** MCP client name, when known. The client reports it about itself. */
  client?: string;
  /** ID of the named principal whose token made the call, which DBHub verified */
  principal?: string;
}

const MAX_VALUE_LENGTH = 64;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

/**
 * Percent-encodes every character outside RFC 3986's unreserved set, control
 * characters included. encodeURIComponent alone leaves * and ' in the text.
 * What is left has no space, quote, `=` or line break.
 */
export function percentEncode(value: string): string {
  // encodeURIComponent rejects half of a surrogate pair.
  return encodeURIComponent(toUSVString(value)).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * A value as the tag carries it: control characters dropped, cut to 64
 * characters, then percent-encoded. A tag travels with every statement and
 * holds client-controlled text, so it is kept short.
 */
function encodeValue(value: string): string {
  return percentEncode(value.replace(CONTROL_CHARACTERS, "").slice(0, MAX_VALUE_LENGTH));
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
    ["principal", fields.principal],
  ];
  return pairs
    .filter((pair): pair is [string, string] => typeof pair[1] === "string" && pair[1] !== "")
    .map(([key, value]) => `${key}='${encodeValue(value)}'`)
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

// Stop at the first nonempty parenthesis to avoid matching a column name
// like CREATE TABLE t (event text). DEFINER=CURRENT_USER() can come first.
const STORED_CODE = /\b(?:create|alter)\b[^(]*?\b(?:proc|procedure|function|trigger|view|event|package)\b/i;
const ROUTINE = /\b(?:create|alter)\b[^(]*?\b(?:procedure|function|trigger|event|package)\b/i;

/**
 * Whether a MySQL or MariaDB statement may create or alter a routine, a
 * trigger or an event: code the server keeps, with statements of its own.
 * Read as canTag reads stored code, so a table named `event` counts too.
 */
export function definesRoutine(statement: string, dialect: SqlConnectorType): boolean {
  return stripCommentsAndStringsAppendReadings(statement, dialect).some((text) =>
    ROUTINE.test(text.replace(/\/\*M?!\d*|\*\//g, " ").replace(/\(\s*\)/g, " "))
  );
}

const SQL_SERVER_LEGACY_MODULE = /^\s*create\s+(?:rule|default)\b/i;
const END_MARKER = "dbhub_end_of_statement";

/** Whether a tag appended to the statement is a comment to the server and changes nothing it stores. */
export function canTag(statement: string, dialect: SqlConnectorType): boolean {
  // An open quote or comment swallows the marker. The tag could close it
  // and change what executes. A newline also ends any trailing line comment.
  const readings = stripCommentsAndStringsAppendReadings(`${statement}\n${END_MARKER}`, dialect);
  return readings.every((text) => {
    if (!text.endsWith(END_MARKER)) return false;
    // Stored definitions can retain the tag permanently. mysqldump can put
    // each keyword of a definition in a separate executable comment.
    if (dialect === "mysql" || dialect === "mariadb") {
      text = text.replace(/\/\*M?!\d*|\*\//g, " ");
    }
    if (dialect === "sqlserver" && SQL_SERVER_LEGACY_MODULE.test(text)) return false;
    return !STORED_CODE.test(text.replace(/\(\s*\)/g, " "));
  });
}

/** Keep the original split for result attribution. Only tag a batch if every statement is safe. */
export function prepareSqlBatch(sql: string, dialect: SqlConnectorType, comment?: string) {
  const statements = splitSQLStatements(sql, dialect);
  const consistentSplit = hasConsistentSplit(sql, statements, dialect);
  const sqlComment = comment && consistentSplit && statements.length > 0 && statements.every((s) => canTag(s, dialect))
    ? comment
    : undefined;
  return { statements, consistentSplit, sqlComment };
}

// A driver may truncate an echoed query at the end of the message,
// before MySQL's line number, or at MariaDB's ellipsis.
const ECHO_END = /^(?:$|' at line \d|\.\.\.)/;

/** Strip only our own tag or a prefix cut short at the end of a driver echo. */
export function removeSqlComment(text: string, comment: string | undefined): string {
  if (!comment) {
    return text;
  }
  const appended = `\n/*${comment}*/`;
  const whole = text.split(appended).join("");

  const opener = "\n/*";
  let result = "";
  let kept = 0;
  for (let at = whole.indexOf(opener); at !== -1; at = whole.indexOf(opener, at + 1)) {
    if (at < kept) {
      continue;
    }
    let matched = opener.length;
    while (matched < appended.length && whole[at + matched] === appended[matched]) {
      matched++;
    }
    // The cut can fall just before a character the echo's own ending starts
    // with (a quote), so every length that matches is tried, longest first.
    for (let length = matched; length >= opener.length; length--) {
      const end = at + length;
      if (ECHO_END.test(whole.slice(end))) {
        result += whole.slice(kept, at);
        kept = end;
        break;
      }
    }
  }
  return result + whole.slice(kept);
}
