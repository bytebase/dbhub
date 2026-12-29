import { z } from "zod";
import { resolveBoundParameter } from "../access/grants.js";
import { isBoundParameter, type CustomToolConfig } from "../types/config.js";
import { getPrincipalId } from "../utils/client-identifier.js";
import { toDriverValues } from "../utils/parameter-mapper.js";
import {
  checkedSqlOptions,
  requireSqlDialect,
  runToolRequest,
  ToolError,
  toStatementsPayload,
  type ToolBinding,
} from "../utils/tool-handler-helpers.js";
import { buildCustomToolInputSchema, isRequiredParameter } from "./custom-tool-parameters.js";

export function createCustomTool(binding: ToolBinding<CustomToolConfig>) {
  const { tool, manager, name } = binding;
  const { statement: sql, parameters = [] } = tool;
  const inputSchema = buildCustomToolInputSchema(parameters);

  function handler(args: unknown, extra: unknown) {
    let values: unknown[] = [];
    function describeError(error: unknown) {
      const shown = values.map((value, i) => isBoundParameter(parameters[i]) ? "<bound>" : value);
      const message = error instanceof z.ZodError
        ? `Parameter validation failed: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
        : `${(error as Error).message}\n\nSQL: ${sql}\nParameters: ${JSON.stringify(shown)}`;
      return { message, code: "EXECUTION_ERROR", tracked: message };
    }

    return runToolRequest({ binding, sql, extra, describeError }, async (connect, sourceId, attribution) => {
      // Validate before opening a lazy connection, then use the grants in effect after connecting.
      const input = inputSchema.parse(args);
      const connector = await connect();
      const dialect = requireSqlDialect(connector);
      const options = checkedSqlOptions(tool, sql, dialect, attribution);
      const access = manager.configIfLive?.access;
      const principal = getPrincipalId(extra);
      values = parameters.map((param) => {
        if (!isBoundParameter(param)) {
          if (input[param.name] !== undefined) return input[param.name];
          // A repeated name can have a different default at each position.
          if (!isRequiredParameter(param)) return param.default ?? null;
          throw new Error(`Required parameter '${param.name}' is missing and has no default value.`);
        }
        const value = resolveBoundParameter(access, principal, param);
        if (value === undefined) {
          throw new ToolError(
            `Tool '${name}' takes parameter '${param.name}' from a named HTTP principal, and this call has no value for it.`,
            "PRINCIPAL_REQUIRED"
          );
        }
        return value;
      });

      const { resultSets } = await connector.executeSQL(sql, options, toDriverValues(parameters, values, dialect));
      return { statements: toStatementsPayload(resultSets), source_id: sourceId };
    });
  }

  return { inputSchema, handler };
}
