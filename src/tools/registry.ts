import { isDeepStrictEqual } from "node:util";
import type {
  BoundParameterConfig,
  CustomToolConfig,
  ParameterConfig,
  SourceConfig,
  TomlConfig,
  ToolConfig,
  UnvalidatedToolConfig,
} from "../types/config.js";
import {
  ALL_BUILTIN_TOOL_NAMES,
  defaultBuiltinTools,
  isBoundParameter,
  isBuiltinToolName,
  needsPrincipal,
  type BuiltinToolName,
} from "./builtin-tools.js";
import { CLAIM_NAME_PATTERN } from "../config/access-config.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { validateParameters } from "../utils/parameter-mapper.js";
import { exposedBuiltinToolName } from "../utils/normalize-id.js";
import type { ToolDefinition } from "./index.js";

const CALLER_PARAMETER_FIELDS = ["name", "type", "description", "required", "default", "allowed_values"];
const BOUND_PARAMETER_FIELDS = ["name", "type", "from"];

const PRINCIPAL_ID = "principal.id";
const CLAIM_PREFIX = "principal.claims.";

export class ToolRegistry {
  private readonly toolsBySource = new Map<string, ToolConfig[]>();
  /**
   * What each tool is registered with, in source order. Handed over by
   * prepareConfig once it has built them: building them here would import the
   * tool handlers, and the handlers import this module.
   */
  definitions: ToolDefinition[] = [];
  /**
   * Whether the configuration has one source, which is what decides if
   * built-in tool names carry a source suffix. Read from here and not from
   * the connected sources, whose number changes while a reload replaces one.
   */
  readonly isSingleSource: boolean;

  /**
   * @param previous The registry being replaced. A tool whose settings are
   * equal to one it holds keeps that object, so a call bound to the tool can
   * tell by identity that a reload left it alone.
   */
  constructor(config: TomlConfig, previous?: ToolRegistry) {
    this.isSingleSource = config.sources.length === 1;
    const keep = <T extends ToolConfig>(tool: T): T =>
      (previous?.getEnabledToolConfigs(tool.source).find((held) => isDeepStrictEqual(held, tool)) as T | undefined) ??
      tool;
    // Reload validates the incoming configuration before any new source connects.
    const sourceTypes = new Map(config.sources.map(({ id, type }) => [id, type]));
    const customToolNames = new Set<string>();
    for (const tool of config.tools ?? []) {
      if (!isBuiltinToolName(tool.name)) {
        this.validateCustomTool(tool, sourceTypes);
        if (customToolNames.has(tool.name)) {
          throw new Error(`Duplicate tool name '${tool.name}'. Tool names must be unique.`);
        }
        customToolNames.add(tool.name);
      }

      const tools = this.toolsBySource.get(tool.source) ?? [];
      tools.push(keep(tool));
      this.toolsBySource.set(tool.source, tools);
    }

    for (const [source, type] of sourceTypes) {
      if (!this.toolsBySource.has(source)) {
        const defaults = defaultBuiltinTools(type).map((name) => keep({ name, source } as ToolConfig));
        this.toolsBySource.set(source, defaults);
      }
    }

    this.assertUniqueExposedNames(config.sources);
  }

  /**
   * Built-in tools are exposed per source under the normalized source id, so
   * two ids that differ only in punctuation ('sales-eu', 'sales_eu') would
   * register two tools under one name.
   */
  private assertUniqueExposedNames(sources: SourceConfig[]): void {
    const sourceByExposedName = new Map<string, string>();
    for (const { id } of sources) {
      for (const tool of this.getEnabledToolConfigs(id)) {
        const name = isBuiltinToolName(tool.name)
          ? exposedBuiltinToolName(tool.name, id, this.isSingleSource)
          : tool.name;
        const other = sourceByExposedName.get(name);
        if (other !== undefined) {
          throw new Error(
            `Sources '${other}' and '${id}' both expose a tool named '${name}'. ` +
              `Source ids must differ in more than punctuation.`
          );
        }
        sourceByExposedName.set(name, id);
      }
    }
  }

  /**
   * A field nothing reads must not load. A mistyped `from` (`form =
   * "principal.id"`) would otherwise leave an ordinary parameter, and let the
   * caller choose the identity.
   */
  private rejectUnknownParameterFields(param: ParameterConfig, label: string): void {
    const bound = isBoundParameter(param);
    const allowed = bound ? BOUND_PARAMETER_FIELDS : CALLER_PARAMETER_FIELDS;
    const unknown = Object.keys(param).find((field) => !allowed.includes(field));
    if (unknown === undefined) return;
    throw new Error(
      bound
        ? `${label}: '${unknown}' cannot be used with 'from'. A parameter with 'from' has only ${BOUND_PARAMETER_FIELDS.join(", ")}.`
        : `${label}: unknown field '${unknown}'. Its fields are ${CALLER_PARAMETER_FIELDS.join(", ")}, ` +
          `or ${BOUND_PARAMETER_FIELDS.join(", ")} for a value taken from the principal.`
    );
  }

  private validateBoundParameter(param: BoundParameterConfig, label: string): void {
    const from: unknown = param.from;
    const isClaim =
      typeof from === "string" &&
      from.startsWith(CLAIM_PREFIX) &&
      CLAIM_NAME_PATTERN.test(from.slice(CLAIM_PREFIX.length));
    if (from !== PRINCIPAL_ID && !isClaim) {
      throw new Error(`${label} has invalid 'from'. Use "${PRINCIPAL_ID}" or "${CLAIM_PREFIX}<name>".`);
    }
    const types = isClaim ? ["string", "integer"] : ["string"];
    if (!types.includes(param.type)) {
      throw new Error(`${label}: a value from "${from}" must have type ${types.map((type) => `'${type}'`).join(" or ")}`);
    }
  }

  private validateParameter(toolName: string, param: ParameterConfig): void {
    if (!param.name?.trim()) {
      throw new Error(`Tool '${toolName}' has parameter missing 'name' field`);
    }
    const label = `Tool '${toolName}', parameter '${param.name}'`;
    this.rejectUnknownParameterFields(param, label);
    if (!param.type) {
      throw new Error(`${label} missing 'type' field`);
    }
    const validTypes = ["string", "integer", "float", "boolean", "array"];
    if (!validTypes.includes(param.type)) {
      throw new Error(`${label} has invalid type '${param.type}'. Valid types: ${validTypes.join(", ")}`);
    }
    if (isBoundParameter(param)) {
      this.validateBoundParameter(param, label);
      return;
    }
    if (!param.description?.trim()) {
      throw new Error(`${label} missing 'description' field`);
    }

    const allowed = param.allowed_values;
    if (!allowed) return;
    if (!Array.isArray(allowed)) {
      throw new Error(`${label}: allowed_values must be an array`);
    }
    if (allowed.length === 0) {
      throw new Error(`${label}: allowed_values cannot be empty`);
    }
    // An array parameter's default is checked element by element, as its arguments are.
    const defaults =
      param.type === "array" && Array.isArray(param.default) ? param.default : [param.default];
    if (param.default !== undefined && !defaults.every((value) => allowed.includes(value))) {
      throw new Error(`${label}: default value '${param.default}' is not in allowed_values: ${allowed.join(", ")}`);
    }
  }

  private validateCustomTool(toolConfig: UnvalidatedToolConfig, sourceTypes: Map<string, SourceConfig["type"]>): void {
    if (!toolConfig.name?.trim()) {
      throw new Error("Tool definition missing required field: name");
    }
    if (!toolConfig.description?.trim()) {
      throw new Error(`Tool '${toolConfig.name}' missing required field: description`);
    }
    if (!toolConfig.source?.trim()) {
      throw new Error(`Tool '${toolConfig.name}' missing required field: source`);
    }
    if (!toolConfig.statement?.trim()) {
      throw new Error(`Tool '${toolConfig.name}' missing required field: statement`);
    }

    const connectorType = sourceTypes.get(toolConfig.source);
    if (!connectorType) {
      throw new Error(
        `Tool '${toolConfig.name}' references unknown source '${toolConfig.source}'. ` +
          `Available sources: ${[...sourceTypes.keys()].join(", ")}`
      );
    }

    for (const builtinName of ALL_BUILTIN_TOOL_NAMES) {
      if (toolConfig.name.startsWith(`${builtinName}_`)) {
        throw new Error(
          `Tool name '${toolConfig.name}' conflicts with built-in tool naming pattern. ` +
            `Custom tools cannot use names starting with: ${ALL_BUILTIN_TOOL_NAMES.join(", ")}`
        );
      }
    }

    if (!isSqlConnectorType(connectorType)) {
      throw new Error(
        `Tool '${toolConfig.name}': custom tools are SQL statements and are not supported on a ${connectorType} source ('${toolConfig.source}'). ` +
          `Use execute_command.`
      );
    }

    try {
      validateParameters(toolConfig.statement, toolConfig.parameters, connectorType);
    } catch (error) {
      throw new Error(
        `Tool '${toolConfig.name}' validation failed: ${(error as Error).message}`
      );
    }

    for (const param of toolConfig.parameters ?? []) {
      this.validateParameter(toolConfig.name, param);
    }

    // The input schema would show the caller, and accept, a name that is
    // meant to be hidden.
    const parameters = toolConfig.parameters ?? [];
    const boundNames = new Set(parameters.filter(isBoundParameter).map((param) => param.name));
    const shared = parameters.find((param) => !isBoundParameter(param) && boundNames.has(param.name));
    if (shared) {
      throw new Error(
        `Tool '${toolConfig.name}', parameter '${shared.name}': a parameter the caller supplies ` +
          `cannot share its name with one that has 'from'. Rename one of them.`
      );
    }
  }

  /** The tools that take a parameter from the principal making the call, source by source. */
  getToolsNeedingPrincipal(): CustomToolConfig[] {
    return [...this.toolsBySource.values()].flat().filter(needsPrincipal);
  }

  getEnabledToolConfigs(sourceId: string): readonly ToolConfig[] {
    return this.toolsBySource.get(sourceId) || [];
  }

  /**
   * Get built-in tool configuration for a specific source
   * Returns undefined if tool is not enabled or not a built-in
   */
  getBuiltinToolConfig<N extends BuiltinToolName>(
    toolName: N,
    sourceId: string
  ): Extract<ToolConfig, { name: N }> | undefined {
    if (!isBuiltinToolName(toolName)) {
      return undefined;
    }
    const tools = this.getEnabledToolConfigs(sourceId);
    return tools.find((t) => t.name === toolName) as Extract<ToolConfig, { name: N }> | undefined;
  }
}
