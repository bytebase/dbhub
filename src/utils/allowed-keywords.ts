import type { SqlConnectorType } from "../connectors/interface.js";
import type { OmniDialect } from "./omni-runtime.js";
import { nonExecutingExplainOptions } from "./postgres-sql.js";
import { readOnlyRules, sqlServerDynamicSqlKeywords, sqlServerStatementWords } from "./read-only-rules.js";
import type { StatementClass } from "./statement-class.js";
import {
  blankCommentsAndStrings,
  quotedRanges,
  scanPostgresIdentifier,
  stripKeepingQuotedNames,
  stripCommentsAndStringsVariants,
} from "./sql-parser.js";

// Shared by statement classification and the CTE check in the row limiter.
const ddl = /\b(?:create|alter|drop|truncate|rename)\b/i;
const dml = /\b(?:insert|update|delete|merge)\b/i;
const privileges = /\b(?:grant|revoke)\b/i;
const replaceInto = /\breplace\s+(?:(?:low_priority|delayed)\s+)?into\b/i;
const dynamicSql = new RegExp(`\\b(?:${sqlServerDynamicSqlKeywords.join("|")})\\b`, "i");

// MySQL also uses INSERT() and TRUNCATE() as functions and FOR UPDATE as a lock.
const mysqlWrite = new RegExp(
  `(?:${ddl.source}|${dml.source})(?<!\\bfor\\s+update)(?<!\\b(?:insert|truncate)(?=\\s*\\())`,
  "i"
);
// ClickHouse uses truncate() and merge() as functions; its TRUNCATE takes no parens and it has no MERGE statement.
const clickhouseWrite = new RegExp(
  `(?:${ddl.source}|${dml.source})(?<!\\b(?:merge|truncate)(?=\\s*\\())`,
  "i"
);
// DuckDB has no bare RENAME statement; SELECT * RENAME (a AS b) is a read.
const duckdbWrite = new RegExp(`(?:${ddl.source}|${dml.source})(?<!\\brename)`, "i");
// SQL Server uses MERGE JOIN / MERGE UNION as hints, so match word by word via findSqlServerWord.
const sqlServerMutatingWords = [
  "create", "alter", "drop", "truncate", "rename",
  "insert", "update", "delete", "merge",
  "grant", "revoke",
  ...sqlServerDynamicSqlKeywords,
];

/** Check comment- and string-stripped SQL for a write in a WITH clause. */
export function hasMutatingKeyword(sql: string, dialect?: SqlConnectorType): boolean {
  if (dialect === "sqlserver") {
    return findSqlServerWord(sql, sqlServerMutatingWords) !== null;
  }
  if (privileges.test(sql)) return true;
  if (dialect === "mysql" || dialect === "mariadb") return mysqlWrite.test(sql) || replaceInto.test(sql);
  if (dialect === "clickhouse") return clickhouseWrite.test(sql);
  if (dialect === "duckdb") return duckdbWrite.test(sql);
  return ddl.test(sql) || dml.test(sql) || (dialect === "sqlite" && replaceInto.test(sql));
}

/**
 * A T-SQL number or word. A number ends where it stops being one, with no
 * separator needed: `SELECT 1DELETE FROM t` is `1` and then `DELETE`, which a
 * `\b` match reads as one word.
 */
const sqlServerToken =
  /0x[0-9a-f]*|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d*)?|([\p{L}_@#][\p{L}\p{Nd}_@#$]*)/giu;

/**
 * What follows USE in a query hint (`USE HINT('x', 'y')`, `USE PLAN N'...'`,
 * their strings already stripped, so that `USE hint` still names a database),
 * and MERGE in a join hint.
 */
const sqlServerHintContinuation: Record<string, RegExp> = {
  use: /^\s*(?:hint\s*\([\sn,]*\)|plan\s+n\s*\))/i,
  merge: /^\s*(?:join|union)\b/i,
};

/** The first of `words` that (comment/string-stripped) T-SQL uses as a keyword, or null. */
export function findSqlServerWord(strippedSQL: string, words: readonly string[]): string | null {
  for (const match of strippedSQL.matchAll(sqlServerToken)) {
    const word = match[1]?.toLowerCase();
    if (!word || !words.includes(word)) continue;
    const after = strippedSQL.slice(match.index + match[0].length);
    if (!sqlServerHintContinuation[word]?.test(after)) return word;
  }
  return null;
}

/** What may stand between a called name and its `(`: on Oracle, a database link too. */
const oracleCallOpening = "\\s*(?:@[\\s\\w$#.@]*)?\\(";

/** Per engine, the function and package calls its rules refuse, or null when there are none. */
const blockedCallPatterns = Object.fromEntries(
  Object.entries(readOnlyRules).map(([type, { functions, packages }]) => {
    const open = type === "oracle" ? oracleCallOpening : "\\s*\\(";
    const calls = [
      ...(functions.length ? [`(?:${functions.join("|")})${open}`] : []),
      ...(packages.length ? [`(?:${packages.join("|")})\\s*\\.\\s*[a-z_][a-z0-9_$#]*${open}`] : []),
    ];
    return [type, calls.length ? new RegExp(`\\b(?:${calls.join("|")})`, "i") : null];
  })
) as Record<SqlConnectorType, RegExp | null>;

/**
 * Whether SQL calls a function its engine's rules refuse to a read-only tool,
 * under its own name or a quoted one, or uses one of the statement forms they
 * refuse (see ReadOnlyRules). `callsOnly` leaves the statement forms out.
 */
export function hasBlockedCall(
  sql: string,
  connectorType: SqlConnectorType,
  { callsOnly = false }: { callsOnly?: boolean } = {}
): boolean {
  const calls = blockedCallPatterns[connectorType];
  const patterns = callsOnly ? [] : readOnlyRules[connectorType].patterns;
  return stripKeepingQuotedNames(sql, connectorType).some(
    (text) => calls?.test(text) || patterns.some((pattern) => pattern.test(text))
  );
}

/**
 * INTO may directly follow a number, with no space for `\b` to find: MySQL and
 * MariaDB run `SELECT 1.0INTO OUTFILE '...'`, which writes a server file even
 * in a READ ONLY transaction.
 */
const selectIntoPattern = /\bselect\b[\s\S]+(?<![a-z_$@#])into\b/i;

/**
 * SQLite read-only introspection pragmas that legitimately take a parenthesized
 * argument (a table/index name) and return rows without mutating state. Any other
 * pragma using the parenthesized form is a setter (e.g. `PRAGMA user_version(1)`,
 * `PRAGMA query_only(0)`), which SQLite treats identically to the `= value` form.
 */
const sqliteReadOnlyArgPragmas = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_info",
  "index_xinfo",
  "index_list",
  "foreign_key_list",
  "foreign_key_check",
  "integrity_check",
  "quick_check",
]);

/** SQLite no-argument pragmas that mutate database, WAL, or statistics state. */
const sqliteMutatingBarePragmas = new Set([
  "wal_checkpoint",
  "optimize",
  "incremental_vacuum",
  "shrink_memory",
]);

/** Matches `PRAGMA [schema.]name(` to extract the pragma name of the parenthesized form. */
const sqlitePragmaParenPattern = /^pragma\s+(?:[a-z0-9_]+\.)?([a-z0-9_]+)\s*\(/;

/** Matches a bare query-form `PRAGMA [schema.]name` with no assignment or arguments. */
const sqlitePragmaBarePattern = /^pragma\s+(?:[a-z0-9_]+\.)?([a-z0-9_]+)$/;

/**
 * The EXPLAIN keyword that makes it execute the statement, at the start of the
 * text. PostgreSQL accepts both spellings. Anchored on a word boundary rather
 * than whitespace because `ANALYZE(SELECT 1)` is the keyword too.
 */
export const explainAnalyzeKeyword = /^analy[sz]e\b/i;

/**
 * A parenthesis that opens a query rather than an EXPLAIN option list, as in
 * `EXPLAIN (SELECT 1) UNION (SELECT 2)`. These words are either reserved, so
 * they cannot name an option, or (VALUES) not an option any engine accepts.
 */
const parenthesizedQueryStart = /^\(\s*(?:\(|(?:select|with|table|values)\b)/i;

/** A value that switches an EXPLAIN option off, e.g. `ANALYZE false`. */
const disabledExplainOptionValue = /^\s*(?:=\s*)?(?:false|off|0)\b/i;

export interface ExplainOption {
  /** Lowercased option name; "" when the option does not start with a bare name. */
  name: string;
  /** Whatever follows the name. */
  value: string;
}

/**
 * Read the parenthesized option list that opens the text following EXPLAIN,
 * e.g. `(ANALYZE, FORMAT JSON) SELECT ...`. Returns null when the text does
 * not open with one. Expects comment/string-stripped input.
 */
export function readExplainOptionList(
  afterExplain: string
): { options: ExplainOption[]; rest: string } | null {
  if (!afterExplain.startsWith("(") || parenthesizedQueryStart.test(afterExplain)) {
    return null;
  }
  const close = afterExplain.indexOf(")");
  const end = close === -1 ? afterExplain.length : close;
  const options = afterExplain
    .slice(1, end)
    .split(",")
    .map((option) => {
      const m = /^\s*([a-z_][\w$]*)(?=[\s=]|$)([\s\S]*)$/i.exec(option);
      return m ? { name: m[1].toLowerCase(), value: m[2] } : { name: "", value: option };
    });
  return { options, rest: afterExplain.slice(end + 1) };
}

/**
 * The statement an EXPLAIN executes, given the text that follows the EXPLAIN
 * keyword, or null when it only plans. PostgreSQL applies options in order,
 * so one enabling ANALYZE anywhere in the list is enough.
 */
function statementExecutedByExplain(afterExplain: string): string | null {
  const optionList = readExplainOptionList(afterExplain);
  if (optionList) {
    const executes = optionList.options.some(({ name, value }) =>
      explainAnalyzeKeyword.test(name)
        ? !disabledExplainOptionValue.test(value)
        : !nonExecutingExplainOptions.has(name)
    );
    return executes ? optionList.rest.trim() : null;
  }

  // Bare form: ANALYZE [VERBOSE] <statement>
  const analyze = explainAnalyzeKeyword.exec(afterExplain);
  if (!analyze) {
    return null;
  }
  const rest = afterExplain.slice(analyze[0].length);
  if (disabledExplainOptionValue.test(rest)) {
    return null;
  }
  return rest.replace(/^\s+verbose\b/i, "").trim();
}

export type DuckdbBlockedNames = ReadonlyMap<string, "reserved" | "identifier">;

/** Classify one statement for dialects without an AST classifier. */
export function classifyByKeywords(
  sql: string,
  dialect: Exclude<SqlConnectorType, "postgres" | OmniDialect>,
  blockedNames?: DuckdbBlockedNames
): StatementClass {
  if (hasBlockedCall(sql, dialect)) return "admin";

  // A read must be safe under every supported interpretation of the quoting.
  const variants = stripCommentsAndStringsVariants(sql, dialect);
  const external = dialect === "duckdb" && hasDuckdbFileReference(sql, blockedNames);
  if (!external && variants.every((text) => checkReadOnly(text.trim().toLowerCase(), dialect))) {
    return "read";
  }

  if (variants.some((text) => privileges.test(text))) return "admin";
  if (dialect === "sqlserver" && variants.some((text) => findSqlServerWord(text, sqlServerDynamicSqlKeywords))) {
    return "admin";
  }
  if (variants.some((text) => ddl.test(text))) return "ddl";
  if (variants.some((text) => dml.test(text) || replaceInto.test(text))) return "dml";
  return "unknown";
}

/**
 * Words that end a FROM clause in DuckDB. ON, USING and PIVOT are absent: they
 * qualify the item before them, and a comma after them still continues the
 * FROM list (`FROM a JOIN b ON true, 'data.csv'`).
 */
const duckdbFromClauseEnd = new Set([
  "select", "where", "group", "order", "having", "limit", "offset", "qualify", "window",
  "union", "intersect", "except", "returning", "set", "values", "sample",
]);

/**
 * Words that, opening a statement or a parenthesized query, take a table
 * operand directly: `SUMMARIZE 'data.csv'`, `DESCRIBE 'data.csv'`,
 * `PIVOT 'data.csv' ON x`. DuckDB replacement-scans a file there too.
 */
const duckdbSetOperator = new Set(["union", "intersect", "except"]);
/** Words after which a new query, and so a statement-level PIVOT or UNPIVOT, can start. */
const duckdbQueryLead = new Set(["explain", "analyze", "analyse", "summarize", "describe", "desc", ...duckdbSetOperator]);
const duckdbStatementTableOperand = new Set([
  "summarize", "describe", "desc", "show", "table", "pivot", "unpivot", "pivot_wider", "pivot_longer",
]);

/** Words that open a query, so a parenthesis starting with one holds a query, not function arguments. */
const duckdbQueryStart = new Set([
  "select", "with", "from", "values", "explain", "analyze", "analyse", ...duckdbStatementTableOperand,
]);

/**
 * DuckDB table and scalar functions that read files, reach other systems or
 * the environment, matched by pattern so an extension's own readers
 * (`read_avro`, `st_readosm`, `bigquery_scan`, ...) need no list entry. Checked
 * against every name in call position, quoted (`"read_text"(...)`) or not.
 */
const duckdbExternalFunction =
  /^(?:read_[a-z0-9_]+|[a-z0-9_]+_scan|[a-z0-9_]+_scan_[a-z0-9_]+|[a-z0-9_]+_query|[a-z0-9_]*execute[a-z0-9_]*|[a-z0-9_]+_attach|st_read[a-z0-9_]*|parquet_[a-z0-9_]+|iceberg_[a-z0-9_]+|delta_[a-z0-9_]+|sniff_csv|glob|getenv|query|query_table|load_aws_credentials)$/;

const duckdbEscapeHatchFunctions: ReadonlySet<string> = new Set(readOnlyRules.duckdb.functions);

/**
 * Whether a function name (unquoted, lowercased) reaches files, other systems
 * or dynamic SQL: by pattern, or by its entry in the DuckDB escape-hatch list.
 */
function isDuckdbExternalFunction(name: string): boolean {
  return duckdbExternalFunction.test(name) || duckdbEscapeHatchFunctions.has(name);
}

/**
 * A double-quoted name that reads as a file rather than a table: a path
 * separator, a URL scheme, or a file extension DuckDB scans by name.
 */
const duckdbFileLikeIdentifier =
  /[\/\\]|^[a-z][a-z0-9+.-]+:|\.(?:csv|tsv|txt|parquet|json|jsonl|ndjson|xlsx|arrow|avro|db|duckdb|sqlite|ddb|gz|zst)$/i;

interface DuckdbClauseLevel {
  /** The level holds a query (top level, or a parenthesis opening with SELECT, FROM, ...). */
  query: boolean | undefined;
  inFrom: boolean;
  expectTable: boolean;
  /** Up to four words, most recent first, for UNION [ALL | DISTINCT] BY NAME. */
  words: string[];
  /** The last token named a FROM item, so a `:` after it makes it a prefix alias (`a: 'x.csv'`). */
  tableItem: boolean;
  /** A CTE's body just closed (`WITH a AS (...)`), so the next word starts the main query. */
  cteEnd: boolean;
}

/**
 * Whether DuckDB SQL reaches a file or another system in a way the keyword
 * check cannot see:
 * - a file named in table position: `FROM 'data.csv'`, `JOIN 's3://b/x.parquet'`,
 *   `FROM t, '/etc/hosts'`, `SUMMARIZE 'data.csv'`. DuckDB replacement-scans
 *   such a name. A string literal there is always a file; a double-quoted name
 *   only when it looks like one, since `"my table"` is an ordinary identifier;
 * - a call to a file- or network-reading function, under its own name or a
 *   quoted one (`"read_text"('/etc/hosts')`), which the keyword check loses
 *   once quoted names are stripped;
 * - a name the connector has identified as a user-defined view or macro.
 *   Reject matching identifiers regardless of qualification or position:
 *   resolving the name through DuckDB could itself trigger the file access.
 *
 * Walks the comment/string-blanked text, tracking per parenthesis level
 * whether it holds a query and whether the next item of a FROM clause is
 * expected, so a string that is a function argument (`FROM range(1, 'x')`,
 * `EXTRACT(YEAR FROM '2024-01-01'::DATE)`) or follows `IS DISTINCT FROM` does
 * not count.
 */
export function hasDuckdbFileReference(sql: string, blockedNames?: DuckdbBlockedNames): boolean {
  const blanked = blankCommentsAndStrings(sql, "duckdb");
  const quoted = new Map(quotedRanges(sql, "duckdb").map((r) => [r.start, r]));
  const newLevel = (query: boolean | undefined): DuckdbClauseLevel => ({
    query,
    inFrom: false,
    expectTable: false,
    words: [],
    tableItem: false,
    cteEnd: false,
  });
  const levels: DuckdbClauseLevel[] = [newLevel(true)];
  const callFollows = (from: number): boolean => /^\s*\(/.test(blanked.substring(from));

  let i = 0;
  while (i < sql.length) {
    const level = levels[levels.length - 1];
    const range = quoted.get(i);
    if (range) {
      const body = sql.substring(range.start + 1, range.end - 1);
      if (range.quote === '"') {
        const name = body.replace(/""/g, '"').toLowerCase();
        if (blockedNames?.has(name)) return true;
        if (callFollows(range.end)) {
          if (isDuckdbExternalFunction(name)) return true;
        } else if (level.expectTable && duckdbFileLikeIdentifier.test(body)) return true;
      } else if (level.expectTable) {
        return true;
      }
      level.tableItem = level.expectTable && range.quote === '"';
      level.expectTable = false;
      level.query ??= false;
      i = range.end;
      continue;
    }
    const ch = blanked[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      // A subquery or a function's arguments: its own clause context, a
      // query only if its first word opens one. A parenthesis in table
      // position is a subquery or a table group (`FROM (a JOIN 'x.csv')`):
      // it starts expecting a table, and a SELECT inside ends that as usual.
      const tableGroup = level.expectTable;
      level.expectTable = false;
      levels.push(
        tableGroup
          ? { query: true, inFrom: true, expectTable: true, words: [], tableItem: false, cteEnd: false }
          : newLevel(undefined)
      );
      i++;
      continue;
    }
    if (ch === "[" || ch === "{") {
      // A list or struct literal: its commas separate values, not FROM items.
      level.expectTable = false;
      levels.push(newLevel(false));
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (levels.length > 1) {
        const child = levels.pop()!;
        // `((SELECT 1) UNION ALL SELECT * FROM 'x.csv')`: a level that opens
        // with a parenthesized query is a query itself.
        const parent = levels[levels.length - 1];
        if (parent.query === undefined && child.query) {
          parent.query = true;
        }
        parent.tableItem = false;
        parent.cteEnd = parent.words[0] === "as" || parent.words[0] === "materialized";
      }
      i++;
      continue;
    }
    if (ch === ":" && blanked[i + 1] !== ":" && blanked[i - 1] !== ":" && level.tableItem) {
      // DuckDB's prefix alias: `FROM alias: 'data.csv'` still names a table.
      level.tableItem = false;
      level.expectTable = true;
      i++;
      continue;
    }
    if (ch === ";") {
      levels.length = 1;
      levels[0] = newLevel(true);
      i++;
      continue;
    }
    if (ch === ",") {
      level.tableItem = false;
      level.cteEnd = false;
      level.expectTable = level.inFrom;
      i++;
      continue;
    }
    const word = scanPostgresIdentifier(blanked, i);
    if (word) {
      const lower = blanked.substring(i, word.end).toLowerCase();
      // A reserved word can name a view or macro when quoted (handled
      // above) or after a qualifier, e.g. main.select. Otherwise it is SQL.
      const blocked = blockedNames?.get(lower);
      if (
        blocked === "identifier" ||
        (blocked === "reserved" && blanked.slice(0, i).trimEnd().endsWith("."))
      ) {
        return true;
      }
      i = word.end;
      if (callFollows(i) && isDuckdbExternalFunction(lower)) {
        return true;
      }
      const wasExpectingTable = level.expectTable;
      // Where a query can start: the level's first word, after EXPLAIN,
      // SUMMARIZE or DESCRIBE, after a set operator, or after a CTE list.
      const [prev, before, modifier, operator] = level.words;
      const byName = prev === "name" && before === "by" &&
        (modifier === "union" || ((modifier === "all" || modifier === "distinct") && operator === "union"));
      const opening =
        level.words.length === 0 ||
        level.cteEnd ||
        byName ||
        duckdbQueryLead.has(prev) ||
        ((prev === "all" || prev === "distinct") && duckdbSetOperator.has(before));
      level.cteEnd = false;
      if (level.query === undefined) {
        level.query = duckdbQueryStart.has(lower);
      }
      const distinctFrom =
        level.words[0] === "distinct" && (level.words[1] === "is" || level.words[1] === "not");
      if (level.query && lower === "from" && !distinctFrom) {
        level.inFrom = true;
        level.expectTable = true;
      } else if (level.query && lower === "join") {
        level.inFrom = true;
        level.expectTable = true;
      } else if (level.query && lower === "table") {
        // TABLE <name> is a query on its own wherever it appears
        // (`... UNION ALL TABLE 'x.csv'`, `SUMMARIZE TABLE 'x.csv'`).
        level.inFrom = true;
        level.expectTable = true;
      } else if (level.query && opening && duckdbStatementTableOperand.has(lower)) {
        level.inFrom = true;
        level.expectTable = true;
      } else {
        if (duckdbFromClauseEnd.has(lower)) level.inFrom = false;
        level.expectTable = false;
      }
      level.tableItem = wasExpectingTable && !level.expectTable;
      level.words.unshift(lower);
      if (level.words.length > 4) level.words.pop();
      continue;
    }
    level.expectTable = false;
    level.tableItem = false;
    level.cteEnd = false;
    level.query ??= false;
    i++;
  }
  return false;
}

const sqlServerWriteWords = [...sqlServerStatementWords.contained, ...sqlServerStatementWords.uncontained];

function checkReadOnly(cleanedSQL: string, connectorType: SqlConnectorType): boolean {
  // Empty after stripping → deny. Attacker-crafted inputs may reduce to
  // empty strings after comment/string removal to evade keyword checks.
  if (!cleanedSQL) {
    return false;
  }

  // A query may open with parentheses: `(SELECT 1) UNION (SELECT 2)`. Nothing
  // else may, so the word inside has to start a query.
  const opened = cleanedSQL.match(/^(?:\(\s*)+/)?.[0].length ?? 0;

  // The keyword ends at whitespace, but also at `(`, `*`, `+` or `-`, which need
  // no space before them and are part of a name in no engine: `SELECT(a + b)`,
  // `SELECT*FROM t` and `SELECT-1` are ordinary SELECTs. A longer word
  // (`select1` or `select@x`, a procedure name on SQL Server) stays whole.
  const firstWord = cleanedSQL.slice(opened).match(/^[^\s(*+-]+/)?.[0] ?? "";

  const { keywords } = readOnlyRules[connectorType];
  if (!keywords.includes(firstWord) || (opened > 0 && firstWord !== "select" && firstWord !== "with")) {
    return false;
  }

  // EXPLAIN plans a write without running it (one it does run is checked below).
  if (connectorType === "sqlserver") {
    const words = firstWord === "explain" ? sqlServerStatementWords.uncontained : sqlServerWriteWords;
    if (findSqlServerWord(cleanedSQL, words)) return false;
  }

  // WITH statements can embed DML in CTEs (e.g. WITH cte AS (UPDATE ...))
  if (firstWord === "with" && hasMutatingKeyword(cleanedSQL, connectorType)) {
    return false;
  }

  // SQLite accepts both name=value and name(value) as setters. Only known
  // introspection pragmas may take an argument, and some bare pragmas mutate.
  if (firstWord === "pragma" && connectorType === "sqlite") {
    if (cleanedSQL.includes("=")) return false;
    if (cleanedSQL.includes("(")) {
      const match = cleanedSQL.match(sqlitePragmaParenPattern);
      return !!match && sqliteReadOnlyArgPragmas.has(match[1]);
    }
    const match = cleanedSQL.match(sqlitePragmaBarePattern);
    return !!match && !sqliteMutatingBarePragmas.has(match[1]);
  }

  // SELECT/WITH ... INTO writes data (creates tables or writes to files).
  // DuckDB has no SELECT INTO; its INTO is UNPIVOT's `INTO NAME k VALUE v`.
  if (
    connectorType !== "duckdb" &&
    (firstWord === "select" || firstWord === "with") &&
    selectIntoPattern.test(cleanedSQL)
  ) {
    return false;
  }

  // EXPLAIN ANALYZE actually executes the statement (Postgres)
  if (firstWord === "explain") {
    const executed = statementExecutedByExplain(cleanedSQL.slice(firstWord.length).trim());
    if (executed && !checkReadOnly(executed, connectorType)) {
      return false;
    }
  }

  return true;
}
