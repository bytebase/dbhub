import { describe, expect, it, vi } from "vitest";
import { getStoredProcedureDetail, type MySQLFamilyQuery } from "../mysql-family-introspection.js";

describe("MySQL and MariaDB routine details", () => {
  // Pooled connections can have different default databases. A function and
  // procedure can also share a name in the same database.
  it.each([
    [undefined, "shop", "PROCEDURE", "Create Procedure"],
    ["bank", "bank", "FUNCTION", "Create Function"],
  ] as const)("uses the resolved schema and type for %s", async (schema, database, type, column) => {
    const query = vi.fn<MySQLFamilyQuery>()
      .mockResolvedValueOnce([{ ROUTINE_SCHEMA: database, ROUTINE_NAME: "save_item", ROUTINE_TYPE: type }])
      .mockResolvedValueOnce([{ parameter: "id IN int" }])
      .mockResolvedValueOnce([{ [column]: "full definition" }]);

    const detail = await getStoredProcedureDetail(query, "save_item", schema);

    expect(query.mock.calls[0][1]).toEqual(schema ? [schema, "save_item"] : ["save_item"]);
    expect(query.mock.calls[1][1]).toEqual([database, "save_item", type]);
    expect(query.mock.calls[2][0]).toBe(`SHOW CREATE ${type} \`${database}\`.\`save_item\``);
    expect(detail).toMatchObject({ parameter_list: "id IN int", definition: "full definition" });
  });

  it("keeps the selected routine's definition when SHOW CREATE returns no text", async () => {
    const query = vi.fn<MySQLFamilyQuery>()
      .mockResolvedValueOnce([{
        ROUTINE_SCHEMA: "shop", ROUTINE_NAME: "price", ROUTINE_TYPE: "FUNCTION", ROUTINE_DEFINITION: "RETURN 1",
      }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ "Create Function": null }]);

    expect(await getStoredProcedureDetail(query, "price")).toMatchObject({ definition: "RETURN 1" });
    expect(query).toHaveBeenCalledTimes(3);
  });
});
