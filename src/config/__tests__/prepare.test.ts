import { loadFixtureConfig } from "../../__fixtures__/helpers.js";
import { buildSourceDisplayInfo } from "../../utils/startup-table.js";
import { ConnectorManager } from "../../connectors/manager.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getToolLabelsForSource, getToolsForSource } from "../../api/tools.js";
import type { SourceConfig, TomlConfig } from "../../types/config.js";
import type { ToolDefinition } from "../../tools/index.js";
import { assertRegistrable, prepareConfig, sourceConfigEquals } from "../prepare.js";

const sqlite = (id: string, extra: Partial<SourceConfig> = {}): SourceConfig => ({
  id,
  type: "sqlite",
  dsn: "sqlite:///:memory:",
  ...extra,
});

const customTool = (name: string, source: string) => ({
  name,
  source,
  description: "Find a row",
  statement: "SELECT * FROM t WHERE id = ?",
  parameters: [{ name: "id", type: "integer" as const, description: "Row id" }],
});

describe("prepareConfig", () => {
  const manager = new ConnectorManager();

  it("builds the registry and every tool definition without a live server", () => {
    const config: TomlConfig = {
      sources: [sqlite("app"), { id: "cache", type: "redis", dsn: "redis://localhost:6379/0" }],
      tools: [{ name: "execute_sql", source: "app", readonly: true }, customTool("find_row", "app")],
    };

    const prepared = prepareConfig(config, manager);

    expect([...prepared.sources.values()].map((source) => source.config)).toEqual(config.sources);
    const { definitions } = prepared.tools;
    expect(definitions.map(({ name, sourceId }) => [name, sourceId])).toEqual([
      ["execute_sql_app", "app"],
      ["find_row", "app"],
      ["execute_command_cache", "cache"],
      ["search_objects_cache", "cache"],
    ]);
    // Each definition carries the registry's own settings object for its tool.
    expect(definitions[0].tool).toBe(prepared.tools.getEnabledToolConfigs("app")[0]);
    expect(definitions[0].config.description).toContain("[READ-ONLY MODE]");
  });

  it("uses the DSN scheme for startup and custom SQL even if a lazy host cannot be parsed", () => {
    const { sources } = loadFixtureConfig("lazy-malformed-host");
    const tool = { ...customTool("find_row", "partial"), statement: "SELECT $1" };
    const config = prepareConfig({ sources, tools: [tool] }, manager);

    expect(sources[0].type).toBeUndefined();
    expect(buildSourceDisplayInfo(config.sources.values(), () => [], false)[0].type).toBe("postgres");
    expect(config.tools.definitions[0].config.annotations.title).toBe("find_row (postgres)");
    expect(getToolsForSource("partial", config)[0].placeholders).toEqual([{ start: 7, end: 9, parameter: "id" }]);
  });

  it("keeps registration order and display locks for each source", () => {
    const config = prepareConfig({
      sources: [sqlite("app"), { id: "cache", type: "redis", dsn: "redis://localhost/0" }],
      tools: [
        customTool("find_row", "app"),
        { name: "search_objects", source: "app" },
        { ...customTool("lookup", "app"), readonly: true },
      ],
    }, manager);

    expect(config.tools.getDefinitionsForSource("app")).toEqual(config.tools.definitions.slice(0, 3));
    expect(config.tools.getDefinitionsForSource("cache")).toEqual(config.tools.definitions.slice(3));
    expect(config.tools.definitions[0].config.annotations.readOnlyHint).toBe(true);
    expect(getToolLabelsForSource("app", config)).toEqual(["find_row", "🔒 search_objects_app", "🔒 lookup"]);
    expect(getToolLabelsForSource("cache", config)).toEqual(["🔒 execute_command_cache", "🔒 search_objects_cache"]);
    expect(getToolsForSource("app", config).map((tool) => tool.readonly)).toEqual([undefined, true, true]);
    expect(getToolLabelsForSource("missing", config)).toEqual([]);
    expect(getToolsForSource("missing", config)).toEqual([]);
  });

  it("reuses built-in parameters by schema while keeping source-specific settings separate", () => {
    const config = prepareConfig({
      sources: [sqlite("app"), sqlite("other")],
      tools: [
        { name: "execute_sql", source: "app", max_rows: 10 },
        { name: "execute_sql", source: "other", max_rows: 20 },
        { name: "search_objects", source: "other" },
      ],
    }, manager);
    const [app] = getToolsForSource("app", config);
    const [other, search] = getToolsForSource("other", config);
    expect(other.parameters).toBe(app.parameters);
    expect(search.parameters).not.toBe(app.parameters);
    expect([app.max_rows, other.max_rows]).toEqual([10, 20]);
  });

  it("leaves schema conversion and placeholder formatting to Workbench requests", () => {
    const config = prepareConfig({
      sources: [sqlite("app")],
      tools: [{ name: "execute_sql", source: "app" }, customTool("find_row", "app")],
    }, manager);
    const [builtin, custom] = config.tools.definitions;
    const inputSchema = builtin.config.inputSchema;
    const schema = vi.fn(() => inputSchema);
    const sql = vi.fn(() => "SELECT * FROM t WHERE id = ?");
    Object.defineProperty(builtin.config, "inputSchema", { get: schema });
    Object.defineProperty(custom.tool, "statement", { get: sql });

    expect(getToolLabelsForSource("app", config)).toEqual(["execute_sql", "find_row"]);
    expect(schema).not.toHaveBeenCalled();
    expect(sql).not.toHaveBeenCalled();
    const first = getToolsForSource("app", config);
    expect(schema).toHaveBeenCalled();
    expect(sql).toHaveBeenCalledTimes(1);
    expect(getToolsForSource("app", config)).toBe(first);
    expect(schema).toHaveBeenCalledTimes(1);
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it("refreshes Workbench descriptions for a new registry with the same source ID", () => {
    const prepare = (max_rows: number) => prepareConfig({
      sources: [sqlite("app")],
      tools: [{ name: "execute_sql", source: "app", max_rows }],
    }, manager);
    const original = getToolsForSource("app", prepare(10));
    const next = getToolsForSource("app", prepare(20));
    expect([original[0].max_rows, next[0].max_rows]).toEqual([10, 20]);
  });

  it("names built-in tools by the source count of the configuration it is given", () => {
    expect(prepareConfig({ sources: [sqlite("app")] }, manager).tools.definitions.map((d) => d.name)).toEqual([
      "execute_sql",
      "search_objects",
    ]);
  });

  it("allows matching source suffixes when the exposed tool names are distinct", () => {
    const config = prepareConfig({
      sources: [sqlite("sales-eu"), sqlite("sales_eu")],
      tools: [
        { name: "search_objects", source: "sales_eu" },
        { name: "execute_sql", source: "sales-eu" },
      ],
    }, manager);
    expect(config.tools.definitions.map(d => d.name)).toEqual(["execute_sql_sales_eu", "search_objects_sales_eu"]);
  });

  // Each of these passed the loader and the registry before, and failed only
  // when the tools were registered for a client.
  describe("rejects a configuration that could not be registered", () => {
    it("two source ids that normalize to one tool name", () => {
      expect(() => prepareConfig({ sources: [sqlite("sales-eu"), sqlite("sales_eu")] }, manager)).toThrow(
        "Sources 'sales-eu' and 'sales_eu' both expose a tool named 'execute_sql_sales_eu'"
      );
    });

    it("a custom tool whose name the SDK cannot register", () => {
      expect(() =>
        prepareConfig({ sources: [sqlite("app")], tools: [customTool("constructor", "app")] }, manager)
      ).toThrow(/^Tool 'constructor' on source 'app' cannot be registered: /);
    });

    it("a network source whose settings cannot make a connection string", () => {
      const mysql: SourceConfig = { id: "m", type: "mysql", host: "localhost", database: "app", user: "root" };
      expect(() => prepareConfig({ sources: [sqlite("app"), mysql] }, manager)).toThrow("Source 'm': password is required");
    });

    it("a tool that takes a parameter from the principal, in a file with no principal", () => {
      const whoami = {
        name: "whoami",
        source: "app",
        description: "The caller",
        statement: "SELECT ?",
        parameters: [{ name: "caller", type: "string" as const, from: "principal.id" as const }],
      };

      expect(() => prepareConfig({ sources: [sqlite("app")], tools: [whoami] }, manager)).toThrow(
        "Tool 'whoami' on source 'app' takes a parameter from the principal, but the file has no [[principals]]"
      );
    });

    // The loader rejects this one with a message about the file; without the
    // loader in front it still cannot get through.
    it("a source description that is not a string", () => {
      expect(() => prepareConfig({ sources: [sqlite("app", { description: 123 as unknown as string })] }, manager)).toThrow();
    });
  });
});

describe("sourceConfigEquals", () => {
  it("ignores the read-only marker on an in-memory DuckDB source, so a reload keeps its data", () => {
    const memory: SourceConfig = { id: "m", type: "duckdb", dsn: "duckdb:///:memory:" };
    expect(sourceConfigEquals(memory, { ...memory, tools_read_only: true })).toBe(true);
    const file: SourceConfig = { id: "f", type: "duckdb", dsn: "duckdb:///tmp/x.duckdb" };
    expect(sourceConfigEquals(file, { ...file, tools_read_only: true })).toBe(false);
  });

  it("ignores key order and undefined fields", () => {
    expect(sourceConfigEquals(
      { id: "x", type: "postgres", dsn: "postgres://h/d", lazy: undefined },
      { type: "postgres", id: "x", dsn: "postgres://h/d" },
    )).toBe(true);
  });

  it("detects a changed field", () => {
    expect(sourceConfigEquals(
      { id: "x", type: "postgres", dsn: "postgres://h/d" },
      { id: "x", type: "postgres", dsn: "postgres://h/d", query_timeout: 5 },
    )).toBe(false);
  });

  // A bigint cannot go through JSON.stringify, so the comparison must not use it.
  it("compares session values by value and type, including bigint", () => {
    const source = (x: number | bigint) => ({ id: "x", type: "mysql" as const, session: { x } });
    const big = 9223372036854775807n;
    expect(sourceConfigEquals(source(big), source(big))).toBe(true);
    expect(sourceConfigEquals(source(big), source(big - 1n))).toBe(false);
    expect(sourceConfigEquals(source(5n), source(5))).toBe(false);
  });
});

// The checks in front (loader, registry) would hide whether this one works,
// and it is the one that cannot drift from what registration does.
describe("assertRegistrable", () => {
  const definition = (name: string, sourceId: string): ToolDefinition => ({
    name,
    sourceId,
    tool: { name: "search_objects", source: sourceId },
    config: { description: "d", inputSchema: z.object({}), annotations: {} },
    handler: async () => ({ content: [] }),
  });

  it("accepts definitions with distinct names", () => {
    expect(() => assertRegistrable([definition("a", "one"), definition("b", "two")])).not.toThrow();
  });

  it("rejects two definitions of one name, naming the tool and its source", () => {
    expect(() => assertRegistrable([definition("a", "one"), definition("a", "two")])).toThrow(
      /^Tool 'a' on source 'two' cannot be registered: /
    );
  });
});

describe("prepareConfig without the PostgreSQL parser", () => {
  afterEach(() => {
    vi.doUnmock("libpg-query");
    vi.resetModules();
  });

  it("rejects a PostgreSQL source, and no other", async () => {
    vi.resetModules();
    vi.doMock("libpg-query", () => ({
      loadModule: () => Promise.reject(new Error("wasm asset missing")),
    }));
    const manager = new ConnectorManager();
    const { prepareConfig: prepare } = await import("../prepare.js");
    const postgres: SourceConfig = { id: "pg", type: "postgres", dsn: "postgres://user:secret@localhost:5432/app" };

    expect(() => prepare({ sources: [sqlite("local")] }, manager)).not.toThrow();
    expect(() => prepare({ sources: [sqlite("local"), postgres] }, manager)).toThrow("failed to load: wasm asset missing");
  });
});
