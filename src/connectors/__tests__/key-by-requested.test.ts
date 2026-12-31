import { describe, expect, it } from "vitest";
import { keyByRequested } from "../introspection-utils.js";

type Row = { table_name: string; name: string };
const name = (row: Row) => row.name;

describe("keyByRequested", () => {
  it("groups values by relation in the order the rows arrived", () => {
    const rows: Row[] = [
      { table_name: "users", name: "z" },
      { table_name: "orders", name: "id" },
      { table_name: "users", name: "a" },
    ];
    expect(keyByRequested(rows, ["users", "orders"], name)).toEqual(new Map([
      ["users", ["z", "a"]], ["orders", ["id"]],
    ]));
  });

  it.each([
    ["a relation with no rows", ["users", "missing"], [["users", ["id"]]]],
    ["rows for a relation nobody asked for", ["orders", "missing"], []],
    ["a single name with no rows", ["missing"], []],
    ["everything, for no names", [], []],
  ] as const)("leaves out %s", (_case, requested, expected) => {
    const rows: Row[] = [{ table_name: "users", name: "id" }, { table_name: "other", name: "id" }];
    expect(keyByRequested(rows, requested, name)).toEqual(
      new Map(expected.map(([relation, values]) => [relation, [...values]]))
    );
  });

  it("keys each relation by the name as requested, through the engine's folding", () => {
    const fold = (relation: string) => /[A-Z]/.test(relation) ? relation : relation.toUpperCase();
    const rows: Row[] = [{ table_name: "LineItems", name: "Amount" }, { table_name: "ORDERS", name: "ID" }];
    expect(keyByRequested(rows, ["orders", "LineItems", "lineitems"], name, fold)).toEqual(new Map([
      ["orders", ["ID"]], ["LineItems", ["Amount"]],
    ]));
  });

  it.each([
    ["longer than the server keeps", "t".repeat(64), "t".repeat(63)],
    ["in another casing", "Users", "users"],
  ])("keys a single name spelled %s by the caller's spelling", (_case, requested, stored) => {
    const rows: Row[] = [{ table_name: stored, name: "id" }, { table_name: stored, name: "v" }];
    expect(keyByRequested(rows, [requested], name)).toEqual(new Map([[requested, ["id", "v"]]]));
  });

  it("does not guess when a single name matched several relations", () => {
    const rows: Row[] = [{ table_name: "Users", name: "id" }, { table_name: "USERS", name: "id" }];
    expect(keyByRequested(rows, ["users"], name)).toEqual(new Map());
  });
});
