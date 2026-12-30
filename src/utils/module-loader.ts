import { CONNECTOR_TYPES, DATABASES, connectorTypeForDSN, connectorTypeForScheme, type ConnectorType } from "../connectors/databases.js";
import type { Connector } from "../connectors/interface.js";

// Literal imports keep optional drivers in separate chunks. Each constructor
// must produce the engine named by its key.
const CONNECTOR_LOADERS = {
  postgres: async () => (await import("../connectors/postgres/index.js")).PostgresConnector,
  mysql: async () => (await import("../connectors/mysql/index.js")).MySQLConnector,
  mariadb: async () => (await import("../connectors/mariadb/index.js")).MariaDBConnector,
  sqlserver: async () => (await import("../connectors/sqlserver/index.js")).SQLServerConnector,
  sqlite: async () => (await import("../connectors/sqlite/index.js")).SQLiteConnector,
  oracle: async () => (await import("../connectors/oracle/index.js")).OracleConnector,
  clickhouse: async () => (await import("../connectors/clickhouse/index.js")).ClickHouseConnector,
  duckdb: async () => (await import("../connectors/duckdb/index.js")).DuckDBConnector,
  mongodb: async () => (await import("../connectors/mongodb/index.js")).MongoDBConnector,
  redis: async () => (await import("../connectors/redis/index.js")).RedisConnector,
} satisfies { [K in ConnectorType]: () => Promise<new (sourceId: string) => Connector & { id: K }> };

// Matches the package name from Node.js ERR_MODULE_NOT_FOUND messages:
//   Cannot find package 'pg' imported from ...
//   Cannot find module 'mysql2/promise' ...
const MISSING_MODULE_RE = /Cannot find (?:package|module) '([^']+)'/;

/**
 * Check if an error is an ERR_MODULE_NOT_FOUND for a specific driver package.
 * Matches the exact package name or a subpath import (e.g. "mysql2/promise"
 * matches driver "mysql2"), but not unrelated packages that happen to contain
 * the driver name as a substring (e.g. "pg-connection-string" does not match "pg").
 */
export function isDriverNotInstalled(err: unknown, driver: string): boolean {
  if (
    !(err instanceof Error) ||
    !("code" in err) ||
    (err as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
  ) {
    return false;
  }

  const match = err.message.match(MISSING_MODULE_RE);
  if (!match) {
    return false;
  }

  const missingSpecifier = match[1];
  return (
    missingSpecifier === driver ||
    missingSpecifier.startsWith(`${driver}/`)
  );
}

/**
 * Check if an error is any kind of missing module error (ESM or CJS).
 * This catches both direct driver failures and transitive dependency failures,
 * e.g. when "mssql" is installed but its transitive dep "@azure/core-client" is not.
 */
export function isModuleNotFound(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

// Track the missing package, including transitive dependencies, for startup errors.
const skippedConnectors = new Map<ConnectorType, string>();

/**
 * Return the npx cache directory (".../_npx") when the given script path lives
 * inside one, or null otherwise.
 */
export function getNpxCacheDir(scriptPath: string | undefined): string | null {
  if (!scriptPath) {
    return null;
  }
  const match = scriptPath.match(/^(.*[\\/]_npx)[\\/]/);
  return match ? match[1] : null;
}

/**
 * Explain why no connector is available for a DSN when its connector was skipped
 * at startup for a missing package, and how to recover. Returns null when the DSN
 * does not belong to a skipped connector.
 */
export function getMissingDriverHint(
  dsn: string,
  scriptPath: string | undefined = process.argv[1]
): string | null {
  const scheme = dsn.split("://", 1)[0].toLowerCase();
  const type = connectorTypeForScheme(scheme);
  if (!type) return null;
  const missing = skippedConnectors.get(type);
  if (!missing) return null;

  const cause = `The ${DATABASES[type].name} connector was skipped at startup because the package "${missing}" is not installed.`;
  const npxCacheDir = getNpxCacheDir(scriptPath);
  if (npxCacheDir) {
    // Some npm releases (seen on 11.6.2, not on 11.16.0) drop optional driver
    // packages when npx upgrades a cached install in place. See issue #524.
    return (
      `${cause} DBHub is running from the npx cache, where some npm versions drop optional driver packages ` +
      `when upgrading a cached install. Delete the npx cache directory (${npxCacheDir}) and restart, ` +
      `or upgrade npm (npm install -g npm@latest).`
    );
  }
  return `${cause} Install it next to DBHub (for a global install: npm install -g ${missing}) and restart.`;
}

/**
 * Load connector modules, gracefully skipping any whose driver package
 * is not installed.
 */
export async function loadConnectors(
  load: (type: ConnectorType) => Promise<unknown> = type => CONNECTOR_LOADERS[type]()
): Promise<ConnectorType[]> {
  skippedConnectors.clear();
  await Promise.all(
    CONNECTOR_TYPES.map(async (type) => {
      const { name, driver } = DATABASES[type];
      try {
        await load(type);
      } catch (err) {
        if (isDriverNotInstalled(err, driver)) {
          skippedConnectors.set(type, driver);
          console.error(
            `Skipping ${name} connector: driver package "${driver}" not installed.`
          );
        } else if (isModuleNotFound(err)) {
          // Transitive dependency missing (e.g. mssql installed but @azure/core-client is not)
          const msg = err instanceof Error ? err.message : String(err);
          const match = msg.match(MISSING_MODULE_RE);
          const missing = match ? match[1] : "unknown";
          skippedConnectors.set(type, missing);
          console.error(
            `Skipping ${name} connector: required dependency "${missing}" not installed.`
          );
        } else {
          throw err;
        }
      }
    })
  );
  return CONNECTOR_TYPES.filter(type => !skippedConnectors.has(type));
}

/** Node caches the module. Each connection attempt gets its own connector. */
export async function createConnector(dsn: string, sourceId: string): Promise<Connector | null> {
  const type = connectorTypeForDSN(dsn);
  if (!type || skippedConnectors.has(type)) return null;
  const Driver = await CONNECTOR_LOADERS[type]();
  return new Driver(sourceId);
}
