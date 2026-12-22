import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod";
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

  describe("createCustomToolHandler integer parameters on SQLite", () => {
    let connector: SQLiteConnector;

    beforeEach(async () => {
      connector = new SQLiteConnector();
      await connector.connect("sqlite:///:memory:", "CREATE TABLE items (code TEXT)");
      vi.mocked(ConnectorManager.ensureConnected).mockResolvedValue(undefined as any);
      vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue(connector);
    });

    afterEach(async () => {
      await connector.disconnect();
      vi.clearAllMocks();
    });

    const run = async (statement: string, type: ParameterConfig["type"], value: unknown) => {
      const res: any = await createCustomToolHandler({
        name: "items",
        source: "local",
        description: "Items",
        statement,
        parameters: [param("value", type)],
      })({ value }, {});
      return JSON.parse(res.content[0].text);
    };

    it("stores and finds an integer in a TEXT column as written", async () => {
      await run("INSERT INTO items (code) VALUES (?)", "integer", 42);

      const found = await run("SELECT code FROM items WHERE code = ?", "integer", 42);
      expect(found.data.statements[0].rows).toEqual([{ code: "42" }]);
    });

    it("keeps a whole number of a float parameter a REAL", async () => {
      const result = await run("SELECT 7 / ? AS ratio", "float", 2);
      expect(result.data.statements[0].rows).toEqual([{ ratio: 3.5 }]);
    });

    it("lists the integer in the error text", async () => {
      const result = await run("SELECT * FROM missing WHERE id = ?", "integer", 42);
      expect(result.error).toContain("no such table: missing");
      expect(result.error).toContain("Parameters: [42]");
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
      expect(JSON.parse(res.content[0].text).error).toBe(expected);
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
      const payload = JSON.parse(res.content[0].text);

      expect(res.isError).toBe(true);
      expect(payload.code).toBe("SOURCE_UNREACHABLE");
      expect(payload.details.source_id).toBe(toolConfig.source);
      // Connection failures must NOT be augmented with SQL-context debugging info
      expect(payload.error).not.toContain("SQL:");
    });
  });
});
