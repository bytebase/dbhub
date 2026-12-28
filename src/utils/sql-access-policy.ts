/**
 * SQL access policy: the single pipeline behind every read-only decision.
 *
 * Two stages:
 *   1. Classification (mechanical, no config): every statement gets a
 *      StatementClass, derived from the same dialect-aware rules as
 *      isReadOnlySQL.
 *   2. Policy (configured): a map from class to verdict. Today the only
 *      author of a policy is the per-tool `readonly` boolean, compiled via
 *      policyFromReadonly(); the verdict set is designed to grow a
 *      "confirm" member without changing any call site.
 *
 * Everything user-visible — the execution gate, tool annotations
 * (readOnlyHint/destructiveHint), and the engine-level read-only backstop —
 * derives from this module instead of re-interpreting the boolean.
 */

import { classifyMySQL, isOmniDialect, MAX_MYSQL_BYTES } from "./mysql-sql.js";
import { OmniError } from "./omni-runtime.js";
import { SqlConnectorType } from "../connectors/interface.js";
import { isReadOnlySQL, findSqlServerWord, hasBlockedCall } from "./allowed-keywords.js";
import { classifyPostgresSQL } from "./postgres-sql.js";
import { sqlServerDynamicSqlKeywords } from "./read-only-rules.js";
import { isOnlyComments, splitSQLStatementVariants, stripCommentsAndStringsVariants } from "./sql-parser.js";
import { stricterClass, type StatementClass } from "./statement-class.js";

export { stricterClass, type StatementClass };

/** Verdict for a class. "confirm" is the designed extension point. */
export type AccessVerdict = "allow" | "deny";

export type AccessPolicy = Record<StatementClass, AccessVerdict>;

const ddlPattern = /\b(?:create|alter|drop|truncate|rename)\b/i;
const dmlPattern = /\b(?:insert|update|delete|merge|replace\s+(?:(?:low_priority|delayed)\s+)?into)\b/i;
const grantRevokePattern = /\b(?:grant|revoke)\b/i;

function isAdminStatement(stripped: string, connectorType: SqlConnectorType): boolean {
  if (grantRevokePattern.test(stripped)) return true;
  // SQL Server's dynamic SQL is a statement of its own, not a function call.
  return connectorType === "sqlserver" && findSqlServerWord(stripped, sqlServerDynamicSqlKeywords) !== null;
}

/**
 * Compile the per-tool `readonly` boolean into a policy. This is the only
 * policy author today; richer authoring (per-class verdicts) can be added
 * without touching any consumer.
 */
export function policyFromReadonly(readonly: boolean | undefined): AccessPolicy {
  const write: AccessVerdict = readonly === true ? "deny" : "allow";
  return { read: "allow", dml: write, ddl: write, admin: write, unknown: write };
}

/** True when the policy permits nothing beyond read statements. */
export function isReadOnlyPolicy(policy: AccessPolicy): boolean {
  return (
    policy.dml === "deny" &&
    policy.ddl === "deny" &&
    policy.admin === "deny" &&
    policy.unknown === "deny"
  );
}

/**
 * PostgreSQL, MySQL and MariaDB classify the parsed statement. For other
 * dialects, reuse isReadOnlySQL and identify writes by keyword family.
 */
export function classifyStatement(sql: string, connectorType: SqlConnectorType): StatementClass {
  if (connectorType === "postgres") return classifyPostgresSQL(sql);
  if (isOmniDialect(connectorType)) return classifyMySQL(sql, connectorType, true);
  if (isReadOnlySQL(sql, connectorType)) {
    return "read";
  }
  if (hasBlockedCall(sql, connectorType)) return "admin";
  // The most privileged class named by any reading of the string syntax wins.
  const variants = stripCommentsAndStringsVariants(sql, connectorType);
  if (variants.some((stripped) => isAdminStatement(stripped, connectorType))) return "admin";
  if (variants.some((stripped) => ddlPattern.test(stripped))) return "ddl";
  if (variants.some((stripped) => dmlPattern.test(stripped))) return "dml";
  return "unknown";
}

/**
 * Classify a possibly multi-statement SQL string: the most privileged class
 * among its statements wins.
 */
export function classifySQL(sql: string, connectorType: SqlConnectorType): StatementClass {
  if (connectorType === "postgres") return classifyPostgresSQL(sql);
  if (isOmniDialect(connectorType)) return classifyMySQL(sql, connectorType);
  let strictest: StatementClass = "read";
  for (const statements of splitSQLStatementVariants(sql, connectorType)) {
    // A comment after the last `;` splits off as a piece with nothing to run.
    // When no piece holds SQL, they are all checked, and refused.
    const withSql = statements.filter((statement) => !isOnlyComments(statement, connectorType));
    for (const statement of withSql.length > 0 ? withSql : statements) {
      const cls = classifyStatement(statement, connectorType);
      strictest = stricterClass(strictest, cls);
    }
  }
  return strictest;
}

/** The policy's verdict for a (possibly multi-statement) SQL string. */
export function sqlVerdict(
  policy: AccessPolicy,
  sql: string,
  connectorType: SqlConnectorType
): AccessVerdict {
  if (isOmniDialect(connectorType)) {
    if (Object.values(policy).every((verdict) => verdict === "allow")) return "allow";
    if (Buffer.byteLength(sql) > MAX_MYSQL_BYTES) {
      throw new OmniError("Read-only SQL exceeds 100 KiB (102,400 UTF-8 bytes).", "INVALID_INPUT");
    }
  }
  return policy[classifySQL(sql, connectorType)];
}
