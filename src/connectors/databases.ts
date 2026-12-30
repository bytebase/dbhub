// Keep this module driver-free. Config, the CLI and the build all use it
// even when optional drivers are absent.
const sqlDatabases = {
  postgres: {
    name: "PostgreSQL", driver: "pg", port: 5432, alias: "postgresql",
    sampleDSN: "postgres://postgres:password@localhost:5432/postgres?sslmode=require",
  },
  mysql: {
    name: "MySQL", driver: "mysql2", port: 3306,
    sampleDSN: "mysql://root:password@localhost:3306/mysql?sslmode=require",
  },
  mariadb: {
    name: "MariaDB", driver: "mariadb", port: 3306,
    sampleDSN: "mariadb://root:password@localhost:3306/db?sslmode=require",
  },
  sqlserver: {
    name: "SQL Server", driver: "mssql", port: 1433,
    sampleDSN: "sqlserver://username:password@localhost:1433/database?sslmode=disable&instanceName=INSTANCE1",
  },
  sqlite: {
    name: "SQLite", driver: "node:sqlite", port: undefined,
    sampleDSN: "sqlite:///path/to/database.db",
  },
  oracle: {
    name: "Oracle", driver: "oracledb", port: 1521,
    sampleDSN: "oracle://username:password@localhost:1521/FREEPDB1?sslmode=disable",
  },
  clickhouse: {
    name: "ClickHouse", driver: "@clickhouse/client", port: 8123, httpsPort: 8443,
    sampleDSN: "clickhouse://default:password@localhost:8123/default?sslmode=disable",
  },
  duckdb: {
    name: "DuckDB", driver: "@duckdb/node-api", port: undefined,
    sampleDSN: "duckdb:///path/to/database.duckdb",
  },
} as const;

const commandDatabases = {
  mongodb: {
    name: "MongoDB", driver: "mongodb", port: 27017, alias: "mongodb+srv",
    sampleDSN: "mongodb://user:password@localhost:27017/dbname",
  },
  redis: {
    name: "Redis", driver: "@redis/client", port: 6379, alias: "rediss",
    sampleDSN: "redis://user:password@localhost:6379/0",
  },
} as const;

export const DATABASES = { ...sqlDatabases, ...commandDatabases };
export type SqlConnectorType = keyof typeof sqlDatabases;
export type CommandConnectorType = keyof typeof commandDatabases;
export type ConnectorType = keyof typeof DATABASES;
export const CONNECTOR_TYPES = Object.keys(DATABASES) as readonly ConnectorType[];

export function isSqlConnectorType(type: string | undefined): type is SqlConnectorType {
  return typeof type === "string" && Object.prototype.hasOwnProperty.call(sqlDatabases, type);
}

export function isCommandConnectorType(type: string | undefined): type is CommandConnectorType {
  return typeof type === "string" && Object.prototype.hasOwnProperty.call(commandDatabases, type);
}

export function isConnectorType(type: string): type is ConnectorType {
  return isSqlConnectorType(type) || isCommandConnectorType(type);
}

const schemes = new Map<string, ConnectorType>();
for (const type of CONNECTOR_TYPES) {
  const db = DATABASES[type];
  schemes.set(type, type);
  if ("alias" in db) schemes.set(db.alias, type);
}

export function connectorTypeForScheme(scheme: string): ConnectorType | undefined {
  // Redis also accepts mixed-case schemes. Keep every other driver's spelling strict.
  const lower = scheme.toLowerCase();
  const type = schemes.get(lower);
  return scheme === lower || type === "redis" ? type : undefined;
}

// Lazy sources can have a malformed host. Only the scheme is needed here.
export function inferDatabaseType(dsn: string): ConnectorType | undefined {
  return connectorTypeForScheme(dsn.split(":", 1)[0]);
}

// Routing requires the full "://" prefix.
export function connectorTypeForDSN(dsn: string): ConnectorType | undefined {
  if (typeof dsn !== "string") return undefined;
  const end = dsn.indexOf("://");
  return end === -1 ? undefined : connectorTypeForScheme(dsn.slice(0, end));
}

export function getDefaultPortForType(type: ConnectorType, sslmode?: string): number | undefined {
  if (type === "clickhouse" && (sslmode === "require" || sslmode === "verify-full")) {
    return DATABASES.clickhouse.httpsPort;
  }
  return DATABASES[type]?.port;
}

export function supportsAwsIam(type: ConnectorType): type is "postgres" | "mysql" | "mariadb" {
  return type === "postgres" || type === "mysql" || type === "mariadb";
}
