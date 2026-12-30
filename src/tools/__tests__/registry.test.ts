import { describe, it, expect } from "vitest";
import { ToolRegistry } from "../registry.js";
import { builtinToolNames } from "../builtin-tools.js";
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
  });

  it("preserves unchanged bindings by source and name when tools move on reload", () => {
    const databases = [...sources, { id: "db2", type: "sqlite" as const }];
    const first = { name: "execute_sql", source: "db1", readonly: true } as const;
    const second = { name: "execute_sql", source: "db2" } as const;
    const previous = new ToolRegistry({ sources: databases, tools: [first, second] });
    const changed = { ...second, readonly: true };
    const next = new ToolRegistry({
      sources: databases,
      tools: [changed, { name: "search_objects", source: "db1" }, { ...first }],
    }, previous);

    expect(next.getEnabledToolConfigs("db1").map((tool) => tool.name)).toEqual(["search_objects", "execute_sql"]);
    expect(next.getToolConfig("db1", "execute_sql")).toBe(first);
    expect(next.getToolConfig("db2", "execute_sql")).toBe(changed);
    expect(next.getToolConfig("db2", "search_objects")).toBeUndefined();
  });

  it("rejects duplicate built-ins instead of overwriting the first configuration", () => {
    const tool = { name: "execute_sql", source: "db1" } as const;
    expect(() => new ToolRegistry({ sources, tools: [tool, { ...tool, readonly: true }] })).toThrow(/Duplicate tool/);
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

  describe("caller parameter settings", () => {
    function register(settings: Record<string, unknown>) {
      const param = { name: "value", description: "Value", type: "integer", ...settings } as ParameterConfig;
      return new ToolRegistry({ sources, tools: [{
        name: "lookup", source: "db1", description: "Lookup", statement: "SELECT $1", parameters: [param],
      }] });
    }

    it.each(["name", "description"])("requires a non-blank string for %s", field => {
      for (const value of [42, false, ["text"], "   "]) {
        expect(() => register({ [field]: value })).toThrow(new RegExp(`Tool 'lookup'.*non-empty string.*'${field}'`));
      }
    });

    it.each([
      [{ default: "1" }, "default must match type 'integer'"],
      [{ default: 1.5 }, "default must match type 'integer'"],
      [{ type: "array", default: "a" }, "default must match type 'array'"],
      [{ type: "float", default: NaN }, "default must match type 'float'"],
      [{ allowed_values: [1, "2"] }, "allowed_values must contain only values of type 'integer'"],
      [{ type: "string", allowed_values: [false] }, "allowed_values must contain only values of type 'string'"],
      [{ allowed_values: false }, "allowed_values must be an array"],
      [{ required: "false" }, "required must be a boolean"],
    ] as const)("rejects %j", (settings, message) => {
      expect(() => register(settings)).toThrow(`Tool 'lookup', parameter 'value': ${message}`);
    });

    it.each([
      { default: 0, allowed_values: [0, 1] },
      { type: "boolean", default: false, allowed_values: [false] },
      { type: "array", default: ["a", 2], allowed_values: ["a", 2] },
    ])("accepts %j", settings => {
      expect(() => register(settings)).not.toThrow();
    });
  });

  describe("repeated caller parameters", () => {
    const id = { name: "id", type: "integer", description: "ID" } as const;
    const register = (...parameters: ParameterConfig[]) => new ToolRegistry({ sources, tools: [{
      name: "lookup", source: "db1", description: "Lookup", statement: "SELECT $1, $2", parameters,
    }] });

    it("allows reordered choices, different defaults and optional positions", () => {
      expect(() => register(
        { ...id, allowed_values: [1, 2], default: 1 },
        { ...id, allowed_values: [2, 1, 2], default: 2, required: false },
      )).not.toThrow();
    });

    it("rejects different types and differing or missing choices in either order", () => {
      expect(() => register(id, { ...id, type: "string" })).toThrow(/parameter 'id'.*same type/);
      const restricted = { ...id, allowed_values: [1, 2] };
      for (const other of [id, { ...id, allowed_values: [2, 3] }]) {
        expect(() => register(restricted, other)).toThrow(/parameter 'id'.*same allowed_values/);
        expect(() => register(other, restricted)).toThrow(/parameter 'id'.*same allowed_values/);
      }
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

  describe("a parameter taken from the principal", () => {
    const approve = (parameter: Record<string, unknown>) => ({
      name: "approve",
      source: "db1",
      description: "Approve an order",
      statement: "SELECT approve($1)",
      parameters: [{ name: "actor", type: "string", ...parameter } as unknown as ParameterConfig],
    });
    const register = (parameter: Record<string, unknown>) => new ToolRegistry({ sources, tools: [approve(parameter)] });
    const LABEL = "Tool 'approve', parameter 'actor'";

    it.each([
      { from: "principal.id" },
      { from: "principal.claims.email" },
      { from: "principal.claims.employee_id", type: "integer" },
    ])("takes %j, and lists the tool as one that needs a principal", (parameter) => {
      expect(register(parameter).getToolsNeedingPrincipal().map((tool) => tool.name)).toEqual(["approve"]);
    });

    it("does not list a tool whose parameters all come from the caller", () => {
      expect(register({ description: "Who approves" }).getToolsNeedingPrincipal()).toEqual([]);
    });

    it.each(["principal", "principal.token", "principal.claims", "principal.claims.", "principal.claims.a-b", "principal.claims.a.b", "PRINCIPAL.ID", "", 42])(
      "rejects from = %j",
      (from) => {
        expect(() => register({ from })).toThrow(
          `${LABEL} has invalid 'from'. Use "principal.id" or "principal.claims.<name>".`
        );
      }
    );

    it.each([
      ["principal.id", "integer", "'string'"],
      ["principal.claims.employee_id", "float", "'string' or 'integer'"],
      ["principal.claims.employee_id", "array", "'string' or 'integer'"],
    ])("rejects %s as %s", (from, type, types) => {
      expect(() => register({ from, type })).toThrow(`${LABEL}: a value from "${from}" must have type ${types}`);
    });

    it.each([["description", "Who"], ["default", "alice"], ["required", false], ["allowed_values", ["alice"]]])(
      "rejects %s beside from",
      (field, value) => {
        expect(() => register({ from: "principal.id", [field]: value })).toThrow(
          `${LABEL}: '${field}' cannot be used with 'from'. A parameter with 'from' has only name, type, from.`
        );
      }
    );

    it("rejects a caller's parameter with the name of a bound one, in either order", () => {
      const bound = { name: "actor", type: "string", from: "principal.id" } as const;
      const caller = { name: "actor", type: "integer", description: "Who approves" } as const;
      const withBoth = (parameters: ParameterConfig[]) =>
        new ToolRegistry({ sources, tools: [{ ...approve({}), statement: "SELECT approve($1, $2)", parameters }] });

      for (const parameters of [[bound, caller], [caller, bound]]) {
        expect(() => withBoth(parameters)).toThrow(
          `${LABEL}: a parameter the caller supplies cannot share its name with one that has 'from'. Rename one of them.`
        );
      }
      // Files that repeat a name among the caller's own parameters load as before.
      expect(() => withBoth([caller, caller])).not.toThrow();
    });

    // Loaded as an ordinary parameter, it would let the caller choose the identity.
    it("rejects a mistyped from, as it does any field it does not know", () => {
      expect(() => register({ form: "principal.id", description: "Who approves" })).toThrow(
        `${LABEL}: unknown field 'form'. Its fields are name, type, description, required, default, allowed_values, ` +
          "or name, type, from for a value taken from the principal."
      );
    });
  });

  it.each([...builtinToolNames])(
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
