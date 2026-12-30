import { z } from "zod";
import { readMySQLBatch } from "../utils/mysql-batch.js";
import { isOmniDialect, requireMySQLLex } from "../utils/mysql-lex.js";
import { classifyMySQL } from "../utils/mysql-sql.js";
import { inspectMySQL, type OmniDialect } from "../utils/omni-runtime.js";
import type { SqlConnectorType } from "../connectors/interface.js";
import { explainAnalyzeKeyword, readExplainOptionList } from "../utils/allowed-keywords.js";
import { nonExecutingExplainOptions, parsePostgresSQL, parsePostgresSQLWithError } from "../utils/postgres-sql.js";
import {
  dropCommentOnlyStatements,
  LEADING_SQL_NOISE,
  splitSQLStatements,
  splitSQLStatementVariants,
  stripCommentsAndStringsVariants,
} from "../utils/sql-parser.js";
import { requireSqlDialect, runToolRequest, ToolError, type ToolBinding } from "../utils/tool-handler-helpers.js";

export const explainSqlInputSchema = z.object({
  sql: z.string().describe("Single SQL statement to explain (no trailing semicolon-separated statements)"),
});

const SINGLE_STATEMENT = "only supports a single SQL statement";
const NESTED_EXPLAIN = "input must not itself start with EXPLAIN";
const NO_ANALYZE = "does not support ANALYZE (it must never execute the statement)";

function invalid(reason: string): never {
  throw new ToolError(`explain_sql ${reason}`, "INVALID_INPUT");
}

// Even ANALYZE false is outside the tool's contract. Unknown options might execute the target.
function checkOptions(names: string[], dialect: SqlConnectorType): void {
  const unsupported = names.find((name) => !nonExecutingExplainOptions.has(name));
  if (unsupported === undefined) return;
  // PostgreSQL normalizes ANALYSE and reports the first invalid option.
  if (dialect === "postgres" ? unsupported === "analyze" : names.some((name) => explainAnalyzeKeyword.test(name))) {
    invalid(NO_ANALYZE);
  }
  const qualifier = dialect === "postgres" ? "" : ", written unquoted";
  invalid(`only accepts these EXPLAIN options${qualifier}: ${[...nonExecutingExplainOptions].join(", ")}`);
}

function postgresExplain(sql: string): string {
  const plan = `EXPLAIN ${sql}`;
  const outcome = parsePostgresSQLWithError(plan);
  if ("error" in outcome || outcome.parsed.stmts?.length !== 1) {
    // Parse the original input only to diagnose an EXPLAIN supplied by the caller.
    if (parsePostgresSQL(sql)?.stmts?.some(({ stmt }) => stmt && "ExplainStmt" in stmt)) {
      invalid(NESTED_EXPLAIN);
    }
    if ("error" in outcome) invalid(`requires valid PostgreSQL EXPLAIN syntax: ${outcome.error.message}`);
    invalid(SINGLE_STATEMENT);
  }

  // The connector must also see a single statement when it splits the plan.
  const pieces = dropCommentOnlyStatements(splitSQLStatements(plan, "postgres"), "postgres");
  if (pieces.length !== 1) invalid(SINGLE_STATEMENT);
  const node = outcome.parsed.stmts[0].stmt;
  if (!node || !("ExplainStmt" in node)) invalid("requires an EXPLAIN statement");
  const names = (node.ExplainStmt.options ?? []).map((option) =>
    "DefElem" in option ? option.DefElem.defname ?? "" : ""
  );
  checkOptions(names, "postgres");
  return plan;
}

function mysqlExplain(sql: string, dialect: OmniDialect): string {
  const batch = readMySQLBatch(sql, dialect);
  if (batch?.statements.length !== 1) invalid(SINGLE_STATEMENT);
  const { text } = batch.statements[0];
  const { first } = requireMySQLLex(text, dialect);
  if (first === "explain") invalid(NESTED_EXPLAIN);
  if (first === "analyze" || first === "analyse") invalid(NO_ANALYZE);

  const plan = `EXPLAIN ${text}`;
  const facts = inspectMySQL(dialect, plan);
  if (facts?.analyze) invalid(NO_ANALYZE);
  if (facts?.form !== "plan" || classifyMySQL(plan, dialect) !== "read") {
    invalid("requires a valid non-executing EXPLAIN plan");
  }
  return plan;
}

function explainStatement(sql: string, dialect: SqlConnectorType): string {
  if (dialect === "postgres") return postgresExplain(sql);
  if (isOmniDialect(dialect)) return mysqlExplain(sql, dialect);

  // Check every possible interpretation of quotes.
  const variants = splitSQLStatementVariants(sql, dialect);
  if (variants.some((statements) => statements.length !== 1)) invalid(SINGLE_STATEMENT);
  for (const statement of new Set(variants.flat())) {
    for (const reading of stripCommentsAndStringsVariants(statement, dialect)) {
      const text = reading.trim();
      if (/^explain\b/i.test(text)) invalid(NESTED_EXPLAIN);
      if (explainAnalyzeKeyword.test(text)) invalid(NO_ANALYZE);
      const list = readExplainOptionList(text);
      if (list) checkOptions(list.options.map(({ name }) => name), dialect);
    }
  }

  if (dialect === "sqlite") return `EXPLAIN QUERY PLAN ${sql}`;
  // Keep an explicit ClickHouse plan kind or settings intact.
  if (dialect === "clickhouse" && /^(?:select|with|\()/i.test(sql.replace(LEADING_SQL_NOISE, ""))) {
    return `EXPLAIN indexes = 1 ${sql}`;
  }
  return `EXPLAIN ${sql}`;
}

export function createExplainSqlToolHandler(binding: ToolBinding) {
  return ({ sql }: z.infer<typeof explainSqlInputSchema>, extra: unknown) =>
    runToolRequest({ binding, sql, extra }, async ({ connect, sourceId, attribution }) => {
      const plan = explainStatement(sql, requireSqlDialect(binding.source));
      const connector = await connect();
      const { resultSets: [result], messages } = await connector.executeSQL(plan, { readonly: true, ...attribution });
      return {
        rows: result.rows,
        count: result.rowCount,
        source_id: sourceId,
        ...(messages?.length ? { messages } : {}),
      };
    });
}
