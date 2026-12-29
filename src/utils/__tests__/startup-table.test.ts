import { describe, expect, it } from "vitest";
import { generateStartupTable, type SourceDisplayInfo } from "../startup-table.js";

const source: SourceDisplayInfo = {
  id: "db",
  type: "sqlite",
  host: "",
  database: ":memory:",
  isDemo: false,
  tools: ["🔒 search_objects", "execute_sql"],
};

describe("generateStartupTable", () => {
  it("omits the table when there are no sources", () => {
    expect(generateStartupTable([])).toBe("");
  });

  it("uses minimum column widths and preserves tool labels in order", () => {
    expect(generateStartupTable([source])).toBe(`┌──────────────────────────────────────────────────────────────┐
│ db (sqlite)          │ :memory:                 │            │
├──────────────────────────────────────────────────────────────┤
│   • 🔒 search_objects                                        │
│   • execute_sql                                              │
└──────────────────────────────────────────────────────────────┘`);
  });

  it("sizes each column across sources and truncates tools to the resulting width", () => {
    const table = generateStartupTable([
      { id: "warehouse-replica", type: "postgres", host: "db:5432", database: "", isDemo: true, tools: [] },
      { ...source, type: "postgres", host: "warehouse.internal:5432", database: "sales", tools: ["x".repeat(80)] },
    ]);

    expect(table).toBe(`┌───────────────────────────────────────────────────────────────────────────┐
│ warehouse-replica (postgres) │ db:5432                       │ DEMO       │
├───────────────────────────────────────────────────────────────────────────┤
├───────────────────────────────────────────────────────────────────────────┤
│ db (postgres)                │ warehouse.internal:5432/sales │            │
├───────────────────────────────────────────────────────────────────────────┤
│   • ${"x".repeat(68)}… │
└───────────────────────────────────────────────────────────────────────────┘`);
  });
});
