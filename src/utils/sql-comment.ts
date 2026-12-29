import { isOmniDialect, mysqlReadings } from "./mysql-lex.js";
import { toUSVString } from "node:util";
import type { SqlConnectorType } from "../connectors/interface.js";
import { APPLICATION_NAME } from "./app-identity.js";
import {
  hasConsistentSplit,
  splitSQLStatements,
  stripCommentsAndStringsAppendReadings,
} from "./sql-parser.js";

/** What a statement tag says about the tool call it belongs to. */
interface SqlCommentFields {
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
  return encodeURIComponent(toUSVString(value)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Write sqlcommenter pairs in key order (https://google.github.io/sqlcommenter/spec/).
 * ClickHouse sends the body directly as log_comment.
 */
export function buildSqlComment({ action, client, principal }: SqlCommentFields): string {
  const fields = { action, application: APPLICATION_NAME, client, principal };
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== "string" || !value) continue;
    const cleaned = value.replace(CONTROL_CHARACTERS, "").slice(0, MAX_VALUE_LENGTH);
    pairs.push(`${key}='${percentEncode(cleaned)}'`);
  }
  return pairs.join(",");
}

/**
 * Appends the tag to one statement, on its own line so a trailing `--` comment
 * cannot swallow it, and ahead of the statement's terminating semicolon.
 */
export function appendSqlComment(statement: string, comment: string | undefined): string {
  if (!comment) return statement;
  const trimmed = statement.trimEnd();
  const terminated = trimmed.endsWith(";");
  const body = terminated ? trimmed.slice(0, -1).trimEnd() : trimmed;
  return `${body}\n/*${comment}*/${terminated ? ";" : ""}`;
}

// Stop at a nonempty parenthesis so CREATE TABLE t (event text) stays taggable.
const ROUTINE = /\b(?:create|alter)\b[^(]*?\b(?:procedure|function|trigger|event|package)\b/i;
const VIEW_OR_PROC = /\b(?:create|alter)\b[^(]*?\b(?:view|proc)\b/i;
const SQL_SERVER_LEGACY_MODULE = /^\s*create\s+(?:rule|default)\b/i;
const END_MARKER = "dbhub_end_of_statement";

/**
 * Stored definitions can retain a tag. MySQL and MariaDB also need to know if
 * a routine could contain statements of its own before adding any LIMITs.
 */
export function checkSqlStatements(statements: string[], dialect: SqlConnectorType) {
  let canTag = statements.length > 0;
  for (const statement of statements) {
    if (isOmniDialect(dialect)) {
      const variants = mysqlReadings(statement, dialect);
      // A mysql:// source may be MariaDB. Only its lexer reads /*M! ... */.
      if (dialect === "mysql" && statement.includes("/*M!")) {
        variants.push(...mysqlReadings(statement, "mariadb"));
      }
      for (const reading of variants) {
        if (!reading || reading.definition === "routine") return { canTag: false, definesRoutine: true };
        if (!reading.complete || reading.unstable || reading.definition === "view") canTag = false;
      }
      continue;
    }
    // An open quote or comment swallows the marker.
    const readings = stripCommentsAndStringsAppendReadings(`${statement}\n${END_MARKER}`, dialect);
    if (readings.some((text) => !text.endsWith(END_MARKER))) canTag = false;
    for (let text of readings) {
      if (dialect === "sqlserver" && SQL_SERVER_LEGACY_MODULE.test(text)) canTag = false;
      text = text.replace(/\(\s*\)/g, " "); // DEFINER=CURRENT_USER()
      if (ROUTINE.test(text)) return { canTag: false, definesRoutine: true };
      if (VIEW_OR_PROC.test(text)) canTag = false;
    }
  }
  return { canTag, definesRoutine: false };
}

/** Keep the original split for attribution. Tag only if every reading agrees on the boundaries. */
export function prepareSqlBatch(sql: string, dialect: SqlConnectorType, comment?: string) {
  const statements = splitSQLStatements(sql, dialect);
  const sqlComment =
    comment &&
    hasConsistentSplit(sql, statements, dialect) &&
    checkSqlStatements(statements, dialect).canTag
      ? comment
      : undefined;
  return { statements, sqlComment };
}

// A driver may truncate an echoed query at the end of the message,
// before MySQL's line number, or at MariaDB's ellipsis.
const ECHO_END = /^(?:$|' at line \d|\.\.\.)/;

/** Strip only our own tag or a prefix cut short at the end of a driver echo. */
export function removeSqlComment(text: string, comment: string | undefined): string {
  if (!comment || !text.includes("\n/*")) return text;
  const tag = `\n/*${comment}*/`;
  const message = text.split(tag).join("");

  let result = "";
  let kept = 0;
  for (const opener of message.matchAll(/\n\/\*/g)) {
    // The echo's closing quote can match the tag's own quote. Remember
    // the last possible cut while matching the prefix, starting after /*.
    let cut = 0;
    for (let n = opener[0].length; n <= tag.length; n++) {
      const end = opener.index + n;
      if (ECHO_END.test(message.slice(end))) cut = end;
      if (message[end] !== tag[n]) break;
    }
    if (cut) {
      result += message.slice(kept, opener.index);
      kept = cut;
    }
  }
  return result + message.slice(kept);
}
