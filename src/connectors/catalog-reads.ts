import type { TableColumn } from "./interface.js";
import { keyByRequested } from "./introspection-utils.js";

/**
 * The catalog reads that take a schema and relation names and answer per
 * relation, with what each returns for one relation. An engine declares its
 * query for every one of them in an `EngineCatalog`, so adding a read here
 * fails `pnpm run typecheck` until each engine has a query or a reason.
 */
export interface CatalogValues {
  /** Visible columns in ordinal order. */
  columns: TableColumn;
  /** Visible column names in ordinal order. */
  columnNames: string;
  /** Index names in catalog order. */
  indexNames: string;
}
export type CatalogRead = keyof CatalogValues;

/** Where the schema and the relation names go in an engine's SQL, as its runner binds them. */
export interface CatalogSlots {
  /** The bound schema: `$1`, `@schema`, `{database:String}`. */
  schema: string;
  /** The predicate that follows the relation column: `= ANY($2::name[])`, `IN (?, ?)`. */
  inNames: string;
}

/** A row of a catalog query. `table_name` is the relation as the catalog spells it. */
export type CatalogRow = Record<string, any> & { table_name: string };

export type CatalogQuery = (slots: CatalogSlots) => string;
type CatalogResult<Value> = Promise<Map<string, Value[]>>;

/**
 * One engine's answer for one read: a query, ordered by relation and then in
 * the read's own order; a named function where one query does not do it; or
 * why the engine has none.
 */
export type EngineRead<Value> =
  | { sql: CatalogQuery; value: (row: CatalogRow) => Value }
  | { read: (schema: string, names: readonly string[]) => CatalogResult<Value> }
  | { unsupported: string };

export type EngineCatalog = { [Read in CatalogRead]: EngineRead<CatalogValues[Read]> };

/** What differs by engine in running a catalog query. */
export interface CatalogRunner {
  /** Bind the schema and names the engine's way, run the query and return its rows. */
  run(sql: CatalogQuery, schema: string, names: readonly string[]): Promise<CatalogRow[]>;
  /** How the catalog spells a name the caller gave, where the engine folds case. */
  fold?(name: string): string;
}

/**
 * Run one declared read. The rules every engine follows live here only: no
 * names is an empty map and no query, values keep the order of the rows, each
 * relation is keyed by the name as requested, and one that has no rows is
 * left out.
 */
export async function readCatalog<Value>(
  runner: CatalogRunner,
  entry: Exclude<EngineRead<Value>, { unsupported: string }>,
  schema: string,
  names: readonly string[]
): CatalogResult<Value> {
  if (!names.length) return new Map();
  if ("read" in entry) return entry.read(schema, names);

  const rows = await runner.run(entry.sql, schema, names);
  return keyByRequested(rows, names, entry.value, runner.fold);
}
