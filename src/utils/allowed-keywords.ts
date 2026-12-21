import { classifyPostgresSQL, postgresExplainOptions } from "./postgres-sql.js";
import { ConnectorType } from "../connectors/interface.js";
import {
  blankCommentsAndStrings,
  quotedRanges,
  scanPostgresIdentifier,
  stripCommentsAndStringsVariants,
} from "./sql-parser.js";

/**
 * List of allowed keywords for SQL queries
 * Not only SELECT queries are allowed,
 * but also other queries that are not destructive
 */
export const allowedKeywords: Record<ConnectorType, string[]> = {
  postgres: ["select", "with", "values", "table", "explain", "show"],
  mysql: ["select", "with", "explain", "show", "describe", "desc"],
  mariadb: ["select", "with", "explain", "show", "describe", "desc"],
  sqlite: ["select", "with", "explain", "pragma"],
  // SQL Server has no native EXPLAIN statement; the connector translates a
  // leading `EXPLAIN` into a SET SHOWPLAN_XML request (see SQLServerConnector).
  sqlserver: ["select", "with", "explain"],
  // Oracle's native form is `EXPLAIN PLAN FOR <stmt>`; the connector accepts
  // both that and a bare `EXPLAIN <stmt>` and reads the plan back through
  // DBMS_XPLAN (see OracleConnector.explainQuery). EXPLAIN PLAN only parses
  // the statement, it never executes it.
  oracle: ["select", "with", "explain"],
  // EXPLAIN never executes the statement on ClickHouse (there is no ANALYZE
  // form); EXISTS is its "does this table exist" statement.
  clickhouse: ["select", "with", "explain", "show", "describe", "desc", "exists"],
  // DuckDB: FROM-first queries (`FROM t`), TABLE, VALUES, SHOW / DESCRIBE /
  // SUMMARIZE, and PIVOT / UNPIVOT are all queries. EXPLAIN ANALYZE executes
  // its statement, which is then checked like any other (see checkReadOnly).
  duckdb: [
    "select",
    "with",
    "from",
    "values",
    "table",
    "explain",
    "show",
    "describe",
    "desc",
    "summarize",
    "pivot",
    "pivot_wider",
    "unpivot",
    "pivot_longer",
  ],
};

/**
 * Keywords that indicate data-modifying operations.
 * Used to detect DML/DDL hidden inside CTEs or other constructs.
 */
const mutatingKeywords = [
  "insert",
  "update",
  "delete",
  "drop",
  "alter",
  "create",
  "truncate",
  "merge",
  "grant",
  "revoke",
  "rename",
];

/** Base pattern: matches any mutating keyword as a whole word */
const mutatingPattern = new RegExp(
  `\\b(?:${mutatingKeywords.join("|")})\\b`,
  "i",
);

/**
 * Extended pattern for dialects that support REPLACE INTO (MySQL/MariaDB/SQLite).
 * Only matches `REPLACE INTO` (with optional LOW_PRIORITY/DELAYED), not
 * REPLACE() function calls or identifiers named `replace`.
 */
const mutatingPatternWithReplace = new RegExp(
  `\\b(?:${mutatingKeywords.join("|")}|replace\\s+(?:(?:low_priority|delayed)\\s+)?into)\\b`,
  "i",
);

/**
 * T-SQL dynamic SQL primitives that can run arbitrary (including mutating)
 * statements.
 * - EXEC/EXECUTE: direct dynamic SQL execution
 * - sp_executesql: system proc for parameterized dynamic SQL (callable without
 *   EXEC as the first statement in a batch)
 * - xp_cmdshell: OS command execution
 *
 * Shared with the SQL Server connector's read-only backstop
 * (see executeReadOnly in src/connectors/sqlserver/index.ts), which re-checks
 * these because its rollback guard is application-level rather than
 * engine-enforced. Keep this list as the single source of truth: adding a
 * keyword here must tighten both the classifier and the backstop.
 */
export const sqlServerDynamicSqlKeywords = [
  "execute",
  "exec",
  "sp_executesql",
  "xp_cmdshell",
] as const;

/** Matches any SQL Server dynamic SQL primitive as a whole word */
export const sqlServerDynamicSqlPattern = new RegExp(
  `\\b(?:${sqlServerDynamicSqlKeywords.join("|")})\\b`,
  "i",
);

/**
 * T-SQL pass-through / ad-hoc data source table functions. Unlike the dynamic
 * SQL primitives above, these appear as ordinary table sources inside a plain
 * SELECT, so both read-only layers miss them:
 * - The classifier cannot see the payload, because OPENQUERY carries it as a
 *   string literal that stripCommentsAndStrings deliberately removes.
 * - The rollback backstop cannot contain it, because the work executes on the
 *   remote/ad-hoc source rather than in the local transaction.
 *
 * OPENROWSET additionally reads server-side files in its BULK form
 * (`OPENROWSET(BULK N'C:\...', SINGLE_CLOB)`), which exfiltrates data without
 * writing anything.
 *
 * Shared with executeReadOnly in src/connectors/sqlserver/index.ts on the same
 * single-source-of-truth basis as sqlServerDynamicSqlKeywords.
 */
export const sqlServerPassThroughKeywords = [
  "openquery",
  "openrowset",
  "opendatasource",
] as const;

/**
 * Matches a pass-through data source in call position. The trailing `\s*\(` is
 * required so an ordinary column named `openquery` still classifies as
 * read-only — only the invocation form is a bypass.
 */
export const sqlServerPassThroughPattern = new RegExp(
  `\\b(?:${sqlServerPassThroughKeywords.join("|")})\\s*\\(`,
  "i",
);

/**
 * Functions callable from a plain SELECT that reach beyond ordinary data
 * access and are NOT contained by a read-only transaction, because they are
 * gated by privilege rather than transaction mode. Matched in call position
 * (trailing `(`) on the comment/string-stripped SQL, so a column or table
 * named `load_file` still classifies as read-only. Per dialect:
 * - MySQL/MariaDB: LOAD_FILE reads server-side files (FILE privilege);
 *   GET_LOCK / RELEASE_LOCK / RELEASE_ALL_LOCKS take or release server-wide
 *   advisory locks (a session side effect).
 * - SQL Server: OPENQUERY / OPENROWSET / OPENDATASOURCE run on a
 *   remote/ad-hoc source outside the local read-only transaction
 *   (sqlServerPassThroughKeywords, reused here as the single source of truth).
 *
 * - Oracle: the UTL_* / DBMS_* packages callable from a plain SELECT that
 *   reach the network or filesystem (UTL_HTTP, UTL_TCP, UTL_SMTP, UTL_INADDR,
 *   UTL_FILE, DBMS_LDAP) or run arbitrary code (DBMS_SQL, DBMS_SCHEDULER,
 *   DBMS_JAVA, DBMS_LOB.FILEOPEN & co), matched on the package prefix in
 *   member-access position (`utl_http.request(`), see escapeHatchCallSuffix.
 *
 * - ClickHouse: the table functions (and the `file` function) that read from
 *   or write to somewhere other than the server's own tables: remote servers,
 *   object storage, URLs, the server's filesystem, other database systems, an
 *   executable. The server refuses most of them itself under the
 *   `readonly = 1` setting the connector sends for read-only tools; this
 *   covers users whose own profile is `readonly = 2`, where it does not.
 *   `cluster` / `clusterAllReplicas` are not listed: they read the same
 *   tables on the cluster's other replicas.
 *
 * This is a best-effort guardrail: name matching is bypassable (quoted
 * identifiers, executable version comments), so least-privilege database
 * accounts remain the security boundary. See issue #377.
 *
 * NOTE: SQL Server's dynamic-SQL primitives (EXEC / sp_executesql /
 * xp_cmdshell) are NOT here — they are statement-leading forms, not
 * call-position functions, and already fail the first-keyword allow-list in
 * isReadOnlySQL. They classify as admin via sqlServerDynamicSqlPattern.
 */
export const escapeHatchFunctionKeywords: Partial<Record<ConnectorType, readonly string[]>> = {
  mysql: ["load_file", "get_lock", "release_lock", "release_all_locks"],
  mariadb: ["load_file", "get_lock", "release_lock", "release_all_locks"],
  sqlite: ["load_extension"],
  sqlserver: sqlServerPassThroughKeywords,
  // Oracle packages a SELECT can call to reach outside the database, matched
  // as `package.member(` (see escapeHatchCallSuffix).
  oracle: [
    "utl_http",
    "utl_tcp",
    "utl_smtp",
    "utl_inaddr",
    "utl_file",
    "dbms_ldap",
    "dbms_sql",
    "dbms_scheduler",
    "dbms_java",
    "dbms_lob",
    "dbms_xslprocessor",
    "dbms_advisor",
  ],
  clickhouse: [
    "url",
    "urlCluster",
    "file",
    "fileCluster",
    "s3",
    "s3Cluster",
    "gcs",
    "azureBlobStorage",
    "azureBlobStorageCluster",
    "hdfs",
    "hdfsCluster",
    "remote",
    "remoteSecure",
    "mysql",
    "postgresql",
    "mongodb",
    "redis",
    "sqlite",
    "jdbc",
    "odbc",
    "executable",
    "deltaLake",
    "iceberg",
    "hudi",
  ],
  // DuckDB functions that read files or reach other systems from a plain
  // SELECT: a READ ONLY transaction stops writes to the database, not reads
  // of the server's filesystem or the network. A source whose every tool is
  // read-only also has external access switched off in the engine (see
  // DuckDBConnector); this covers sources shared with a writable tool. Reading
  // a file by naming it as a table (`FROM 'data.csv'`) is caught separately,
  // see hasDuckdbFileReference, which also matches these families by pattern
  // (read_*, *_scan, st_read*, ...) and under a quoted name.
  duckdb: [
    "read_csv",
    "read_csv_auto",
    "sniff_csv",
    "read_parquet",
    "parquet_scan",
    "parquet_metadata",
    "parquet_schema",
    "parquet_file_metadata",
    "parquet_kv_metadata",
    "read_json",
    "read_json_auto",
    "read_json_objects",
    "read_json_objects_auto",
    "read_ndjson",
    "read_ndjson_auto",
    "read_ndjson_objects",
    "read_text",
    "read_blob",
    "read_xlsx",
    "read_duckdb",
    "read_avro",
    "read_ipc",
    "read_gsheet",
    "glob",
    "sqlite_scan",
    "sqlite_attach",
    "postgres_scan",
    "postgres_scan_pushdown",
    "postgres_query",
    "postgres_execute",
    "postgres_attach",
    "mysql_query",
    "mysql_execute",
    "iceberg_scan",
    "iceberg_metadata",
    "iceberg_snapshots",
    "delta_scan",
    "st_read",
    "st_read_meta",
    "st_readosm",
    "st_readshp",
    "query",
    "query_table",
    "getenv",
    "json_execute_serialized_sql",
  ],
};

/**
 * What must follow an escape-hatch keyword for it to count as an invocation.
 * Functions are matched in call position (`name(`); Oracle's entries are
 * packages, invoked through a member call (`package.member(`). Either way a
 * column, table or alias merely named after the keyword, or a qualified
 * column reference like `dbms_sql.foo`, still classifies as read-only.
 */
const escapeHatchCallSuffix: Partial<Record<ConnectorType, string>> = {
  oracle: "\\s*\\.\\s*[a-z_][a-z0-9_$#]*\\s*\\(",
};
const DEFAULT_CALL_SUFFIX = "\\s*\\(";

const escapeHatchFunctionPatterns: Partial<Record<ConnectorType, RegExp>> = Object.fromEntries(
  Object.entries(escapeHatchFunctionKeywords).map(([type, keywords]) => [
    type,
    new RegExp(
      `\\b(?:${keywords.join("|")})${escapeHatchCallSuffix[type as ConnectorType] ?? DEFAULT_CALL_SUFFIX}`,
      "i"
    ),
  ])
);

/**
 * Whether (comment/string-stripped) SQL invokes one of the dialect's
 * escape-hatch functions in call position.
 */
export function hasEscapeHatchFunction(
  strippedSQL: string,
  connectorType: ConnectorType | string
): boolean {
  const pattern = escapeHatchFunctionPatterns[connectorType as ConnectorType];
  return pattern !== undefined && pattern.test(strippedSQL);
}

/**
 * Extended pattern for SQL Server: base mutating keywords plus the dynamic SQL
 * primitives above.
 */
const mutatingPatternSqlServer = new RegExp(
  `\\b(?:${[...mutatingKeywords, ...sqlServerDynamicSqlKeywords].join("|")})\\b`,
  "i",
);

/** Per-dialect mutating keyword pattern */
const mutatingPatterns: Partial<Record<ConnectorType, RegExp>> = {
  mysql: mutatingPatternWithReplace,
  mariadb: mutatingPatternWithReplace,
  sqlite: mutatingPatternWithReplace,
  sqlserver: mutatingPatternSqlServer,
  oracle: mutatingPattern,
  clickhouse: mutatingPattern,
  duckdb: mutatingPattern,
};

/**
 * Whether (comment/string-stripped) SQL contains a data-modifying keyword.
 * Shared by the read-only classifier's CTE check and the row limiter, so both
 * agree on what counts as a write hidden inside a WITH. Falls back to the
 * dialect-independent keyword set when no connector type is given.
 */
export function hasMutatingKeyword(
  strippedSQL: string,
  connectorType?: ConnectorType | string
): boolean {
  return (mutatingPatterns[connectorType as ConnectorType] ?? mutatingPattern).test(strippedSQL);
}

const selectIntoPattern = /\bselect\b[\s\S]+\binto\b/i;

/**
 * SQLite read-only introspection pragmas that legitimately take a parenthesized
 * argument (a table/index name) and return rows without mutating state. Any other
 * pragma using the parenthesized form is a setter (e.g. `PRAGMA user_version(1)`,
 * `PRAGMA query_only(0)`), which SQLite treats identically to the `= value` form.
 */
const sqliteReadOnlyArgPragmas = new Set([
  "table_info",
  "table_xinfo",
  "index_info",
  "index_list",
  "foreign_key_list",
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
 * EXPLAIN options that only shape the plan output. ANALYZE is deliberately
 * absent: it is the option that executes the statement. A name that is not
 * listed is treated as one that might, which covers options added later or by
 * an extension, and a quoted name (`"analyze"`), which PostgreSQL honours but
 * stripCommentsAndStrings has already blanked out.
 */
export const nonExecutingExplainOptions: ReadonlySet<string> = postgresExplainOptions;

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

/**
 * Check if a SQL query is read-only. PostgreSQL uses its native AST parser.
 * Other dialects use the following keyword checks:
 * 1. Strips comments and string literals before analyzing.
 * 2. Verifies the first keyword is in the allow-list.
 * 3. For WITH/SELECT statements, checks for mutating keywords and SELECT INTO.
 * 4. For EXPLAIN statements, rejects EXPLAIN ANALYZE with DML.
 */
export function isReadOnlySQL(sql: string, connectorType: ConnectorType | string): boolean {
  if (connectorType === "postgres") return classifyPostgresSQL(sql) === "read";
  if (connectorType === "duckdb") return isReadOnlyDuckdbSQL(sql);
  return checkReadOnlyKeywords(sql, connectorType);
}

export type DuckdbBlockedNames = ReadonlyMap<string, "reserved" | "identifier">;

export function isReadOnlyDuckdbSQL(sql: string, blockedNames?: DuckdbBlockedNames): boolean {
  return !hasDuckdbFileReference(sql, blockedNames) && checkReadOnlyKeywords(sql, "duckdb");
}

function checkReadOnlyKeywords(sql: string, connectorType: ConnectorType | string): boolean {
  return stripCommentsAndStringsVariants(sql, connectorType as ConnectorType).every((cleaned) =>
    checkReadOnly(cleaned.trim().toLowerCase(), connectorType)
  );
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

const duckdbEscapeHatchFunctions: ReadonlySet<string> = new Set(escapeHatchFunctionKeywords.duckdb ?? []);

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

function checkReadOnly(cleanedSQL: string, connectorType: ConnectorType | string): boolean {
  // Empty after stripping → deny. Attacker-crafted inputs may reduce to
  // empty strings after comment/string removal to evade keyword checks.
  if (!cleanedSQL) {
    return false;
  }

  const firstWord = cleanedSQL.match(/\S+/)?.[0] ?? "";

  const keywordList =
    allowedKeywords[connectorType as ConnectorType] || [];

  if (!keywordList.includes(firstWord)) {
    return false;
  }

  // Escape-hatch functions callable from a plain SELECT that a read-only
  // transaction does not contain — SQL Server pass-through sources
  // (OPENQUERY & co.), MySQL/MariaDB file/lock functions, PostgreSQL
  // filesystem reads. Rejected wherever they appear, since the common form is
  // e.g. `SELECT ... FROM OPENQUERY(...)`. See escapeHatchFunctionKeywords.
  if (hasEscapeHatchFunction(cleanedSQL, connectorType)) {
    return false;
  }

  // WITH statements can embed DML in CTEs (e.g. WITH cte AS (UPDATE ...))
  if (firstWord === "with" && hasMutatingKeyword(cleanedSQL, connectorType)) {
    return false;
  }

  // SQLite PRAGMA: a pragma that sets a value mutates durable or session state and
  // must not classify as read-only. SQLite accepts a setter in two equivalent
  // forms — `PRAGMA name = value` and `PRAGMA name(value)` — so checking for `=`
  // alone is not enough. Reject the assignment form, and reject the parenthesized
  // form unless the pragma is a known introspection pragma (e.g. `table_info(t)`)
  // that takes an argument purely to return rows. The bare query form
  // (`PRAGMA user_version`) returns the value and is allowed.
  if (firstWord === "pragma" && connectorType === "sqlite") {
    if (cleanedSQL.includes("=")) {
      return false;
    }
    if (cleanedSQL.includes("(")) {
      const parenMatch = cleanedSQL.match(sqlitePragmaParenPattern);
      if (!parenMatch || !sqliteReadOnlyArgPragmas.has(parenMatch[1])) {
        return false;
      }
    } else {
      const bareMatch = cleanedSQL.match(sqlitePragmaBarePattern);
      if (!bareMatch || sqliteMutatingBarePragmas.has(bareMatch[1])) {
        return false;
      }
    }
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
