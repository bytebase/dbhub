import { z } from "zod";
import type { BuiltinToolConfig } from "../types/config.js";
import {
  checkedSqlOptions,
  requireSqlDialect,
  runToolRequest,
  toStatementsPayload,
  type ToolBinding,
} from "../utils/tool-handler-helpers.js";

export const executeSqlInputSchema = z.object({
  sql: z.string().describe("SQL to execute (multiple statements separated by ;)"),
});

export function createExecuteSqlToolHandler(binding: ToolBinding<BuiltinToolConfig>) {
  return ({ sql }: z.infer<typeof executeSqlInputSchema>, extra: unknown) =>
    runToolRequest({ binding, sql, extra }, async ({ connect, sourceId, attribution }) => {
      const options = checkedSqlOptions(binding.tool, sql, requireSqlDialect(binding.source), attribution);
      const connector = await connect();
      const { resultSets, messages } = await connector.executeSQL(sql, options);
      return {
        statements: toStatementsPayload(resultSets),
        source_id: sourceId,
        ...(messages?.length ? { messages } : {}),
      };
    });
}
