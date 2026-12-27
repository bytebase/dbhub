import { z } from "zod";
import { readOnlyRules } from "../utils/read-only-rules.js";
import { isOmniDialect, mysqlDenialReason } from "../utils/mysql-sql.js";
import { policyFromReadonly, isReadOnlyPolicy, sqlVerdict } from "../utils/sql-access-policy.js";
import type { ExecuteSqlToolConfig } from "../types/config.js";
import {
  runToolRequest,
  requireSqlDialect,
  ToolError,
  toStatementsPayload,
  unparsedSQLReason,
  type ToolBinding,
} from "../utils/tool-handler-helpers.js";

// Schema for execute_sql tool. The raw shape stays exported for consumers
// that iterate fields (zodToParameters); the wrapped object is built once at
// module scope because createServer() runs per HTTP request and registration
// converts the schema eagerly.
export const executeSqlSchema = {
  sql: z.string().describe("SQL to execute (multiple statements separated by ;)"),
};

export const executeSqlInputSchema = z.object(executeSqlSchema);

/**
 * Create an execute_sql tool handler
 * @param binding - The tool and the source this handler is bound to
 * @returns A handler function bound to that tool and source
 */
export function createExecuteSqlToolHandler(binding: ToolBinding<ExecuteSqlToolConfig>) {
  const toolConfig = binding.tool;

  return async (args: any, extra: any) => {
    const { sql } = args as { sql: string };

    return runToolRequest(
      {
        binding,
        sql,
        extra,
      },
      async (connect, effectiveSourceId, attribution) => {
        const connector = await connect();
        const dialect = requireSqlDialect(connector);

        // Gate the SQL through the tool's access policy (compiled from the
        // per-tool readonly config; multi-statement input takes the strictest
        // statement's verdict)
        const policy = policyFromReadonly(toolConfig.readonly);
        if (sqlVerdict(policy, sql, dialect) === "deny") {
          // SQL the parser cannot read is refused too; say so, or a typo reads
          // as a blocked write.
          if (isOmniDialect(dialect)) {
            throw new ToolError(
              `Read-only mode is enabled. ${mysqlDenialReason(sql, dialect)}`,
              "READONLY_VIOLATION"
            );
          }
          const unparsed = unparsedSQLReason(sql, dialect);
          throw new ToolError(
            unparsed
              ? `Read-only mode is enabled, and this SQL could not be parsed as PostgreSQL, so it was not run: ${unparsed}`
              : `Read-only mode is enabled. Only the following SQL operations are allowed: ${readOnlyRules[dialect].keywords.join(", ")}`,
            "READONLY_VIOLATION"
          );
        }

        // Execute the SQL (single or multiple statements) if validation passed.
        // The engine-level read-only backstop derives from the same policy.
        const result = await connector.executeSQL(sql, {
          readonly: isReadOnlyPolicy(policy),
          maxRows: toolConfig.max_rows,
          ...attribution,
        });

        // Every statement in the batch gets its own entry - a single SELECT
        // (the common case) is `statements` of length 1, rather than rows
        // from different statements being merged.
        return {
          statements: toStatementsPayload(result.resultSets),
          source_id: effectiveSourceId,
          ...(result.messages && result.messages.length > 0 ? { messages: result.messages } : {}),
        };
      }
    );
  };
}
