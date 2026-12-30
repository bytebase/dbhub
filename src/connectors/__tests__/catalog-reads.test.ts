import { describe, expect, it, vi } from "vitest";
import { readCatalog, type CatalogQuery, type CatalogRow, type CatalogRunner } from "../catalog-reads.js";

const names = {
  sql: ({ schema, inNames }: { schema: string; inNames: string }) => `SELECT ${schema} ${inNames}`,
  value: (row: CatalogRow): string => row.name,
};

function runnerFor(rows: CatalogRow[], fold?: (name: string) => string) {
  const run = vi.fn<CatalogRunner["run"]>().mockResolvedValue(rows);
  return { run, ...(fold ? { fold } : {}) };
}

describe("readCatalog", () => {
  it("returns an empty map for no names without a query", async () => {
    const runner = runnerFor([{ table_name: "users", name: "id" }]);
    const read = vi.fn();
    expect(await readCatalog(runner, names, "public", [])).toEqual(new Map());
    expect(await readCatalog(runner, { read }, "public", [])).toEqual(new Map());
    expect(runner.run).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("hands the engine its query, the schema and the names as given", async () => {
    const runner = runnerFor([]);
    await readCatalog(runner, names, "sales", ["orders", "x'y"]);
    expect(runner.run).toHaveBeenCalledExactlyOnceWith(names.sql, "sales", ["orders", "x'y"]);
    const sql: CatalogQuery = runner.run.mock.calls[0][0];
    expect(sql({ schema: "$1", inNames: "= ANY($2)" })).toBe("SELECT $1 = ANY($2)");
  });

  it("groups values by relation in the order the rows arrived", async () => {
    const runner = runnerFor([
      { table_name: "users", name: "z" },
      { table_name: "orders", name: "id" },
      { table_name: "users", name: "a" },
    ]);
    expect(await readCatalog(runner, names, "public", ["users", "orders"])).toEqual(new Map([
      ["users", ["z", "a"]], ["orders", ["id"]],
    ]));
  });

  it.each([
    ["a relation with no rows", ["users", "missing"], [["users", ["id"]]]],
    ["rows for a relation nobody asked for", ["orders", "missing"], []],
    ["a single name with no rows", ["missing"], []],
  ] as const)("leaves out %s", async (_case, requested, expected) => {
    const runner = runnerFor([{ table_name: "users", name: "id" }, { table_name: "other", name: "id" }]);
    const result = await readCatalog(runner, names, "public", requested);
    expect(result).toEqual(new Map(expected.map(([name, values]) => [name, [...values]])));
  });

  it("keys each relation by the name as requested, through the engine's folding", async () => {
    const fold = (name: string) => /[A-Z]/.test(name) ? name : name.toUpperCase();
    const runner = runnerFor([
      { table_name: "LineItems", name: "Amount" },
      { table_name: "ORDERS", name: "ID" },
    ], fold);
    expect(await readCatalog(runner, names, "sales", ["orders", "LineItems", "lineitems"])).toEqual(new Map([
      ["orders", ["ID"]], ["LineItems", ["Amount"]],
    ]));
  });

  it.each([
    ["longer than the server keeps", "t".repeat(64), "t".repeat(63)],
    ["in another casing", "Users", "users"],
  ])("keys a single name spelled %s by the caller's spelling", async (_case, requested, stored) => {
    const runner = runnerFor([{ table_name: stored, name: "id" }, { table_name: stored, name: "v" }]);
    expect(await readCatalog(runner, names, "public", [requested])).toEqual(new Map([[requested, ["id", "v"]]]));
  });

  it("does not guess when a single name matched several relations", async () => {
    const runner = runnerFor([{ table_name: "Users", name: "id" }, { table_name: "USERS", name: "id" }]);
    expect(await readCatalog(runner, names, "public", ["users"])).toEqual(new Map());
  });

  it("leaves a read that is its own function to that function", async () => {
    const runner = runnerFor([]);
    const answer = new Map([["events", ["idx"]]]);
    const read = vi.fn().mockResolvedValue(answer);
    expect(await readCatalog(runner, { read }, "logs", ["events"])).toBe(answer);
    expect(read).toHaveBeenCalledExactlyOnceWith("logs", ["events"]);
    expect(runner.run).not.toHaveBeenCalled();
  });
});
