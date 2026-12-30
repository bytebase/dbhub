import { describe, expect, it } from "vitest";
import { buildDSNFromSource } from "../../config/source-dsn.js";
import type { Source } from "../../config/live.js";
import { buildSourceDisplayInfo, generateStartupTable, type SourceDisplayInfo } from "../startup-table.js";

const source: SourceDisplayInfo = {
  id: "db",
  type: "sqlite",
  host: "",
  database: ":memory:",
  isDemo: false,
  tools: ["🔒 search_objects", "execute_sql"],
};

describe("buildSourceDisplayInfo", () => {
  function display(type: Source["type"], fields: Partial<Source["config"]>) {
    const config = { id: "db", type, ...fields };
    return buildSourceDisplayInfo([{ type, dsn: buildDSNFromSource(config), config }], () => [], false)[0];
  }

  it.each([
    ["clickhouse://db/shop", "db:8123"],
    ["clickhouse://db/shop?sslmode=require", "db:8443"],
    ["clickhouse://db:9000/shop?sslmode=verify-full", "db:9000"],
  ])("shows the effective ClickHouse endpoint for %s", (dsn, host) => {
    expect(display("clickhouse", { dsn })).toMatchObject({ host, database: "shop" });
  });

  it.each(["require", "verify-full"] as const)("uses a separate ClickHouse sslmode=%s with a DSN", sslmode => {
    expect(display("clickhouse", { dsn: "clickhouse://db/shop", sslmode }).host).toBe("db:8443");
    expect(display("clickhouse", { dsn: "clickhouse://db:9000/shop", sslmode }).host).toBe("db:9000");
  });

  it("applies the same defaults to separate fields", () => {
    expect(display("clickhouse", { host: "db", database: "shop", user: "default", sslmode: "require" }).host).toBe("db:8443");
    expect(display("postgres", { host: "::1", database: "shop", user: "app", password: "test" }).host).toBe("[::1]:5432");
  });

  it.each([
    ["mongodb://db/shop", "db:27017"],
    ["mongodb://db:27018/shop", "db:27018"],
    ["mongodb://a:27017,b:27018/shop", "a:27017,b:27018"],
    ["mongodb+srv://cluster.example.com/shop", "cluster.example.com"],
  ])("shows the MongoDB deployment for %s", (dsn, host) => {
    expect(display("mongodb", { dsn })).toMatchObject({ host, database: "shop" });
  });

  it("keeps remote DuckDB credentials out of the table", () => {
    const database = "https://user:secret@example.com/data";
    expect(display("duckdb", { database }).database).not.toContain("secret");
    expect(display("duckdb", { dsn: "duckdb://" + database }).database).not.toContain("secret");
  });
});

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
