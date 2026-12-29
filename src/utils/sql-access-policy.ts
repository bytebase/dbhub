import type { SqlConnectorType } from "../connectors/interface.js";
import { classifyByKeywords } from "./allowed-keywords.js";
import { classifyMySQL, isOmniDialect, MAX_MYSQL_BYTES } from "./mysql-sql.js";
import { OmniError } from "./omni-runtime.js";
import { classifyPostgresSQL } from "./postgres-sql.js";
import { dropCommentOnlyStatements, splitSQLStatementVariants } from "./sql-parser.js";
import { stricterClass, type StatementClass } from "./statement-class.js";

/** Check every statement the connector could send under any supported quoting mode. */
export function classifySQL(sql: string, dialect: SqlConnectorType): StatementClass {
  if (dialect === "postgres") return classifyPostgresSQL(sql);
  if (isOmniDialect(dialect)) return classifyMySQL(sql, dialect);

  let result: StatementClass = "read";
  for (const statements of splitSQLStatementVariants(sql, dialect)) {
    for (const statement of dropCommentOnlyStatements(statements, dialect)) {
      result = stricterClass(result, classifyByKeywords(statement, dialect));
      if (result === "unknown") return result;
    }
  }
  return result;
}

/** Writable tools pass SQL through without parsing it or applying parser limits. */
export function isSqlAllowed(sql: string, dialect: SqlConnectorType, readonly: boolean | undefined): boolean {
  if (readonly !== true) return true;
  if (isOmniDialect(dialect) && Buffer.byteLength(sql) > MAX_MYSQL_BYTES) {
    throw new OmniError("Read-only SQL exceeds 100 KiB (102,400 UTF-8 bytes).", "INVALID_INPUT");
  }
  return classifySQL(sql, dialect) === "read";
}
