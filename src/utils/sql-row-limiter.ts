import { isPostgresSelect } from "./postgres-sql.js";
import { blankCommentsAndStrings, declaresOraclePlsql, quotedRanges } from "./sql-parser.js";
import type { SqlConnectorType, SQLResultSet } from "../connectors/interface.js";
import { hasMutatingKeyword } from "./allowed-keywords.js";

/**
 * Result of a maxRows rewrite that supports truncation detection.
 *
 * When `probeApplied` is true, the rewritten SQL requests `maxRows + 1` rows
 * (a probe row): if the database returns more than `maxRows` rows, the query
 * provably had more rows than the cap allows. The caller must pass the
 * executed result through `SQLRowLimiter.flagTruncation()` to drop the probe
 * row and mark the result set as truncated.
 *
 * It is also true for a `SELECT ... INTO` on MySQL, MariaDB and SQLite, and
 * for a WITH on MySQL and MariaDB that may be a write.
 * That SQL is left as written, but it can still return rows (see
 * applyMaxRowsWithTruncationProbe), and `flagTruncation()` then caps those.
 */
export interface MaxRowsRewrite {
  sql: string;
  probeApplied: boolean;
  /**
   * Set by applyMaxRowsWithTruncationProbe when the statement was put in a
   * subquery, where a server can rename its columns.
   */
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

/**
 * Shared utility for applying row limits to row-returning queries using
 * database-native LIMIT clauses (or TOP on SQL Server).
 *
 * Every check reasons about the statement's *own* clauses: the SQL is blanked
 * of comments and string literals, then scanned with parenthesis-depth
 * tracking, so a LIMIT/TOP/ORDER BY belonging to a CTE body, a subquery, or
 * one branch of a set operation is never mistaken for the statement's own.
 * Such a nested clause caps only its branch, so the statement still needs a
 * cap of its own.
 */
export class SQLRowLimiter {
  /**
   * Check if a SQL statement is a row-returning query that can benefit from row limiting.
   *
   * Classification runs on the comment-blanked text, so a query introduced by a
   * `--` or `/* ... *\/` comment (a query tag, say) is classified by its real
   * leading keyword. The SQL sent to the server is never rewritten by this
   * check, so an attribution comment survives verbatim.
   *
   * `WITH` leads a CTE whose final statement is normally a SELECT, so it is
   * limitable too, except for a data-modifying CTE
   * (`WITH x AS (DELETE ... RETURNING *) SELECT ...`), where a LIMIT would cap
   * the rows handed back while the write still runs in full. PostgreSQL reads
   * the statement's shape from the AST; other dialects, and PostgreSQL text
   * the parser cannot read, use the shared keyword heuristic.
   *
   * `dialect` selects the connector's scanner so dialect-specific quoting
   * (PostgreSQL dollar quotes, MySQL backticks, SQL Server brackets) is
   * blanked the same way the read-only classifier blanks it; without it only
   * ANSI syntax is recognized.
   */
  private static isSelectQuery(sql: string, dialect?: SqlConnectorType): boolean {
    return this.classifySelect(sql, dialect) === "rows";
  }

  /**
   * "rows" for a query isSelectQuery accepts, "into" for one that would be
   * accepted if it had no INTO of its own (see hasSelectInto), null otherwise.
   * "unsure" is a WITH on MySQL or MariaDB that holds the word of a write,
   * which can also be a name there (a column `truncate`).
   */
  private static classifySelect(sql: string, dialect?: SqlConnectorType): "rows" | "into" | "unsure" | null {
    if (dialect === "postgres") {
      // Text the parser cannot read (a Postgres-compatible engine's own
      // syntax, say) falls through to the keyword heuristic below.
      const parsedAsSelect = isPostgresSelect(sql);
      if (parsedAsSelect !== null) return parsedAsSelect ? "rows" : null;
    }
    const blankedSQL = blankCommentsAndStrings(sql, dialect).trim().toLowerCase();
    // Leading parentheses are skipped: `(SELECT ...) UNION (SELECT ...)` is a
    // row-returning statement whose first token is `(`. So is a leading
    // statement separator: T-SQL convention prefixes a CTE as `;WITH`.
    const firstKeyword = /^[(;\s]*([a-z_]+)/.exec(blankedSQL)?.[1] ?? "";
    const isSelect =
      firstKeyword === "select" || (firstKeyword === "with" && !hasMutatingKeyword(blankedSQL, dialect));
    if (!isSelect) {
      return firstKeyword === "with" && (dialect === "mysql" || dialect === "mariadb") ? "unsure" : null;
    }
    return this.hasSelectInto(sql, dialect) ? "into" : "rows";
  }

  /**
   * Whether the statement has an INTO of its own: `SELECT ... INTO` writes its
   * rows to a table, file or variable and returns none, so a cap would only cut
   * what it writes. On SQL Server the INTO of an `INSERT INTO` or `MERGE INTO` is
   * not one: T-SQL lets those follow a SELECT without a semicolon. Digits before
   * INTO are a number (`1.0INTO`, `1e5INTO`) unless they end a name (`col1into`).
   *
   * After a dot, INTO is a column (`t. into`), unless the dot ends a number
   * (`1. INTO`) or a quoted name follows it (``t.`id` INTO``). Blanking would
   * hide that name, so its opening quote is kept.
   */
  private static hasSelectInto(sql: string, dialect?: SqlConnectorType): boolean {
    const into =
      /\(|\)|(?:(?<=(?<![\w$@#.:?\u0080-\uFFFF])(?:\d+(?:\.\d*)?|\.\d+)e\d+)|(?<![a-z_$@#:\u0080-\uFFFF]\d*|(?<!(?<![\w$@#\u0080-\uFFFF])\d+)\.\s*))into(?![\w$\u0080-\uFFFF])/gi;
    const chars = blankCommentsAndStrings(sql, dialect).split("");
    for (const { start } of quotedRanges(sql, dialect)) {
      chars[start] = '"';
    }
    const blanked = chars.join("");
    const insertOrMerge = /(?<![\w$@#.\u0080-\uFFFF])(?:insert|merge)\s+$/i;
    let found = false;
    this.scanTopLevel(blanked, into, (match) => {
      if (dialect !== "sqlserver" || !insertOrMerge.test(blanked.slice(0, match.index))) {
        found = true;
      }
    });
    return found;
  }

  /**
   * Extract the statement's own TOP value (SQL Server), or null when it has none.
   */
  private static extractTopValue(sql: string): number | null {
    return this.findTopLevelTop(sql)?.value ?? null;
  }

  /** Tighten a literal count, wrap a non-literal count, or append a missing LIMIT. */
  private static applyLimitToQuery(
    sql: string,
    maxRows: number,
    limit: TopLevelClause | null,
    dialect?: SqlConnectorType
  ): Pick<MaxRowsRewrite, "sql" | "wrapped"> {
    if (limit !== null && limit.value !== null) {
      // Replace only the count, preserving any offset and nested limits.
      const effectiveLimit = Math.min(limit.value, maxRows);
      return { sql: `${sql.slice(0, limit.index)}${effectiveLimit}${sql.slice(limit.index + limit.length)}` };
    }

    // MySQL and MariaDB reject a LIMIT after the locking clause.
    if (limit === null && (dialect === "mysql" || dialect === "mariadb")) {
      const lock = this.findTopLevelMatch(sql, MYSQL_LOCKING_CLAUSE, "first", dialect);
      if (lock !== null) {
        // A server may skip a conditional comment, so close one around the
        // lock and reopen it after the LIMIT.
        const before = blankCommentsAndStrings(sql, dialect).slice(0, lock.index);
        const opener = /(\/\*M?!(?:\d{5,6})?)(?:(?!\*\/)[^])*$/i.exec(before)?.[1];
        const clause = opener ? `*/ LIMIT ${maxRows} ${opener} ` : `LIMIT ${maxRows} `;
        return { sql: `${sql.slice(0, lock.index)}${clause}${sql.slice(lock.index)}` };
      }
    }

    // Start the suffix on a new line so a trailing -- comment cannot swallow it.
    const { sql: body, semicolon } = trimSemicolon(sql);
    const appended = `${body}\nLIMIT ${maxRows}${semicolon}`;
    return limit === null &&
      !(dialect === "sqlite" && this.endsInValues(sql)) &&
      !(dialect === "postgres" && this.postgresRejectsAppendedLimit(sql, appended))
      ? { sql: appended }
      : { sql: `SELECT * FROM (${body}\n) AS subq LIMIT ${maxRows}${semicolon}`, wrapped: true };
  }

  /**
   * PostgreSQL reads a LIMIT after a parenthesized query as that query's own,
   * and rejects it when the query already has one ("multiple LIMIT clauses not
   * allowed"): `(SELECT ... LIMIT 5) ORDER BY 1`, `WITH x AS (...) (SELECT ...
   * LIMIT 5)`. True when the parser reads the statement but not the statement
   * with the LIMIT appended. Text it cannot read either way keeps the append.
   */
  private static postgresRejectsAppendedLimit(sql: string, appended: string): boolean {
    // Only an existing LIMIT or FETCH can clash, so most statements skip the parse.
    return /limit|fetch/i.test(sql) && isPostgresSelect(appended) === null && isPostgresSelect(sql) === true;
  }

  /**
   * Scan blanked (comment/string-free, length-preserving) SQL for parenthesis
   * depth, invoking onMatch for every regex hit at depth 0 (i.e. not nested
   * inside a subquery, function call, or window OVER clause).
   */
  private static scanTopLevel(
    blankedSQL: string,
    regex: RegExp,
    onMatch: (match: RegExpExecArray) => void
  ): void {
    let depth = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(blankedSQL)) !== null) {
      const token = m[0];
      if (token === "(") { depth++; }
      else if (token === ")") { depth--; }
      else if (depth === 0) { onMatch(m); }
    }
  }

  /**
   * The first or last regex match at parenthesis depth 0, i.e. one belonging
   * to the statement itself rather than to a nested query. Match indices refer
   * to positions in the original `sql`, since blankCommentsAndStrings
   * preserves length. The regex must offer `\(` and `\)` alternatives so depth
   * can be tracked, and must carry the `g` flag.
   */
  private static findTopLevelMatch(
    sql: string,
    regex: RegExp,
    pick: "first" | "last",
    dialect?: SqlConnectorType
  ): RegExpExecArray | null {
    let found: RegExpExecArray | null = null;
    this.scanTopLevel(blankCommentsAndStrings(sql, dialect), regex, (m) => {
      if (pick === "last" || found === null) {
        found = m;
      }
    });
    return found;
  }

  /**
   * Find the outer row limit independently of its operand. A missing clause
   * permits appending LIMIT. FETCH and unrecognized counts need an outer cap.
   */
  private static findTopLevelLimit(sql: string, dialect?: SqlConnectorType): TopLevelClause | null {
    const blanked = this.blankEnclosingParens(blankCommentsAndStrings(sql, dialect));
    // SQL identifiers can include $ and non-ASCII characters that JS \b treats as delimiters.
    // SQLite also skips a BOM at the start of a token. Match it only after
    // the identifier boundary so x\uFEFFlimit stays a single identifier.
    const keywords = /\(|\)|(?<![\w$:@\u0080-\uFFFF])(\uFEFF*)(limit|fetch\s+(?:first|next))(?![\w$\u0080-\uFFFF])/gi;
    // In MySQL and MariaDB, 1_000 can be a table name. SQLite and
    // PostgreSQL accept underscores between digits in numeric literals.
    const numericDot = dialect === "mysql" || dialect === "mariadb"
      ? /(?<![\w$])\d+\.$/
      : /(?<![\w$])\d+(?:_\d+)*\.$/;
    let limit: TopLevelClause | null = null;
    this.scanTopLevel(blanked, keywords, (match) => {
      const [, bom, keyword] = match;
      if (bom && dialect !== "sqlite") return;
      const isLimit = keyword.toLowerCase() === "limit";
      // MySQL and SQLite can read "fetch first" as a column and its alias.
      if (!isLimit && (dialect === "mysql" || dialect === "sqlite")) return;

      // Skip qualified names like t1.limit and "t".limit. A dot ending a
      // numeric literal (SELECT 1. LIMIT ...) belongs to the number.
      const prefix = blanked.slice(0, match.index).trimEnd();
      if (prefix.endsWith(".") && !numericDot.test(prefix)) return;

      const end = match.index + match[0].length;
      // A trailing alias (SELECT 1 AS limit) has no operand. Check the
      // original text because a quoted count is blanked out as well.
      const tail = sql.slice(end).trim();
      if (!tail || tail === ";") return;
      limit = isLimit
        ? this.parseLimitCount(blanked, end, dialect)
        : { index: end, length: 0, value: null };
    });
    return limit;
  }

  /**
   * Blank the parentheses around a whole statement, so that a LIMIT inside
   * them counts as the statement's own. PostgreSQL rejects a second LIMIT
   * after them. The length is preserved.
   */
  private static blankEnclosingParens(blankedSQL: string): string {
    let result = blankedSQL;
    for (;;) {
      const open = result.search(/\S/);
      if (result[open] !== "(") return result;
      const close = this.findClosingParen(result, open);
      if (close === -1 || /[^\s;]/.test(result.slice(close + 1))) return result;
      result = `${result.slice(0, open)} ${result.slice(open + 1, close)} ${result.slice(close + 1)}`;
    }
  }

  /** Whether the statement's last SELECT or VALUES is a VALUES clause, which SQLite allows no LIMIT after. */
  private static endsInValues(sql: string): boolean {
    // `$`, `:` and `@` are part of a name or a parameter (x$values, :values), where JS \b sees a boundary.
    // A BOM is skipped only after that boundary, as in findTopLevelLimit.
    const last = this.findTopLevelMatch(
      sql,
      /\(|\)|(?<![\w$:@\u0080-\uFFFF])\uFEFF*(select|values)(?![\w$\u0080-\uFFFF])/gi,
      "last",
      "sqlite"
    );
    return last?.[1]?.toLowerCase() === "values";
  }

  /** Parse a whole integer count, skipping the offset in LIMIT offset, count. */
  private static parseLimitCount(blanked: string, start: number, dialect?: SqlConnectorType): TopLevelClause {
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

  /**
   * The statement's own TOP clause (SQL Server), located on its own SELECT
   * (after an optional DISTINCT/ALL). `index`/`length` span the `TOP ...`
   * text only, so it can be spliced without disturbing `SELECT DISTINCT`.
   *
   * `value` is the clause's literal row count (`TOP 3`, `TOP (3)`), or null
   * when that number is not an upper bound on the rows returned: a
   * parenthesised expression or parameter (`TOP (@p1)`), `PERCENT`, or
   * `WITH TIES`. Such a TOP cannot simply be tightened; the statement has to
   * be wrapped and capped from the outside.
   */
  private static findTopLevelTop(sql: string): TopLevelClause | null {
    const match = this.findTopLevelMatch(
      sql,
      /\(|\)|\bselect\s+(?:(?:distinct|all)\s+)?(top)\b/gi,
      "first",
      "sqlserver"
    );
    if (match === null) {
      return null;
    }
    const blanked = blankCommentsAndStrings(sql, "sqlserver");
    const index = match.index + match[0].length - match[1].length;
    let end = match.index + match[0].length;
    let literal: string | undefined;

    const operand = /\s*(?:(\()|(\d+)\b)/y;
    operand.lastIndex = end;
    const operandMatch = operand.exec(blanked);
    if (operandMatch === null) {
      return null;
    }
    end = operand.lastIndex;
    if (operandMatch[1] !== undefined) {
      // A parenthesised operand is an arbitrary expression (`TOP (@p1)`,
      // `TOP (COALESCE(NULLIF(@p, 0), 10))`): take it whole by balancing
      // parentheses rather than guessing a nesting depth.
      const close = this.findClosingParen(blanked, end - 1);
      if (close === -1) {
        return null;
      }
      const inner = blanked.slice(end, close);
      literal = /^\s*(\d+)\s*$/.exec(inner)?.[1];
      end = close + 1;
    } else {
      literal = operandMatch[2];
    }

    // A parenthesised operand already delimits the token, so T-SQL accepts
    // `TOP(1)PERCENT`; after a bare number the whitespace is required.
    const modifiers =
      operandMatch[1] !== undefined
        ? /(?:\s*percent\b)?(?:\s*with\s+ties\b)?/iy
        : /(?:\s+percent\b)?(?:\s+with\s+ties\b)?/iy;
    modifiers.lastIndex = end;
    const modifierMatch = modifiers.exec(blanked);
    const unbounded = modifierMatch !== null && modifierMatch[0].length > 0;
    end = modifiers.lastIndex;

    return {
      index,
      length: end - index,
      value: literal !== undefined && !unbounded ? parseInt(literal, 10) : null,
    };
  }

  /** Index of the `)` matching the `(` at `openIndex` in blanked SQL, or -1. */
  private static findClosingParen(blankedSQL: string, openIndex: number): number {
    let depth = 0;
    for (let i = openIndex; i < blankedSQL.length; i++) {
      const ch = blankedSQL[i];
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) {
          return i;
        }
      }
    }
    return -1;
  }

  /**
   * The statement's own SELECT keyword (SQL Server), together with a
   * DISTINCT/ALL that follows it: T-SQL places TOP after those
   * (`SELECT DISTINCT TOP n`), so that is where a TOP gets inserted. For a
   * CTE this is the final SELECT, not the one inside a CTE body.
   */
  private static findTopLevelSelect(sql: string): RegExpExecArray | null {
    return this.findTopLevelMatch(sql, /\(|\)|\bselect\b(?:\s+(?:distinct|all)\b)?/gi, "first", "sqlserver");
  }

  /**
   * The statement's own `OFFSET ... ROWS [FETCH NEXT n ROWS ONLY]` clause
   * (SQL Server). T-SQL forbids TOP in a query that has OFFSET, so such a
   * statement is capped through its FETCH count instead.
   *
   * `fetch` is the FETCH count (null when the clause has no FETCH);
   * `fetchInsertIndex` is where a FETCH can be appended, or -1 when the
   * OFFSET clause has a shape this scanner does not parse (an arithmetic
   * expression, say), in which case the statement is wrapped.
   */
  private static findTopLevelOffset(
    sql: string
  ): { fetch: TopLevelClause | null; fetchInsertIndex: number } | null {
    const offset = this.findTopLevelMatch(sql, /\(|\)|\boffset\b/gi, "first", "sqlserver");
    if (offset === null) {
      return null;
    }
    const blanked = blankCommentsAndStrings(sql, "sqlserver");
    const clause =
      /(offset\s+(?:\d+|@\w+|\?)\s+rows?\b)(?:(\s+fetch\s+(?:first|next)\s+)((\d+)|@\w+|\?)\s+rows?\s+only\b)?/iy;
    clause.lastIndex = offset.index;
    const match = clause.exec(blanked);
    if (match === null) {
      return { fetch: null, fetchInsertIndex: -1 };
    }
    if (match[2] === undefined) {
      const end = match.index + match[0].length;
      // A FETCH in a form the pattern above does not parse (`FETCH NEXT (@p1)
      // ROWS ONLY`, say) must not be taken for a missing one, or a second
      // FETCH would be appended.
      const unparsedFetch = /\s*fetch\b/iy;
      unparsedFetch.lastIndex = end;
      if (unparsedFetch.test(blanked)) {
        return { fetch: null, fetchInsertIndex: -1 };
      }
      return { fetch: null, fetchInsertIndex: end };
    }
    return {
      fetch: {
        index: match.index + match[1].length + match[2].length,
        length: match[3].length,
        value: match[4] !== undefined ? parseInt(match[4], 10) : null,
      },
      fetchInsertIndex: -1,
    };
  }

  /**
   * Check if a SQL statement combines multiple SELECTs with a set operator
   * (UNION [ALL], INTERSECT, EXCEPT) at the top level — i.e. not nested
   * inside a subquery already wrapped in parentheses.
   */
  private static hasSetOperator(sql: string): boolean {
    return (
      this.findTopLevelMatch(sql, /\(|\)|\bunion\b|\bintersect\b|\bexcept\b/gi, "first", "sqlserver") !==
      null
    );
  }

  /**
   * Find the start index of a top-level trailing ORDER BY clause (not one
   * nested inside a subquery or a window function's OVER (...) clause).
   * Returns -1 if none exists.
   */
  private static findTopLevelOrderByIndex(sql: string): number {
    return this.findTopLevelMatch(sql, /\(|\)|\border\s+by\b/gi, "last", "sqlserver")?.index ?? -1;
  }

  /**
   * Add or modify TOP clause in a SQL statement (SQL Server)
   */
  private static applyTopToQuery(sql: string, maxRows: number): string {
    // T-SQL rejects TOP in a query that has OFFSET, so cap through the
    // FETCH count instead: tighten a literal one, append one when missing,
    // and wrap when the count is a parameter or the clause has an unusual
    // shape (the derived table's own OFFSET keeps its ORDER BY legal).
    // This comes before the set-operator check: a top-level OFFSET on a
    // UNION applies to the combined output, so its FETCH count caps the
    // whole statement, and hoisting ORDER BY ... OFFSET next to an outer TOP
    // would be rejected.
    const offset = this.findTopLevelOffset(sql);
    if (offset !== null) {
      if (offset.fetch !== null && offset.fetch.value !== null) {
        const effectiveFetch = Math.min(offset.fetch.value, maxRows);
        return `${sql.slice(0, offset.fetch.index)}${effectiveFetch}${sql.slice(offset.fetch.index + offset.fetch.length)}`;
      }
      if (offset.fetch === null && offset.fetchInsertIndex !== -1) {
        return `${sql.slice(0, offset.fetchInsertIndex)} FETCH NEXT ${maxRows} ROWS ONLY${sql.slice(offset.fetchInsertIndex)}`;
      }
      return this.wrapWithTop(sql, maxRows, false);
    }

    if (this.hasSetOperator(sql)) {
      // TOP applied anywhere inside the statement (e.g. on the first SELECT,
      // or on one branch) only caps that branch's rows, not the combined
      // UNION/INTERSECT/EXCEPT output, so wrap the whole statement and cap
      // the outer result set instead, regardless of any TOP already present
      // on an individual branch.
      return this.wrapWithTop(sql, maxRows, true);
    }

    const existingTop = this.findTopLevelTop(sql);
    if (existingTop !== null) {
      if (existingTop.value === null) {
        // TOP (expr), TOP n PERCENT or TOP n WITH TIES: the number is not a
        // row bound, so cap the statement from outside. The derived table's
        // own TOP keeps a trailing ORDER BY legal inside it, and that ORDER
        // BY must stay there because it defines which rows the TOP picks.
        return this.wrapWithTop(sql, maxRows, false);
      }
      // Use the minimum of existing top and maxRows
      const effectiveTop = Math.min(existingTop.value, maxRows);
      return `${sql.slice(0, existingTop.index)}TOP ${effectiveTop}${sql.slice(existingTop.index + existingTop.length)}`;
    }

    // Add TOP to the statement's own SELECT (after DISTINCT/ALL): for a CTE
    // that is the final SELECT, not the one inside a CTE body.
    const selectMatch = this.findTopLevelSelect(sql);
    if (selectMatch === null) {
      return sql;
    }
    const insertAt = selectMatch.index + selectMatch[0].length;
    return `${sql.slice(0, insertAt)} TOP ${maxRows}${sql.slice(insertAt)}`;
  }

  /**
   * Cap a statement from the outside: `SELECT TOP n * FROM (<body>) AS subq`.
   *
   * A leading CTE stays outside the derived table: T-SQL has no
   * `SELECT ... FROM (WITH ...) AS subq` form, but a CTE declared before the
   * SELECT is still in scope inside that derived table.
   *
   * T-SQL disallows ORDER BY inside a derived table unless that derived table
   * itself has TOP/OFFSET/FOR XML. With `hoistOrderBy` a top-level trailing
   * ORDER BY moves outside the wrap (the set-operator case, where no TOP
   * belongs to the body as a whole); without it the ORDER BY stays inside,
   * which callers use when the body's own TOP/OFFSET both legalises it and
   * depends on it.
   */
  private static wrapWithTop(sql: string, maxRows: number, hoistOrderBy: boolean): string {
    const { sql: sqlWithoutSemicolon, semicolon } = trimSemicolon(sql);

    const cteIndex = this.findTopLevelSelect(sqlWithoutSemicolon)?.index ?? 0;
    const ctePrefix = sqlWithoutSemicolon.slice(0, cteIndex);
    let body = sqlWithoutSemicolon.slice(cteIndex);

    // A query hint (`OPTION (RECOMPILE)`) is only allowed on the outermost
    // statement and always comes last, so it moves outside the derived table.
    const optionIndex = this.findTopLevelOptionIndex(body);
    const optionClause = optionIndex === -1 ? "" : ` ${body.slice(optionIndex).trim()}`;
    if (optionIndex !== -1) {
      body = body.slice(0, optionIndex).trimEnd();
    }

    const orderByIndex = hoistOrderBy ? this.findTopLevelOrderByIndex(body) : -1;
    if (orderByIndex !== -1) {
      const innerSql = body.slice(0, orderByIndex).trimEnd();
      const orderByClause = body.slice(orderByIndex).trim();
      return `${ctePrefix}SELECT TOP ${maxRows} * FROM (${innerSql}\n) AS subq ${orderByClause}${optionClause}${semicolon}`;
    }

    return `${ctePrefix}SELECT TOP ${maxRows} * FROM (${body}\n) AS subq${optionClause}${semicolon}`;
  }

  /** Start index of the statement's own trailing `OPTION (...)` query hint, or -1. */
  private static findTopLevelOptionIndex(sql: string): number {
    return this.findTopLevelMatch(sql, /\(|\)|\boption\s*(?=\()/gi, "last", "sqlserver")?.index ?? -1;
  }

  /**
   * Apply maxRows limit to a row-returning query only
   *
   * This method is used by PostgreSQL, MySQL, MariaDB, and SQLite connectors which all support
   * the LIMIT clause syntax. SQL Server uses applyMaxRowsForSQLServer() instead with TOP syntax.
   *
   * FETCH and non-literal LIMIT counts are capped in a subquery.
   *
   * `dialect` selects the connector's comment/string scanner (see isSelectQuery).
   */
  static applyMaxRows(sql: string, maxRows: number | undefined, dialect?: SqlConnectorType): string {
    if (!maxRows || !this.isSelectQuery(sql, dialect)) {
      return sql;
    }

    return this.applyLimitToQuery(sql, maxRows, this.findTopLevelLimit(sql, dialect), dialect).sql;
  }

  /**
   * Apply maxRows limit to a row-returning query using SQL Server TOP syntax
   */
  static applyMaxRowsForSQLServer(sql: string, maxRows: number | undefined): string {
    if (!maxRows || !this.isSelectQuery(sql, "sqlserver") || this.hasSqlServerForJsonOrXml(sql)) {
      return sql;
    }
    return this.applyTopToQuery(sql, maxRows);
  }

  /**
   * A statement-level `FOR JSON` / `FOR XML` clause. It folds every row into
   * one JSON or XML document, so a TOP would cut rows out of that document
   * without the single row that comes back ever showing it. Such a statement
   * is left as written. A FOR XML inside a subquery (the `STUFF(... FOR XML
   * PATH(''))` idiom) does not count.
   */
  private static hasSqlServerForJsonOrXml(sql: string): boolean {
    return this.findTopLevelMatch(sql, /\(|\)|\bfor\s+(?:json|xml)\b/gi, "first", "sqlserver") !== null;
  }

  /**
   * Apply maxRows to a row-returning query using Oracle's row-limiting clause.
   *
   * The statement is always wrapped in an inline view and capped from the
   * outside: `SELECT * FROM (<sql>) FETCH FIRST n ROWS ONLY`. Wrapping rather
   * than splicing keeps every shape correct with one rule - a set operation
   * (UNION & co.) is capped as a whole, a trailing ORDER BY stays inside the
   * view where Oracle honours it, and a query that already has its own
   * `FETCH FIRST` / `ROWNUM` cap simply returns the smaller of the two. Oracle
   * also accepts a leading CTE (subquery factoring) inside an inline view, so
   * `WITH ... SELECT` needs no special casing.
   */
  static applyMaxRowsForOracle(sql: string, maxRows: number | undefined): string {
    if (!maxRows || !this.isSelectQuery(sql, "oracle") || this.cannotWrapForOracle(sql)) {
      return sql;
    }
    const { sql: sqlWithoutSemicolon } = trimSemicolon(sql);
    // Close the inline view on a new line so a trailing `--` comment in the
    // inner query cannot swallow the `)`. No trailing semicolon: the Oracle
    // driver rejects one on a plain SQL statement (ORA-00933).
    return `SELECT * FROM (${sqlWithoutSemicolon}\n) FETCH FIRST ${maxRows} ROWS ONLY`;
  }

  /**
   * A statement-level `FOR UPDATE` (locking read). Oracle allows neither
   * `FOR UPDATE` inside an inline view nor a row-limiting clause alongside
   * it, so such a statement cannot be capped and is left as written.
   */
  private static hasOracleForUpdate(sql: string): boolean {
    return this.findTopLevelMatch(sql, /\(|\)|\bfor\s+update\b/gi, "first", "oracle") !== null;
  }

  /**
   * A query Oracle refuses inside an inline view: a locking read, or one that
   * declares PL/SQL in its WITH clause (ORA-32034, with the WITH_PLSQL hint
   * too). The connector caps what such a query returns as it fetches.
   */
  private static cannotWrapForOracle(sql: string): boolean {
    return this.hasOracleForUpdate(sql) || declaresOraclePlsql(sql);
  }

  /**
   * Oracle variant of applyMaxRowsWithTruncationProbe. Because the cap always
   * wraps (see applyMaxRowsForOracle), the probe is applied to every
   * row-returning statement; a query whose own cap is tighter than maxRows
   * returns fewer than maxRows + 1 rows and is therefore never flagged.
   * A query that cannot be wrapped is left as written (see cannotWrapForOracle).
   */
  static applyMaxRowsForOracleWithTruncationProbe(
    sql: string,
    maxRows: number | undefined
  ): MaxRowsRewrite {
    if (!maxRows || !this.isSelectQuery(sql, "oracle") || this.cannotWrapForOracle(sql)) {
      return { sql, probeApplied: false };
    }
    return { sql: this.applyMaxRowsForOracle(sql, maxRows + 1), probeApplied: true };
  }

  /**
   * Like applyMaxRows, but requests one probe row (maxRows + 1) whenever the
   * cap is the binding constraint, so callers can detect truncation exactly
   * instead of guessing from `rowCount === maxRows` (which a table with
   * exactly maxRows rows also produces).
   *
   * `probeApplied` is false when the cap cannot fire: no maxRows, not a
   * SELECT, or the query's own literal LIMIT is already within the cap (the
   * user asked for fewer rows than the cap — that is their limit, not
   * truncation).
   *
   * A `SELECT ... INTO` is left as written, since a cap would cut what it
   * writes. `probeApplied` is still true, because the server may skip the INTO
   * and return the rows: `/*!80000 INTO @v *\/` is a comment to MariaDB 11.
   * So is a WITH that may be a write: a LIMIT could change what it writes, and
   * if it is a query its rows are capped once they arrive.
   */
  static applyMaxRowsWithTruncationProbe(
    sql: string,
    maxRows: number | undefined,
    dialect?: SqlConnectorType
  ): MaxRowsRewrite {
    const kind = maxRows ? this.classifySelect(sql, dialect) : null;
    if (!maxRows || kind !== "rows") {
      return { sql, probeApplied: kind !== null };
    }
    const limit = this.findTopLevelLimit(sql, dialect);
    if (limit !== null && limit.value !== null && limit.value <= maxRows) {
      return { sql, probeApplied: false };
    }
    return { ...this.applyLimitToQuery(sql, maxRows + 1, limit, dialect), probeApplied: true };
  }

  /**
   * SQL Server variant of applyMaxRowsWithTruncationProbe, using TOP syntax.
   * A set-operator statement is always wrapped (any TOP on an individual
   * branch caps only that branch, not the combined output), so the probe
   * applies there regardless of branch-level TOPs.
   */
  static applyMaxRowsForSQLServerWithTruncationProbe(
    sql: string,
    maxRows: number | undefined
  ): MaxRowsRewrite {
    if (!maxRows || !this.isSelectQuery(sql, "sqlserver") || this.hasSqlServerForJsonOrXml(sql)) {
      return { sql, probeApplied: false };
    }
    // The statement's own literal cap: the FETCH count of a top-level OFFSET
    // clause (which on a set operation caps the combined output), or, on a
    // plain query, its `TOP n`. A TOP whose number is not a row bound
    // (PERCENT, WITH TIES, an expression) reads as null and is always probed.
    const ownCap =
      this.findTopLevelOffset(sql)?.fetch?.value ??
      (this.hasSetOperator(sql) ? null : this.extractTopValue(sql));
    if (ownCap !== null && ownCap <= maxRows) {
      return { sql, probeApplied: false };
    }
    return { sql: this.applyMaxRowsForSQLServer(sql, maxRows + 1), probeApplied: true };
  }

  /**
   * Post-process a result set produced by a truncation-probe rewrite: when
   * the probe row came back (more than maxRows rows), drop it, clamp the
   * count to maxRows, and mark the set truncated so consumers can tell a
   * capped result from a complete one.
   */
  static flagTruncation(
    resultSet: SQLResultSet,
    maxRows: number | undefined,
    probeApplied: boolean
  ): void {
    if (!probeApplied || !maxRows || resultSet.rows.length <= maxRows) {
      return;
    }
    resultSet.rows = resultSet.rows.slice(0, maxRows);
    resultSet.rowCount = maxRows;
    resultSet.truncated = true;
  }
}

/**
 * Split a trailing semicolon off a statement so a wrapper/suffix can be spliced
 * in before it, and the caller can put it back.
 */
function trimSemicolon(sql: string): { sql: string; semicolon: "" | ";" } {
  const trimmed = sql.trim();
  return trimmed.endsWith(";")
    ? { sql: trimmed.slice(0, -1), semicolon: ";" }
    : { sql: trimmed, semicolon: "" };
}
