import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { z } from "zod";
import { asPrincipal, bindTool, createMockConnector, parseToolResponse } from "./helpers.js";
import { buildCustomToolInputSchema, createCustomToolHandler } from "../custom-tool-handler.js";
import type { Connector } from "../../connectors/interface.js";
import { SQLiteConnector } from "../../connectors/sqlite/index.js";
import { requestStore } from "../../requests/index.js";
import type { BoundParameterConfig, CallerParameterConfig, CustomToolConfig, ParameterConfig } from "../../types/config.js";

const param = (
  name: string,
  type: CallerParameterConfig["type"],
  extra: Partial<CallerParameterConfig> = {}
): CallerParameterConfig => ({ name, type, description: `${name} value`, ...extra });

describe("Custom Tool Handler", () => {
  describe("buildCustomToolInputSchema", () => {
    it("should require a parameter without default or required=false", () => {
      const schema = buildCustomToolInputSchema([param("email", "string")]);
      expect(schema.safeParse({ email: "test@example.com" }).success).toBe(true);
      expect(schema.safeParse({}).success).toBe(false);
    });

    it.each([
      // [type, valid values, invalid values]
      ["integer", [123], [123.45 /* not an integer */, "123" /* wrong type */]],
      ["float", [123.45, 123 /* integers are valid floats */], ["123.45" /* wrong type */]],
      ["boolean", [true, false], ["true" /* wrong type */]],
      [
        "array",
        [[], [1, 2, 3], ["a", "b"]],
        ["not-array"],
      ],
    ] as const)("should build schema with %s parameter", (type, validValues, invalidValues) => {
      const schema = buildCustomToolInputSchema([param("value", type)]);

      for (const value of validValues) {
        expect(schema.safeParse({ value }).success).toBe(true);
      }
      for (const value of invalidValues) {
        expect(schema.safeParse({ value }).success).toBe(false);
      }
    });

    it.each([
      ["has default", { default: "pending" }],
      ["required=false", { required: false }],
    ])("should build schema with optional parameter (%s)", (_, extra) => {
      const schema = buildCustomToolInputSchema([param("status", "string", extra)]);

      expect(schema.safeParse({}).success).toBe(true); // Optional, so missing is ok
      expect(schema.safeParse({ status: "active" }).success).toBe(true);
    });

    it.each([
      ["string", ["pending", "active", "completed"], "invalid"],
      ["integer", [1, 2, 3], 4],
    ] as const)("enforces allowed_values for %s", (type, allowed, invalid) => {
      const schema = buildCustomToolInputSchema([param("value", type, { allowed_values: [...allowed] })]);
      for (const value of allowed) {
        expect(schema.safeParse({ value }).success).toBe(true);
      }
      expect(schema.safeParse({ value: invalid }).success).toBe(false);
    });

    it("checks each element of an array against allowed_values", () => {
      const schema = buildCustomToolInputSchema([param("value", "array", { allowed_values: ["a", "b"] })]);
      expect(schema.safeParse({ value: ["a", "b"] }).success).toBe(true);
      expect(schema.safeParse({ value: ["a", "c"] }).success).toBe(false);
      expect(z.toJSONSchema(schema).properties?.value).toMatchObject({
        items: { type: "string", enum: ["a", "b"] },
      });

      const numbers = buildCustomToolInputSchema([param("value", "array", { allowed_values: [1, 2] })]);
      expect(numbers.safeParse({ value: [1, 2] }).success).toBe(true);
      expect(numbers.safeParse({ value: [[1]] }).success).toBe(false);
    });

    it.each([
      ["undefined parameters", undefined],
      ["empty parameters array", []],
    ])("should build empty schema for %s", (_, params) => {
      const schema = buildCustomToolInputSchema(params);
      expect(schema.safeParse({}).success).toBe(true);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe("createCustomToolHandler", () => {
    const tool: CustomToolConfig = {
      name: "get_user",
      source: "prod",
      description: "Get a user",
      statement: "SELECT * FROM users WHERE id = $1",
      parameters: [param("id", "integer")],
      readonly: true,
      max_rows: 10,
    };

    const run = (executeSQL: Connector["executeSQL"]) =>
      createCustomToolHandler(bindTool(createMockConnector("postgres", tool.source, { executeSQL }), tool))(
        { id: 7 },
        {}
      );

    it.each(["mysql", "mariadb"] as const)("classifies the %s template and binds without interpolation", async (type) => {
      const executeSQL = vi.fn().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
      const connector = createMockConnector(type, tool.source, { executeSQL });
      const statement = "SELECT * FROM users WHERE id = ?";
      const handler = createCustomToolHandler(bindTool(connector, { ...tool, statement }));
      expect((await handler({ id: 7 }, {})).isError).toBeFalsy();
      expect(executeSQL).toHaveBeenCalledWith(statement, expect.objectContaining({ readonly: true }), [7]);
    });

    it.each(["mysql", "mariadb"] as const)("explains ambiguous quoting in a %s template", async (type) => {
      const connector = createMockConnector(type, tool.source);
      const statement = String.raw`SELECT * FROM users WHERE id = ? AND name = 'O\'Brien'`;
      const handler = createCustomToolHandler(bindTool(connector, { ...tool, statement }));
      const parsed = parseToolResponse(await handler({ id: 7 }, {}));
      expect(parsed.code).toBe("READONLY_VIOLATION");
      expect(parsed.error).toContain("Tool 'get_user'");
      expect(parsed.error).toContain("ambiguous across SQL modes");
      expect(parsed.error).toContain("double embedded single quotes ('')");
      expect(parsed.error).not.toContain("Brien");
      expect(connector.executeSQL).not.toHaveBeenCalled();
    });

    it.each([
      ["DELETE FROM users WHERE id = $1", "Only read-only SQL operations are allowed"],
      ["SELECT * FORM users WHERE id = $1", "Its statement could not be parsed as PostgreSQL"],
    ])("names the custom tool and source when refusing %s", async (statement, reason) => {
      const connector = createMockConnector("postgres", tool.source);
      const handler = createCustomToolHandler(bindTool(connector, { ...tool, statement }));
      const result = parseToolResponse(await handler({ id: 7 }, {}));
      expect(result.code).toBe("READONLY_VIOLATION");
      expect(result.error).toContain(`Tool 'get_user' cannot execute in readonly mode for source 'prod'. ${reason}`);
      expect(connector.executeSQL).not.toHaveBeenCalled();
    });

    it("passes the tool's name, statement tag and limits to the connector", async () => {
      const executeSQL = vi.fn().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
      const response = await run(executeSQL);

      expect(response.isError).toBeFalsy();
      expect(executeSQL).toHaveBeenCalledWith(
        tool.statement,
        {
          readonly: true,
          maxRows: 10,
          toolName: "get_user",
          sqlComment: "action='get_user',application='dbhub'",
        },
        [7]
      );
    });

    it("keeps the statement tag out of errors and the request trace", async () => {
      const executeSQL = vi.fn(async (sql: string, options: { sqlComment?: string }) => {
        throw new Error(`syntax error near '${sql}\n/*${options.sqlComment}*/' at line 2`);
      });
      const addSpy = vi.spyOn(requestStore, "add");
      const response = await run(executeSQL);

      const expected = `syntax error near '${tool.statement}' at line 2\n\nSQL: ${tool.statement}\nParameters: [7]`;
      expect(response.isError).toBe(true);
      expect(parseToolResponse(response).error).toBe(expected);
      expect(response.content[0].text).not.toMatch(/application=|\/\*action=/);
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expected }));
    });

    it("reports connection failures without SQL context", async () => {
      const error = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
      const response = await run(vi.fn().mockRejectedValue(error));
      const payload = parseToolResponse(response);

      expect(response.isError).toBe(true);
      expect(payload.code).toBe("SOURCE_UNREACHABLE");
      expect(payload.details.source_id).toBe(tool.source);
      expect(payload.error).not.toContain("SQL:");
    });
  });

  describe("parameters taken from the principal", () => {
    const actor: BoundParameterConfig = { name: "actor", type: "integer", from: "principal.claims.employee_id" };
    const caller: BoundParameterConfig = { name: "caller", type: "string", from: "principal.id" };
    const order = param("order_id", "integer");
    const toolWith = (statement: string, parameters: ParameterConfig[]): CustomToolConfig => ({
      name: "approve_order",
      source: "orders",
      description: "Approve an order",
      statement,
      parameters,
    });
    const setup = (
      type: "postgres" | "mysql" | "sqlserver",
      tool: CustomToolConfig,
      executeSQL = vi.fn().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] })
    ) => {
      const binding = bindTool(createMockConnector(type, tool.source, { executeSQL }), tool, {
        grantedTo: ["alice"],
        claims: { employee_id: 42 },
      });
      return { executeSQL, handler: createCustomToolHandler(binding) };
    };

    it.each([
      ["after the caller's", "sqlserver", "EXEC dbo.ApproveOrder @OrderId = @p1, @UserId = @p2", [order, actor], { order_id: 123 }, [123, 42]],
      ["before the caller's", "postgres", "SELECT approve($2, $1)", [actor, order], { order_id: 123 }, [42, 123]],
      ["between positional ones", "mysql", "CALL approve(?, ?, ?)", [order, caller, param("note", "string", { required: false })], { order_id: 123 }, [123, "alice", null]],
      ["with nothing from the caller", "postgres", "SELECT approve_all($1, $2)", [actor, caller], {}, [42, "alice"]],
    ] as const)("binds them in parameter order: %s", async (_name, type, statement, parameters, args, values) => {
      const tool = toolWith(statement, [...parameters]);
      const { handler, executeSQL } = setup(type, tool);

      expect(parseToolResponse(await handler(args, asPrincipal("alice"))).success).toBe(true);
      expect(executeSQL).toHaveBeenCalledWith(statement, expect.anything(), values);
    });

    it("publishes and accepts the caller's parameters only", async () => {
      const tool = toolWith("SELECT approve($1, $2)", [order, actor]);
      const schema = z.toJSONSchema(buildCustomToolInputSchema(tool.parameters));
      expect(schema).toMatchObject({
        properties: { order_id: { type: "integer" } },
        required: ["order_id"],
        additionalProperties: false,
      });
      expect(JSON.stringify(schema)).not.toMatch(/actor|employee_id/);

      const { handler, executeSQL } = setup("postgres", tool);
      const refused = parseToolResponse(await handler({ order_id: 123, actor: 7 }, asPrincipal("alice")));

      expect(refused.error).toMatch(/^Parameter validation failed: .*actor/);
      expect(executeSQL).not.toHaveBeenCalled();
    });

    it("still ignores an argument no parameter has, on a tool that needs no principal", async () => {
      const { handler, executeSQL } = setup("postgres", toolWith("SELECT approve($1)", [order]));

      expect((await handler({ order_id: 123, extra: 1 }, {})).isError).toBeFalsy();
      expect(executeSQL).toHaveBeenCalledWith(expect.anything(), expect.anything(), [123]);
    });

    it("shows a database error with the bound value masked, in the response and the trace", async () => {
      const failing = vi.fn().mockRejectedValue(new Error("Order 123 is already approved"));
      const { handler } = setup("postgres", toolWith("SELECT approve($1, $2)", [order, actor]), failing);
      const addSpy = vi.spyOn(requestStore, "add");

      const response = parseToolResponse(await handler({ order_id: 123 }, asPrincipal("alice")));

      const expected = 'Order 123 is already approved\n\nSQL: SELECT approve($1, $2)\nParameters: [123,"<bound>"]';
      expect(response).toMatchObject({ code: "EXECUTION_ERROR", error: expected });
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ principal: "alice", error: expected }));
    });

    // No such call reaches a handler: the tool is not registered for the caller.
    it("fails with PRINCIPAL_REQUIRED, and runs nothing, for a call by no principal", async () => {
      const { handler, executeSQL } = setup("postgres", toolWith("SELECT approve($1, $2)", [order, actor]));

      const response = parseToolResponse(await handler({ order_id: 123 }, {}));

      expect(response.code).toBe("PRINCIPAL_REQUIRED");
      expect(executeSQL).not.toHaveBeenCalled();
    });
  });

  describe("createCustomToolHandler parameter types on SQLite", () => {
    const connector = new SQLiteConnector();

    beforeAll(async () => {
      await connector.connect("sqlite:///:memory:");
    });

    afterAll(async () => {
      await connector.disconnect();
    });

    const tool = { name: "typed_tool", source: "app", description: "Typed parameters" };
    const handlerFor = (config: CustomToolConfig) => createCustomToolHandler(bindTool(connector, config));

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
});
