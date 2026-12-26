#!/usr/bin/env node

import { cliInfoOutput } from "./config/cli-info.js";
import { main, SERVER_VERSION } from "./server.js";
import { fatalErrorText } from "./utils/error-text.js";
import { loadConnectors } from "./utils/module-loader.js";
import { ignoreMariadbStrayRejections } from "./connectors/mariadb/stray-rejections.js";

const info = cliInfoOutput(process.argv.slice(2), SERVER_VERSION);
if (info !== null) {
  process.stdout.write(info);
  process.exit(0);
}

// Before any connection is opened: see stray-rejections.ts.
ignoreMariadbStrayRejections();

// Each load function uses a string literal so the bundler can resolve it.
const connectorModules = [
  { load: () => import("./connectors/postgres/index.js"), name: "PostgreSQL", driver: "pg", schemes: ["postgres", "postgresql"] },
  { load: () => import("./connectors/sqlserver/index.js"), name: "SQL Server", driver: "mssql", schemes: ["sqlserver"] },
  { load: () => import("./connectors/sqlite/index.js"), name: "SQLite", driver: "node:sqlite", schemes: ["sqlite"] },
  { load: () => import("./connectors/mysql/index.js"), name: "MySQL", driver: "mysql2", schemes: ["mysql"] },
  { load: () => import("./connectors/mariadb/index.js"), name: "MariaDB", driver: "mariadb", schemes: ["mariadb"] },
  { load: () => import("./connectors/oracle/index.js"), name: "Oracle", driver: "oracledb", schemes: ["oracle"] },
  { load: () => import("./connectors/clickhouse/index.js"), name: "ClickHouse", driver: "@clickhouse/client", schemes: ["clickhouse"] },
  { load: () => import("./connectors/duckdb/index.js"), name: "DuckDB", driver: "@duckdb/node-api", schemes: ["duckdb"] },
  { load: () => import("./connectors/mongodb/index.js"), name: "MongoDB", driver: "mongodb", schemes: ["mongodb", "mongodb+srv"] },
  { load: () => import("./connectors/redis/index.js"), name: "Redis", driver: "@redis/client", schemes: ["redis", "rediss"] },
];

loadConnectors(connectorModules)
  .then(() => main())
  .catch((error) => {
    console.error(`Fatal error: ${fatalErrorText(error)}`);
    process.exit(1);
  });
