import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { z } from "zod";
import { parseToolResponse } from "./helpers.js";
import {
  buildZodSchemaFromParameters,
  createCustomToolHandler,
} from "../custom-tool-handler.js";
import { ConnectorManager } from "../../connectors/manager.js";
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

    it("should build schema with allowed_values for string", () => {
      const schema = zodSchemaFor([
        param("status", "string", { allowed_values: ["pending", "active", "completed"] }),
      ]);

      expect(schema.safeParse({ status: "pending" }).success).toBe(true);
      expect(schema.safeParse({ status: "active" }).success).toBe(true);
      expect(schema.safeParse({ status: "invalid" }).success).toBe(false);
    });

    it("should build schema with allowed_values for integer", () => {
      const schema = zodSchemaFor([param("priority", "integer", { allowed_values: [1, 2, 3] })]);

      expect(schema.safeParse({ priority: 1 }).success).toBe(true);
      expect(schema.safeParse({ priority: 2 }).success).toBe(true);
      expect(schema.safeParse({ priority: 4 }).success).toBe(false);
    });

    it.each([
      ["undefined parameters", undefined],
      ["empty parameters array", []],
    ])("should build empty schema for %s", (_, params) => {
      const schema = zodSchemaFor(params);
      expect(schema.safeParse({}).success).toBe(true);
    });
  });

  describe("createCustomToolHandler statement attribution", () => {
    afterEach(() => {
      vi.clearAllMocks();
    });

    it("passes the tool's own name and statement tag to the connector", async () => {
      const executeSQL = vi.fn().mockResolvedValue({ resultSets: [{ rows: [], rowCount: 0 }] });
      vi.mocked(ConnectorManager.ensureConnected).mockResolvedValue(undefined as any);
      vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue({
        id: "postgres",
        getId: () => "prod",
        executeSQL,
      } as any);

      const toolConfig: CustomToolConfig = {
        name: "get_user",
        source: "prod",
        description: "Get a user",
        statement: "SELECT * FROM users WHERE id = $1",
        parameters: [param("id", "integer")],
        readonly: true,
        max_rows: 10,
      };

      const res: any = await createCustomToolHandler(toolConfig)({ id: 7 }, {});

      expect(res.isError).toBeFalsy();
      expect(executeSQL).toHaveBeenCalledWith(
        toolConfig.statement,
        {
          readonly: true,
          maxRows: 10,
          toolName: "get_user",
          sqlComment: "action='get_user',application='dbhub'",
        },
        [7]
      );
    });
  });

  describe("createCustomToolHandler parameter types on SQLite", () => {
    const connector = new SQLiteConnector();

    beforeAll(async () => {
      await connector.connect("sqlite:///:memory:");
      vi.mocked(ConnectorManager.ensureConnected).mockResolvedValue(undefined as any);
      vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue(connector);
    });

    afterAll(async () => {
      vi.clearAllMocks();
      await connector.disconnect();
    });

    const tool = { name: "typed_tool", source: "app", description: "Typed parameters" };

    it("binds integers and booleans as INTEGER and whole floats as REAL", async () => {
      const handler = createCustomToolHandler({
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
      const handler = createCustomToolHandler({
        ...tool,
        statement: "SELECT * FROM missing WHERE id = ? AND active = ?",
        parameters: [param("id", "integer"), param("active", "boolean")],
      });
      const response = await handler({ id: 7, active: true }, {});
      expect(parseToolResponse(response).error).toMatch(/no such table: missing[^]*Parameters: \[7,true\]/);
    });
  });

  describe("createCustomToolHandler error text", () => {
    afterEach(() => {
      vi.clearAllMocks();
    });

    it("keeps the statement tag a driver echoes out of the error and the request trace", async () => {
      // Drivers echo the SQL they were sent, tag included.
      const executeSQL = vi.fn(async (_sql: string, options: { sqlComment?: string }) => {
        throw new Error(`syntax error near 'FORM users\n/*${options.sqlComment}*/' at line 2`);
      });
      vi.mocked(ConnectorManager.ensureConnected).mockResolvedValue(undefined as any);
      vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue({
        id: "mysql",
        getId: () => "prod",
        executeSQL,
      } as any);
      const addSpy = vi.spyOn(requestStore, "add").mockClear();

      const toolConfig: CustomToolConfig = {
        name: "list_users",
        source: "prod",
        description: "List users",
        statement: "SELECT * FORM users",
      };
      const res: any = await createCustomToolHandler(toolConfig)({}, {});

      const expected = "syntax error near 'FORM users' at line 2\n\nSQL: SELECT * FORM users\nParameters: []";
      expect(res.isError).toBe(true);
      expect(parseToolResponse(res).error).toBe(expected);
      expect(res.content[0].text).not.toMatch(/application=|\/\*action=/);
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expected }));
    });
  });

  describe("createCustomToolHandler connection error classification", () => {
    afterEach(() => {
      vi.clearAllMocks();
    });

    it("returns SOURCE_UNREACHABLE (not a SQL error) when the connector throws a network error", async () => {
      const econn: any = new Error("connect ECONNREFUSED 127.0.0.1:5432");
      econn.code = "ECONNREFUSED";

      vi.mocked(ConnectorManager.ensureConnected).mockResolvedValue(undefined as any);
      vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue({
        id: "postgres",
        getId: () => "prod",
        executeSQL: vi.fn().mockRejectedValue(econn),
      } as any);
      vi.mocked(ConnectorManager.getSourceConfig).mockReturnValue({
        id: "prod",
        type: "postgres",
      } as any);

      const toolConfig: CustomToolConfig = {
        name: "get_user",
        source: "prod",
        description: "Get users",
        statement: "SELECT * FROM users",
      };

      const handler = createCustomToolHandler(toolConfig);
      const res: any = await handler({}, {});
      const payload = parseToolResponse(res);

      expect(res.isError).toBe(true);
      expect(payload.code).toBe("SOURCE_UNREACHABLE");
      expect(payload.details.source_id).toBe(toolConfig.source);
      // Connection failures must NOT be augmented with SQL-context debugging info
      expect(payload.error).not.toContain("SQL:");
    });
  });
});
