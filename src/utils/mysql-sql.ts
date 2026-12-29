import { omni, type OmniDialect, type OmniFacts } from "./omni-runtime.js";
import { stricterClass, type StatementClass } from "./statement-class.js";
import { readOnlyRules } from "./read-only-rules.js";
import { readMySQLBatch } from "./mysql-batch.js";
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

function unambiguousReading(sql: string, dialect: OmniDialect): string | undefined {
  const readings = stripCommentsAndStringsVariants(sql, dialect);
  return readings.length === 1 ? readings[0] : undefined;
}

// Only explain a denial. Recheck quoting with the scanner without invoking WASM again.
export function mysqlDenialReason(sql: string | undefined, dialect: OmniDialect): string {
  if (sql !== undefined && unambiguousReading(sql, dialect) === undefined) {
    return "Quoting is ambiguous across SQL modes. Use single-quoted strings and double embedded single quotes ('') instead of using backslash escapes.";
  }
  return "The SQL is not a supported read or could not be parsed.";
}

// Both drivers send the whole batch. Classify the statements the connector
// finds in it (readMySQLBatch), which are the same under every session mode.
export function classifyMySQL(sql: string, dialect: OmniDialect, single = false): StatementClass {
  if (Buffer.byteLength(sql) > MAX_MYSQL_BYTES || sql.includes("\0")) return "unknown";
  const reading = unambiguousReading(sql, dialect);
  if (reading === undefined) return "unknown";
  // The scanner strips safe modifier comments but preserves executable
  // ones. Reject them before dropping comment-only pieces.
  if (/\/\*m?!|(?:^|;)\s*delimiter\b/im.test(reading)) return "unknown";
  const batch = readMySQLBatch(sql, dialect);
  if (!batch || (single && batch.statements.length !== 1)) return "unknown";

  let result: StatementClass = "read";
  for (const { text, pieces } of batch.statements) {
    const facts = omni.inspect(dialect, text);
    const next = facts ? classifyFacts(facts, dialect) : "unknown";
    if (next !== "unknown") {
      result = stricterClass(result, next);
      continue;
    }

    // Omni sometimes joins statements after a column named begin or an IF()
    // inside CASE (bytebase/omni#2431, #2438). Check each scanner piece.
    if (single || pieces.length < 2) return "unknown";
    for (const piece of dropCommentOnlyStatements(pieces, dialect)) {
      const part = omni.inspect(dialect, piece);
      if (!part) return "unknown";
      result = stricterClass(result, classifyFacts(part, dialect));
      if (result === "unknown") return result;
    }
  }
  return result;
}
