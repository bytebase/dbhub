import { describe, it, expect, vi } from "vitest";
import { MariaDBConnector } from "../mariadb/index.js";
import { MySQLConnector } from "../mysql/index.js";

/**
 * getStoredProcedureDetail without a schema, on a pool whose connections are in
 * different databases, with no server behind it. Each query gets the next
 * connection, so DATABASE() is 'shop' in the first one and 'bank' in the second.
 */
const parameters: Record<string, string> = { shop: "id IN int", bank: "amount IN double" };

function fakePool() {
  const databases = ["shop", "bank"];
  let queries = 0;
  return (sql: string, params: unknown[] = []): Record<string, unknown>[] => {
    const current = databases[queries++ % databases.length];
    const created = /SHOW CREATE PROCEDURE `(\w+)`/.exec(sql);
    if (created) return [{ "Create Procedure": `procedure of ${created[1]}` }];
    if (/SELECT DATABASE\(\)/.test(sql)) return [{ DB: current }];
    const schema = sql.includes("DATABASE()") ? current : (params[0] as string);
    if (sql.includes("INFORMATION_SCHEMA.PARAMETERS")) return [{ parameter: parameters[schema] }];
    return [
      {
        routine_schema: schema,
        procedure_name: "save_item",
        procedure_type: "procedure",
        routine_type: "procedure",
        ROUTINE_DEFINITION: null,
      },
    ];
  };
}

describe.each([
  { name: "MySQLConnector", create: () => new MySQLConnector(), wrap: (rows: unknown) => [rows, []] },
  { name: "MariaDBConnector", create: () => new MariaDBConnector(), wrap: (rows: unknown) => rows },
])("getStoredProcedureDetail on $name", ({ create, wrap }) => {
  it.each([
    { asked: undefined, found: "shop" },
    { asked: "bank", found: "bank" },
  ])("describes one routine when asked for schema $asked", async ({ asked, found }) => {
    const connector = create();
    const answer = fakePool();
    (connector as unknown as { pool: unknown }).pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => wrap(answer(sql, params))),
    };

    const detail = await connector.getStoredProcedureDetail("save_item", asked);

    expect(detail.parameter_list).toBe(parameters[found]);
    expect(detail.definition).toBe(`procedure of ${found}`);
  });
});
