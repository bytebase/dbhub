import { describe, expect, it } from "vitest";
import { CATALOG_SUPPORT, type CatalogSupport, type OptionalCatalogMethod } from "../catalog-support.js";
import { CONNECTOR_TYPES, type ConnectorType } from "../databases.js";

// Each class is loaded as the server loads it, so a cell is checked against what a source would get.
const CONNECTORS = {
  postgres: async () => (await import("../postgres/index.js")).PostgresConnector,
  mysql: async () => (await import("../mysql/index.js")).MySQLConnector,
  mariadb: async () => (await import("../mariadb/index.js")).MariaDBConnector,
  sqlserver: async () => (await import("../sqlserver/index.js")).SQLServerConnector,
  sqlite: async () => (await import("../sqlite/index.js")).SQLiteConnector,
  oracle: async () => (await import("../oracle/index.js")).OracleConnector,
  clickhouse: async () => (await import("../clickhouse/index.js")).ClickHouseConnector,
  duckdb: async () => (await import("../duckdb/index.js")).DuckDBConnector,
  mongodb: async () => (await import("../mongodb/index.js")).MongoDBConnector,
  redis: async () => (await import("../redis/index.js")).RedisConnector,
} satisfies Record<ConnectorType, () => Promise<new (sourceId: string) => object>>;

const methods = Object.keys(CATALOG_SUPPORT) as OptionalCatalogMethod[];

describe("optional catalog methods", () => {
  it.each(CONNECTOR_TYPES)("%s has the methods its row says, and a reason for each it has not", async (type) => {
    const connector = new (await CONNECTORS[type]())("support") as unknown as Record<string, unknown>;
    const has = (method: string) => typeof connector[method] === "function";

    const declared = Object.fromEntries(methods.map((method) => [method, CATALOG_SUPPORT[method][type] === true]));
    expect(Object.fromEntries(methods.map((method) => [method, has(method)]))).toEqual(declared);

    for (const method of methods) {
      const support: CatalogSupport = CATALOG_SUPPORT[method][type];
      if (support !== true) expect(support.trim().length, `${method} on ${type}`).toBeGreaterThan(10);
    }
  });

  it("lists every engine under every method", () => {
    for (const method of methods) {
      expect(Object.keys(CATALOG_SUPPORT[method]).sort(), method).toEqual([...CONNECTOR_TYPES].sort());
    }
  });
});
