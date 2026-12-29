import type { SqlConnectorType } from "../connectors/interface.js";

interface SQLToken {
  type: "plain" | "comment" | "quoted";
  /** Position just past the end of this token (the next unprocessed character) */
  end: number;
}

function plainToken(i: number): SQLToken {
  return { type: "plain", end: i + 1 };
}

type TokenScanner = (sql: string, i: number) => SQLToken;

function lineComment(sql: string, i: number, endAtCR = false): SQLToken {
  while (i < sql.length && sql[i] !== "\n" && !(endAtCR && sql[i] === "\r")) i++;
  return { type: "comment", end: i };
}

// The caller has already matched the opening /*.
function blockComment(sql: string, i: number, nested = false): SQLToken {
  if (!nested) {
    const close = sql.indexOf("*/", i + 2);
    return { type: "comment", end: close === -1 ? sql.length : close + 2 };
  }
  let depth = 1;
  i += 2;
  while (i < sql.length && depth > 0) {
    if (sql.startsWith("/*", i)) { depth++; i += 2; }
    else if (sql.startsWith("*/", i)) { depth--; i += 2; }
    else i++;
  }
  return { type: "comment", end: i };
}

/** Strings and quoted identifiers escape their closing delimiter by doubling it. */
function quoted(sql: string, i: number, backslash = false): SQLToken {
  const close = sql[i] === "[" ? "]" : sql[i];
  for (let j = i + 1; j < sql.length; j++) {
    if (backslash && sql[j] === "\\") {
      j++;
    } else if (sql[j] === close) {
      if (sql[j + 1] !== close) return { type: "quoted", end: j + 1 };
      j++;
    }
  }
  return { type: "quoted", end: sql.length };
}

function quotedUntil(sql: string, start: number, close: string): SQLToken {
  const at = sql.indexOf(close, start);
  return { type: "quoted", end: at === -1 ? sql.length : at + close.length };
}

// PostgreSQL and DuckDB also accept non-ASCII characters in dollar tags.
// Neither pattern accepts a positional parameter such as $1.
const dollarTag = /\$(?:[a-zA-Z_]\w*)?\$/y;
const postgresDollarTag = /\$(?:[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/y;

function dollarQuoted(sql: string, i: number, pattern: RegExp): SQLToken {
  pattern.lastIndex = i;
  const tag = pattern.exec(sql);
  return tag ? quotedUntil(sql, pattern.lastIndex, tag[0]) : plainToken(i);
}

function scanAnsi(sql: string, i: number): SQLToken {
  if (sql[i] === "'" || sql[i] === '"') return quoted(sql, i);
  if (sql.startsWith("--", i)) return lineComment(sql, i);
  if (sql.startsWith("/*", i)) return blockComment(sql, i);
  return plainToken(i);
}

// PostgreSQL identifier or keyword (scan.l: ident_start, ident_cont).
const postgresIdentifierRegex = /[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*/y;

/**
 * A whole PostgreSQL identifier, as one plain token. `$` is an identifier
 * character, so the `$$` in `a$$` belongs to the name and does not open a
 * dollar quote. Reading it as one would hide the SQL up to the next `$$` from
 * the statement splitter, while the server still runs it.
 */
export function scanPostgresIdentifier(sql: string, i: number): SQLToken | null {
  postgresIdentifierRegex.lastIndex = i;
  return postgresIdentifierRegex.test(sql)
    ? { type: "plain", end: postgresIdentifierRegex.lastIndex }
    : null;
}

// PostgreSQL continues E'...' escape rules across adjacent literals when
// the intervening whitespace and -- comments include a newline.
function continuedQuote(sql: string, i: number): number {
  let newline = false;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "\n" || ch === "\r") newline = true;
    else if (sql.startsWith("--", i)) {
      i = lineComment(sql, i, true).end;
      continue;
    } else if (ch !== " " && ch !== "\t" && ch !== "\f" && ch !== "\v") break;
    i++;
  }
  return newline && sql[i] === "'" ? i : -1;
}

function scanPostgres(sql: string, i: number, backslashStrings = false): SQLToken {
  const ch = sql[i];
  if (ch === "'") return quoted(sql, i, backslashStrings);
  if (ch === '"') return quoted(sql, i);
  if (ch === "$") return dollarQuoted(sql, i, postgresDollarTag);
  if (sql.startsWith("--", i)) return lineComment(sql, i, true);
  if (sql.startsWith("/*", i)) return blockComment(sql, i, true);
  if ((ch === "e" || ch === "E") && sql[i + 1] === "'" && (i === 0 || !/[\w$\u0080-\uFFFF]/.test(sql[i - 1]))) {
    let token = quoted(sql, i + 1, true);
    for (let next = continuedQuote(sql, token.end); next !== -1; next = continuedQuote(sql, token.end)) {
      token = quoted(sql, next, true);
    }
    return token;
  }
  return scanPostgresIdentifier(sql, i) ?? plainToken(i);
}

/**
 * An executable comment holding nothing but SELECT modifiers, which does no harm
 * whether the server runs it or skips it: with no quote, parenthesis, `;` or
 * comment mark inside, it ends at the same place both ways. Matched on the raw
 * text, so that nothing stripped out of a comment can make it look like one.
 */
const selectModifierComment =
  /\/\*M?!\d*\s*(?:(?:sql_no_cache|sql_cache|sql_small_result|sql_big_result|sql_buffer_result|sql_calc_found_rows|straight_join|high_priority)\b\s*)+\*\//iy;

// sql_mode changes which quotes allow backslash escapes. A backtick
// identifier never does. Keep the default mode first for execution.
function mysqlScanners(comments: "executable" | "flat" | "nested"): TokenScanner[] {
  const modes = ["default", "NO_BACKSLASH_ESCAPES", "ANSI_QUOTES"];
  return modes.map((mode) => (sql, i) => {
    const ch = sql[i];
    if (ch === "'") return quoted(sql, i, mode !== "NO_BACKSLASH_ESCAPES");
    if (ch === '"') return quoted(sql, i, mode === "default");
    if (ch === "`") return quoted(sql, i);
    if (ch === "#") return lineComment(sql, i);
    if (sql.startsWith("--", i)) {
      // Without whitespace, a control character (including DEL) or EOF the
      // dashes are two minus operators. A following statement is still SQL.
      const next = sql.charCodeAt(i + 2);
      if (i + 2 === sql.length || next <= 0x20 || next === 0x7f) return lineComment(sql, i);
    }
    if (sql.startsWith("/*", i)) {
      // The server may run conditional comments. Expose the SQL inside
      // unless the raw comment consists entirely of safe SELECT modifiers.
      if (comments === "executable" && (sql[i + 2] === "!" || sql.startsWith("M!", i + 2))) {
        selectModifierComment.lastIndex = i;
        return selectModifierComment.test(sql)
          ? { type: "comment", end: selectModifierComment.lastIndex }
          : plainToken(i);
      }
      return blockComment(sql, i, comments === "nested");
    }
    return plainToken(i);
  });
}

function scanClickHouse(sql: string, i: number): SQLToken {
  const ch = sql[i];
  if (ch === "'" || ch === '"' || ch === "`") return quoted(sql, i, true);
  if (ch === "$") return dollarQuoted(sql, i, dollarTag);
  if (sql.startsWith("/*", i)) return blockComment(sql, i, true);
  if (sql.startsWith("--", i) || sql.startsWith("//", i)) return lineComment(sql, i);
  if (ch === "#" && (sql[i + 1] === " " || sql[i + 1] === "!")) return lineComment(sql, i);
  return plainToken(i);
}

const oracleClosers: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

function scanOracle(sql: string, i: number): SQLToken {
  // Oracle q'...' uses matching brackets or repeats the opening delimiter.
  if ((sql[i] === "q" || sql[i] === "Q") && sql[i + 1] === "'") {
    const open = sql[i + 2];
    if (open && !/[ \t\n]/.test(open)) return quotedUntil(sql, i + 3, (oracleClosers[open] ?? open) + "'");
  }
  return scanAnsi(sql, i);
}

function scanSqlServer(sql: string, i: number, nested = false): SQLToken {
  if (sql[i] === "[") return quoted(sql, i);
  if (nested && sql.startsWith("/*", i)) return blockComment(sql, i, true);
  return scanAnsi(sql, i);
}

// Read-only checks consider every quoting mode. Execution uses the first.
const mysqlModes = mysqlScanners("executable");
const dialectScanners: Record<SqlConnectorType, TokenScanner[]> = {
  postgres: [scanPostgres],
  duckdb: [scanPostgres],
  mysql: mysqlModes,
  mariadb: mysqlModes,
  sqlite: [(sql, i) => sql[i] === "`" || sql[i] === "[" ? quoted(sql, i) : scanAnsi(sql, i)],
  sqlserver: [scanSqlServer],
  oracle: [scanOracle],
  clickhouse: [scanClickHouse],
};
const ansi = [scanAnsi];

function getAllScanners(dialect?: SqlConnectorType): TokenScanner[] {
  return dialect ? dialectScanners[dialect] ?? ansi : ansi;
}

function getScanner(dialect?: SqlConnectorType): TokenScanner {
  return getAllScanners(dialect)[0];
}

// Appending text also needs agreement about where comments end. Depending
// on the server version, MySQL may skip executable comments, with or
// without nesting. PostgreSQL may have standard_conforming_strings off.
const mysqlAppendModes = [...mysqlModes, ...mysqlScanners("flat"), ...mysqlScanners("nested")];
const appendScanners: Partial<Record<SqlConnectorType, TokenScanner[]>> = {
  mysql: mysqlAppendModes,
  mariadb: mysqlAppendModes,
  postgres: [scanPostgres, (sql, i) => scanPostgres(sql, i, true)],
  sqlserver: [scanSqlServer, (sql, i) => scanSqlServer(sql, i, true)],
};

function getAppendScanners(dialect?: SqlConnectorType): TokenScanner[] {
  return (dialect && appendScanners[dialect]) ?? getAllScanners(dialect);
}

// DuckDB treats these Unicode spaces as separators. Normalize before scanning
// so an identifier cannot swallow the start of a dollar quote or E-string.
// Offsets still refer to the original SQL, including inside quoted names.
function scanText(sql: string, dialect?: SqlConnectorType): string {
  return dialect === "duckdb"
    ? sql.replace(/[\u00a0\u2000-\u200b\u202f\u205f\u2060\u3000\ufeff]/g, " ")
    : sql;
}

type ReplaceBlock = (block: string, type: "quoted" | "comment") => string;

/** Copy runs of plain SQL verbatim, replacing each comment or quoted block once. */
function stripWith(sql: string, scan: TokenScanner, replace?: ReplaceBlock): string {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const { type, end } = scan(sql, i);
    if (type !== "plain") {
      if (i > start) parts.push(sql.slice(start, i));
      parts.push(replace ? replace(sql.slice(i, end), type) : " ");
      start = end;
    }
    i = end;
  }
  if (!parts.length) return sql;
  parts.push(sql.slice(start));
  return parts.join("");
}

function stripVariants(text: string, scanners: TokenScanner[], replace?: ReplaceBlock): string[] {
  return [...new Set(scanners.map((scan) => stripWith(text, scan, replace)))];
}

/** Collapse each comment, string or quoted identifier to a single space. */
export function stripCommentsAndStrings(sql: string, dialect?: SqlConnectorType): string {
  return stripWith(scanText(sql, dialect), getScanner(dialect));
}

/** Preserve offsets so matches in the blanked text can be sliced from the original SQL. */
export function blankCommentsAndStrings(sql: string, dialect?: SqlConnectorType): string {
  return stripWith(scanText(sql, dialect), getScanner(dialect), (block) => " ".repeat(block.length));
}

/** Read-only checks count a keyword if it is plain text in any quoting mode. */
export function stripCommentsAndStringsVariants(sql: string, dialect?: SqlConnectorType): string[] {
  return stripVariants(scanText(sql, dialect), getAllScanners(dialect));
}

/** Also consider server settings that change where a comment ends. */
export function stripCommentsAndStringsAppendReadings(sql: string, dialect?: SqlConnectorType): string[] {
  return stripVariants(scanText(sql, dialect), getAppendScanners(dialect));
}

const NAME_QUOTES = new Set(['"', "`", "["]);

/** Keep simple quoted names for the blocked-call check. A backslash can hide an escaped name. */
export function stripKeepingQuotedNames(sql: string, dialect: SqlConnectorType): string[] {
  return stripVariants(scanText(sql, dialect), getAllScanners(dialect), (block) => {
    if (!NAME_QUOTES.has(block[0])) return " ";
    const name = block.slice(1, -1);
    if (name.includes("\\")) return " \\ ";
    return /^[\w$#]+$/.test(name) ? ` ${name} ` : " ";
  });
}

/**
 * The string literals and quoted identifiers of `sql`, as [start, end) ranges
 * in source order, under the dialect's quoting rules. Comments are skipped.
 * `quote` is the character that opens the literal: `'` or `"` (a PostgreSQL
 * E'' string reports `'`; a dollar-quoted block reports `$`).
 */
export function quotedRanges(
  sql: string,
  dialect?: SqlConnectorType
): { start: number; end: number; quote: string }[] {
  sql = scanText(sql, dialect);
  const scanToken = getScanner(dialect);
  const ranges: { start: number; end: number; quote: string }[] = [];
  let i = 0;
  while (i < sql.length) {
    const token = scanToken(sql, i);
    if (token.type === "quoted") {
      const opener = /^[eE]'/.test(sql.substring(i, i + 2)) ? "'" : sql[i];
      ranges.push({ start: i, end: token.end, quote: opener });
    }
    i = token.end;
  }
  return ranges;
}

/**
 * Leading whitespace and SQL comments in front of a statement's first keyword.
 * Connectors that dispatch on that keyword (e.g. to translate a leading
 * `EXPLAIN`) must skip the same noise the read-only classifier strips, or a
 * comment-prefixed EXPLAIN passes validation but reaches the server untranslated.
 * Always matches (possibly empty), so `sql.replace(LEADING_SQL_NOISE, "")` is
 * the statement from its first keyword on.
 */
export const LEADING_SQL_NOISE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/**
 * Split SQL into individual statements, handling semicolons inside quoted contexts.
 * Oracle has further boundaries (see splitOracleStatements).
 * When no dialect is specified, only ANSI SQL syntax is recognized.
 */
export function splitSQLStatements(sql: string, dialect?: SqlConnectorType): string[] {
  return splitWith(sql, getScanner(dialect), dialect);
}

/**
 * The pieces of a split that hold SQL. A comment after the last `;` splits off
 * as a piece of its own; counted as a statement, it turns one statement into a
 * batch and gets a result set of its own. When no piece holds SQL (the input
 * is only a comment), they are all returned, so the engine answers for it.
 */
export function dropCommentOnlyStatements(statements: string[], dialect: SqlConnectorType): string[] {
  // Keep quoted SQL. A standalone [my_proc] can call a SQL Server procedure.
  const scanner = getScanner(dialect);
  const withSql = statements.filter((statement) =>
    stripWith(scanText(statement, dialect), scanner, (block, type) => type === "quoted" ? block : " ").trim()
  );
  return withSql.length > 0 ? withSql : statements;
}

/**
 * splitSQLStatements under every reading of the dialect,
 * the default reading first. For read-only checks only: execution uses
 * splitSQLStatements.
 */
export function splitSQLStatementVariants(sql: string, dialect?: SqlConnectorType): string[][] {
  return getAllScanners(dialect).map((scanToken) => splitWith(sql, scanToken, dialect));
}

/** Rebuilding a batch is unsafe if a server setting can change which semicolons separate statements. */
export function hasConsistentSplit(sql: string, statements: string[], dialect: SqlConnectorType): boolean {
  if (!sql.includes(";")) return true;
  // The caller already split with the default scanner.
  return getAppendScanners(dialect).slice(1).every((scanToken) => {
    const other = splitWith(sql, scanToken, dialect);
    return other.length === statements.length && other.every((statement, i) => statement === statements[i]);
  });
}

/** One way a server of the dialect might read a batch. */
export interface BatchReading {
  /** The statements, split as this reading splits them */
  statements: string[];
  /** Each statement with its comments and strings stripped, as this reading sees them */
  stripped: string[];
}

/**
 * A batch under every reading a server of the dialect might apply (see
 * getAppendScanners), the default reading first. For a batch that
 * hasConsistentSplit says cannot be split from its text alone.
 */
export function readBatchEveryWay(sql: string, dialect: SqlConnectorType): BatchReading[] {
  return getAppendScanners(dialect).map((scanToken) => {
    const statements = splitWith(sql, scanToken, dialect);
    return {
      statements,
      stripped: statements.map((statement) => stripWith(scanText(statement, dialect), scanToken)),
    };
  });
}

/**
 * Where a statement is inside a compound body: a block of statements of its
 * own, each ended by `;`, that runs from one `BEGIN` to its `END`. Only the
 * two forms that reach a driver as one statement are tracked: a SQLite trigger
 * (`CREATE TRIGGER ... BEGIN stmt; stmt; END`) and a PostgreSQL 14+ function or
 * procedure with an SQL-standard body (`CREATE FUNCTION ... BEGIN ATOMIC stmt;
 * stmt; END`). Split at every `;`, neither can be created: the pieces are
 * incomplete input. (Procedure bodies elsewhere are quoted by the dialect, as in
 * PostgreSQL's `$$ ... $$`, or sent as one batch, as on MySQL and SQL Server.)
 *
 * The body opens only outside parentheses, and on PostgreSQL only in a
 * `CREATE [OR REPLACE] FUNCTION` or `PROCEDURE` whose `BEGIN` and `ATOMIC` are
 * next to each other, so a table or parameter named `begin` or `atomic` opens
 * nothing.
 *
 * The body ends at the first `END` that starts a statement, as in
 * sqlite3_complete(). A `CASE ... END`, or a column that is named `end`, does
 * not start one.
 */
interface CompoundBody {
  /** The statement's first words, enough to tell what it creates */
  first: string[];
  /** The word right before the one being read, or "" when anything else came between them */
  previous: string;
  /** Parenthesis depth, which must be 0 for a body to open */
  depth: number;
  open: boolean;
  /** Inside the body, true until a token other than whitespace or a comment follows `BEGIN`, `ATOMIC` or a `;` */
  atStatementStart: boolean;
}

function newCompoundBody(): CompoundBody {
  return { first: [], previous: "", depth: 0, open: false, atStatementStart: false };
}

const ROUTINES = new Set(["function", "procedure"]);

function opensCompoundBody(body: CompoundBody, word: string, dialect: SqlConnectorType): boolean {
  const [verb, kind, third, fourth] = body.first;
  if (verb !== "create" || body.depth !== 0) { return false; }
  if (dialect === "sqlite") {
    return word === "begin" && (kind === "trigger" || ((kind === "temp" || kind === "temporary") && third === "trigger"));
  }
  const routine = ROUTINES.has(kind) || (kind === "or" && third === "replace" && ROUTINES.has(fourth));
  return routine && word === "atomic" && body.previous === "begin";
}

function observeWord(body: CompoundBody, word: string, dialect: SqlConnectorType): void {
  const lower = word.toLowerCase();
  if (body.first.length < 4) { body.first.push(lower); }
  if (body.open) {
    if (lower === "end" && body.atStatementStart) { body.open = false; }
    body.atStatementStart = false;
  } else if (opensCompoundBody(body, lower, dialect)) {
    body.open = true;
    body.atStatementStart = true;
  }
  body.previous = lower;
}

const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[\w$.:@\u0080-\uFFFF]/;
const WORD = /[A-Za-z_][\w$]*/y;

/** Feed the token at `i` to the body tracker: comments and white space are skipped, words are read */
function observeToken(body: CompoundBody, sql: string, i: number, token: SQLToken, dialect: SqlConnectorType): void {
  if (token.type === "comment") { return; }
  if (token.type === "plain") {
    if (WORD_START.test(sql[i]) && !(i > 0 && WORD_CHAR.test(sql[i - 1]))) {
      WORD.lastIndex = i;
      const word = WORD.exec(sql);
      if (word) { observeWord(body, word[0], dialect); return; }
    } else if (/\s/.test(sql[i])) {
      return;
    } else if (WORD_CHAR.test(sql[i])) {
      // The rest of a word that was already read
      body.atStatementStart = false;
      return;
    } else if (sql[i] === "(") {
      body.depth++;
    } else if (sql[i] === ")") {
      body.depth--;
    }
  }
  body.previous = "";
  body.atStatementStart = false;
}

/** Dialects whose compound bodies the splitter keeps whole (see CompoundBody) */
function hasCompoundBodies(dialect?: SqlConnectorType): dialect is "sqlite" | "postgres" {
  return dialect === "sqlite" || dialect === "postgres";
}

/**
 * A character of an unquoted Oracle name. `\b` does not do: it ends
 * `function名` after `function` and `as$fn` after `as`.
 */
const ORACLE_NAME_CHAR = "[\\p{L}\\p{N}_$#]";
/** One of the words, not as part of a longer Oracle name. */
const oracleWord = (words: string): string =>
  `(?<!${ORACLE_NAME_CHAR})(?:${words})(?!${ORACLE_NAME_CHAR})`;

// Packages and type bodies can end without a BEGIN. A procedure or
// function opens a heading, while a trigger starts with its own syntax.
const ORACLE_PLSQL_START = new RegExp(
  oracleWord(
    "begin|declare|create\\s+(?:or\\s+replace\\s+)?(?:(?:editionable|noneditionable)\\s+)?" +
      "(?:(package|type\\s+body)|(procedure|function)|trigger)"
  ),
  "iuy"
);
const ORACLE_WITH = new RegExp(oracleWord("with"), "iuy");
const ORACLE_SUBPROGRAM = new RegExp(`\\s*${oracleWord("function|procedure")}`, "iuy");
const ORACLE_SPACE_AND_COMMENTS = /(?:\s+|--[^\n]*|\/\*[\s\S]*?\*\/)*/y;
/** A name, quoted or not, that is not the `AS` or the column list after a CTE's name. */
const ORACLE_SUBPROGRAM_NAME = new RegExp(`(?!as(?!${ORACLE_NAME_CHAR})|\\()["\\p{L}]`, "iuy");
/** `IS LANGUAGE ...` and `IS EXTERNAL`: a subprogram written elsewhere, with no body here. */
const ORACLE_CALL_SPEC = new RegExp(`\\s*${oracleWord("language|external")}`, "iuy");
/** What may stand between the start of a declaration and its FUNCTION or PROCEDURE (a type body's words). */
const ORACLE_SUBPROGRAM_LEAD = new RegExp(
  `(?:\\s+|${oracleWord("member|static|constructor|map|order|overriding|final|instantiable|not")})*`,
  "iuy"
);

/**
 * Whether a subprogram is declared at `at`: FUNCTION or PROCEDURE and then its
 * name. A CTE can be named `function` or `procedure` too, and what follows
 * that name is `AS` or a column list. The name is read from `sql`: a quoted
 * one is blank in `blanked`.
 */
function oracleSubprogramAt(sql: string, blanked: string, at: number): boolean {
  ORACLE_SUBPROGRAM.lastIndex = at;
  const keyword = ORACLE_SUBPROGRAM.exec(blanked);
  if (!keyword) return false;
  ORACLE_SPACE_AND_COMMENTS.lastIndex = at + keyword[0].length;
  ORACLE_SPACE_AND_COMMENTS.exec(sql);
  ORACLE_SUBPROGRAM_NAME.lastIndex = ORACLE_SPACE_AND_COMMENTS.lastIndex;
  return ORACLE_SUBPROGRAM_NAME.test(sql);
}

/**
 * Whether the Oracle statement at `at` opens with PL/SQL declared in its WITH
 * clause: `WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM
 * dual` (see oracleSubprogramAt).
 */
function declaresOraclePlsqlAt(sql: string, blanked: string, at: number): boolean {
  ORACLE_WITH.lastIndex = at;
  const keyword = ORACLE_WITH.exec(blanked);
  return keyword !== null && oracleSubprogramAt(sql, blanked, at + keyword[0].length);
}

/**
 * Whether an Oracle statement opens with PL/SQL declared in its WITH clause
 * (see declaresOraclePlsqlAt). Such a query cannot be wrapped in an inline
 * view (ORA-32034), and what its subprograms do cannot be told from its text.
 */
export function declaresOraclePlsql(sql: string): boolean {
  const blanked = blankCommentsAndStrings(sql, "oracle");
  return declaresOraclePlsqlAt(sql, blanked, blanked.length - blanked.trimStart().length);
}

/**
 * Plain SQL loses its terminator. PL/SQL keeps the semicolon that closes the
 * outer block. WITH FUNCTION combines both forms, with one or more PL/SQL
 * declarations followed by a plain query. A SQL*Plus slash line ends either.
 */
function splitOracleStatements(sql: string): string[] {
  const blanked = blankCommentsAndStrings(sql, "oracle");
  const statements: string[] = [];
  // Whitespace and SQL*Plus `/` terminator lines between statements.
  const boundary = /(?:\s|\/(?=[ \t]*(?:\r?\n|$)))*/y;
  // Plain SQL ends at a `;` or a `/` line.
  const plainEnd = /;|^[ \t]*\/[ \t]*$/gm;
  const push = (start: number, end: number) => {
    const text = sql.slice(start, end).trim();
    if (text) statements.push(text);
  };

  let i = 0;
  while (i < blanked.length) {
    boundary.lastIndex = i;
    i += boundary.exec(blanked)![0].length;
    if (i >= blanked.length) break;
    const start = i;

    ORACLE_PLSQL_START.lastIndex = start;
    const block = ORACLE_PLSQL_START.exec(blanked);
    if (block) {
      const heading = block[1] ? "unit" : block[2] ? "subprogram" : undefined;
      i = oracleBlockEnd(sql, blanked, start, heading);
      push(start, i);
      continue;
    }

    if (declaresOraclePlsqlAt(sql, blanked, start)) {
      do {
        i = oracleBlockEnd(sql, blanked, i, "subprogram");
      } while (oracleSubprogramAt(sql, blanked, i));
    }
    plainEnd.lastIndex = i;
    const terminator = plainEnd.exec(blanked);
    push(start, terminator?.index ?? sql.length);
    i = terminator ? plainEnd.lastIndex : sql.length;
  }
  return statements;
}

/**
 * Scan one PL/SQL block, including local routines and CASE expressions.
 * A heading opens declarations at IS or AS outside its parameter list
 * (a default can contain CAST(... AS ...)). A forward declaration ends at
 * the semicolon without opening a body.
 */
function oracleBlockEnd(
  sql: string,
  blanked: string,
  start: number,
  heading: "unit" | "subprogram" | undefined
): number {
  // The words the PL/SQL scan acts on. Only END takes IF, LOOP or CASE with
  // it: `BEGIN CASE` is two words that each open something.
  const token = new RegExp(
    `${oracleWord(
      `(end)(?:\\s+(${ORACLE_NAME_CHAR}+))?|(begin|case|declare|function|procedure|is|as|compound\\s+trigger)`
    )}|([();])|^[ \\t]*\\/[ \\t]*$`,
    "gimu"
  );

  const open: ("declarations" | "block" | "unit" | "trigger" | "case")[] = [];
  let parens = 0;
  // Where the current item of a declarative section starts.
  let itemStart = -1;
  // The last word was the END that closed the outermost block.
  let closed = false;
  // The statement is a subprogram with no body here (a call specification).
  let bodyless = false;
  token.lastIndex = start;
  let m: RegExpExecArray | null;
  while ((m = token.exec(blanked)) !== null) {
    const wasClosed = closed;
    closed = false;
    const top = open[open.length - 1];
    const declaring = top === "declarations" || top === "unit" || top === "trigger";
    if (m[4] === "(" || m[4] === ")") {
      if (heading) parens = Math.max(0, parens + (m[4] === "(" ? 1 : -1));
      continue;
    }
    if (m[4] === ";") {
      heading = undefined;
      if (declaring) itemStart = token.lastIndex;
      if (!open.length && (wasClosed || bodyless)) return token.lastIndex;
      continue;
    }
    if (m[1] !== undefined) {
      const after = m[2]?.toLowerCase();
      if (after !== "if" && after !== "loop") {
        const ended = open.pop();
        closed = ended !== undefined && ended !== "case" && open.length === 0;
      }
      continue;
    }
    const word = m[3]?.toLowerCase();
    if (word === undefined) return m.index; // SQL*Plus slash line
    if (word === "case") {
      open.push("case");
    } else if (word === "declare") {
      open.push("declarations");
      itemStart = token.lastIndex;
    } else if (word === "begin") {
      // The BEGIN of a subprogram, of a DECLARE, or of a package body's
      // own statements shares its END with what is open. Any other BEGIN,
      // a compound trigger's sections included, has an END of its own.
      if (top === "declarations" || top === "unit") open[open.length - 1] = "block";
      else open.push("block");
    } else if (word === "function" || word === "procedure") {
      ORACLE_SUBPROGRAM_LEAD.lastIndex = itemStart;
      if (
        !heading &&
        declaring &&
        ORACLE_SUBPROGRAM_LEAD.test(blanked) &&
        ORACLE_SUBPROGRAM_LEAD.lastIndex === m.index &&
        oracleSubprogramAt(sql, blanked, m.index)
      ) {
        heading = "subprogram";
        parens = 0;
      }
    } else if (word === "is" || word === "as") {
      if (!heading || parens > 0) continue;
      ORACLE_CALL_SPEC.lastIndex = token.lastIndex;
      if (heading === "subprogram" && ORACLE_CALL_SPEC.test(blanked)) {
        bodyless = open.length === 0;
      } else {
        open.push(heading === "unit" ? "unit" : "declarations");
        itemStart = token.lastIndex;
      }
      heading = undefined;
    } else {
      // COMPOUND TRIGGER
      open.push("trigger");
      itemStart = token.lastIndex;
    }
  }
  return blanked.length;
}

function splitWith(sql: string, scanToken: TokenScanner, dialect?: SqlConnectorType): string[] {
  // Oracle has a single reading, so the scanner is always the dialect's own.
  if (dialect === "oracle") { return splitOracleStatements(sql); }
  const text = scanText(sql, dialect);
  const statements: string[] = [];
  let body = hasCompoundBodies(dialect) ? newCompoundBody() : undefined;
  let stmtStart = 0;
  function finish(end: number) {
    const statement = sql.slice(stmtStart, end).trim();
    if (statement) statements.push(statement);
    stmtStart = end + 1;
  }

  let i = 0;

  while (i < sql.length) {
    if (sql[i] === ";") {
      if (body?.open) {
        body.atStatementStart = true;
      } else {
        finish(i);
        if (body) body = newCompoundBody();
      }
      i++;
      continue;
    }

    const token = scanToken(text, i);
    if (body && dialect) { observeToken(body, sql, i, token, dialect); }
    i = token.end;
  }

  finish(sql.length);
  return statements;
}
