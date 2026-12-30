import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getToolsForSource } from "../../api/tools.js";
import { prepareConfig } from "../../config/prepare.js";
import type { Connector, SqlConnectorType } from "../../connectors/interface.js";
import { ConnectorManager } from "../../connectors/manager.js";
import { SQLiteConnector } from "../../connectors/sqlite/index.js";
import { requestStore } from "../../requests/index.js";
import type { CallerParameterConfig, CustomToolConfig, ParameterConfig } from "../../types/config.js";
import { createCustomTool } from "../custom-tool-handler.js";
import { buildCustomToolInputSchema } from "../custom-tool-parameters.js";
import { asPrincipal, bindTool, createMockConnector, parseToolResponse } from "./helpers.js";

const param = (
  name: string,
  type: CallerParameterConfig["type"],
  extra: Partial<CallerParameterConfig> = {}
): CallerParameterConfig => ({ name, type, description: `${name} value`, ...extra });

const id = param("id", "integer");
const actor = { name: "actor", type: "integer", from: "principal.claims.employee_id" } as const;
const caller = { name: "caller", type: "string", from: "principal.id" } as const;
const tool = { name: "get_user", source: "prod", description: "Get a user" };
const query = "SELECT * FROM users WHERE id = $1";

function setup(dialect: SqlConnectorType, statement: string, parameters?: ParameterConfig[], readonly = false) {
  const executeSQL = vi.fn<Connector["executeSQL"]>().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
  const connector = createMockConnector(dialect, tool.source, { executeSQL });
  const config: CustomToolConfig = { ...tool, statement, parameters, readonly, max_rows: 10 };
  const binding = bindTool(connector, config, { grantedTo: ["alice"], claims: { employee_id: 42 } });
  const { handler } = createCustomTool(binding);
  async function run(args: unknown, extra: unknown = {}) {
    return parseToolResponse(await handler(args, extra));
  }
  return { run, executeSQL, connect: binding.manager.connect };
}

describe("custom tool parameters", () => {
  it.each(["constructor", "toString", "hasOwnProperty"])("binds only supplied %s values", async name => {
    const parameters = [param(name, "string", { default: "fallback" })];
    const schema = buildCustomToolInputSchema(parameters);
    const published = z.toJSONSchema(schema, { io: "input" });
    expect(published.properties?.[name]).toMatchObject({ type: "string", description: `${name} value` });
    expect(published.required ?? []).not.toContain(name);
    const { run, executeSQL } = setup("postgres", "SELECT $1", parameters);
    expect((await run(schema.parse({}))).success).toBe(true);
    expect((await run(schema.parse({ [name]: "given" }))).success).toBe(true);
    expect(executeSQL.mock.calls.map(call => call[2])).toEqual([["fallback"], ["given"]]);
    expect(schema.safeParse({ [name]: 123 }).success).toBe(false);
    expect(buildCustomToolInputSchema([param(name, "string")]).safeParse({}).success).toBe(false);
  });

  it("rejects caller keys that MCP strips before the handler sees them", () => {
    expect(() => prepareConfig({
      sources: [{ id: tool.source, type: "sqlite", database: ":memory:" }],
      tools: [{ ...tool, statement: "SELECT ?", parameters: [param("__proto__", "string")] }],
    }, new ConnectorManager())).toThrow(/__proto__.*Rename the parameter/);
  });

  it.each([
    ["string", ["hello"], [123]],
    ["integer", [123], [123.45, "123"]],
    ["float", [123.45, 123], ["123.45"]],
    ["boolean", [true, false], ["true"]],
    ["array", [[], [1, 2], ["a", "b"]], ["not-array"]],
  ] as const)("requires a %s without coercion", (type, valid, invalid) => {
    const schema = buildCustomToolInputSchema([param("value", type)]);
    expect(schema.safeParse({}).success).toBe(false);
    for (const value of valid) expect(schema.safeParse({ value }).success).toBe(true);
    for (const value of invalid) expect(schema.safeParse({ value }).success).toBe(false);
  });

  it.each([
    ["string", ["a", "b"], "a", "c"],
    ["integer", [1, 2], 2, 3],
    ["float", [1.5], 1.5, 1],
    ["boolean", [false], false, true],
    ["array", ["a", "b"], ["a", "b"], ["a", "c"]],
    ["array", [1, 2], [1, 2], [[1]]],
  ] as const)("enforces %s allowed_values %j", (type, allowed, valid, invalid) => {
    const schema = buildCustomToolInputSchema([param("value", type, { allowed_values: [...allowed] })]);
    expect(schema.safeParse({ value: valid }).success).toBe(true);
    expect(schema.safeParse({ value: invalid }).success).toBe(false);
  });

  it("publishes the same required inputs to MCP and the Workbench, including string choices in MCP", () => {
    const allowed_values = ["a", "b"];
    const parameters = [
      id,
      param("status", "string", { allowed_values, default: "a" }),
      param("tags", "array", { allowed_values, required: false }),
    ];
    const config = prepareConfig({
      sources: [{ id: tool.source, type: "sqlite", database: ":memory:" }],
      tools: [{ ...tool, statement: "SELECT ?, ?, ?", parameters }],
    }, new ConnectorManager());
    const schema = z.toJSONSchema(config.tools.definitions[0].config.inputSchema, { io: "input" });
    expect(schema).toMatchObject({
      required: ["id"],
      properties: {
        id: { type: "integer", description: "id value" },
        status: { enum: allowed_values, description: "status value" },
        tags: { items: { type: "string", enum: allowed_values } },
      },
    });
    const [listed] = getToolsForSource(tool.source, config);
    expect(listed.parameters.filter((p) => p.required).map((p) => p.name)).toEqual(schema.required);
    expect(listed.parameters.map((p) => p.name)).toEqual(Object.keys(schema.properties!));
  });

  it("omits bound parameters and rejects attempts to set them before connecting", async () => {
    const parameters = [id, actor];
    const schema = z.toJSONSchema(buildCustomToolInputSchema(parameters));
    expect(schema).toMatchObject({ required: ["id"], additionalProperties: false });
    expect(JSON.stringify(schema)).not.toMatch(/actor|employee_id/);
    const { run, connect, executeSQL } = setup("postgres", "SELECT $1, $2", parameters);
    const result = await run({ id: 123, actor: 7 }, asPrincipal("alice"));
    expect(result.error).toMatch(/^Parameter validation failed: .*actor/);
    expect(connect).not.toHaveBeenCalled();
    expect(executeSQL).not.toHaveBeenCalled();
  });
});

describe("custom tool execution", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["postgres", query],
    ["mysql", "SELECT * FROM users WHERE id = ?"],
    ["mariadb", "SELECT * FROM users WHERE id = ?"],
  ] as const)("checks the %s template and sends the values, limits and tag separately", async (dialect, sql) => {
    const { run, executeSQL } = setup(dialect, sql, [id], true);
    expect(await run({ id: 7, extra: 1 })).toEqual({
      success: true, data: { source_id: "prod", statements: [{ rows: [], count: 0 }] },
    });
    expect(executeSQL).toHaveBeenCalledExactlyOnceWith(sql, {
      readonly: true, maxRows: 10, toolName: "get_user", sqlComment: "action='get_user',application='dbhub'",
    }, [7]);
  });

  const ambiguous = String.raw`SELECT * FROM users WHERE id = ? AND name = 'O\'Brien'`;
  it.each([
    ["mysql", ambiguous, "ambiguous across SQL modes"],
    ["mariadb", ambiguous, "ambiguous across SQL modes"],
    ["postgres", "DELETE FROM users WHERE id = $1", "Only read-only SQL operations are allowed"],
    ["postgres", "SELECT * FORM users WHERE id = $1", "Its statement could not be parsed as PostgreSQL"],
  ] as const)("refuses %s template %j before dispatch", async (dialect, sql, reason) => {
    const { run, executeSQL, connect } = setup(dialect, sql, [id], true);
    const result = await run({ id: 7 });
    expect(connect).not.toHaveBeenCalled();
    expect(result.code).toBe("READONLY_VIOLATION");
    expect(result.error).toContain("Tool 'get_user' cannot execute in readonly mode for source 'prod'");
    expect(result.error).toContain(reason);
    if (sql === ambiguous) expect(result.error).toContain("double embedded single quotes ('')");
    expect(result.error).not.toContain("Brien");
    expect(executeSQL).not.toHaveBeenCalled();
  });

  const note = param("note", "string", { required: false });
  const first = { ...id, default: 1 };
  const second = { ...id, default: 2 };
  it.each([
    ["postgres", "SELECT 1", undefined, {}, []],
    ["postgres", "SELECT 2", [], {}, []],
    ["postgres", "SELECT $1, $2", [first, second], {}, [1, 2]],
    ["postgres", "SELECT $1, $2", [first, second], { id: 0 }, [0, 0]],
    ["sqlserver", "EXEC dbo.ApproveOrder @OrderId = @p1, @UserId = @p2", [id, actor], { id: 123 }, [123, 42]],
    ["postgres", "SELECT approve($2, $1)", [actor, id], { id: 123 }, [42, 123]],
    ["mysql", "CALL approve(?, ?, ?)", [id, caller, note], { id: 123 }, [123, "alice", null]],
    ["postgres", "SELECT approve_all($1, $2)", [actor, caller], {}, [42, "alice"]],
  ] as const)("binds %s parameters in declaration order for %s (%#)", async (dialect, sql, params, args, expected) => {
    const { run, executeSQL } = setup(dialect, sql, params && [...params]);
    expect((await run(args, asPrincipal("alice"))).success).toBe(true);
    expect(executeSQL).toHaveBeenCalledExactlyOnceWith(sql, expect.anything(), expected);
  });

  it("rejects missing caller input before opening a lazy connection", async () => {
    const { run, connect, executeSQL } = setup("postgres", query, [id]);
    expect((await run({})).error).toMatch(/^Parameter validation failed: id:/);
    expect(connect).not.toHaveBeenCalled();
    expect(executeSQL).not.toHaveBeenCalled();
  });

  it.each([[id, second], [first, id]])("checks every required position before connecting (%#)", async (a, b) => {
    const { run, connect, executeSQL } = setup("postgres", "SELECT $1, $2", [a, b]);
    expect((await run({})).error).toMatch(/^Parameter validation failed: id:/);
    expect(connect).not.toHaveBeenCalled();
    expect(executeSQL).not.toHaveBeenCalled();
  });

  it("lists repeated inputs once and keeps the original SQL positions", () => {
    const config = prepareConfig({
      sources: [{ id: tool.source, type: "sqlite", database: ":memory:" }],
      tools: [{ ...tool, statement: "SELECT ?, ?, ?", parameters: [id, second, note] }],
    }, new ConnectorManager());
    const schema = z.toJSONSchema(config.tools.definitions[0].config.inputSchema, { io: "input" });
    expect(schema.required).toEqual(["id"]);
    const [listed] = getToolsForSource(tool.source, config);
    expect(listed.parameters.map(p => [p.name, p.required])).toEqual([["id", true], ["note", false]]);
    expect(listed.placeholders?.map(p => p.parameter)).toEqual(["id", "id", "note"]);
  });

  it("refuses a bound parameter without a principal", async () => {
    const { run, executeSQL } = setup("postgres", query, [actor]);
    expect((await run({})).code).toBe("PRINCIPAL_REQUIRED");
    expect(executeSQL).not.toHaveBeenCalled();
  });

  it("masks bound values and strips SQL tags from both the error and the trace", async () => {
    const sql = "SELECT approve($1, $2)";
    const { run, executeSQL } = setup("postgres", sql, [id, actor]);
    executeSQL.mockImplementation(async (statement, options) => {
      throw new Error(`syntax error near '${statement}\n/*${options.sqlComment}*/' at line 2`);
    });
    const trace = vi.spyOn(requestStore, "add");
    const result = await run({ id: 123 }, asPrincipal("alice"));
    const error = `syntax error near '${sql}' at line 2\n\nSQL: ${sql}\nParameters: [123,"<bound>"]`;
    expect(result).toMatchObject({ code: "EXECUTION_ERROR", error });
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ principal: "alice", success: false, error }));
  });

  it("reports connection failures without SQL context", async () => {
    const { run, executeSQL } = setup("postgres", query, [id]);
    executeSQL.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const result = await run({ id: 7 });
    expect(result).toMatchObject({ code: "SOURCE_UNREACHABLE", details: { source_id: "prod" } });
    expect(result.error).not.toContain("SQL:");
  });
});

describe("SQLite parameter types", () => {
  const connector = new SQLiteConnector();

  beforeAll(() => connector.connect("sqlite:///:memory:"));
  afterAll(() => connector.disconnect());

  const handlerFor = (config: CustomToolConfig) => createCustomTool(bindTool(connector, config)).handler;

  it("binds integers and booleans as INTEGER and whole floats as REAL", async () => {
    const handler = handlerFor({
      ...tool,
      statement: "SELECT CAST(? AS TEXT) AS zip, 34 / ? AS bucket, 34 / ? AS ratio, ? AS yes, ? AS no",
      parameters: [
        param("zip", "integer"),
        param("size", "integer", { default: 10 }),
        param("divisor", "float"),
        param("enabled", "boolean"),
        param("disabled", "boolean"),
      ],
    });
    const response = await handler({ zip: 60601, divisor: 5, enabled: true, disabled: false }, {});
    expect(parseToolResponse(response).data.statements[0].rows).toEqual([
      { zip: "60601", bucket: 3, ratio: 6.8, yes: 1, no: 0 },
    ]);
  });

  it("binds arrays as JSON text for json_each(?)", async () => {
    const handler = handlerFor({
      ...tool,
      statement:
        "WITH courses(id, name) AS (SELECT 101, 'Data Structures' UNION ALL SELECT 102, 'Operating Systems' UNION ALL SELECT 103, 'Networks') " +
        "SELECT id, name FROM courses WHERE id IN (SELECT value FROM json_each(?)) OR name IN (SELECT value FROM json_each(?))",
      parameters: [param("ids", "array"), param("names", "array")],
    });
    const response = await handler({ ids: [101, 103], names: [] }, {});
    expect(response.isError).not.toBe(true);
    expect(parseToolResponse(response).data.statements[0].rows).toEqual([
      { id: 101, name: "Data Structures" },
      { id: 103, name: "Networks" },
    ]);

    const empty = await handler({ ids: [], names: ["Networks"] }, {});
    expect(parseToolResponse(empty).data.statements[0].rows).toEqual([
      { id: 103, name: "Networks" },
    ]);
  });

  it("reports the original parameter values when a statement fails", async () => {
    const handler = handlerFor({
      ...tool,
      statement: "SELECT * FROM missing WHERE id = ? AND active = ?",
      parameters: [param("id", "integer"), param("active", "boolean")],
    });
    const response = await handler({ id: 7, active: true }, {});
    expect(parseToolResponse(response).error).toMatch(/no such table: missing[^]*Parameters: \[7,true\]/);
  });
});
