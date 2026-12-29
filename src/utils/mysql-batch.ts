import { omni, type OmniDialect } from "./omni-runtime.js";
import { mysqlLex, quotingModes } from "./mysql-lex.js";

interface BatchStatement {
  /** Original whitespace matters, especially after a line comment. */
  raw: string;
  text: string;
}

export interface MySQLBatch {
  statements: BatchStatement[];
  tail: string;
}

/**
 * Both drivers send one batch. Only rebuild it when every session mode
 * agrees on the boundaries, even after a SET changes the quoting rules.
 * An unsettled writable batch goes to the driver verbatim.
 */
export function readMySQLBatch(sql: string, dialect: OmniDialect): MySQLBatch | undefined {
  const segments = omni.split(dialect, sql);
  if (!segments) return undefined;
  for (const mode of quotingModes(sql)) {
    if (mode) {
      const other = omni.split(dialect, sql, mode);
      if (
        !other ||
        other.length !== segments.length ||
        segments.some(
          ({ start, end, empty }, i) =>
            start !== other[i].start || end !== other[i].end || empty !== other[i].empty
        )
      )
        return undefined;
    }
    if (sql.includes("/*!") || sql.includes("/*M!")) {
      const reading = mysqlLex(sql, dialect, mode);
      if (!reading || reading.unstable || !reading.complete) return undefined;
    }
  }

  const statements: BatchStatement[] = [];
  let end = 0;
  let lastStatementEnd = 0;
  for (const [i, segment] of segments.entries()) {
    // DELIMITER directives are consumed by a client, never by the server.
    if (sql.slice(end, segment.start) !== (i === 0 ? "" : ";")) return undefined;
    end = segment.end;
    if (!segment.empty) {
      const raw = sql.slice(segment.start, segment.end);
      statements.push({ raw, text: raw.trim() });
      lastStatementEnd = end;
    }
  }
  if (!statements.length || !/^(?:;[ \t\r\n]*)?$/.test(sql.slice(end))) return undefined;
  const after = sql.slice(lastStatementEnd);
  return { statements, tail: /^(?:;[ \t\r\n]*)?$/.test(after) ? after : ";" };
}

/** Candidate source ranges for result attribution when the SQL ran verbatim. */
export function mysqlResultReadings(sql: string, dialect: OmniDialect) {
  return quotingModes(sql).map((mode) => {
    const segments = omni.split(dialect, sql, mode);
    const masked = mysqlLex(sql, dialect, mode)?.masked;
    if (!segments || masked === undefined) return undefined;
    const statements: string[] = [];
    const stripped: string[] = [];
    for (const { start, end } of segments) {
      const text = sql.slice(start, end).trim();
      if (!text) continue;
      statements.push(text);
      stripped.push(masked.slice(start, end));
    }
    return { statements, stripped };
  });
}
