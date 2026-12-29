import { describe, it, expect, expectTypeOf, vi, beforeAll, afterEach } from "vitest";
import type { components } from "../api/openapi.js";
import { CONNECTOR_TYPES, DATABASES, type ConnectorType } from "../connectors/databases.js";
import {
  createConnector,
  getMissingDriverHint,
  getNpxCacheDir,
  isDriverNotInstalled,
  isModuleNotFound,
  loadConnectors,
} from "../utils/module-loader.js";

function withCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** The error Node raises when an ESM import cannot be resolved. */
const missingModule = (specifier: string): Error =>
  withCode(`Cannot find package '${specifier}' imported from /fake/path`, "ERR_MODULE_NOT_FOUND");

/** mssql is installed but its transitive dependency @azure/core-client is not (CJS). */
const missingTransitive = (): Error =>
  withCode("Cannot find module '@azure/core-client'", "MODULE_NOT_FOUND");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isDriverNotInstalled", () => {
  it.each([
    [true, "the driver package is missing", "pg", "pg"],
    [true, "a scoped driver package is missing", "@aws-sdk/rds-signer", "@aws-sdk/rds-signer"],
    [true, "a subpath import of the driver is missing", "mysql2/promise", "mysql2"],
    [false, "a different driver is missing", "pg", "mysql2"],
    [false, "the missing module only contains the driver name as a substring", "pg-connection-string", "pg"],
  ])("should return %s when %s", (expected, _label, missing, driver) => {
    expect(isDriverNotInstalled(missingModule(missing), driver)).toBe(expected);
  });

  it("should return false for non-module errors and non-Error values", () => {
    expect(isDriverNotInstalled(new Error("Some other error"), "pg")).toBe(false);
    expect(isDriverNotInstalled("string error", "pg")).toBe(false);
    expect(isDriverNotInstalled(null, "pg")).toBe(false);
    expect(isDriverNotInstalled(undefined, "pg")).toBe(false);
  });
});

describe("isModuleNotFound", () => {
  it("should return true for ESM ERR_MODULE_NOT_FOUND and CJS MODULE_NOT_FOUND", () => {
    expect(isModuleNotFound(missingModule("pg"))).toBe(true);
    expect(isModuleNotFound(missingTransitive())).toBe(true);
  });

  it("should return false for unrelated errors and non-Error values", () => {
    expect(isModuleNotFound(new Error("Some other error"))).toBe(false);
    expect(isModuleNotFound("string error")).toBe(false);
    expect(isModuleNotFound(null)).toBe(false);
  });
});

describe("createConnector", () => {
  beforeAll(async () => {
    await loadConnectors();
  });

  it.each(CONNECTOR_TYPES)("creates independent %s instances from its sample DSN", async (type) => {
    const { sampleDSN } = DATABASES[type];
    const first = await createConnector(sampleDSN, "first");
    const second = await createConnector(sampleDSN, "second");
    expect(first).toMatchObject({ id: type, sourceId: "first" });
    expect(second).toMatchObject({ id: type, sourceId: "second" });
    expect(second).not.toBe(first);
  });

  it.each([
    ["postgresql://localhost/db", "postgres"],
    ["mongodb+srv://cluster.example.com/db", "mongodb"],
    ["REDISS://localhost/0", "redis"],
  ])("routes %s to %s", async (dsn, id) => {
    expect(await createConnector(dsn, "alias")).toMatchObject({ id, sourceId: "alias" });
  });

  it.each(["invalid-dsn", "postgres:localhost/db", "constructor://localhost/db"])("rejects %s", async dsn => {
    expect(await createConnector(dsn, "invalid")).toBeNull();
  });
});

describe("loadConnectors", () => {
  it("loads every database advertised by the API", async () => {
    expectTypeOf<ConnectorType>().toEqualTypeOf<components["schemas"]["DataSource"]["type"]>();
    expect(await loadConnectors()).toEqual(CONNECTOR_TYPES);
  });

  it("rethrows runtime errors", async () => {
    await expect(loadConnectors(async () => {
      throw new Error("Unexpected syntax error");
    })).rejects.toThrow("Unexpected syntax error");
  });

  it.each([
    ["postgres", "postgresql", "PostgreSQL", "pg"],
    ["mongodb", "mongodb+srv", "MongoDB", "mongodb"],
    ["redis", "rediss", "Redis", "@redis/client"],
  ])("reports a missing %s driver for either scheme", async (type, alias, name, driver) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const available = await loadConnectors(async (id) => {
      if (id === type) throw missingModule(driver);
    });
    expect(available).toEqual(CONNECTOR_TYPES.filter(id => id !== type));
    expect(await createConnector(`${alias}://localhost/db`, "missing")).toBeNull();
    expect(log).toHaveBeenCalledWith(`Skipping ${name} connector: driver package "${driver}" not installed.`);
    const hint = getMissingDriverHint(`${alias}://localhost/db`, "/opt/dbhub/dist/index.js");
    expect(hint).toContain(`npm install -g ${driver}`);
    expect(hint).not.toContain("npx");

    const npx = getMissingDriverHint(`${type}://user:pass@localhost/db`, "/home/me/.npm/_npx/abc/node_modules/.bin/dbhub");
    expect(npx).toContain(`the package "${driver}" is not installed`);
    expect(npx).toContain("Delete the npx cache directory (/home/me/.npm/_npx)");
    expect(npx).not.toContain("pass");
    expect(getMissingDriverHint("mysql://localhost/db")).toBeNull();
    expect(getMissingDriverHint("not-a-dsn")).toBeNull();
  });

  it("names the missing transitive dependency", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await loadConnectors(async (type) => {
      if (type === "sqlserver") throw missingTransitive();
    });
    expect(log).toHaveBeenCalledWith(
      'Skipping SQL Server connector: required dependency "@azure/core-client" not installed.'
    );
    expect(getMissingDriverHint("sqlserver://localhost/db", "/opt/dbhub/dist/index.js")).toContain(
      'the package "@azure/core-client" is not installed'
    );
  });
});

describe("getNpxCacheDir", () => {
  it("should find the npx cache directory in POSIX and Windows paths", () => {
    expect(
      getNpxCacheDir("/home/me/.npm/_npx/abc123/node_modules/.bin/dbhub")
    ).toBe("/home/me/.npm/_npx");
    expect(
      getNpxCacheDir(
        "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\abc123\\node_modules\\@bytebase\\dbhub\\dist\\index.js"
      )
    ).toBe("C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx");
  });

  it("should return null outside an npx cache", () => {
    expect(getNpxCacheDir("/usr/local/lib/node_modules/@bytebase/dbhub/dist/index.js")).toBeNull();
    expect(getNpxCacheDir(undefined)).toBeNull();
  });
});
