import type { TableIndex } from "./interface.js";

/** Preserve the catalog order of each table's columns or indexes. */
export function groupMemberNames(
  rows: readonly { table_name: string; name: string }[],
  tables?: readonly string[]
): Map<string, string[]> {
  // A single table filter may use different casing on case-insensitive servers.
  // For multi-table batches the names already come from discovery.
  if (tables?.length === 1 && rows.length) return new Map([[tables[0], rows.map(row => row.name)]]);
  const groups = new Map<string, string[]>();
  for (const { table_name, name } of rows) {
    const names = groups.get(table_name);
    if (names) names.push(name);
    else groups.set(table_name, [name]);
  }
  return groups;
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
