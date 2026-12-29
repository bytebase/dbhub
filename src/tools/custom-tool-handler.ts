/**
 * Custom Tool Handler
 * Creates MCP tool handlers for custom SQL-based tools defined in TOML config
 */

import { z } from "zod";
import { isBoundParameter, type CustomToolConfig, type ParameterConfig } from "../types/config.js";
import { mapArgumentsToArray, toDriverValues } from "../utils/parameter-mapper.js";
import {
  checkedSqlOptions,
  requireSqlDialect,
  runToolRequest,
  ToolError,
  toStatementsPayload,
  type ToolBinding,
} from "../utils/tool-handler-helpers.js";
import { resolveBoundParameter } from "../access/grants.js";
import { getPrincipalId } from "../utils/client-identifier.js";

/** Bound parameters are omitted. Reject attempts to supply them as extra keys. */
export function buildCustomToolInputSchema(parameters: ParameterConfig[] = []) {
  const schemaShape: Record<string, z.ZodTypeAny> = {};
  let strict = false;
  for (const param of parameters) {
    if (isBoundParameter(param)) {
      strict = true;
      continue;
    }
    let fieldSchema: z.ZodTypeAny;

    // Build base schema based on type
    switch (param.type) {
      case "string":
        fieldSchema = z.string().describe(param.description);
        break;
      case "integer":
        fieldSchema = z.number().int().describe(param.description);
        break;
      case "float":
        fieldSchema = z.number().describe(param.description);
        break;
      case "boolean":
        fieldSchema = z.boolean().describe(param.description);
        break;
      case "array": {
        // List string values in the published schema, as for a string parameter.
        const allowed = param.allowed_values;
        const item =
          allowed?.length && allowed.every((value) => typeof value === "string")
            ? z.enum(allowed as [string, ...string[]])
            : z.unknown();
        fieldSchema = z.array(item).describe(param.description);
        break;
      }
      default:
        throw new Error(`Unsupported parameter type: ${(param as ParameterConfig).type}`);
    }

    // Add enum constraint if allowed_values is specified
    if (param.allowed_values && param.allowed_values.length > 0) {
      if (param.type === "string") {
        fieldSchema = z.enum(param.allowed_values as [string, ...string[]]).describe(param.description);
      } else {
        // For non-string types, use refine to validate against allowed values.
        // For an array, the allowed values are those of its elements.
        fieldSchema = fieldSchema.refine(
          (val) =>
            (Array.isArray(val) ? val : [val]).every((item) =>
              param.allowed_values!.includes(item)
            ),
          {
            message: `Value must be one of: ${param.allowed_values.join(", ")}`,
          }
        );
      }
    }

    // Make field optional if it has a default value or is explicitly marked as not required
    if (param.default !== undefined || param.required === false) {
      fieldSchema = fieldSchema.optional();
    }

    schemaShape[param.name] = fieldSchema;
  }

  return strict ? z.strictObject(schemaShape) : z.object(schemaShape);
}

export function createCustomToolHandler(
  binding: ToolBinding<CustomToolConfig>,
  inputSchema = buildCustomToolInputSchema(binding.tool.parameters)
) {
  const toolConfig = binding.tool;
  return async (args: any, extra: any) => {
    let paramValues: unknown[] = [];
    // The caller is not shown what DBHub filled in.
    const shownValues = () =>
      paramValues.map((value, index) => (isBoundParameter(toolConfig.parameters![index]) ? "<bound>" : value));

    return runToolRequest(
      {
        binding,
        sql: toolConfig.statement,
        extra,
        describeError: (error) => {
          // Provide helpful error messages for common issues
          const message =
            error instanceof z.ZodError
              ? `Parameter validation failed: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
              : // Add SQL context to execution errors for debugging
                `${(error as Error).message}\n\nSQL: ${toolConfig.statement}\nParameters: ${JSON.stringify(shownValues())}`;
          return { message, code: "EXECUTION_ERROR", tracked: message };
        },
      },
      async (connect, _effectiveSourceId, attribution) => {
        // Validate before opening a lazy connection. Check the SQL template before binding values.
        const validatedArgs = inputSchema.parse(args);
        const connector = await connect();
        const dialect = requireSqlDialect(connector);
        const options = checkedSqlOptions(toolConfig, toolConfig.statement, dialect, attribution);

        // Resolve bound parameters against the grants in effect after connecting.
        const { access } = binding.manager.configIfLive ?? {};
        const principal = getPrincipalId(extra);
        paramValues = mapArgumentsToArray(toolConfig.parameters, validatedArgs, (param) => {
          const value = resolveBoundParameter(access, principal, param);
          if (value === undefined) {
            throw new ToolError(
              `Tool '${binding.name}' takes parameter '${param.name}' from a named HTTP principal, and this call has no value for it.`,
              "PRINCIPAL_REQUIRED"
            );
          }
          return value;
        });

        const result = await connector.executeSQL(
          toolConfig.statement,
          options,
          toDriverValues(toolConfig.parameters, paramValues, dialect)
        );

        return {
          statements: toStatementsPayload(result.resultSets),
          source_id: toolConfig.source,
        };
      }
    );
  };
}
