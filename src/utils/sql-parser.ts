import type { SqlConnectorType } from "../connectors/interface.js";

const TokenType = { Plain: 0, Comment: 1, QuotedBlock: 2 } as const;

interface SQLToken {
  type: number;
  /** Position just past the end of this token (the next unprocessed character) */
  end: number;
}

function plainToken(i: number): SQLToken {
  return { type: TokenType.Plain, end: i + 1 };
}

function scanSingleLineComment(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "-" || sql[i + 1] !== "-") { return null; }
  let j = i;
  while (j < sql.length && sql[j] !== "\n") { j++; }
  return { type: TokenType.Comment, end: j };
}

/**
 * MySQL/MariaDB single-line comment scanner. Unlike ANSI SQL, MySQL and MariaDB
 * only begin a `--` comment when the two dashes are followed by whitespace, a
 * control character, or end of input. Otherwise the dashes are two minus
 * operators and the rest of the line is ordinary SQL (e.g. `SELECT 1--1` is
 * `SELECT 1 - (-1)`). Treating `--x` as a comment here would let a statement
 * hidden after it (`SELECT 1--1;DROP TABLE t`) pass the read-only classifier
 * while the engine still executes the DROP.
 */
function scanSingleLineCommentMySQL(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "-" || sql[i + 1] !== "-") { return null; }
  const next = sql[i + 2];
  // Comment trigger = whitespace, control char, or EOL. MySQL's lexer uses
  // my_isspace() || my_iscntrl(), so besides bytes <= 0x20 this also includes
  // ASCII DEL (0x7F). Anything else means the dashes are minus operators.
  if (next !== undefined && next.charCodeAt(0) > 0x20 && next.charCodeAt(0) !== 0x7f) {
    return null;
  }
  let j = i;
  while (j < sql.length && sql[j] !== "\n") { j++; }
  return { type: TokenType.Comment, end: j };
}

/**
 * MySQL/MariaDB `#` comment: from a `#` to the end of the line. Unlike `--`,
 * it needs no whitespace after it and does not depend on sql_mode. A quote
 * inside it is not a string start, so reading it as plain text would let the
 * rest of the line open a string that swallows the statements after it.
 */
function scanHashComment(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "#") { return null; }
  let j = i;
  while (j < sql.length && sql[j] !== "\n") { j++; }
  return { type: TokenType.Comment, end: j };
}

function scanMultiLineComment(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "/" || sql[i + 1] !== "*") { return null; }
  let j = i + 2;
  while (j < sql.length && !(sql[j] === "*" && sql[j + 1] === "/")) { j++; }
  if (j < sql.length) { j += 2; }
  return { type: TokenType.Comment, end: j };
}

/**
 * An executable comment holding nothing but SELECT modifiers, which does no harm
 * whether the server runs it or skips it: with no quote, parenthesis, `;` or
 * comment mark inside, it ends at the same place both ways. Matched on the raw
 * text, so that nothing stripped out of a comment can make it look like one.
 */
const selectModifierComment =
  /\/\*M?!\d*\s*(?:(?:sql_no_cache|sql_cache|sql_small_result|sql_big_result|sql_buffer_result|sql_calc_found_rows|straight_join|high_priority)\b\s*)+\*\//iy;

/**
 * MySQL/MariaDB-specific multi-line comment scanner that preserves conditional comments.
 * MySQL conditional comments (`/*!nnnnn ... *\/`) and MariaDB-specific comments
 * (`/*M! ... *\/`) are executable. Stripping them would let malicious SQL bypass
 * read-only checks, so we return null to let them pass through as plain text.
 * The exception is one that is harmless either way (selectModifierComment).
 */
function scanMultiLineCommentMySQL(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "/" || sql[i + 1] !== "*") { return null; }
  const next = sql[i + 2];
  const nextNext = sql[i + 3];
  if (next === "!" || (next === "M" && nextNext === "!")) {
    selectModifierComment.lastIndex = i;
    return selectModifierComment.test(sql)
      ? { type: TokenType.Comment, end: selectModifierComment.lastIndex }
      : null;
  }
  return scanMultiLineComment(sql, i);
}

function scanNestedMultiLineComment(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "/" || sql[i + 1] !== "*") { return null; }
  let j = i + 2;
  let depth = 1;
  while (j < sql.length && depth > 0) {
    if (sql[j] === "/" && sql[j + 1] === "*") { depth++; j += 2; }
    else if (sql[j] === "*" && sql[j + 1] === "/") { depth--; j += 2; }
    else { j++; }
  }
  return { type: TokenType.Comment, end: j };
}

function scanSingleQuotedString(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "'") { return null; }
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; }
    else if (sql[j] === "'") { j++; break; }
    else { j++; }
  }
  return { type: TokenType.QuotedBlock, end: j };
}

function scanDoubleQuotedString(sql: string, i: number): SQLToken | null {
  if (sql[i] !== '"') { return null; }
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === '"' && sql[j + 1] === '"') { j += 2; }
    else if (sql[j] === '"') { j++; break; }
    else { j++; }
  }
  return { type: TokenType.QuotedBlock, end: j };
}

/**
 * Quoted string in which a backslash escapes the next character, as in MySQL and
 * MariaDB strings (unless NO_BACKSLASH_ESCAPES is set) and PostgreSQL E'...'
 * strings. The plain scanners above end such a string at an escaped quote, so
 * the rest of the string would be read as SQL and the SQL after it as a string.
 */
function scanBackslashQuoted(sql: string, i: number, quote: string): SQLToken {
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === "\\") { j += 2; }
    else if (sql[j] === quote && sql[j + 1] === quote) { j += 2; }
    else if (sql[j] === quote) { j++; break; }
    else { j++; }
  }
  return { type: TokenType.QuotedBlock, end: Math.min(j, sql.length) };
}

function scanSingleQuotedStringBackslash(sql: string, i: number): SQLToken | null {
  return sql[i] === "'" ? scanBackslashQuoted(sql, i, "'") : null;
}

function scanDoubleQuotedStringBackslash(sql: string, i: number): SQLToken | null {
  return sql[i] === '"' ? scanBackslashQuoted(sql, i, '"') : null;
}

/**
 * PostgreSQL escape string E'...'. An E that ends a longer identifier is not a prefix.
 * A string continued after whitespace that holds a newline (E'a'\n'b') is one
 * constant, and the E escape rules apply to every part of it.
 */
function scanPostgresEscapeString(sql: string, i: number): SQLToken | null {
  if ((sql[i] !== "e" && sql[i] !== "E") || sql[i + 1] !== "'") { return null; }
  const prev = i > 0 ? sql[i - 1] : "";
  if (/[\w$]/.test(prev) || prev.charCodeAt(0) > 0x7f) { return null; }
  let token = scanBackslashQuoted(sql, i + 1, "'");
  for (let next = continuedQuote(sql, token.end); next !== -1; next = continuedQuote(sql, token.end)) {
    token = scanBackslashQuoted(sql, next, "'");
  }
  return token;
}

/**
 * Position of the opening quote of a continued string constant after `j`, or -1.
 * Follows PostgreSQL's lexer (scan.l, quotecontinue): horizontal whitespace or
 * `--` comments, then a newline (\n or \r), then any whitespace (including \v)
 * or `--` comments that each end at a newline, then the quote.
 */
function continuedQuote(sql: string, j: number): number {
  const isNewline = (ch: string) => ch === "\n" || ch === "\r";
  const skipComment = (k: number) => {
    while (k < sql.length && !isNewline(sql[k])) { k++; }
    return k;
  };
  // Horizontal whitespace and comments before the first newline.
  while (j < sql.length) {
    const ch = sql[j];
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") { j++; }
    else if (ch === "-" && sql[j + 1] === "-") { j = skipComment(j); }
    else { break; }
  }
  if (j >= sql.length || !isNewline(sql[j])) { return -1; }
  // Any whitespace, and comments that end at a newline.
  while (j < sql.length) {
    const ch = sql[j];
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v" || isNewline(ch)) { j++; }
    else if (ch === "-" && sql[j + 1] === "-") {
      j = skipComment(j);
      if (j >= sql.length) { return -1; }
    }
    else { break; }
  }
  return sql[j] === "'" ? j : -1;
}

// Matches $$ or $tag$ where tag is [a-zA-Z_]\w* (digits after $ do NOT start a tag, so $1 is safe)
const dollarQuoteOpenRegex = /^\$([a-zA-Z_]\w*)?\$/;
// PostgreSQL and DuckDB also accept non-ASCII letters in a tag (scan.l: dolq_start, dolq_cont).
const postgresDollarQuoteOpenRegex = /^\$([a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/;

function scanDollarQuotedBlock(sql: string, i: number, openRegex = dollarQuoteOpenRegex): SQLToken | null {
  if (sql[i] !== "$") { return null; }
  // $N where N is a digit is a positional parameter, not a dollar-quote
  const next = sql[i + 1];
  if (next >= "0" && next <= "9") { return null; }
  const remaining = sql.substring(i);
  const m = openRegex.exec(remaining);
  if (!m) { return null; }
  const tag = m[0];
  const bodyStart = i + tag.length;
  const closeIdx = sql.indexOf(tag, bodyStart);
  const end = closeIdx !== -1 ? closeIdx + tag.length : sql.length;
  return { type: TokenType.QuotedBlock, end };
}

function scanBacktickQuotedIdentifier(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "`") { return null; }
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === "`" && sql[j + 1] === "`") { j += 2; }
    else if (sql[j] === "`") { j++; break; }
    else { j++; }
  }
  return { type: TokenType.QuotedBlock, end: j };
}

function scanBracketQuotedIdentifier(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "[") { return null; }
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === "]" && sql[j + 1] === "]") { j += 2; }
    else if (sql[j] === "]") { j++; break; }
    else { j++; }
  }
  return { type: TokenType.QuotedBlock, end: j };
}

function scanTokenAnsi(sql: string, i: number): SQLToken {
  return scanSingleLineComment(sql, i)
    ?? scanMultiLineComment(sql, i)
    ?? scanSingleQuotedString(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? plainToken(i);
}

// PostgreSQL identifier or keyword (scan.l: ident_start, ident_cont).
const postgresIdentifierRegex = /[A-Za-z_\u0080-￿][\w$\u0080-￿]*/y;

/**
 * A whole PostgreSQL identifier, as one plain token. `$` is an identifier
 * character, so the `$$` in `a$$` belongs to the name and does not open a
 * dollar quote. Reading it as one would hide the SQL up to the next `$$` from
 * the statement splitter, while the server still runs it.
 */
export function scanPostgresIdentifier(sql: string, i: number): SQLToken | null {
  postgresIdentifierRegex.lastIndex = i;
  return postgresIdentifierRegex.test(sql)
    ? { type: TokenType.Plain, end: postgresIdentifierRegex.lastIndex }
    : null;
}

/** A `--` comment ending at CR or LF: the PostgreSQL and DuckDB lexers end it at either. */
function scanSingleLineCommentCrLf(sql: string, i: number): SQLToken | null {
  if (sql[i] !== "-" || sql[i + 1] !== "-") { return null; }
  let j = i;
  while (j < sql.length && sql[j] !== "\n" && sql[j] !== "\r") { j++; }
  return { type: TokenType.Comment, end: j };
}

function scanTokenPostgres(sql: string, i: number): SQLToken {
  return scanSingleLineCommentCrLf(sql, i)
    ?? scanNestedMultiLineComment(sql, i)
    ?? scanPostgresEscapeString(sql, i)
    ?? scanPostgresIdentifier(sql, i)
    ?? scanSingleQuotedString(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? scanDollarQuotedBlock(sql, i, postgresDollarQuoteOpenRegex)
    ?? plainToken(i);
}

function scanTokenMySQL(sql: string, i: number): SQLToken {
  return scanSingleLineCommentMySQL(sql, i)
    ?? scanHashComment(sql, i)
    ?? scanMultiLineCommentMySQL(sql, i)
    ?? scanSingleQuotedStringBackslash(sql, i)
    ?? scanDoubleQuotedStringBackslash(sql, i)
    ?? scanBacktickQuotedIdentifier(sql, i)
    ?? plainToken(i);
}

/** MySQL/MariaDB with sql_mode ANSI_QUOTES: "..." is an identifier, with no backslash escapes. */
function scanTokenMySQLAnsiQuotes(sql: string, i: number): SQLToken {
  return scanSingleLineCommentMySQL(sql, i)
    ?? scanHashComment(sql, i)
    ?? scanMultiLineCommentMySQL(sql, i)
    ?? scanSingleQuotedStringBackslash(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? scanBacktickQuotedIdentifier(sql, i)
    ?? plainToken(i);
}

/**
 * MySQL/MariaDB with sql_mode NO_BACKSLASH_ESCAPES: a backslash is an ordinary
 * character. With ANSI_QUOTES as well, the scan is the same.
 */
function scanTokenMySQLNoBackslashEscapes(sql: string, i: number): SQLToken {
  return scanSingleLineCommentMySQL(sql, i)
    ?? scanHashComment(sql, i)
    ?? scanMultiLineCommentMySQL(sql, i)
    ?? scanSingleQuotedString(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? scanBacktickQuotedIdentifier(sql, i)
    ?? plainToken(i);
}

function scanTokenSQLite(sql: string, i: number): SQLToken {
  return scanSingleLineComment(sql, i)
    ?? scanMultiLineComment(sql, i)
    ?? scanSingleQuotedString(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? scanBacktickQuotedIdentifier(sql, i)
    ?? scanBracketQuotedIdentifier(sql, i)
    ?? plainToken(i);
}

function scanTokenSQLServer(sql: string, i: number): SQLToken {
  return scanSingleLineComment(sql, i)
    ?? scanMultiLineComment(sql, i)
    ?? scanSingleQuotedString(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? scanBracketQuotedIdentifier(sql, i)
    ?? plainToken(i);
}

/**
 * Oracle alternative quoting: q'<delim>...<delim>' where a delimiter of
 * ( [ { < closes with its mirror ) ] } > and any other single character closes
 * with itself. The body can contain single quotes, so the plain single-quote
 * scanner would end the literal early and leak its contents into the "plain"
 * text the read-only classifier inspects.
 */
function scanOracleAlternativeQuotedString(sql: string, i: number): SQLToken | null {
  if ((sql[i] !== "q" && sql[i] !== "Q") || sql[i + 1] !== "'") { return null; }
  const open = sql[i + 2];
  if (open === undefined || open === " " || open === "\t" || open === "\n") { return null; }
  const mirrors: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
  const close = (mirrors[open] ?? open) + "'";
  const closeIdx = sql.indexOf(close, i + 3);
  const end = closeIdx !== -1 ? closeIdx + close.length : sql.length;
  return { type: TokenType.QuotedBlock, end };
}

function scanTokenOracle(sql: string, i: number): SQLToken {
  return scanSingleLineComment(sql, i)
    ?? scanMultiLineComment(sql, i)
    ?? scanOracleAlternativeQuotedString(sql, i)
    ?? scanSingleQuotedString(sql, i)
    ?? scanDoubleQuotedString(sql, i)
    ?? plainToken(i);
}

/**
 * ClickHouse single-line comments: `--` and `//` anywhere, and `#` when it is
 * followed by a space or `!` (a `#` followed by anything else is not a
 * comment). All run to the end of the line.
 */
function scanSingleLineCommentClickHouse(sql: string, i: number): SQLToken | null {
  const isComment =
    (sql[i] === "-" && sql[i + 1] === "-") ||
    (sql[i] === "/" && sql[i + 1] === "/") ||
    (sql[i] === "#" && (sql[i + 1] === " " || sql[i + 1] === "!"));
  if (!isComment) { return null; }
  let j = i;
  while (j < sql.length && sql[j] !== "\n") { j++; }
  return { type: TokenType.Comment, end: j };
}

function scanBacktickQuotedIdentifierBackslash(sql: string, i: number): SQLToken | null {
  return sql[i] === "`" ? scanBackslashQuoted(sql, i, "`") : null;
}

/**
 * ClickHouse: nested block comments, backslash escapes in strings and in both
 * kinds of quoted identifier ("..." and `...`), and `$tag$...$tag$` heredocs.
 */
function scanTokenClickHouse(sql: string, i: number): SQLToken {
  return scanSingleLineCommentClickHouse(sql, i)
    ?? scanNestedMultiLineComment(sql, i)
    ?? scanSingleQuotedStringBackslash(sql, i)
    ?? scanDoubleQuotedStringBackslash(sql, i)
    ?? scanBacktickQuotedIdentifierBackslash(sql, i)
    ?? scanDollarQuotedBlock(sql, i)
    ?? plainToken(i);
}

type TokenScanner = (sql: string, i: number) => SQLToken;

const dialectScanners: Record<SqlConnectorType, TokenScanner> = {
  postgres: scanTokenPostgres,
  mysql: scanTokenMySQL,
  mariadb: scanTokenMySQL,
  sqlite: scanTokenSQLite,
  sqlserver: scanTokenSQLServer,
  oracle: scanTokenOracle,
  clickhouse: scanTokenClickHouse,
  // DuckDB's parser is derived from PostgreSQL's: the same comments (nested
  // block comments included), '' and E'' strings, "" identifiers and dollar
  // quoting.
  duckdb: scanTokenPostgres,
};

function getScanner(dialect?: SqlConnectorType): TokenScanner {
  return dialect ? (dialectScanners[dialect] ?? scanTokenAnsi) : scanTokenAnsi;
}

/**
 * Other readings of a dialect whose string syntax depends on a server setting
 * that cannot be seen from the SQL text. The read-only checks scan every reading,
 * so a statement hidden inside a string under one setting is still seen.
 */
const alternateScanners: Partial<Record<SqlConnectorType, TokenScanner[]>> = {
  mysql: [scanTokenMySQLNoBackslashEscapes, scanTokenMySQLAnsiQuotes],
  mariadb: [scanTokenMySQLNoBackslashEscapes, scanTokenMySQLAnsiQuotes],
};

function getAllScanners(dialect?: SqlConnectorType): TokenScanner[] {
  return [getScanner(dialect), ...((dialect && alternateScanners[dialect]) || [])];
}

/**
 * MySQL/MariaDB readings that differ in what a block comment is. Which of
 * `/*!` and `/*M!` a server runs depends on the server (MySQL does not know
 * `/*M!`) and on its version (`/*!999999`). To one that does not run it, it is
 * a comment, and unlike an ordinary one it can hold another: so both a reading
 * that ends every comment at the first terminator and one that nests them.
 */
function withBlockComments(scanToken: TokenScanner, scanBlockComment: typeof scanMultiLineComment): TokenScanner {
  return (sql, i) =>
    scanSingleLineCommentMySQL(sql, i)
    ?? scanHashComment(sql, i)
    ?? scanBlockComment(sql, i)
    ?? scanToken(sql, i);
}

/**
 * PostgreSQL with standard_conforming_strings off: a backslash escapes the
 * next character in an ordinary '...' string too, not only in E'...'.
 */
function scanTokenPostgresBackslashStrings(sql: string, i: number): SQLToken {
  return scanSingleLineCommentCrLf(sql, i)
    ?? scanNestedMultiLineComment(sql, i)
    ?? scanPostgresEscapeString(sql, i)
    ?? scanPostgresIdentifier(sql, i)
    ?? scanSingleQuotedStringBackslash(sql, i)
    ?? scanTokenPostgres(sql, i);
}

/** SQL Server nests block comments; the default reading ends one at the first terminator. */
function scanTokenSQLServerNestedComments(sql: string, i: number): SQLToken {
  return scanSingleLineComment(sql, i)
    ?? scanNestedMultiLineComment(sql, i)
    ?? scanTokenSQLServer(sql, i);
}

/**
 * Every way a server of the dialect might read the text, for deciding whether
 * something can be appended to it (see sql-comment.ts): the readings above,
 * and those that differ only in where a comment ends. The read-only checks
 * have no use for the extra ones, which only ever hide more text.
 */
function getAppendScanners(dialect?: SqlConnectorType): TokenScanner[] {
  const scanners = getAllScanners(dialect);
  if (dialect === "mysql" || dialect === "mariadb") {
    return [
      ...scanners,
      ...scanners.map((scanToken) => withBlockComments(scanToken, scanMultiLineComment)),
      ...scanners.map((scanToken) => withBlockComments(scanToken, scanNestedMultiLineComment)),
    ];
  }
  if (dialect === "sqlserver") {
    return [...scanners, scanTokenSQLServerNestedComments];
  }
  if (dialect === "postgres") {
    return [...scanners, scanTokenPostgresBackslashStrings];
  }
  return scanners;
}

// DuckDB treats these Unicode spaces as separators. Normalize before scanning
// so an identifier cannot swallow the start of a dollar quote or E-string.
// Offsets still refer to the original SQL, including inside quoted names.
function scanText(sql: string, dialect?: SqlConnectorType): string {
  return dialect === "duckdb"
    ? sql.replace(/[\u00a0\u2000-\u200b\u202f\u205f\u2060\u3000\ufeff]/g, " ")
    : sql;
}

/**
 * Replace comments, string literals, and dialect-specific quoted blocks with a single space each.
 * When no dialect is specified, only ANSI SQL syntax is recognized.
 */
export function stripCommentsAndStrings(sql: string, dialect?: SqlConnectorType): string {
  return stripWith(scanText(sql, dialect), getScanner(dialect));
}

/**
 * stripCommentsAndStrings under every reading of the dialect (see
 * alternateScanners), the default reading first, duplicates removed. For
 * read-only checks: a keyword counts if it is plain text in any reading.
 */
export function stripCommentsAndStringsVariants(sql: string, dialect?: SqlConnectorType): string[] {
  const text = scanText(sql, dialect);
  return [...new Set(getAllScanners(dialect).map((scanToken) => stripWith(text, scanToken)))];
}

/**
 * stripCommentsAndStrings under every reading a server of the dialect might
 * apply (see getAppendScanners), duplicates removed.
 */
export function stripCommentsAndStringsAppendReadings(sql: string, dialect?: SqlConnectorType): string[] {
  const text = scanText(sql, dialect);
  return [...new Set(getAppendScanners(dialect).map((scanToken) => stripWith(text, scanToken)))];
}

function stripWith(
  sql: string,
  scanToken: TokenScanner,
  replaceQuoted: (block: string) => string = () => " "
): string {
  const parts: string[] = [];
  let plainStart = -1;
  let i = 0;

  while (i < sql.length) {
    const token = scanToken(sql, i);

    if (token.type === TokenType.Plain) {
      if (plainStart === -1) { plainStart = i; }
    } else {
      if (plainStart !== -1) {
        parts.push(sql.substring(plainStart, i));
        plainStart = -1;
      }
      parts.push(
        token.type === TokenType.QuotedBlock ? replaceQuoted(sql.substring(i, token.end)) : " "
      );
    }

    i = token.end;
  }

  if (plainStart !== -1) {
    parts.push(sql.substring(plainStart));
  }

  return parts.join("");
}

/** Characters that open a quoted name on some engine. A `'` only ever opens a string. */
const NAME_QUOTES = new Set(['"', "`", "["]);

/**
 * stripCommentsAndStrings under every reading of the dialect, except that a
 * quoted name made of word characters is kept, without its quotes, so a call
 * reads the same quoted or not (`` `load_file`(...) ``). A quoted name holding a
 * backslash, which some engines read as an escape, becomes a lone backslash.
 * For read-only checks only: `"` counts as a name quote even where it opens a
 * string, so a kept word may be a string's.
 */
export function stripKeepingQuotedNames(sql: string, dialect: SqlConnectorType): string[] {
  const text = scanText(sql, dialect);
  const keepName = (block: string): string => {
    if (!NAME_QUOTES.has(block[0])) { return " "; }
    const name = block.slice(1, -1);
    if (name.includes("\\")) { return " \\ "; }
    return /^[\w$#]+$/.test(name) ? ` ${name} ` : " ";
  };
  return [...new Set(getAllScanners(dialect).map((scanToken) => stripWith(text, scanToken, keepName)))];
}

/**
 * Like stripCommentsAndStrings, but blanks each comment/string/quoted-block
 * character-for-character instead of collapsing it to a single space, so the
 * result is the same length as the input and indices line up with the
 * original string. Callers that need to slice the original SQL at a position
 * found via regex/scanning on the cleaned text (rather than just testing for
 * a match) should use this instead.
 */
export function blankCommentsAndStrings(sql: string, dialect?: SqlConnectorType): string {
  sql = scanText(sql, dialect);
  const scanToken = getScanner(dialect);
  let result = "";
  let i = 0;

  while (i < sql.length) {
    const token = scanToken(sql, i);
    if (token.type === TokenType.Plain) {
      result += sql.substring(i, token.end);
    } else {
      result += " ".repeat(token.end - i);
    }
    i = token.end;
  }

  return result;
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
    if (token.type === TokenType.QuotedBlock) {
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
  const withSql = statements.filter((statement) => stripCommentsAndStrings(statement, dialect).trim().length > 0);
  return withSql.length > 0 ? withSql : statements;
}

/**
 * Whether a piece of a split is only comments. For read-only checks: unlike in
 * dropCommentOnlyStatements, a quoted name is SQL, since `[my_proc]; SELECT 1`
 * calls a procedure on SQL Server.
 */
export function isOnlyComments(statement: string, dialect: SqlConnectorType): boolean {
  return stripWith(scanText(statement, dialect), getScanner(dialect), (block) => block).trim() === "";
}

/**
 * splitSQLStatements under every reading of the dialect (see alternateScanners),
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
  if (token.type === TokenType.Comment) { return; }
  if (token.type === TokenType.Plain) {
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
 * Leading keywords of an Oracle statement whose body is PL/SQL. Such a
 * statement ends at the semicolon that closes its outermost BEGIN ... END, not
 * at the first semicolon (see splitOracleStatements).
 */
const ORACLE_PLSQL_BODY =
  /^(?:begin|declare|create\s+(?:or\s+replace\s+)?(?:(?:editionable|noneditionable)\s+)?(?:procedure|function|trigger))\b/i;

/**
 * Package specs/bodies and type bodies: `IS ... END name;` with no BEGIN of
 * their own at the top level, so the IS/AS opens the block.
 */
const ORACLE_PLSQL_UNIT =
  /^create\s+(?:or\s+replace\s+)?(?:(?:editionable|noneditionable)\s+)?(?:package(?:\s+body)?|type\s+body)\b/i;

/**
 * A character of an unquoted Oracle name. `\b` does not do: it ends
 * `function名` after `function` and `as$fn` after `as`.
 */
const ORACLE_NAME_CHAR = "[\\p{L}\\p{N}_$#]";
/** One of the words, not as part of a longer Oracle name. */
const oracleWord = (words: string): string =>
  `(?<!${ORACLE_NAME_CHAR})(?:${words})(?!${ORACLE_NAME_CHAR})`;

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
 * Split a batch into the statements Oracle executes one per round trip.
 *
 * Plain SQL ends at a top-level semicolon, which is stripped: Oracle
 * rejects a trailing `;` on a SQL statement (ORA-00933). A PL/SQL block,
 * or the DDL that creates one, *requires* its semicolons and is sent
 * whole: it ends at the `;` after the END that closes its outermost
 * BEGIN ... END, or at a SQL*Plus `/` line, which is dropped either way.
 * The scan runs on the comment/string-blanked text so nothing inside a
 * literal or comment counts.
 *
 * To find that END the scan keeps what is open, innermost last: a
 * declarative section still waiting for its BEGIN (after DECLARE, or after
 * the IS or AS of a subprogram's heading), a BEGIN, a package or type body,
 * a compound trigger, or a CASE. `END IF` and `END LOOP` close constructs
 * that are not tracked. The name after an END is read with it: a routine
 * can be named `function`.
 *
 * FUNCTION or PROCEDURE opens a heading only where a declaration can start:
 * first in an item of a declarative section, and followed by a name. In
 * `ACCESSIBLE BY (PROCEDURE caller)`, or as a name in a query, it opens
 * nothing. A heading ends at the first IS or AS outside its parentheses (a
 * parameter default can hold `CAST(NULL AS NUMBER)`), which starts the
 * subprogram's declarations, or at a `;`, which leaves it with no body.
 *
 * A query that declares PL/SQL in its WITH clause is both: its functions and
 * procedures each end like a block, and the query after the last of them ends
 * like plain SQL.
 *
 * Reached through splitSQLStatements, so the read-only check classifies exactly
 * the statements the connector sends: a boundary only one of them saw would let
 * a statement run unchecked.
 */
function splitOracleStatements(sql: string): string[] {
  const blanked = blankCommentsAndStrings(sql, "oracle");
  const statements: string[] = [];
  // Whitespace and SQL*Plus `/` terminator lines between statements.
  const boundary = /(?:\s|\/(?=[ \t]*(?:\r?\n|$)))*/y;
  // Plain SQL ends at a `;` or a `/` line.
  const plainEnd = /;|^[ \t]*\/[ \t]*$/gm;
  // The words the PL/SQL scan acts on. Only END takes IF, LOOP or CASE with
  // it: `BEGIN CASE` is two words that each open something.
  const token = new RegExp(
    `${oracleWord(
      `(end)(?:\\s+(${ORACLE_NAME_CHAR}+))?|(begin|case|declare|function|procedure|is|as|compound\\s+trigger)`
    )}|([();])|^[ \\t]*\\/[ \\t]*$`,
    "gimu"
  );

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

    const rest = blanked.slice(i);
    const isUnit = ORACLE_PLSQL_UNIT.test(rest);
    const declares = declaresOraclePlsqlAt(sql, blanked, i);
    const body = isUnit || declares ? null : ORACLE_PLSQL_BODY.exec(rest);
    if (!isUnit && !declares && !body) {
      plainEnd.lastIndex = i;
      const m = plainEnd.exec(blanked);
      const end = m?.index ?? blanked.length;
      push(start, end);
      i = end + (m?.[0] === ";" ? 1 : 0);
      continue;
    }

    // PL/SQL: ends at the `;` after the END closing the outermost block
    // (kept), or at a `/` line or end of input.
    const open: ("declarations" | "block" | "unit" | "trigger" | "case")[] = [];
    // The statement opens in a heading when it creates or declares a
    // subprogram, a package or a type body. A trigger, DECLARE and BEGIN do not.
    let heading: "subprogram" | "unit" | undefined = isUnit
      ? "unit"
      : declares || /(?:procedure|function)$/i.test(body![0])
        ? "subprogram"
        : undefined;
    let parens = 0;
    // Where the current item of a declarative section starts.
    let itemStart = -1;
    // The last word was the END that closed the outermost block.
    let closed = false;
    // The statement is a subprogram with no body here (a call specification).
    let bodyless = false;
    let end = blanked.length;
    let next: number | undefined;
    token.lastIndex = i;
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
        if (open.length > 0 || !(wasClosed || bodyless)) continue;
        if (!declares) {
          end = m.index + 1;
          break;
        }
        // Another declaration, or the query. A CTE named `function` is the query.
        if (oracleSubprogramAt(sql, blanked, m.index + 1)) {
          heading = "subprogram";
          parens = 0;
          continue;
        }
        plainEnd.lastIndex = m.index + 1;
        const close = plainEnd.exec(blanked);
        end = close?.index ?? blanked.length;
        next = end + (close?.[0] === ";" ? 1 : 0);
        break;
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
      if (word === undefined) {
        end = m.index; // `/` terminator line
        break;
      }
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
    push(start, end);
    i = next ?? end;
  }
  return statements;
}

function splitWith(sql: string, scanToken: TokenScanner, dialect?: SqlConnectorType): string[] {
  // Oracle has a single reading, so the scanner is always the dialect's own.
  if (dialect === "oracle") { return splitOracleStatements(sql); }
  const text = scanText(sql, dialect);
  const statements: string[] = [];
  const body = hasCompoundBodies(dialect) ? newCompoundBody() : undefined;
  let stmtStart = 0;
  let i = 0;

  while (i < sql.length) {
    if (sql[i] === ";") {
      if (body?.open) {
        body.atStatementStart = true;
      } else {
        const trimmed = sql.substring(stmtStart, i).trim();
        if (trimmed.length > 0) { statements.push(trimmed); }
        stmtStart = i + 1;
        if (body) { Object.assign(body, newCompoundBody()); }
      }
      i++;
      continue;
    }

    const token = scanToken(text, i);
    if (body && dialect) { observeToken(body, sql, i, token, dialect); }
    i = token.end;
  }

  const trimmed = sql.substring(stmtStart).trim();
  if (trimmed.length > 0) { statements.push(trimmed); }

  return statements;
}
