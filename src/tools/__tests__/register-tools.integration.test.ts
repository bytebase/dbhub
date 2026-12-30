import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ConnectorManager } from "../../connectors/manager.js";
import { registerTools } from "../index.js";

/**
 * registerTools hands a server the tools of the live configuration that one
 * caller has.
 */
describe("registerTools", () => {
  let manager: ConnectorManager;

  beforeAll(async () => {
    manager = new ConnectorManager();
    await manager.start({
      sources: [
        { id: "a", type: "sqlite", database: ":memory:" },
        { id: "b", type: "sqlite", database: ":memory:" },
      ],
      tools: [
        { name: "execute_sql", source: "a" },
        { name: "search_objects", source: "a" },
        { name: "one", source: "a", description: "The number one", statement: "SELECT 1 AS one" },
        {
          name: "whoami",
          source: "a",
          description: "The caller",
          statement: "SELECT ? AS caller",
          parameters: [{ name: "caller", type: "string", from: "principal.id" }],
        },
      ],
      access: {
        principals: ["alice", "bob", "carol"].map((id) => ({ id, token: `${id}-token` })),
        groups: [],
        iam: [
          { source: "a", tools: ["search_objects", "whoami"], members: ["alice"] },
          { source: "b", tools: ["execute_sql"], members: ["alice"] },
          { source: "a", tools: ["one"], members: ["bob"] },
        ],
      },
    });
  }, 30000);

  afterAll(async () => {
    await manager?.disconnect();
  });

  /** Register on a stand-in server, returning the names it was given and the handles handed back. */
  function register(principal?: string): { names: string[]; handles: unknown[] } {
    const names: string[] = [];
    const handles = registerTools(
      {
        registerTool: (name: string) => {
          names.push(name);
          return { name };
        },
      } as any,
      manager.config,
      principal
    );
    return { names, handles };
  }

  it("registers every tool for a caller that is no principal, but those that need one", () => {
    const expected = ["execute_sql_a", "search_objects_a", "one", "execute_sql_b", "search_objects_b"];
    const { names, handles } = register();

    expect(names).toEqual(expected);
    expect(handles).toEqual(expected.map((name) => ({ name })));
    // It is a tool of the configuration all the same.
    expect(manager.config.tools.definitions.map((definition) => definition.name)).toContain("whoami");
  });

  it("reuses the operator list without changing visibility for named callers", () => {
    const { tools } = manager.config;
    const visible = tools.operatorDefinitions;
    expect(visible.map(({ name }) => name)).toEqual(register().names);
    expect(register("alice").names).toContain("whoami");
    expect(register().names).not.toContain("whoami");
    expect(tools.operatorDefinitions).toBe(visible);
  });

  it("reuses named definitions only for the same grants", () => {
    const { tools, access } = manager.config;
    const visible = tools.getPrincipalDefinitions(access, "alice");
    expect(visible.map(({ name }) => name)).toEqual(register("alice").names);
    expect(tools.getPrincipalDefinitions(access, "alice")).toBe(visible);
    const revoked = { ...access!, grants: new Map([["alice", new Map()]]) };
    expect(tools.getPrincipalDefinitions(revoked, "alice")).toEqual([]);
    expect(tools.getPrincipalDefinitions(undefined, "alice")).toEqual([]);
    expect(register("alice").names).toEqual(["search_objects_a", "whoami", "execute_sql_b"]);
  });

  // The built-ins are exposed as execute_sql_a and so on; a grant names them without the suffix.
  it.each([
    ["alice", ["search_objects_a", "whoami", "execute_sql_b"]],
    ["bob", ["one"]],
    ["carol", []],
    ["nobody", []],
  ])("registers for %s only what that principal is granted", (principal, expected) => {
    const { names, handles } = register(principal);

    expect(names).toEqual(expected);
    expect(handles).toEqual(expected.map((name) => ({ name })));
  });
});
