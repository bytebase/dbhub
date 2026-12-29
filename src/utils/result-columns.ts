// DuckDB and ClickHouse supply names directly. MariaDB exposes name() and
// the remaining positional drivers expose a name property.
type Column = string | { name: string | (() => string) };

function columnName(column: Column): string {
  if (typeof column === "string") return column;
  const name = typeof column?.name === "function" ? column.name() : column?.name;
  return String(name ?? "");
}

/** Reserve all original names first so a later alias like id_1 keeps its value. */
function uniqueColumnNames(columns: readonly Column[]): string[] {
  const names = columns.map(columnName);
  const next = new Map<string, number>();
  for (const name of names) next.set(name, 0);
  if (next.size === names.length) return names;

  return names.map((name) => {
    let suffix = next.get(name)!;
    while (suffix > 0 && next.has(`${name}_${suffix}`)) suffix++;
    next.set(name, suffix + 1);
    return suffix === 0 ? name : `${name}_${suffix}`;
  });
}

/** Keep every positional value when multiple columns have the same name (#484). */
export function objectRows(
  columns: readonly Column[],
  rows: readonly unknown[]
): Record<string, unknown>[] {
  const names = uniqueColumnNames(columns);
  return rows.map((row) => {
    if (!Array.isArray(row)) return row as Record<string, unknown>;
    // A column named __proto__ must be an ordinary, serializable property.
    const object: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < names.length; i++) object[names[i]] = row[i];
    return object;
  });
}
