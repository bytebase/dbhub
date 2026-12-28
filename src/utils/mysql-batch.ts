import { omni, type OmniDialect } from "./omni-runtime.js";
import { hasConsistentSplit, splitSQLStatements, stripCommentsAndStrings } from "./sql-parser.js";

/** One statement of a batch, by where it is in the batch's text. */
export interface BatchStatement {
  /** `sql.slice(start, end)` is the statement with the whitespace and comments around it, and without the `;` after it */
  start: number;
  end: number;
  /** The statement, trimmed */
  text: string;
  /**
   * False when DBHub's scanner finds more than one statement in it. That is a
   * body (`CREATE PROCEDURE ... BEGIN ...; ...; END`), which is one statement
   * to the server too, or a boundary Omni missed, which is not.
   */
  single: boolean;
}

export interface MySQLBatch {
  /** The pieces that hold SQL, in order. Never empty. */
  statements: BatchStatement[];
  /** What follows the last statement: nothing, or its `;` and any whitespace after it */
  tail: string;
}

/**
 * The statements of a MySQL or MariaDB batch as Omni splits it, or undefined
 * when the text does not settle them and the batch has to be sent as written.
 *
 * Omni says where a statement starts and ends, and so that a body is one
 * statement. It reads the text in the default `sql_mode` only, so DBHub's
 * scanner still decides whether a server in another mode would cut the batch
 * elsewhere (hasConsistentSplit), and every boundary Omni reports has to be
 * one the scanner finds too. Text is added to a statement only at such a
 * boundary: anywhere else it could land inside a string or a comment.
 *
 * Pieces that hold no SQL are left out. The servers answer a comment after
 * the last `;` with an OK of its own, and reject one between two statements
 * as a syntax error.
 *
 * Throws OmniError when the parser cannot be used.
 */
export function readMySQLBatch(sql: string, dialect: OmniDialect): MySQLBatch | undefined {
  const segments = omni.split(dialect, sql);
  if (!segments) return undefined;

  const pieces = splitSQLStatements(sql, dialect);
  if (!hasConsistentSplit(sql, pieces, dialect)) return undefined;

  const statements: BatchStatement[] = [];
  let checked = 0;
  let end = 0;
  for (const [i, segment] of segments.entries()) {
    // Between two segments there is one `;` and nothing else. A `DELIMITER`
    // line is in no segment: the servers do not know the word.
    if (sql.slice(end, segment.start) !== (i === 0 ? "" : ";")) return undefined;
    end = segment.end;

    const text = sql.slice(segment.start, segment.end);
    const found = splitSQLStatements(text, dialect);
    if (found.some((piece, j) => piece !== pieces[checked + j])) return undefined;
    checked += found.length;

    const blank = stripCommentsAndStrings(text, dialect).trim() === "";
    if (segment.empty) {
      if (!blank) return undefined;
      continue;
    }
    statements.push({ start: segment.start, end: segment.end, text: text.trim(), single: found.length === 1 });
  }
  if (checked !== pieces.length || statements.length === 0) return undefined;

  const after = sql.slice(statements[statements.length - 1].end);
  return { statements, tail: /^(?:;[ \t\r\n]*)?$/.test(after) ? after : ";" };
}
