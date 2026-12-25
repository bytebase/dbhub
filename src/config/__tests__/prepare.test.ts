import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { SourceConfig, TomlConfig } from "../../types/config.js";
import type { ToolDefinition } from "../../tools/index.js";
import { assertRegistrable, prepareConfig } from "../prepare.js";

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
  it("builds the registry and every tool definition without a live server", () => {
    const config: TomlConfig = {
      sources: [sqlite("app"), { id: "cache", type: "redis", dsn: "redis://localhost:6379/0" }],
      tools: [{ name: "execute_sql", source: "app", readonly: true }, customTool("find_row", "app")],
    };

    const prepared = prepareConfig(config);

    expect(prepared.sources).toBe(config.sources);
    expect(prepared.definitions.map(({ name, sourceId }) => [name, sourceId])).toEqual([
      ["execute_sql_app", "app"],
      ["find_row", "app"],
      ["execute_command_cache", "cache"],
      ["search_objects_cache", "cache"],
    ]);
    // Each definition carries the registry's own settings object for its tool.
    expect(prepared.definitions[0].tool).toBe(prepared.registry.getBuiltinToolConfig("execute_sql", "app"));
    expect(prepared.definitions[0].config.description).toContain("[READ-ONLY MODE]");
  });

  it("names built-in tools by the source count of the configuration it is given", () => {
    expect(prepareConfig({ sources: [sqlite("app")] }).definitions.map((d) => d.name)).toEqual([
      "execute_sql",
      "search_objects",
    ]);
  });

  // Each of these passed the loader and the registry before, and failed only
  // when the tools were registered for a client.
  describe("rejects a configuration that could not be registered", () => {
    it("two source ids that normalize to one tool name", () => {
      expect(() => prepareConfig({ sources: [sqlite("sales-eu"), sqlite("sales_eu")] })).toThrow(
        "Sources 'sales-eu' and 'sales_eu' both expose a tool named 'execute_sql_sales_eu'"
      );
    });

    it("a custom tool whose name the SDK cannot register", () => {
      expect(() =>
        prepareConfig({ sources: [sqlite("app")], tools: [customTool("constructor", "app")] })
      ).toThrow(/^Tool 'constructor' on source 'app' cannot be registered: /);
    });

    it("a network source whose settings cannot make a connection string", () => {
      const mysql: SourceConfig = { id: "m", type: "mysql", host: "localhost", database: "app", user: "root" };
      expect(() => prepareConfig({ sources: [sqlite("app"), mysql] })).toThrow("Source 'm': password is required");
    });

    // The loader rejects this one with a message about the file; without the
    // loader in front it still cannot get through.
    it("a source description that is not a string", () => {
      expect(() => prepareConfig({ sources: [sqlite("app", { description: 123 as unknown as string })] })).toThrow();
    });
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
    const { prepareConfig: prepare } = await import("../prepare.js");
    const postgres: SourceConfig = { id: "pg", type: "postgres", dsn: "postgres://user:secret@localhost:5432/app" };

    expect(() => prepare({ sources: [sqlite("local")] })).not.toThrow();
    expect(() => prepare({ sources: [sqlite("local"), postgres] })).toThrow("failed to load: wasm asset missing");
  });
});
