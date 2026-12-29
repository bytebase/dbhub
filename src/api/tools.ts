import { z } from "zod";
import type { Config } from "../config/live.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { isRequiredParameter } from "../tools/custom-tool-parameters.js";
import type { ToolDefinition } from "../tools/index.js";
import { isCustomToolConfig } from "../tools/builtin-tools.js";
import { isBoundParameter, type CustomToolConfig, type ParameterConfig } from "../types/config.js";
import { resolveSourceType } from "../utils/dsn-obfuscate.js";
import { findPlaceholders } from "../utils/parameter-mapper.js";
import type { components } from "./openapi.js";

type ToolParameter = components["schemas"]["ToolParameter"];
type Tool = components["schemas"]["Tool"];

// The input view keeps defaulted fields optional for callers.
function builtinParameters(schema: z.ZodObject<any>): ToolParameter[] {
  const { properties, required } = z.toJSONSchema(schema, { io: "input" });
  return Object.entries(properties ?? {}).map(([name, field]) => ({
    name,
    type: typeof field === "object" && typeof field.type === "string" ? field.type : "string",
    required: required?.includes(name) ?? false,
    description: typeof field === "object" ? field.description ?? "" : "",
  }));
}

function customParamsToToolParams(params: ParameterConfig[] | undefined): ToolParameter[] {
  return (params ?? []).map((param) =>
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
          required: isRequiredParameter(param),
          description: param.description,
        }
  );
}

function customInputs(
  toolConfig: CustomToolConfig,
  config: Config
): Pick<Tool, "parameters" | "statement" | "placeholders"> {
  const sourceType = resolveSourceType(config.sources.get(toolConfig.source)!.config);
  const parameters = customParamsToToolParams(toolConfig.parameters);
  return {
    parameters,
    statement: toolConfig.statement,
    placeholders: parameters.length && isSqlConnectorType(sourceType)
      ? findPlaceholders(toolConfig.statement, sourceType).map(({ start, end, index }) => ({
          start,
          end,
          parameter: parameters[index].name,
        }))
      : [],
  };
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
      ...(custom ? customInputs(tool, config) : { parameters: builtinParameters(metadata.inputSchema) }),
      readonly: displayReadonly(definition),
      max_rows: tool.max_rows,
    };
  });
}
