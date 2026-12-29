#!/usr/bin/env node

import { cliInfoOutput } from "./config/cli-info.js";
import type { ConnectorType } from "./connectors/databases.js";
import { main, SERVER_VERSION } from "./server.js";
import { fatalErrorText } from "./utils/error-text.js";
import { loadConnectors } from "./utils/module-loader.js";

const info = cliInfoOutput(process.argv.slice(2), SERVER_VERSION);
if (info !== null) {
  process.stdout.write(info);
  process.exit(0);
}

// Each load function uses a string literal so the bundler can resolve it.
const connectorModules: Record<ConnectorType, () => Promise<unknown>> = {
  postgres: () => import("./connectors/postgres/index.js"),
  sqlserver: () => import("./connectors/sqlserver/index.js"),
  sqlite: () => import("./connectors/sqlite/index.js"),
  mysql: () => import("./connectors/mysql/index.js"),
  mariadb: () => import("./connectors/mariadb/index.js"),
  oracle: () => import("./connectors/oracle/index.js"),
  clickhouse: () => import("./connectors/clickhouse/index.js"),
  duckdb: () => import("./connectors/duckdb/index.js"),
  mongodb: () => import("./connectors/mongodb/index.js"),
  redis: () => import("./connectors/redis/index.js"),
};

loadConnectors((type) => connectorModules[type]())
  .then(() => main())
  .catch((error) => {
    console.error(`Fatal error: ${fatalErrorText(error)}`);
    process.exit(1);
  });
