import { isDeepStrictEqual } from "node:util";
import type {
  CustomToolConfig,
  SourceConfig,
  TomlConfig,
  ToolConfig,
  UnvalidatedToolConfig,
} from "../types/config.js";
import { builtinToolNames, defaultBuiltinTools, isBuiltinToolName, needsPrincipal } from "./builtin-tools.js";
import { validateCustomParameters } from "./custom-tool-parameters.js";
import { isSqlConnectorType, type ConnectorType } from "../connectors/interface.js";
import { resolveSourceType } from "../utils/dsn-obfuscate.js";
import { validatePlaceholders } from "../utils/parameter-mapper.js";
import { exposedBuiltinToolName } from "../utils/normalize-id.js";
import type { ToolDefinition } from "./index.js";

export class ToolRegistry {
  private readonly sourceTypes: ReadonlyMap<string, ConnectorType>;
  private readonly toolsBySource = new Map<string, ToolConfig[]>();
  private allDefinitions: readonly ToolDefinition[] = [];
  private readonly definitionsBySource = new Map<string, ToolDefinition[]>();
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
    // Reload validates the incoming configuration before any new source connects.
    this.sourceTypes = new Map(config.sources.map((source) => {
      const type = resolveSourceType(source);
      if (!type) throw new Error(`Source '${source.id}' is missing its database type`);
      return [source.id, type];
    }));
    const prior = (tool: ToolConfig) =>
      previous?.getEnabledToolConfigs(tool.source).find((held) => isDeepStrictEqual(held, tool));
    const customToolNames = new Set<string>();
    for (const tool of config.tools ?? []) {
      const held = prior(tool);
      if (!isBuiltinToolName(tool.name)) {
        // An unchanged tool was already validated for this dialect. An
        // access-only reload must work even if the parser has retired.
        if (!held || previous?.sourceTypes.get(tool.source) !== this.sourceTypes.get(tool.source)) {
          this.validateCustomTool(tool);
        }
        if (customToolNames.has(tool.name)) {
          throw new Error(`Duplicate tool name '${tool.name}'. Tool names must be unique.`);
        }
        customToolNames.add(tool.name);
      }

      const tools = this.toolsBySource.get(tool.source) ?? [];
      tools.push(held ?? tool);
      this.toolsBySource.set(tool.source, tools);
    }

    for (const [source, type] of this.sourceTypes) {
      if (!this.toolsBySource.has(source)) {
        const defaults = defaultBuiltinTools(type).map((name) => prior({ name, source }) ?? { name, source });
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

  private validateCustomTool(toolConfig: UnvalidatedToolConfig): void {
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

    const connectorType = this.sourceTypes.get(toolConfig.source);
    if (!connectorType) {
      throw new Error(
        `Tool '${toolConfig.name}' references unknown source '${toolConfig.source}'. ` +
          `Available sources: ${[...this.sourceTypes.keys()].join(", ")}`
      );
    }

    for (const builtinName of builtinToolNames) {
      if (toolConfig.name.startsWith(`${builtinName}_`)) {
        throw new Error(
          `Tool name '${toolConfig.name}' conflicts with built-in tool naming pattern. ` +
            `Custom tools cannot use names starting with: ${builtinToolNames.join(", ")}`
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
      validatePlaceholders(toolConfig.statement, toolConfig.parameters, connectorType);
    } catch (error) {
      throw new Error(`Tool '${toolConfig.name}' validation failed: ${(error as Error).message}`);
    }

    validateCustomParameters(toolConfig.name, toolConfig.parameters);
  }

  /** Index the checked definitions once per configuration, preserving registration order. */
  setDefinitions(definitions: readonly ToolDefinition[]): void {
    this.allDefinitions = definitions;
    this.definitionsBySource.clear();
    for (const definition of definitions) {
      const { sourceId } = definition;
      const group = this.definitionsBySource.get(sourceId) ?? [];
      group.push(definition);
      this.definitionsBySource.set(sourceId, group);
    }
  }

  getSourceType(sourceId: string): ConnectorType | undefined {
    return this.sourceTypes.get(sourceId);
  }

  get definitions(): readonly ToolDefinition[] {
    return this.allDefinitions;
  }

  getDefinitionsForSource(sourceId: string): readonly ToolDefinition[] {
    return this.definitionsBySource.get(sourceId) ?? [];
  }

  /** The tools that take a parameter from the principal making the call, source by source. */
  getToolsNeedingPrincipal(): CustomToolConfig[] {
    return [...this.toolsBySource.values()].flat().filter(needsPrincipal);
  }

  getEnabledToolConfigs(sourceId: string): readonly ToolConfig[] {
    return this.toolsBySource.get(sourceId) || [];
  }
}
