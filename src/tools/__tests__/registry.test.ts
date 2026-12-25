import { describe, it, expect } from "vitest";
import { ToolRegistry } from "../registry.js";
import { ALL_BUILTIN_TOOL_NAMES } from "../builtin-tools.js";
import type { TomlConfig, ParameterConfig } from "../../types/config.js";

const sources: TomlConfig["sources"] = [{ id: "db1", type: "postgres" }];

describe("ToolRegistry", () => {
  it("defaults a source with no [[tools]] entries to execute_sql + search_objects only", () => {
    const registry = new ToolRegistry({ sources });

    expect(registry.getEnabledToolConfigs("db1").map((t) => t.name)).toEqual(["execute_sql", "search_objects"]);
  });

  it.each([
    { name: "explain_sql", source: "db1" },
    { name: "health_check", source: "db1" },
  ] as const)("enables $name only when explicitly configured", (tool) => {
    const registry = new ToolRegistry({
      sources,
      tools: [{ name: "execute_sql", source: "db1" }, tool],
    });

    expect(registry.getEnabledToolConfigs("db1").map((t) => t.name)).toEqual(["execute_sql", tool.name]);
    expect(registry.getBuiltinToolConfig(tool.name, "db1")).toEqual(tool);
  });

  describe("custom tool statements on a postgres source", () => {
    const customTool = (statement: string, parameters?: ParameterConfig[]) =>
      ({ name: "first_tags", source: "db1", description: "First tags of an item", statement, parameters });

    it.each([
      "SELECT tags[1:2] AS first_two FROM items",
      "SELECT tags[:3] FROM items",
    ])("registers an array slice with no parameters: %j", (statement) => {
      const registry = new ToolRegistry({ sources, tools: [customTool(statement)] });

      expect(registry.getEnabledToolConfigs("db1").map((t) => t.name)).toEqual(["first_tags"]);
    });

    it("still rejects a :1 placeholder outside brackets", () => {
      const tools = [
        customTool("SELECT tags[1:2] FROM items WHERE id = :1", [
          { name: "id", type: "integer", description: "Item ID" },
        ]),
      ];

      expect(() => new ToolRegistry({ sources, tools })).toThrow(
        /Tool 'first_tags' validation failed: Invalid parameter syntax for postgres.*found colon style/
      );
    });
  });

  it("checks an array default against allowed_values element by element", () => {
    const tool = (value: string[]) => ({
      name: "by_status",
      source: "db1",
      description: "Items by status",
      statement: "SELECT * FROM items WHERE status = ANY($1)",
      parameters: [
        {
          name: "statuses",
          type: "array" as const,
          description: "Statuses",
          allowed_values: ["a", "b"],
          default: value,
        },
      ],
    });

    expect(() => new ToolRegistry({ sources, tools: [tool(["a"])] })).not.toThrow();
    expect(() => new ToolRegistry({ sources, tools: [tool(["c"])] })).toThrow(
      "is not in allowed_values"
    );
  });

  it.each([...ALL_BUILTIN_TOOL_NAMES])(
    "rejects a custom tool whose name collides with the %s naming pattern",
    (name) => {
      const tools: TomlConfig["tools"] = [
        {
          name: `${name}_extra`,
          source: "db1",
          description: `Custom tool colliding with ${name}`,
          statement: "SELECT 1",
        },
      ];

      expect(() => new ToolRegistry({ sources, tools })).toThrow("conflicts with built-in tool naming pattern");
    }
  );
});
