import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ConnectorManager } from "../../connectors/manager.js";
import { startConfig } from "../../__fixtures__/helpers.js";
import { getLiveConfig } from "../../config/live.js";
import { registerTools, type ToolFilter } from "../index.js";

// Import SQLite connector to ensure it's registered
import "../../connectors/sqlite/index.js";

/**
 * registerTools hands a server the live configuration's tools. Its filter
 * decides which of them one caller is given.
 */
describe("registerTools", () => {
  let manager: ConnectorManager;

  beforeAll(async () => {
    manager = new ConnectorManager();
    await startConfig(manager, {
      sources: [
        { id: "a", type: "sqlite", database: ":memory:" },
        { id: "b", type: "sqlite", database: ":memory:" },
      ],
      tools: [
        { name: "execute_sql", source: "a" },
        { name: "search_objects", source: "a" },
        { name: "one", source: "a", description: "The number one", statement: "SELECT 1 AS one" },
      ],
    });
  }, 30000);

  afterAll(async () => {
    await manager?.disconnect();
  });

  /** Register on a stand-in server, returning the names it was given and the handles handed back. */
  function register(allows?: ToolFilter): { names: string[]; handles: unknown[] } {
    const names: string[] = [];
    const handles = registerTools(
      {
        registerTool: (name: string) => {
          names.push(name);
          return { name };
        },
      } as any,
      allows
    );
    return { names, handles };
  }

  const EVERY_TOOL = ["execute_sql_a", "search_objects_a", "one", "execute_sql_b", "search_objects_b"];

  it("registers every tool of the live configuration when given no filter", () => {
    const { names, handles } = register();

    expect(names).toEqual(EVERY_TOOL);
    expect(names).toEqual(getLiveConfig().tools.definitions.map((definition) => definition.name));
    expect(handles).toEqual(EVERY_TOOL.map((name) => ({ name })));
  });

  it("asks the filter about each tool by its source and the name it is configured under", () => {
    const asked: Array<[string, string]> = [];
    register((sourceId, toolName) => {
      asked.push([sourceId, toolName]);
      return true;
    });

    // The built-ins are exposed as execute_sql_a and so on; a grant names them without the suffix.
    expect(asked).toEqual([
      ["a", "execute_sql"],
      ["a", "search_objects"],
      ["a", "one"],
      ["b", "execute_sql"],
      ["b", "search_objects"],
    ]);
  });

  it.each<[string, ToolFilter, string[]]>([
    [
      "one built-in of one source",
      (sourceId, toolName) => !(sourceId === "b" && toolName === "execute_sql"),
      ["execute_sql_a", "search_objects_a", "one", "search_objects_b"],
    ],
    [
      "a custom tool",
      (_sourceId, toolName) => toolName !== "one",
      ["execute_sql_a", "search_objects_a", "execute_sql_b", "search_objects_b"],
    ],
    ["a whole source", (sourceId) => sourceId !== "a", ["execute_sql_b", "search_objects_b"]],
    ["everything", () => false, []],
  ])("leaves out %s that the filter refuses, and returns handles for the rest", (_name, allows, expected) => {
    const { names, handles } = register(allows);

    expect(names).toEqual(expected);
    expect(handles).toEqual(expected.map((name) => ({ name })));
  });
});
