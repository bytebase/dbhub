import type { TableIndex } from "./interface.js";

/**
 * Group the rows of a catalog read for several relations, keyed by each name
 * as the caller gave it. Values keep the order the rows arrived in, and a
 * name with no rows is left out. `fold` is how the catalog spells a name
 * where the engine folds case.
 */
export function keyByRequested<Row extends { table_name: string }, Value>(
  rows: readonly Row[],
  names: readonly string[],
  value: (row: Row) => Value,
  fold: (name: string) => string = (name) => name
): Map<string, Value[]> {
  const groups = new Map<string, Value[]>();
  for (const row of rows) {
    const values = groups.get(row.table_name);
    if (values) values.push(value(row));
    else groups.set(row.table_name, [value(row)]);
  }

  // A single name can match a spelling no rule here predicts: another casing
  // on a case-insensitive server, or a name longer than the server keeps.
  if (names.length === 1 && groups.size === 1) {
    return new Map([[names[0], groups.values().next().value!]]);
  }
  const requested = new Map<string, Value[]>();
  for (const name of names) {
    const values = groups.get(fold(name));
    if (values) requested.set(name, values);
  }
  return requested;
}

export interface RelationRow {
  TABLE_NAME: string;
  TABLE_TYPE: string;
}

/** Keep catalog order within each group for table-first column searches. */
export function groupRelations(rows: RelationRow[]) {
  const tables: string[] = [];
  const views: string[] = [];
  for (const row of rows) (row.TABLE_TYPE === "VIEW" ? views : tables).push(row.TABLE_NAME);
  return { tables, views };
}

/**
 * One row of a catalog query that lists an index a column at a time.
 */
export interface IndexColumnRow {
  indexName: string;
  columnName: string;
  isUnique: boolean;
  isPrimary: boolean;
  /** A non-key column stored in the index (SQL Server's INCLUDE) */
  isIncluded?: boolean;
}

/**
 * Fold catalog rows that name one index column each into one TableIndex per
 * index. Rows are expected in index order, then column position, which is how
 * every connector's query sorts them; columns are kept in the order received,
 * and an index's uniqueness and primary-key flags are taken from its first row.
 * A row marked as included goes to `included_columns`, not the key columns.
 *
 * `describe` reads the four values out of the driver's row shape, which
 * differs per catalog (INFORMATION_SCHEMA.STATISTICS, sys.indexes,
 * ALL_INDEXES, ...).
 */
export function groupIndexColumns<Row>(
  rows: Iterable<Row>,
  describe: (row: Row) => IndexColumnRow
): TableIndex[] {
  const indexes = new Map<string, TableIndex>();
  for (const row of rows) {
    const { indexName, columnName, isUnique, isPrimary, isIncluded } = describe(row);
    let index = indexes.get(indexName);
    if (!index) {
      index = {
        index_name: indexName,
        column_names: [],
        is_unique: isUnique,
        is_primary: isPrimary,
      };
      indexes.set(indexName, index);
    }
    if (isIncluded) {
      (index.included_columns ??= []).push(columnName);
    } else {
      index.column_names.push(columnName);
    }
  }
  return Array.from(indexes.values());
}
