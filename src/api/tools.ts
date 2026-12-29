import { z } from "zod";
import type { Config } from "../config/live.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { isRequiredParameter } from "../tools/custom-tool-parameters.js";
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

function buildCustomTool(toolConfig: CustomToolConfig, config: Config): Tool {
  const sourceType = resolveSourceType(config.sources.get(toolConfig.source)!.config);
  const parameters = customParamsToToolParams(toolConfig.parameters);
  return {
    kind: "custom",
    name: toolConfig.name,
    description: toolConfig.description,
    parameters,
    statement: toolConfig.statement,
    placeholders: parameters.length && isSqlConnectorType(sourceType)
      ? findPlaceholders(toolConfig.statement, sourceType).map(({ start, end, index }) => ({
          start,
          end,
          parameter: parameters[index].name,
        }))
      : [],
    readonly: toolConfig.readonly,
    max_rows: toolConfig.max_rows,
  };
}

/** The Workbench lists the same definitions that MCP registers. */
export function getToolsForSource(sourceId: string, config: Config): Tool[] {
  return config.tools.definitions
    .filter((definition) => definition.sourceId === sourceId)
    .map(({ name, tool, config: metadata }) => {
      if (isCustomToolConfig(tool)) return buildCustomTool(tool, config);
      return {
        kind: tool.name,
        name,
        description: metadata.description,
        parameters: builtinParameters(metadata.inputSchema),
        readonly: metadata.annotations.readOnlyHint || tool.readonly,
        max_rows: tool.max_rows,
      };
    });
}
