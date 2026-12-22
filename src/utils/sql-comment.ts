import type { ConnectorType } from "../connectors/interface.js";
import { APPLICATION_NAME } from "./app-identity.js";
import { splitSQLStatementAppendReadings, stripCommentsAndStringsAppendReadings } from "./sql-parser.js";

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

// CREATE or ALTER, then the kind of object before any parenthesis opens. What
// stands between the two varies too much to list (OR REPLACE, DEFINER = user,
// ALGORITHM = MERGE, SQL SECURITY INVOKER, MATERIALIZED, ...) but it never
// opens a parenthesis that holds anything, so the match does not reach into a
// column list: `CREATE TABLE t (id int, event text)`. It is not tied to the
// start of the statement: `CREATE SCHEMA ... CREATE VIEW ...` is one statement,
// and MariaDB runs one after `SET STATEMENT ... FOR`.
const STORED_CODE = /\b(?:create|alter)\b[^(]*?\b(?:proc|procedure|function|trigger|view|event|package)\b/i;
// `DEFINER = CURRENT_USER()`, with any white space the server accepts in it.
const EMPTY_PARENTHESES = /\(\s*\)/g;
// What opens and closes a MySQL/MariaDB executable comment: `/*!50003`, `/*M!100100`, `*/`.
const EXECUTABLE_COMMENT_MARKS = /\/\*M?!\d*|\*\//g;

/**
 * Whether the statement creates or alters stored code. Such a statement is
 * never tagged: SQL Server (and MySQL and MariaDB for routines, triggers and
 * events) stores the text it was sent, comment included, as the object's
 * definition. Erring towards true is harmless (the statement just goes
 * untagged), so the rule does: it is true for any CREATE or ALTER that names
 * one of the kinds before its first parenthesis, under any reading of the
 * dialect, which also takes in `ALTER TABLE t ADD event int` and
 * `SHOW CREATE VIEW v`.
 *
 * On MySQL and MariaDB the text of an executable comment is read as SQL, since
 * mysqldump writes its definitions that way: `/*!50003 CREATE*\/ /*!50017
 * DEFINER=...*\/ /*!50003 TRIGGER ... *\/`.
 */
export function definesStoredCode(statement: string, dialect?: ConnectorType): boolean {
  const executableComments = dialect === "mysql" || dialect === "mariadb";
  return stripCommentsAndStringsAppendReadings(statement, dialect).some((stripped) => {
    const text = executableComments ? stripped.replace(EXECUTABLE_COMMENT_MARKS, " ") : stripped;
    return STORED_CODE.test(text.replace(EMPTY_PARENTHESES, " "));
  });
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

/**
 * Whether every reading of the dialect finds the same statements in the call.
 * Tagging means appending to each statement, and where a connector sends the
 * call as one text, rebuilding that text from the statements the default
 * reading found. A server that reads the text another way (sql_mode on MySQL
 * and MariaDB, the kind of comment it takes `/*!` for, nesting on SQL Server)
 * would get a different call: a line comment that hid a semicolon ends at the
 * tag's line break, and what it hid starts to run.
 */
export function splitsOneWay(sql: string, dialect?: ConnectorType): boolean {
  const [first, ...others] = splitSQLStatementAppendReadings(sql, dialect);
  return others.every(
    (statements) =>
      statements.length === first.length && statements.every((statement, index) => statement === first[index])
  );
}

/**
 * Whether a call can carry the tag: every reading splits it into the same
 * statements, none of which defines stored code or ends inside something it
 * left open. Otherwise the call is sent exactly as it would be without a tag.
 * `statements` is the call as splitSQLStatements divides it.
 */
export function isTaggable(sql: string, statements: string[], dialect?: ConnectorType): boolean {
  return (
    splitsOneWay(sql, dialect) &&
    !statements.some((statement) => definesStoredCode(statement, dialect) || endsUnterminated(statement, dialect))
  );
}

// Where a driver or server stops echoing a statement it has cut short: the end
// of the message, the closing quote of MySQL's and MariaDB's "near '...' at
// line N", or the ellipsis the MariaDB driver puts after its "sql: ..." echo.
const ECHO_END = /^(?:$|' at line \d|\.\.\.)/;
const ECHO_END_LENGTH = 16;

/**
 * Removes this call's tag from text a driver or server produced, so that an
 * error reads as it would have without the tag: drivers echo the statement
 * they were sent ("near '...'", "sql: ..."), and the echo goes to the client
 * and into the request trace.
 *
 * What is removed is only what appendSqlComment added, recognised by its exact
 * text: the newline and the whole tag, wherever they occur, and a tag that the
 * echo cuts short, which is the newline, `/*` and as much of the tag as fits,
 * directly followed by the end of the echo (see ECHO_END). A comment of the
 * user's own is left alone unless it reads exactly like the tag up to that
 * point. Two traces of the tag stay: line numbers are not corrected, so an
 * error at the end of a statement may be reported one line down, on the line
 * of the tag; and the ellipsis MariaDB puts after a quote it cut short is
 * kept, though the text it cut was the tag.
 */
export function removeSqlComment(text: string, comment: string | undefined): string {
  if (!comment) {
    return text;
  }
  const appended = `\n/*${comment}*/`;
  const whole = text.split(appended).join("");

  const opener = appended.slice(0, 3);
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
      if (ECHO_END.test(whole.slice(end, end + ECHO_END_LENGTH))) {
        result += whole.slice(kept, at);
        kept = end;
        break;
      }
    }
  }
  return result + whole.slice(kept);
}
