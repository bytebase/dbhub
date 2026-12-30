import { isDeepStrictEqual } from "node:util";
import type {
  CustomToolConfig,
  TomlConfig,
  ToolConfig,
  UnvalidatedToolConfig,
} from "../types/config.js";
import { builtinToolNames, defaultBuiltinTools, isBuiltinToolName, needsPrincipal } from "./builtin-tools.js";
import { nonEmpty } from "../config/validation.js";
import { validateCustomParameters } from "./custom-tool-parameters.js";
import { isSqlConnectorType, type ConnectorType } from "../connectors/interface.js";
import { resolveSourceType } from "../utils/dsn-obfuscate.js";
import { validatePlaceholders } from "../utils/parameter-mapper.js";
import { isGranted, type AccessState } from "../access/grants.js";
import type { ToolDefinition } from "./index.js";

export class ToolRegistry {
  private readonly placeholders = new Map<string, ReturnType<typeof validatePlaceholders>>();
  private readonly sourceTypes: ReadonlyMap<string, ConnectorType>;
  private readonly toolsBySource = new Map<string, Map<string, ToolConfig>>();
  private allDefinitions: readonly ToolDefinition[] = [];
  private operatorTools: readonly ToolDefinition[] = [];
  private readonly principalTools = new Map<ReadonlyMap<string, ReadonlySet<string>>, ToolDefinition[]>();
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
    const add = (tool: ToolConfig) => {
      const prior = previous?.getToolConfig(tool.source, tool.name);
      const held = prior && isDeepStrictEqual(prior, tool) ? prior : undefined;
      if (!isBuiltinToolName(tool.name)) {
        if (this.placeholders.has(tool.name)) {
          throw new Error(`Duplicate tool name '${tool.name}'. Tool names must be unique.`);
        }
        // Keep validated offsets on access-only reloads, even after parser failure.
        const cached = held && previous?.sourceTypes.get(tool.source) === this.sourceTypes.get(tool.source)
          ? previous?.placeholders.get(tool.name) : undefined;
        this.placeholders.set(tool.name, cached ?? this.validateCustomTool(tool));
      }

      let tools = this.toolsBySource.get(tool.source);
      if (!tools) {
        tools = new Map();
        this.toolsBySource.set(tool.source, tools);
      }
      if (tools.has(tool.name)) {
        throw new Error(`Duplicate tool '${tool.name}' on source '${tool.source}'.`);
      }
      tools.set(tool.name, held ?? tool);
    };

    for (const tool of config.tools ?? []) add(tool);
    for (const [source, type] of this.sourceTypes) {
      if (this.toolsBySource.has(source)) continue;
      for (const name of defaultBuiltinTools(type)) add({ name, source });
    }
  }

  getPlaceholders(name: string) {
    return this.placeholders.get(name) ?? [];
  }

  private validateCustomTool(toolConfig: UnvalidatedToolConfig) {
    if (!nonEmpty(toolConfig.name)) {
      throw new Error("Tool definition missing required field: name");
    }
    if (!nonEmpty(toolConfig.description)) {
      throw new Error(`Tool '${toolConfig.name}' missing required field: description`);
    }
    if (!nonEmpty(toolConfig.source)) {
      throw new Error(`Tool '${toolConfig.name}' missing required field: source`);
    }
    if (!nonEmpty(toolConfig.statement)) {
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

    let matches;
    try {
      matches = validatePlaceholders(toolConfig.statement, toolConfig.parameters, connectorType);
    } catch (error) {
      throw new Error(`Tool '${toolConfig.name}' validation failed: ${(error as Error).message}`);
    }

    validateCustomParameters(toolConfig.name, toolConfig.parameters);
    return matches;
  }

  /** Index the checked definitions once per configuration, preserving registration order. */
  setDefinitions(definitions: readonly ToolDefinition[]): void {
    this.allDefinitions = definitions;
    this.operatorTools = definitions.filter(({ tool }) => !needsPrincipal(tool));
    this.principalTools.clear();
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

  /** Operators and stdio have no principal to supply bound parameters. */
  get operatorDefinitions(): readonly ToolDefinition[] {
    return this.operatorTools;
  }

  /** Each principal has its own immutable grants map, replaced on reload. */
  getPrincipalDefinitions(access: AccessState | undefined, principal: string): readonly ToolDefinition[] {
    const grants = access?.grants.get(principal);
    if (!grants) return [];
    let visible = this.principalTools.get(grants);
    if (!visible) {
      visible = this.allDefinitions.filter(({ sourceId, tool }) => isGranted(access, principal, sourceId, tool.name));
      this.principalTools.set(grants, visible);
    }
    return visible;
  }

  getDefinitionsForSource(sourceId: string): readonly ToolDefinition[] {
    return this.definitionsBySource.get(sourceId) ?? [];
  }

  /** The tools that take a parameter from the principal making the call, source by source. */
  getToolsNeedingPrincipal(): CustomToolConfig[] {
    return [...this.toolsBySource.values()].flatMap((tools) => [...tools.values()].filter(needsPrincipal));
  }

  /** Look up the configured name, before a built-in gets its source suffix. */
  getToolConfig(sourceId: string, name: string): ToolConfig | undefined {
    return this.toolsBySource.get(sourceId)?.get(name);
  }

  getEnabledToolConfigs(sourceId: string): readonly ToolConfig[] {
    const tools = this.toolsBySource.get(sourceId);
    return tools ? [...tools.values()] : [];
  }
}
