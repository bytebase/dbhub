import type { QueryResult } from '../api/tools';

interface ResultRow {
  index: number;
  values: unknown[];
  text?: string[];
}

export function formatValue(value: unknown, pretty = false): string {
  if (value === null) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value, null, pretty ? 2 : undefined);
  return String(value);
}

// Share compact text between sizing, filtering and visible cells. Large results
// only pay to serialize a value when one of those operations needs it.
export function cellText(row: ResultRow, column: number): string {
  const text = row.text ??= [];
  return text[column] ??= formatValue(row.values[column]);
}

function measureColumn(rows: ResultRow[], name: string, index: number) {
  let longest = name.length;
  let count = 0;
  let numeric = true;
  for (const row of rows) {
    const value = row.values[index];
    if (value == null) continue;
    count++;
    if (typeof value !== 'number') numeric = false;
    // Width uses the first 100 non-null values. Alignment considers the entire column.
    if (count <= 100) longest = Math.max(longest, cellText(row, index).length);
    if (count >= 100 && !numeric) break;
  }
  return { name, numeric: numeric && count > 0, width: Math.min(32, Math.max(12, longest + 4)) };
}

export function buildResultTable(result: Pick<QueryResult, 'columns' | 'rows'>) {
  const rows = result.rows.map((values, index) => ({ values, index }));
  const columns = result.columns.map((name, index) => measureColumn(rows, name, index));
  const gridTemplateColumns = `3.5rem ${columns.map((column) => `minmax(${column.width}ch, 1fr)`).join(' ')}`;
  const minWidth = `calc(3.5rem + ${columns.reduce((sum, column) => sum + column.width, 0)}ch)`;
  return { rows, columns, gridTemplateColumns, minWidth };
}

// Lowercasing can change string length (İ becomes i plus a combining dot).
// Match the original text and capture each literal match for highlighting.
export function resultPattern(search: string): RegExp | null {
  const query = search.trim();
  if (!query) return null;
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(${literal})`, 'iu');
}

export function filterRows(rows: ResultRow[], pattern: RegExp | null): ResultRow[] {
  if (!pattern) return rows;
  return rows.filter(row => row.values.some((_, i) => pattern.test(cellText(row, i))));
}
