import { isPostgresSelect } from "./postgres-sql.js";
import { blankCommentsAndStrings, declaresOraclePlsql, quotedRanges } from "./sql-parser.js";
import type { SqlConnectorType, SQLResultSet } from "../connectors/interface.js";
import { hasMutatingKeyword } from "./allowed-keywords.js";

interface MaxRowsRewrite {
  sql: string;
  /** Cap returned rows, even when rewriting the SQL would risk limiting a write. */
  probeApplied: boolean;
  /** SQLite needs the original column names when a derived table renames duplicates. */
  wrapped?: true;
}

/** Position and value of a clause found at parenthesis depth 0. */
interface TopLevelClause {
  index: number;
  length: number;
  /**
   * Null when the clause's row count is not a literal (a parameter placeholder,
   * say). Infinity for SQLite's negative LIMIT, which sets no upper bound.
   */
  value: number | null;
}

/**
 * A MySQL/MariaDB locking clause, or a parenthesis for depth tracking. It
 * cannot start inside an identifier, but may directly follow a decimal or
 * exponent literal (`1.0FOR UPDATE`) or a conditional comment's version.
 */
const MYSQL_LOCKING_CLAUSE = new RegExp(
  String.raw`\(|\)|(?:(?<![\w$.@\u0080-\uFFFF])` +
    String.raw`|(?<=(?<![\w$.@\u0080-\uFFFF])(?:(?:\d+\.\d*|\.\d+)(?:e[+-]?\d+)?|\d+e[+-]?\d+))` +
    String.raw`|(?<=\/\*M?!\d{5,6}))` +
    String.raw`(?:for\s+(?:update|share)|lock\s+in\s+share\s+mode)\b`,
  "gi"
);

/** Only depth-zero clauses belong to the outer query. Each pattern includes both parentheses. */
function* topLevel(blanked: string, pattern: RegExp) {
  let depth = 0;
  for (const match of blanked.matchAll(pattern)) {
    if (match[0] === "(") depth++;
    else if (match[0] === ")") depth--;
    else if (depth === 0) yield match;
  }
}

function findClause(blanked: string, pattern: RegExp, pick: "first" | "last" = "first") {
  let found: RegExpExecArray | undefined;
  for (const match of topLevel(blanked, pattern)) {
    if (pick === "first") return match;
    found = match;
  }
  return found;
}

function closingParen(blanked: string, open: number): number {
  let depth = 1;
  for (let i = open + 1; i < blanked.length; i++) {
    if (blanked[i] === "(") depth++;
    if (blanked[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

function replaceClause(sql: string, clause: TopLevelClause, replacement: string): string {
  return sql.slice(0, clause.index) + replacement + sql.slice(clause.index + clause.length);
}

function trimSemicolon(sql: string): { sql: string; semicolon: "" | ";" } {
  const trimmed = sql.trim();
  return trimmed.endsWith(";")
    ? { sql: trimmed.slice(0, -1), semicolon: ";" }
    : { sql: trimmed, semicolon: "" };
}

/**
 * A SELECT INTO writes its rows, so a LIMIT could cut what it writes.
 * Keep a marker for quoted names to distinguish t."id" INTO from t. into.
 * T-SQL also allows a separate INSERT INTO or MERGE INTO without a semicolon.
 */
function hasSelectInto(sql: string, blanked: string, dialect?: SqlConnectorType): boolean {
  if (!/into/i.test(blanked)) return false;
  const chars = blanked.split("");
  for (const { start } of quotedRanges(sql, dialect)) chars[start] = '"';
  const text = chars.join("");
  // Digits can end a number (1.0INTO, 1e5INTO) or belong to a name (col1into).
  const into =
    /\(|\)|(?:(?<=(?<![\w$@#.:?\u0080-\uFFFF])(?:\d+(?:\.\d*)?|\.\d+)e\d+)|(?<![a-z_$@#:\u0080-\uFFFF]\d*|(?<!(?<![\w$@#\u0080-\uFFFF])\d+)\.\s*))into(?![\w$\u0080-\uFFFF])/gi;
  const insertOrMerge = /(?<![\w$@#.\u0080-\uFFFF])(?:insert|merge)\s+$/i;
  for (const match of topLevel(text, into)) {
    if (dialect !== "sqlserver" || !insertOrMerge.test(text.slice(0, match.index))) return true;
  }
  return false;
}

// A WITH can contain a write. On MySQL a write keyword can also be a column
// name, so leave the statement intact and cap any rows it actually returns.
function queryKind(
  sql: string,
  blanked: string,
  dialect?: SqlConnectorType
): "rows" | "capResults" | null {
  const lower = blanked.toLowerCase();
  const first = /^[(;\s]*([a-z_]+)/.exec(lower)?.[1];
  if (first === "with" && hasMutatingKeyword(lower, dialect)) {
    return dialect === "mysql" || dialect === "mariadb" ? "capResults" : null;
  }
  if (first !== "select" && first !== "with") return null;
  // A conditional comment containing INTO may be skipped by the server.
  if (!hasSelectInto(sql, blanked, dialect)) return "rows";
  return dialect === "sqlserver" ? null : "capResults";
}

/**
 * Ask for one extra row to distinguish an exact fit from truncation. A
 * smaller or equal user limit takes precedence and needs no probe.
 */
export function limitRows(
  sql: string,
  maxRows: number | undefined,
  dialect?: Exclude<SqlConnectorType, "oracle">
): MaxRowsRewrite {
  if (!maxRows) return { sql, probeApplied: false };
  // PostgreSQL's AST recognizes TABLE, VALUES and data-modifying CTEs. Fall
  // back to keywords for syntax specific to PostgreSQL-compatible engines.
  const parsed = dialect === "postgres" ? isPostgresSelect(sql) : null;
  if (parsed === false) return { sql, probeApplied: false };
  const blanked = blankCommentsAndStrings(sql, dialect);
  const kind = parsed ? "rows" : queryKind(sql, blanked, dialect);
  if (kind !== "rows") return { sql, probeApplied: kind === "capResults" };
  if (dialect === "sqlserver") return limitSqlServer(sql, blanked, maxRows);

  const limit = findLimit(sql, blanked, dialect);
  const cap = maxRows + 1;
  if (limit && limit.value !== null) {
    if (limit.value <= maxRows) return { sql, probeApplied: false };
    return { sql: replaceClause(sql, limit, String(cap)), probeApplied: true };
  }

  // MySQL rejects LIMIT after a lock. Close and reopen a conditional
  // comment around LIMIT so the cap applies even if the server skips it.
  if (!limit && (dialect === "mysql" || dialect === "mariadb")) {
    const lock = findClause(blanked, MYSQL_LOCKING_CLAUSE);
    if (lock) {
      const opener = /(\/\*M?!(?:\d{5,6})?)(?:(?!\*\/)[^])*$/i.exec(
        blanked.slice(0, lock.index)
      )?.[1];
      const clause = opener ? `*/ LIMIT ${cap} ${opener} ` : `LIMIT ${cap} `;
      return { sql: sql.slice(0, lock.index) + clause + sql.slice(lock.index), probeApplied: true };
    }
  }

  // A newline keeps the suffix out of a trailing line comment. Wrap FETCH,
  // nonliteral counts, SQLite's final VALUES and PostgreSQL queries where
  // appending another LIMIT would conflict with a parenthesized limit.
  const { sql: body, semicolon } = trimSemicolon(sql);
  const appended = `${body}\nLIMIT ${cap}${semicolon}`;
  if (
    limit ||
    (dialect === "sqlite" && endsInValues(blanked)) ||
    (parsed && /limit|fetch/i.test(sql) && isPostgresSelect(appended) === null)
  ) {
    return {
      sql: `SELECT * FROM (${body}\n) AS subq LIMIT ${cap}${semicolon}`,
      wrapped: true,
      probeApplied: true,
    };
  }
  return { sql: appended, probeApplied: true };
}

function findLimit(sql: string, text: string, dialect?: SqlConnectorType): TopLevelClause | null {
  const blanked = blankEnclosingParens(text);
  // SQL identifiers can include $ and non-ASCII characters that JS \b treats as delimiters.
  // SQLite also skips a BOM at the start of a token. Match it only after
  // the identifier boundary so x\uFEFFlimit stays a single identifier.
  const keywords =
    /\(|\)|(?<![\w$:@\u0080-\uFFFF])(\uFEFF*)(limit|fetch\s+(?:first|next))(?![\w$\u0080-\uFFFF])/gi;
  // In MySQL and MariaDB, 1_000 can be a table name. SQLite and
  // PostgreSQL accept underscores between digits in numeric literals.
  const numericDot =
    dialect === "mysql" || dialect === "mariadb" ? /(?<![\w$])\d+\.$/ : /(?<![\w$])\d+(?:_\d+)*\.$/;
  let limit: TopLevelClause | null = null;
  for (const match of topLevel(blanked, keywords)) {
    const [, bom, keyword] = match;
    if (bom && dialect !== "sqlite") continue;
    const isLimit = keyword.toLowerCase() === "limit";
    // MySQL and SQLite can read "fetch first" as a column and its alias.
    if (!isLimit && (dialect === "mysql" || dialect === "sqlite")) continue;

    // Skip qualified names like t1.limit and "t".limit. A dot ending a
    // numeric literal (SELECT 1. LIMIT ...) belongs to the number.
    const prefix = blanked.slice(0, match.index).trimEnd();
    if (prefix.endsWith(".") && !numericDot.test(prefix)) continue;

    const end = match.index + match[0].length;
    // A trailing alias (SELECT 1 AS limit) has no operand. Check the
    // original text because a quoted count is blanked out as well.
    const tail = sql.slice(end).trim();
    if (!tail || tail === ";") continue;
    limit = isLimit
      ? parseLimitCount(blanked, end, dialect)
      : { index: end, length: 0, value: null };
  }
  return limit;
}

/**
 * Blank the parentheses around a whole statement, so that a LIMIT inside
 * them counts as the statement's own. PostgreSQL rejects a second LIMIT
 * after them. The length is preserved.
 */
function blankEnclosingParens(blankedSQL: string): string {
  let result = blankedSQL;
  for (;;) {
    const open = result.search(/\S/);
    if (result[open] !== "(") return result;
    const close = closingParen(result, open);
    if (close === -1 || /[^\s;]/.test(result.slice(close + 1))) return result;
    result = `${result.slice(0, open)} ${result.slice(open + 1, close)} ${result.slice(close + 1)}`;
  }
}

/** Whether the statement's last SELECT or VALUES is a VALUES clause, which SQLite allows no LIMIT after. */
function endsInValues(blanked: string): boolean {
  // `$`, `:` and `@` are part of a name or a parameter (x$values, :values), where JS \b sees a boundary.
  // A BOM is skipped only after that boundary, as in findLimit.
  const last = findClause(
    blanked,
    /\(|\)|(?<![\w$:@\u0080-\uFFFF])\uFEFF*(select|values)(?![\w$\u0080-\uFFFF])/gi,
    "last"
  );
  return last?.[1]?.toLowerCase() === "values";
}

/** Parse a whole integer count, skipping the offset in LIMIT offset, count. */
function parseLimitCount(
  blanked: string,
  start: number,
  dialect?: SqlConnectorType
): TopLevelClause {
  // Require the count to end at a clause boundary. LIMIT 1 + 100 is an
  // expression, and LIMIT 1, :n has a parameterized count.
  const integer = String.raw`(?:-\s*)?\d+`;
  const offset = String.raw`(?:(?:${integer}|\$\d+|\?|@p\d+)\s*,\s*)?`;
  const boundary = String.raw`(?=\s*(?:$|[;)]|(?:offset|for|into|lock|rows)\b))`;
  const literal = new RegExp(String.raw`\s+${offset}(${integer})${boundary}`, "iy");
  literal.lastIndex = start;
  const count = literal.exec(blanked)?.[1];
  if (count === undefined || (count.startsWith("-") && dialect !== "sqlite")) {
    return { index: start, length: 0, value: null };
  }
  // SQLite treats a negative count as unlimited, except -0 is still zero.
  const number = parseInt(count.replace(/\s+/g, ""), 10);
  return {
    index: literal.lastIndex - count.length,
    length: count.length,
    value: number < 0 ? Number.POSITIVE_INFINITY : Math.abs(number),
  };
}

// TOP belongs after DISTINCT or ALL on the outer SELECT, including after a CTE.
const SQL_SERVER_SELECT = /\(|\)|\bselect\b(?:\s+(?:distinct|all)\b)?/gi;

function findTop(blanked: string): TopLevelClause | null {
  const match = findClause(blanked, /\(|\)|\bselect\s+(?:(?:distinct|all)\s+)?(top)\b/gi);
  if (!match) return null;
  const index = match.index + match[0].length - match[1].length;
  const operand = /\s*(?:(\()|(\d+)\b)/y;
  operand.lastIndex = match.index + match[0].length;
  const value = operand.exec(blanked);
  if (!value) return null;

  let end = operand.lastIndex;
  let literal: string | undefined = value[2];
  if (value[1]) {
    // TOP accepts nested expressions. Only a parenthesized integer is a row bound.
    const close = closingParen(blanked, end - 1);
    if (close === -1) return null;
    literal = /^\s*(\d+)\s*$/.exec(blanked.slice(end, close))?.[1];
    end = close + 1;
  }

  // TOP(1)PERCENT needs no space after the closing parenthesis.
  const modifier = value[1] ? /^\s*(?:percent|with\s+ties)\b/i : /^\s+(?:percent|with\s+ties)\b/i;
  const bounded = literal !== undefined && !modifier.test(blanked.slice(end));
  return { index, length: end - index, value: bounded ? Number(literal) : null };
}

/** An OFFSET can take a new FETCH, a tighter literal FETCH or an outer cap. */
function findOffset(blanked: string): { fetch?: TopLevelClause; insertAt?: number } | null {
  const offset = findClause(blanked, /\(|\)|\boffset\b/gi);
  if (!offset) return null;
  const clause =
    /(offset\s+(?:\d+|@\w+|\?)\s+rows?\b)(?:(\s+fetch\s+(?:first|next)\s+)(\d+)\s+rows?\s+only\b)?/iy;
  clause.lastIndex = offset.index;
  const match = clause.exec(blanked);
  // An unrecognized OFFSET still prevents TOP, so wrap the query.
  if (!match) return {};
  if (match[3]) {
    return {
      fetch: {
        index: match.index + match[1].length + match[2].length,
        length: match[3].length,
        value: Number(match[3]),
      },
    };
  }
  // An expression or a parameter in FETCH must not get a second FETCH.
  return /^\s*fetch\b/i.test(blanked.slice(clause.lastIndex)) ? {} : { insertAt: clause.lastIndex };
}

function limitSqlServer(sql: string, blanked: string, maxRows: number): MaxRowsRewrite {
  // FOR JSON/XML folds all rows into one document. TOP would silently cut its contents.
  if (findClause(blanked, /\(|\)|\bfor\s+(?:json|xml)\b/gi)) return { sql, probeApplied: false };

  const offset = findOffset(blanked);
  const combined = findClause(blanked, /\(|\)|\b(?:union|intersect|except)\b/gi);
  // A branch TOP only limits its branch. OFFSET/FETCH caps the combined result.
  const top = combined || offset?.fetch ? null : findTop(blanked);
  const ownCap = offset?.fetch?.value ?? top?.value;
  if (ownCap != null && ownCap <= maxRows) return { sql, probeApplied: false };

  const cap = maxRows + 1;
  let rewritten: string;
  if (offset?.fetch) {
    rewritten = replaceClause(sql, offset.fetch, String(cap));
  } else if (offset?.insertAt !== undefined) {
    const at = offset.insertAt;
    rewritten = `${sql.slice(0, at)} FETCH NEXT ${cap} ROWS ONLY${sql.slice(at)}`;
  } else if (offset || combined || (top && top.value === null)) {
    // T-SQL forbids TOP alongside OFFSET. A TOP expression, PERCENT or
    // WITH TIES isn't a row bound either. Cap these from the outside.
    rewritten = wrapWithTop(sql, blanked, cap, !offset && !!combined);
  } else if (top) {
    rewritten = replaceClause(sql, top, `TOP ${cap}`);
  } else {
    const select = findClause(blanked, SQL_SERVER_SELECT);
    if (!select) return { sql, probeApplied: true };
    const at = select.index + select[0].length;
    rewritten = `${sql.slice(0, at)} TOP ${cap}${sql.slice(at)}`;
  }
  return { sql: rewritten, probeApplied: true };
}

function wrapWithTop(sql: string, blanked: string, cap: number, hoistOrderBy: boolean): string {
  // CTEs and OPTION hints must stay outside. A set operation's ORDER BY
  // moves out too, but an inner TOP or OFFSET depends on its own ORDER BY.
  const { sql: text, semicolon } = trimSemicolon(sql);
  const leading = sql.length - sql.trimStart().length;
  const masked = blanked.slice(leading, leading + text.length);
  const start = findClause(masked, SQL_SERVER_SELECT)?.index ?? 0;
  const body = masked.slice(start);
  const option = findClause(body, /\(|\)|\boption\s*(?=\()/gi, "last")?.index;
  const order = hoistOrderBy
    ? findClause(body.slice(0, option), /\(|\)|\border\s+by\b/gi, "last")?.index
    : undefined;

  let inner = text.slice(start);
  let suffix: string = semicolon;
  for (const at of [option, order]) {
    if (at === undefined) continue;
    suffix = ` ${inner.slice(at).trim()}${suffix}`;
    inner = inner.slice(0, at).trimEnd();
  }
  return `${text.slice(0, start)}SELECT TOP ${cap} * FROM (${inner}\n) AS subq${suffix}`;
}

/** Oracle uses the same fetch cap in the driver when it cannot wrap a statement. */
export function limitOracleRows(sql: string, fetchCap: number | undefined): string {
  if (!fetchCap) return sql;
  const blanked = blankCommentsAndStrings(sql, "oracle");
  if (queryKind(sql, blanked, "oracle") !== "rows" || declaresOraclePlsql(sql)) return sql;
  if (findClause(blanked, /\(|\)|\bfor\s+update\b/gi)) return sql;
  // A trailing semicolon is invalid in the driver. Close after any line comment.
  return `SELECT * FROM (${trimSemicolon(sql).sql}\n) FETCH FIRST ${fetchCap} ROWS ONLY`;
}

/** Only an extra row proves that the result was truncated. */
export function flagTruncation(
  resultSet: SQLResultSet,
  maxRows: number | undefined,
  probeApplied: boolean
): void {
  if (!probeApplied || !maxRows || resultSet.rows.length <= maxRows) return;
  resultSet.rows = resultSet.rows.slice(0, maxRows);
  resultSet.rowCount = maxRows;
  resultSet.truncated = true;
}
