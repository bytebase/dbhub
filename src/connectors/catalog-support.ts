import type { ConnectorType } from "./databases.js";
import type { Connector } from "./interface.js";

type OptionalKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];

/**
 * The catalog methods a connector may leave out. The set is read from the
 * `Connector` interface, so a new optional method there fails
 * `pnpm run typecheck` until every engine below has said whether it has it.
 * `getHealthCheck` is the health_check tool's, which has its own source rules.
 */
export type OptionalCatalogMethod = Exclude<OptionalKeys<Connector>, "getHealthCheck">;

/** `true`: the engine has the method. Text: why it has none, or what search_objects does without it. */
export type CatalogSupport = true | string;

const SCOPED_SCHEMAS = "getSchemas() is already scoped to the connected database";
const LISTS_TABLES = "search_objects counts by listing each schema's tables";
const BATCHED_INDEX_NAMES = "getIndexNames reads them for many tables at once";
const READ_SEPARATELY = "search_objects reads the comment, row count and indexes separately";
const COUNTS_ROWS = "search_objects runs COUNT(*) on the table";
const CATALOG_IS_LIVE = "Every lookup reads the catalog itself, so there is no sample to pin";
const NO_INDEXES = "No indexes: getTableIndexes() is always empty";
const NO_ROUTINES = "No routines: getStoredProcedures() is always empty";

/**
 * Whether each engine has each optional catalog method. An absence is
 * written down, so that it reads as a decision and not as an oversight:
 * either the method does not apply to the engine, or search_objects has a
 * slower path that this says. `catalog-support.test.ts` checks every cell
 * against the connector classes.
 */
export const CATALOG_SUPPORT = {
  beginSearch: {
    postgres: CATALOG_IS_LIVE,
    mysql: CATALOG_IS_LIVE,
    mariadb: CATALOG_IS_LIVE,
    sqlserver: CATALOG_IS_LIVE,
    oracle: CATALOG_IS_LIVE,
    clickhouse: CATALOG_IS_LIVE,
    duckdb: CATALOG_IS_LIVE,
    sqlite: CATALOG_IS_LIVE,
    mongodb: "Collections are listed from the catalog; only a collection's fields are sampled, once per lookup",
    redis: true,
  },
  getTableCounts: {
    postgres: true,
    mysql: LISTS_TABLES,
    mariadb: LISTS_TABLES,
    sqlserver: true,
    oracle: LISTS_TABLES,
    clickhouse: LISTS_TABLES,
    duckdb: true,
    sqlite: LISTS_TABLES,
    mongodb: LISTS_TABLES,
    redis: LISTS_TABLES,
  },
  getDefaultSchema: {
    postgres: SCOPED_SCHEMAS,
    mysql: true,
    mariadb: true,
    sqlserver: SCOPED_SCHEMAS,
    oracle: true,
    clickhouse: true,
    duckdb: SCOPED_SCHEMAS,
    sqlite: SCOPED_SCHEMAS,
    mongodb: true,
    redis: true,
  },
  getRelationSummaries: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: true,
    mongodb: "search_objects reads each collection's details itself: a summary would sample every collection",
    redis: "search_objects reads each namespace's details itself, from the one key sample",
  },
  getTablesAndViews: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: true,
    mongodb: true,
    redis: "No views: getViews() is always empty",
  },
  getColumnNames: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: "Pragmas are local and read one table at a time: getTableSchema per relation",
    mongodb: "Fields come from a document sample per collection, which a search must be able to stop between",
    redis: "Fields come from the key sample per namespace: getTableSchema per relation",
  },
  getColumns: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: "Pragmas are local and read one table at a time: getTableSchema per relation",
    mongodb: "Fields come from a document sample per collection, which a search must be able to stop between",
    redis: "Fields come from the key sample per namespace: getTableSchema per relation",
  },
  getIndexNames: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: "Pragmas are local and read one table at a time: getTableIndexNames per table",
    mongodb: "listIndexes is one command per collection: getTableIndexes per relation",
    redis: NO_INDEXES,
  },
  getTableIndexNames: {
    postgres: BATCHED_INDEX_NAMES,
    mysql: BATCHED_INDEX_NAMES,
    mariadb: BATCHED_INDEX_NAMES,
    sqlserver: BATCHED_INDEX_NAMES,
    oracle: BATCHED_INDEX_NAMES,
    clickhouse: BATCHED_INDEX_NAMES,
    duckdb: BATCHED_INDEX_NAMES,
    sqlite: true,
    mongodb: "getTableIndexes is already one command per collection",
    redis: NO_INDEXES,
  },
  getRoutineSummaries: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: NO_ROUTINES,
    mongodb: NO_ROUTINES,
    redis: NO_ROUTINES,
  },
  getTableMetadata: {
    postgres: true,
    mysql: READ_SEPARATELY,
    mariadb: READ_SEPARATELY,
    sqlserver: READ_SEPARATELY,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: READ_SEPARATELY,
    mongodb: READ_SEPARATELY,
    redis: READ_SEPARATELY,
  },
  getTableRowCount: {
    postgres: true,
    mysql: COUNTS_ROWS,
    mariadb: COUNTS_ROWS,
    sqlserver: COUNTS_ROWS,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: COUNTS_ROWS,
    mongodb: true,
    redis: true,
  },
  getTableComment: {
    postgres: true,
    mysql: true,
    mariadb: true,
    sqlserver: true,
    oracle: true,
    clickhouse: true,
    duckdb: true,
    sqlite: "No table comments",
    mongodb: "No collection comments",
    redis: true,
  },
} satisfies Record<OptionalCatalogMethod, Record<ConnectorType, CatalogSupport>>;
