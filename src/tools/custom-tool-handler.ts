import { z } from "zod";
import { resolveBoundParameter } from "../access/grants.js";
import { isBoundParameter, type CustomToolConfig } from "../types/config.js";
import { toDriverValues } from "../utils/parameter-mapper.js";
import {
  checkedSqlOptions,
  requireSqlDialect,
  runToolRequest,
  ToolError,
  toStatementsPayload,
  type ToolBinding,
} from "../utils/tool-handler-helpers.js";
import { buildCustomToolInputSchema } from "./custom-tool-parameters.js";

export function createCustomTool(binding: ToolBinding<CustomToolConfig>) {
  const { tool, manager, name } = binding;
  const { statement: sql, parameters = [] } = tool;
  const inputSchema = buildCustomToolInputSchema(parameters);

  function handler(args: unknown, extra: unknown) {
    let values: unknown[] = [];
    function describeError(error: Error) {
      const shown = values.map((value, i) => isBoundParameter(parameters[i]) ? "<bound>" : value);
      const message = error instanceof z.ZodError
        ? `Parameter validation failed: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
        : `${error.message}\n\nSQL: ${sql}\nParameters: ${JSON.stringify(shown)}`;
      return { message, code: "EXECUTION_ERROR", tracked: message };
    }

    return runToolRequest({ binding, sql, extra, describeError }, async ({ connect, sourceId, attribution, principal }) => {
      // Validate before opening a lazy connection, then use the grants in effect after connecting.
      const input = inputSchema.parse(args);
      const dialect = requireSqlDialect(binding.source);
      const options = checkedSqlOptions(tool, sql, dialect, attribution);
      const connector = await connect();
      const access = manager.configIfLive?.access;
      values = parameters.map((param) => {
        if (!isBoundParameter(param)) {
          // The schema checks required inputs. Defaults belong to individual SQL positions.
          const value = Object.prototype.hasOwnProperty.call(input, param.name) ? input[param.name] : undefined;
          return value ?? param.default ?? null;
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
