import { z } from "zod";
import type { Config } from "../config/live.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { customToolInputs } from "../tools/custom-tool-parameters.js";
import type { ToolDefinition } from "../tools/index.js";
import { isCustomToolConfig } from "../tools/builtin-tools.js";
import { isBoundParameter, type CustomToolConfig, type ParameterConfig } from "../types/config.js";
import { findPlaceholders } from "../utils/parameter-mapper.js";
import type { components } from "./openapi.js";

type ToolParameter = components["schemas"]["ToolParameter"];
type Tool = components["schemas"]["Tool"];

// Built-ins share schemas across sources. Convert each on the first Workbench request.
const parametersBySchema = new WeakMap<z.ZodObject<any>, ToolParameter[]>();

// The input view keeps defaulted fields optional for callers.
function builtinParameters(schema: z.ZodObject<any>): ToolParameter[] {
  const cached = parametersBySchema.get(schema);
  if (cached) return cached;

  const { properties, required } = z.toJSONSchema(schema, { io: "input" });
  const parameters = Object.entries(properties ?? {}).map(([name, field]) => ({
    name,
    type: typeof field === "object" && typeof field.type === "string" ? field.type : "string",
    required: required?.includes(name) ?? false,
    description: typeof field === "object" ? field.description ?? "" : "",
  }));
  parametersBySchema.set(schema, parameters);
  return parameters;
}

function customParamsToToolParams(params: ParameterConfig[] | undefined): ToolParameter[] {
  return customToolInputs(params).map(({ param, required }) =>
    isBoundParameter(param)
      ? {
          name: param.name,
          type: param.type,
          required: false,
          description: `Filled in by DBHub from ${param.from}`,
          from: param.from,
        }
      : {
          name: param.name,
          type: param.type,
          required,
          description: param.description,
        }
  );
}

type CustomInputs = Pick<Tool, "parameters" | "statement" | "placeholders">;

// A reload can reuse a tool's settings with a different SQL dialect. Definitions
// belong to one configuration, so the first Workbench request after reload rescans.
const inputsByDefinition = new WeakMap<ToolDefinition, CustomInputs>();

function customInputs(
  definition: ToolDefinition,
  toolConfig: CustomToolConfig,
  config: Config
): CustomInputs {
  const cached = inputsByDefinition.get(definition);
  if (cached) return cached;

  const sourceType = config.sources.get(toolConfig.source)!.type;
  const { parameters = [], statement } = toolConfig;
  const inputs = {
    parameters: customParamsToToolParams(parameters),
    statement,
    placeholders: parameters.length && isSqlConnectorType(sourceType)
      ? findPlaceholders(statement, sourceType).map(({ start, end, index }) => ({
          start,
          end,
          parameter: parameters[index].name,
        }))
      : [],
  };
  // A temporarily unavailable MySQL parser yields no offsets. Retry on the next request.
  if (!parameters.length || inputs.placeholders.length) inputsByDefinition.set(definition, inputs);
  return inputs;
}

// A custom tool's MCP hint describes its SQL. The UI shows its configured
// read-only mode, even for a SELECT that the server classifies as a read.
function displayReadonly({ tool, config }: ToolDefinition): boolean | undefined {
  return isCustomToolConfig(tool) ? tool.readonly : config.annotations.readOnlyHint || tool.readonly;
}

/** Startup needs only names and locks. Leave parameter schemas and SQL previews to the Workbench. */
export function getToolLabelsForSource(sourceId: string, config: Config): string[] {
  return config.tools.getDefinitionsForSource(sourceId).map((definition) =>
    displayReadonly(definition) ? `🔒 ${definition.name}` : definition.name
  );
}

/** The Workbench lists the same definitions that MCP registers. */
export function getToolsForSource(sourceId: string, config: Config): Tool[] {
  return config.tools.getDefinitionsForSource(sourceId).map((definition) => {
    const { name, tool, config: metadata } = definition;
    const custom = isCustomToolConfig(tool);
    return {
      kind: custom ? "custom" : tool.name,
      name,
      description: metadata.description,
      ...(custom ? customInputs(definition, tool, config) : { parameters: builtinParameters(metadata.inputSchema) }),
      readonly: displayReadonly(definition),
      max_rows: tool.max_rows,
    };
  });
}
