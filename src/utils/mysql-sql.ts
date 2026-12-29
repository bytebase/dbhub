import { omni, type OmniDialect, type OmniFacts } from "./omni-runtime.js";
import { stricterClass, type StatementClass } from "./statement-class.js";
import { readOnlyRules } from "./read-only-rules.js";
import { readMySQLBatch } from "./mysql-batch.js";
import { ANSI_QUOTES, consistentReading } from "./mysql-lex.js";
export { isOmniDialect } from "./mysql-lex.js";

export const MAX_MYSQL_BYTES = 100 * 1024;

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

export function mysqlDenialReason(sql: string, dialect: OmniDialect): string {
  if (Buffer.byteLength(sql) <= MAX_MYSQL_BYTES && !consistentReading(sql, dialect)) {
    return "Quoting is ambiguous across SQL modes. Use single-quoted strings and double embedded single quotes ('') instead of using backslash escapes.";
  }
  return "The SQL is not a supported read or could not be parsed.";
}

export function classifyMySQL(sql: string, dialect: OmniDialect): StatementClass {
  if (Buffer.byteLength(sql) > MAX_MYSQL_BYTES || sql.includes("\0")) return "unknown";
  const reading = consistentReading(sql, dialect);
  if (!reading?.complete || reading.conditional || /(?:^|;)\s*delimiter\b/im.test(reading.masked))
    return "unknown";
  const batch = readMySQLBatch(sql, dialect);
  if (!batch) return "unknown";

  let result: StatementClass = "read";
  for (const { text } of batch.statements) {
    // Double quotes may name a function under ANSI_QUOTES even when every
    // mode sees the same boundaries.
    for (const mode of text.includes('"') ? [0, ANSI_QUOTES] : [0]) {
      const facts = omni.inspect(dialect, text, mode);
      // Some grammar positions require a literal (SHOW ... LIKE "x%").
      // A successful ANSI parse can tighten the policy. A syntax error
      // in that mode cannot turn a valid default-mode read into a write.
      if (!facts && mode === ANSI_QUOTES) continue;
      if (!facts) return "unknown";
      result = stricterClass(result, classifyFacts(facts, dialect));
      if (result === "unknown") return result;
    }
  }
  return result;
}
