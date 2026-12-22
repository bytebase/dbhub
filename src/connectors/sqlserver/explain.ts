import sql from "mssql";
import { ExecuteOptions, SQLResult } from "../interface.js";
import { appendSqlComment } from "../../utils/sql-comment.js";
import { stripCommentsAndStrings } from "../../utils/sql-parser.js";
import { assertNoReadOnlyEscapes, bindParameters, runRolledBack } from "./request-helpers.js";

/**
 * EXPLAIN emulation for SQL Server, which has no native EXPLAIN statement.
 *
 * `EXPLAIN <stmt>` maps to SET SHOWPLAN_XML (compiles without executing, so it
 * is read-only safe); `EXPLAIN ANALYZE <stmt>` keeps Postgres semantics and
 * maps to SET STATISTICS XML (the statement really runs, rolled back in
 * read-only mode). Both session toggles are run on a dedicated
 * single-connection pool so they can never leak onto the shared pool. The
 * connector's executeSQL (index.ts) detects the leading EXPLAIN and dispatches
 * here via parseExplainPrefix.
 */

/** Boolean spellings PostgreSQL accepts for an EXPLAIN option. */
const EXPLAIN_ON = /^(?:true|on|1)$/i;
const EXPLAIN_OFF = /^(?:false|off|0)$/i;

/**
 * One option inside `EXPLAIN (...)`: a name, then optionally a value written
 * either space-separated as PostgreSQL spells it (`ANALYZE false`) or with an
 * equals sign, which the read-only classifier also accepts (`ANALYZE = 0`).
 */
const EXPLAIN_OPTION = /^([A-Za-z_]+)(?:(?:\s*=\s*|\s+)(\S+))?$/;

/** A disabling boolean directly after a bare `EXPLAIN ANALYZE`. */
const EXPLAIN_BARE_DISABLED = /^(?:=\s*)?(?:false|off|0)\b/i;

/**
 * Return the estimated execution plan for a query using SHOWPLAN_XML.
 *
 * SHOWPLAN_XML compiles the statement and returns its plan without executing
 * it, but it has two constraints: `SET SHOWPLAN_XML ON` must be the only
 * statement in its batch, and the setting is session scoped. The shared pool
 * hands out a fresh connection per request() and an open transaction
 * suppresses SHOWPLAN, so neither can carry the setting to a follow-up query.
 *
 * We therefore run the SET / query pair on a short-lived, single-connection
 * pool built from the same config. The dedicated session keeps SHOWPLAN state
 * off the shared pool, so a concurrent query can never land on a connection
 * with SHOWPLAN enabled (which would return a plan instead of its results).
 *
 * `sqlComment` is the attribution tag for the explained batch, already
 * withheld by the caller where it must be (see taggableSqlComment); every
 * check here reads the query without it.
 */
export async function explainQuery(
  config: sql.config,
  innerQuery: string,
  readonly?: boolean,
  parameters?: any[],
  sqlComment?: string
): Promise<SQLResult> {
  // Validate against comment/string-stripped SQL so comment-only input counts
  // as empty and a SET SHOWPLAN can't hide behind comments.
  const cleaned = stripCommentsAndStrings(innerQuery, "sqlserver").trim();
  if (!cleaned) {
    throw new Error("EXPLAIN requires a statement to analyze");
  }

  // EXPLAIN is routed here before the read-only branch in executeSQL (index.ts), so it
  // opens no rolling-back transaction. SHOWPLAN_XML compiles without
  // executing, but that single session toggle would otherwise be the whole
  // guarantee — apply the same escape checks as executeReadOnly. Skipped
  // outside read-only mode, where explaining an EXEC is legitimate.
  if (readonly) {
    assertNoReadOnlyEscapes(innerQuery);
  }

  // Defense in depth: the SET SHOWPLAN session toggle is what makes EXPLAIN
  // non-executing, so the explained statement must not disable it. SQL Server
  // already rejects `SET SHOWPLAN_* OFF` alongside other statements in a
  // batch, but enforcing it here keeps the read-only guarantee self-contained.
  if (/\bset\s+showplan/i.test(cleaned)) {
    throw new Error("EXPLAIN does not support SET SHOWPLAN statements");
  }

  try {
    return await withPlanSession(config, "SET SHOWPLAN_XML ON", async (explainPool) => {
      // The parameters belong on the statement being explained, not on the
      // toggle. node-mssql turns them into DECLARE/SET, which SHOWPLAN compiles
      // without executing — so the plan is the one for a parameterized query,
      // estimated from density rather than from the literal values.
      const planRequest = explainPool.request();
      bindParameters(planRequest, parameters);
      const planResult = await planRequest.batch(appendSqlComment(innerQuery, sqlComment));

      // The plan is returned as the single column of the first row.
      const planRow = planResult.recordset?.[0];
      return planRow ? withoutSqlComment(Object.values(planRow)[0], sqlComment) : null;
    });
  } catch (error) {
    throw new Error(`Failed to explain query: ${(error as Error).message}`);
  }
}

const XML_NEWLINE = String.raw`(?:\r?\n|(?:&#[xX]0*[dD];|&#0*13;)?(?:&#[xX]0*[aA];|&#0*10;))`;
const XML_APOSTROPHE = String.raw`(?:'|&apos;|&#0*39;|&#[xX]0*27;)`;

/**
 * The plan document without the attribution tag. A plan quotes the text of
 * the statement it is for (`StatementText`), and the tag was appended to that
 * statement; the caller must get back the plan of what it sent. The tag is
 * matched by its exact text, with its newline and quotes as an XML attribute
 * may encode them.
 */
function withoutSqlComment(plan: unknown, sqlComment: string | undefined): unknown {
  if (typeof plan !== "string" || !sqlComment) {
    return plan;
  }
  const tag = `/*${sqlComment}*/`
    .replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
    .replace(/'/g, XML_APOSTROPHE);
  return plan.replace(new RegExp(`${XML_NEWLINE}${tag}`, "g"), "");
}

/**
 * Run `readPlan` on a short-lived, single-connection pool with a plan-yielding
 * session toggle switched on, and shape the plan document it returns as the
 * tool's result.
 *
 * The dedicated pool is what keeps the toggle off the shared one: `max: 1`
 * plus sequential awaits guarantee the toggle and every batch `readPlan` sends
 * land on the same session, and closing the pool discards that session
 * instead of handing it to a concurrent query.
 */
async function withPlanSession(
  config: sql.config,
  toggle: string,
  readPlan: (explainPool: sql.ConnectionPool) => Promise<unknown>
): Promise<SQLResult> {
  const explainPool = new sql.ConnectionPool({
    ...config,
    pool: { ...config.pool, max: 1, min: 1 },
  });

  try {
    await explainPool.connect();
    await explainPool.request().batch(toggle);

    const planXml = await readPlan(explainPool);
    return {
      resultSets: [
        {
          rows: planXml != null ? [{ plan: planXml }] : [],
          rowCount: planXml != null ? 1 : 0,
        },
      ],
    };
  } finally {
    await explainPool.close();
  }
}

/**
 * Splits the modifiers between EXPLAIN and its statement, covering the same
 * forms the read-only classifier recognises (see utils/allowed-keywords.ts):
 * `ANALYZE`, `ANALYZE VERBOSE`, `(ANALYZE)`, `(ANALYZE, BUFFERS)`,
 * `(ANALYZE false)`.
 *
 * Only ANALYZE carries a meaning here — it selects STATISTICS XML over
 * SHOWPLAN_XML. The rest are PostgreSQL planner knobs with no SQL Server
 * counterpart, so they are refused by name: silently dropping an option would
 * quietly hand back something other than what was asked for.
 */
export function parseExplainPrefix(afterExplain: string): { analyze: boolean; query: string } {
  // Parenthesized list: (ANALYZE, ...) <statement>
  if (afterExplain.startsWith("(")) {
    const close = afterExplain.indexOf(")");
    if (close < 0) {
      throw new Error("EXPLAIN option list is missing its closing ')'");
    }

    let analyze = false;
    for (const part of afterExplain.slice(1, close).split(",")) {
      const token = part.trim();
      if (!token) continue;

      const parsed = EXPLAIN_OPTION.exec(token);
      if (!parsed) {
        throw new Error(
          `EXPLAIN option '${token}' is not supported on SQL Server — only ANALYZE is.`
        );
      }

      const name = parsed[1];
      if (!/^analyze$/i.test(name)) {
        throw new Error(
          `EXPLAIN option '${name}' is not supported on SQL Server — only ANALYZE is.`
        );
      }

      const value = parsed[2];
      if (value === undefined || EXPLAIN_ON.test(value)) {
        analyze = true;
      } else if (EXPLAIN_OFF.test(value)) {
        analyze = false;
      } else {
        throw new Error(`EXPLAIN option 'ANALYZE' expects a boolean, got '${value}'.`);
      }
    }

    return { analyze, query: afterExplain.slice(close + 1).trim() };
  }

  // Bare form: [ANALYZE [VERBOSE]] <statement>
  const analyzeKeyword = /^analyze\b/i.exec(afterExplain);
  if (!analyzeKeyword) {
    return { analyze: false, query: afterExplain };
  }

  const rest = afterExplain.slice(analyzeKeyword[0].length).trim();

  // PostgreSQL only takes a boolean in the parenthesized form, but the
  // read-only classifier reads a disabling value here too — `ANALYZE false`,
  // `ANALYZE = 0` — as a plain EXPLAIN. Left unhandled, the two layers
  // disagree in the dangerous direction: the classifier waives the DML check
  // for what it believes is a non-executing statement, while this path routes
  // to the one that executes.
  const disabled = EXPLAIN_BARE_DISABLED.exec(rest);
  if (disabled) {
    return { analyze: false, query: rest.slice(disabled[0].length).trim() };
  }

  const trailing = /^([A-Za-z_]+)\b/.exec(rest);
  if (trailing && /^verbose$/i.test(trailing[1])) {
    throw new Error(
      "EXPLAIN option 'VERBOSE' is not supported on SQL Server — only ANALYZE is."
    );
  }

  return { analyze: true, query: rest };
}

/**
 * Run a statement under SET STATISTICS XML and return its *actual* execution
 * plan — the Postgres `EXPLAIN ANALYZE` contract.
 *
 * SHOWPLAN_XML (plain EXPLAIN) compiles without executing, so its plan carries
 * only estimates. STATISTICS XML runs the statement, so the plan reports real
 * row counts and execution counts. The flip side is that this path is *not*
 * inherently read-only the way explainQuery is, so under `options.readonly` the
 * statement runs inside a transaction that always rolls back.
 *
 * The dedicated single-connection pool serves the same purpose as in
 * explainQuery: the STATISTICS XML session toggle must never leak onto a
 * shared pool connection, where a concurrent query would inherit it.
 */
export async function explainAnalyzeQuery(
  config: sql.config,
  innerQuery: string,
  options: ExecuteOptions,
  parameters?: any[],
  sqlComment?: string
): Promise<SQLResult> {
  // Validate against comment/string-stripped SQL so comment-only input counts
  // as empty and a SET STATISTICS can't hide behind comments.
  const cleaned = stripCommentsAndStrings(innerQuery, "sqlserver").trim();
  if (!cleaned) {
    throw new Error("EXPLAIN ANALYZE requires a statement to analyze");
  }

  // Defense in depth: the SET STATISTICS XML toggle is what yields the plan,
  // so the analyzed statement must not disable it or swap in SHOWPLAN — the
  // latter would suppress execution, and the actual counts with it.
  if (/\bset\s+statistics\b/i.test(cleaned)) {
    throw new Error("EXPLAIN ANALYZE does not support SET STATISTICS statements");
  }
  if (/\bset\s+showplan\b/i.test(cleaned)) {
    throw new Error("EXPLAIN ANALYZE does not support SET SHOWPLAN statements");
  }

  // Unlike plain EXPLAIN, this path executes, and its only read-only guard is
  // the application-level rollback below — so the escapes matter more here,
  // not less. transactionControl is set because that rollback is a real
  // transaction a COMMIT could close, which is not true of explainQuery.
  if (options.readonly) {
    assertNoReadOnlyEscapes(innerQuery, { transactionControl: true });
  }

  try {
    return await withPlanSession(config, "SET STATISTICS XML ON", async (explainPool) => {
      const runBatch = (planRequest: sql.Request) => {
        bindParameters(planRequest, parameters);
        return planRequest.batch(appendSqlComment(innerQuery, sqlComment));
      };
      // Read-only: the statement really runs, so it runs inside a transaction
      // that is always rolled back and its writes cannot stick.
      const planResult = options.readonly
        ? await runRolledBack(explainPool, runBatch)
        : await runBatch(explainPool.request());

      return withoutSqlComment(extractPlanXml(planResult), sqlComment);
    });
  } catch (error) {
    // Named apart from the plain EXPLAIN path: this one ran the statement, so
    // a failure here can mean the statement itself failed mid-execution.
    throw new Error(`Failed to explain analyze query: ${(error as Error).message}`);
  }
}

/**
 * Pull the ShowPlanXML document out of a STATISTICS XML result.
 *
 * STATISTICS XML interleaves each statement's plan with that statement's own
 * result sets, so the plan sits at no fixed index — and `recordset` (singular)
 * would hand back the statement's data instead. Scan from the end for the
 * first single-column row holding a plan document.
 */
function extractPlanXml(result: sql.IResult<any>): string | null {
  const recordsets = (result.recordsets ?? []) as unknown as any[][];

  for (let i = recordsets.length - 1; i >= 0; i--) {
    const firstRow = recordsets[i]?.[0];
    if (!firstRow) continue;

    const values = Object.values(firstRow);
    if (values.length !== 1) continue;

    const value = values[0];
    if (typeof value === "string" && value.includes("<ShowPlanXML")) {
      return value;
    }
  }

  return null;
}
