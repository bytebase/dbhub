import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { z } from "zod";
import { bindTool, createMockConnector, parseToolResponse } from "./helpers.js";
import {
  buildZodSchemaFromParameters,
  createCustomToolHandler,
} from "../custom-tool-handler.js";
import type { Connector } from "../../connectors/interface.js";
import { SQLiteConnector } from "../../connectors/sqlite/index.js";
import { requestStore } from "../../requests/index.js";
import type { CustomToolConfig, ParameterConfig } from "../../types/config.js";

// Auto-mock the connector manager so we control connection/execution behavior
vi.mock("../../connectors/manager.js");

const param = (
  name: string,
  type: ParameterConfig["type"],
  extra: Partial<ParameterConfig> = {}
): ParameterConfig => ({ name, type, description: `${name} value`, ...extra });

const zodSchemaFor = (params: ParameterConfig[] | undefined) =>
  z.object(buildZodSchemaFromParameters(params));

describe("Custom Tool Handler", () => {
  describe("buildZodSchemaFromParameters", () => {
    it("should require a parameter without default or required=false", () => {
      const schema = zodSchemaFor([param("email", "string")]);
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
      const schema = zodSchemaFor([param("value", type)]);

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
      const schema = zodSchemaFor([param("status", "string", extra)]);

      expect(schema.safeParse({}).success).toBe(true); // Optional, so missing is ok
      expect(schema.safeParse({ status: "active" }).success).toBe(true);
    });

    it.each([
      ["string", ["pending", "active", "completed"], "invalid"],
      ["integer", [1, 2, 3], 4],
    ] as const)("enforces allowed_values for %s", (type, allowed, invalid) => {
      const schema = zodSchemaFor([param("value", type, { allowed_values: [...allowed] })]);
      for (const value of allowed) {
        expect(schema.safeParse({ value }).success).toBe(true);
      }
      expect(schema.safeParse({ value: invalid }).success).toBe(false);
    });

    it("checks each element of an array against allowed_values", () => {
      const schema = zodSchemaFor([param("value", "array", { allowed_values: ["a", "b"] })]);
      expect(schema.safeParse({ value: ["a", "b"] }).success).toBe(true);
      expect(schema.safeParse({ value: ["a", "c"] }).success).toBe(false);
      expect(z.toJSONSchema(schema).properties?.value).toMatchObject({
        items: { type: "string", enum: ["a", "b"] },
      });

      const numbers = zodSchemaFor([param("value", "array", { allowed_values: [1, 2] })]);
      expect(numbers.safeParse({ value: [1, 2] }).success).toBe(true);
      expect(numbers.safeParse({ value: [[1]] }).success).toBe(false);
    });

    it.each([
      ["undefined parameters", undefined],
      ["empty parameters array", []],
    ])("should build empty schema for %s", (_, params) => {
      const schema = zodSchemaFor(params);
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
