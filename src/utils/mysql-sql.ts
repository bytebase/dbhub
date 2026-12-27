import { omni, type OmniDialect, type OmniFacts } from "./omni-runtime.js";
import { stricterClass, type StatementClass } from "./statement-class.js";
import { readOnlyRules } from "./read-only-rules.js";
import { prepareSqlBatch } from "./sql-comment.js";
import { dropCommentOnlyStatements, stripCommentsAndStringsVariants } from "./sql-parser.js";

export const MAX_MYSQL_BYTES = 100 * 1024;

export function isOmniDialect(type: string): type is OmniDialect {
  return type === "mysql" || type === "mariadb";
}

// Applied to a standalone statement and to the target of an executing plan.
function statementClass(form: OmniFacts["target"], into: boolean): StatementClass {
  switch (form) {
    case "select":
      return into ? "unknown" : "read";
    case "show":
      return "read";
    case "insert":
    case "delete":
    case "update":
      return "dml";
    case "create":
    case "alter":
    case "drop":
    case "truncate":
    case "rename":
      return "ddl";
    case "grant":
    case "revoke":
      return "admin";
    default:
      return "unknown";
  }
}

function classifyFacts(facts: OmniFacts, dialect: OmniDialect): StatementClass {
  const blocked = readOnlyRules[dialect].functions;
  if (facts.calls.some((name) => blocked.includes(name))) return "admin";
  if (facts.form !== "plan") return statementClass(facts.form, facts.into);
  const target = statementClass(facts.target, facts.into);
  if (facts.analyze) return target;
  // A plain plan can describe a write without running it.
  return target === "read" || target === "dml" ? "read" : "unknown";
}

// Both drivers send the whole batch. Only classify the pieces that the
// connector can split consistently under every supported session mode.
export function classifyMySQL(sql: string, dialect: OmniDialect, single = false): StatementClass {
  if (Buffer.byteLength(sql) > MAX_MYSQL_BYTES || sql.includes("\0")) return "unknown";
  const readings = stripCommentsAndStringsVariants(sql, dialect);
  // The scanner strips safe modifier comments but preserves executable
  // ones. Reject them before dropping comment-only pieces.
  if (readings.length !== 1 || /\/\*m?!|(?:^|;)\s*delimiter\b/im.test(readings[0]))
    return "unknown";
  const { statements, consistentSplit } = prepareSqlBatch(sql, dialect);
  if (!consistentSplit || !statements.length || (single && statements.length !== 1))
    return "unknown";

  let result: StatementClass = "read";
  for (const statement of dropCommentOnlyStatements(statements, dialect)) {
    const facts = omni.inspect(dialect, statement);
    if (!facts) return "unknown";
    const next = classifyFacts(facts, dialect);
    if (next === "unknown") return next;
    result = stricterClass(result, next);
  }
  return result;
}
