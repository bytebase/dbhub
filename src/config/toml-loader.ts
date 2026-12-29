import fs from "fs";
import path from "path";
import toml from "@iarna/toml";
import type { AccessConfig, SourceConfig, TomlConfig, UnvalidatedToolConfig } from "../types/config.js";
import { parseCommandLineArgs, requireFlagValue } from "./env.js";
import { validateAccessConfig } from "./access-config.js";
import { resolveSourceType } from "../utils/dsn-obfuscate.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { SQLITE_MEMORY_PATH, parseSqliteDsnPath } from "../utils/sqlite-dsn.js";
import { builtinTools, isBuiltinToolName, toolsAreReadOnly } from "../tools/builtin-tools.js";
import { DATABASES, isSqlConnectorType } from "../connectors/databases.js";
import { buildDSNFromSource } from "./source-dsn.js";
import { resolveAndValidateSource } from "./source-validation.js";

interface LoadedConfig {
  sources: SourceConfig[];
  tools?: TomlConfig["tools"];
  access?: AccessConfig;
  source: string;
  configPath: string;
}

function configError(configPath: string, error: unknown): Error {
  return new Error(`Failed to load TOML configuration from ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
}

export function loadTomlConfig(): LoadedConfig | null {
  const configPath = resolveTomlConfigPath();
  if (!configPath) return null;
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf-8");
  } catch (error) {
    throw configError(configPath, error);
  }
  return parseTomlConfig(text, configPath);
}

export function parseTomlConfig(text: string, configPath: string): LoadedConfig {
  try {
    // Some Windows tools write a BOM, which the TOML parser rejects.
    const config = parseToml(text.replace(/^\uFEFF/, ""));
    if (!Array.isArray(config.sources)) {
      throw new Error(
        `Configuration file ${configPath}: must contain a [[sources]] array. Use [[sources]] syntax for array of tables in TOML.`
      );
    }
    if (!config.sources.length) {
      throw new Error(`Configuration file ${configPath}: sources array cannot be empty. Please define at least one source with [[sources]].`);
    }

    const { sources: rawSources, principals, ...rest } = config;
    const sources = rawSources.map((source, index) => {
      const name = typeof source?.id === "string" ? `'${source.id}'` : `#${index + 1}`;
      return interpolateEntry(source, `source ${name}`);
    });
    const { tools, groups, iam } = interpolateEnvVars(rest) as typeof rest;
    // An unset token must never make the literal placeholder a working credential.
    const resolvedPrincipals = Array.isArray(principals)
      ? principals.map((entry, index) => interpolateEntry(entry, `[[principals]] entry ${index + 1}`))
      : principals;

    const byId = new Map<string, SourceConfig>();
    const duplicates: string[] = [];
    for (const source of sources) {
      if (!source.id) {
        throw new Error(`Configuration file ${configPath}: each source must have an 'id' field. Example: [[sources]]\nid = "my_db"`);
      }
      if (byId.has(source.id)) duplicates.push(source.id);
      byId.set(source.id, source);
    }
    if (duplicates.length) {
      throw new Error(
        `Configuration file ${configPath}: duplicate source IDs found: ${duplicates.join(", ")}. Each source must have a unique 'id' field.`
      );
    }
    for (const source of sources) resolveAndValidateSource(source, configPath);
    if (tools) validateToolsConfig(tools, byId, configPath);
    const access = validateAccessConfig({ groups, iam, principals: resolvedPrincipals }, sources);

    // Reconnecting in-memory SQLite loses data. DuckDB needs this marker even
    // in memory to restrict macros, and the reload comparison accounts for it.
    for (const source of sources) {
      const fileSqlite = source.type === "sqlite" && parseSqliteDsnPath(buildDSNFromSource(source)) !== SQLITE_MEMORY_PATH;
      if ((fileSqlite || source.type === "duckdb") && toolsAreReadOnly(source.id, tools)) {
        source.tools_read_only = true;
      }
    }
    return { sources, tools, ...(access ? { access } : {}), source: path.basename(configPath), configPath };
  } catch (error) {
    throw configError(configPath, error);
  }
}

/**
 * Parse the file. A syntax error is reported by the parser's own first line:
 * what it expected, and the row and column. The parser follows that with the
 * offending line and its neighbours as they are in the file, which is left
 * out, so a mistyped `token = ...` or `password = ...` line does not reach
 * the log.
 */
function parseToml(fileContent: string): TomlConfig {
  try {
    return toml.parse(fileContent) as unknown as TomlConfig;
  } catch (error) {
    if (error instanceof Error && (error as { fromTOML?: boolean }).fromTOML === true) {
      throw new Error(error.message.split("\n")[0].replace(/:$/, ""));
    }
    throw error;
  }
}

/**
 * Resolve the path to the TOML configuration file.
 *
 * TOML config is loaded only when --config names it. Keep it that way: TOML
 * selects the database outright and cannot be combined with a DSN, so
 * discovering a file implicitly (from the working directory, say) would let
 * DBHub silently connect somewhere the user never named, and make an
 * explicitly supplied DSN look ignored for no visible reason.
 */
export function resolveTomlConfigPath(): string | null {
  // A bare `--config`, or `--config=`, otherwise resolves to the sentinel
  // "true" and surfaces as `not found: true`.
  const configValue = requireFlagValue("config", parseCommandLineArgs(), "./dbhub.toml");

  if (!configValue) return null;
  const configPath = expandHomeDir(configValue);
  if (!fs.existsSync(configPath)) {
    throw new Error(`Configuration file specified by --config flag not found: ${configPath}`);
  }
  return configPath;
}

// Collect missing names during substitution. A value from the environment may
// itself contain ${...}, and must never be expanded or checked a second time.
function interpolateEntry<T>(entry: T, label: string): T {
  const missing = new Set<string>();
  const result = interpolateEnvVars(entry, missing);
  if (missing.size) throw new Error(`${label} references unset environment variable(s): ${[...missing].join(", ")}`);
  return result as T;
}

function interpolateEnvVars(value: unknown, missing?: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}]+)\}/g, (match, name) => {
      const replacement = process.env[name];
      if (replacement === undefined) missing?.add(name);
      return replacement ?? match;
    });
  }
  if (Array.isArray(value)) return value.map(item => interpolateEnvVars(item, missing));
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateEnvVars(item, missing)]));
  }
  return value;
}

function validateToolsConfig(
  tools: UnvalidatedToolConfig[],
  sources: ReadonlyMap<string, SourceConfig>,
  configPath: string
): void {
  const prefix = `Configuration file ${configPath}:`;
  const toolSourcePairs = new Set<string>();

  for (const tool of tools) {
    if (!tool.name) {
      throw new Error(`${prefix} all tools must have a 'name' field`);
    }

    if (!tool.source) {
      throw new Error(`${prefix} tool '${tool.name}' must have a 'source' field`);
    }

    if ((tool as { members?: unknown }).members !== undefined) {
      throw new Error(
        `${prefix} tool '${tool.name}' cannot have a 'members' field. ` +
          `Grant a tool to callers with an [[iam]] rule.`
      );
    }

    const pairKey = `${tool.name}:${tool.source}`;
    if (toolSourcePairs.has(pairKey)) {
      throw new Error(`${prefix} duplicate tool configuration found for '${tool.name}' on source '${tool.source}'`);
    }
    toolSourcePairs.add(pairKey);

    const source = sources.get(tool.source);
    if (!source) {
      throw new Error(`${prefix} tool '${tool.name}' references unknown source '${tool.source}'`);
    }

    validateToolFitsSource(tool, source, configPath);

    if (tool.description !== undefined && typeof tool.description !== "string") {
      throw new Error(`${prefix} tool '${tool.name}' has invalid description. Must be a string.`);
    }

    if (isBuiltinToolName(tool.name)) {
      if (tool.description || tool.statement || tool.parameters) {
        throw new Error(`${prefix} built-in tool '${tool.name}' cannot have description, statement, or parameters fields`);
      }

      if (builtinTools[tool.name].access === "readonly" && (tool.readonly !== undefined || tool.max_rows !== undefined)) {
        throw new Error(
          `${prefix} tool '${tool.name}' cannot have readonly or max_rows fields ` +
            "(these are only valid for the execute_sql and execute_command tools)"
        );
      }
    } else if (!tool.description || !tool.statement) {
      throw new Error(`${prefix} custom tool '${tool.name}' must have 'description' and 'statement' fields`);
    }

    if (tool.max_rows !== undefined && (typeof tool.max_rows !== "number" || tool.max_rows <= 0)) {
      throw new Error(`${prefix} tool '${tool.name}' has invalid max_rows. Must be a positive integer.`);
    }

    if (tool.readonly !== undefined && typeof tool.readonly !== "boolean") {
      throw new Error(`${prefix} tool '${tool.name}' has invalid readonly. Must be a boolean (true or false).`);
    }
  }
}

/** Keep engine-specific guidance here. The tool definition decides compatibility. */
function validateToolFitsSource({ name }: UnvalidatedToolConfig, source: SourceConfig, configPath: string): void {
  const builtin = isBuiltinToolName(name);
  const type = resolveSourceType(source);
  if (!type || (builtin ? builtinTools[name].supports(type) : isSqlConnectorType(type))) return;

  const redis = type === "redis";
  const db = isSqlConnectorType(type) ? type : DATABASES[type].name;
  const prefix = `Configuration file ${configPath}: Source "${source.id}" is ${db}, which has no`;
  if (!builtin) {
    throw new Error(`${prefix} custom tools: tool '${name}' is a SQL statement. Use execute_command.`);
  }
  const message = `${prefix} ${name} tool`;
  switch (name) {
    case "execute_command":
      throw new Error(`${message}. Use execute_sql.`);
    case "execute_sql":
      throw new Error(
        `${message}. Use execute_command.\n` +
          `The DBHub bundle and plugin are configured for SQL databases. To use ${db}, run DBHub with your own configuration: https://dbhub.ai/docs/supported-databases#${type}`
      );
    case "explain_sql":
      throw new Error(redis
        ? `${message}: Redis has no query plans. Use execute_command.`
        : `${message}. Explain is itself a command: run {"explain": {"find": ...}} through execute_command.`);
    case "health_check":
      throw new Error(`${message}. Run ["INFO"] through execute_command for memory, clients and keyspace statistics.`);
    default:
      throw new Error(`${message}.`);
  }
}
