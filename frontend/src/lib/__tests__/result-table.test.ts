import { describe, expect, it, vi } from 'vitest';
import { buildResultTable, cellText, filterRows, formatValue, resultPattern } from '../result-table';

describe('result table', () => {
  it.each([
    [null, 'NULL'],
    ['', ''],
    [false, 'false'],
    [0, '0'],
    [{ key: [1, 2] }, '{"key":[1,2]}'],
  ] as const)('formats %j for display', (value, text) => {
    expect(formatValue(value)).toBe(text);
  });

  it('sizes by name and non-null contents, and only aligns numeric columns', () => {
    const { columns, gridTemplateColumns, minWidth } = buildResultTable({
      columns: ['n', 'empty', 'long column', 'mixed'],
      rows: [[2, null, 'a', 1], [null, null, 'b', '2'], [3, undefined, 'c', 'x'.repeat(40)]],
    });
    expect(gridTemplateColumns).toBe('3.5rem minmax(12ch, 1fr) minmax(12ch, 1fr) minmax(15ch, 1fr) minmax(32ch, 1fr)');
    expect(minWidth).toBe('calc(3.5rem + 71ch)');
    expect(columns).toEqual([
      { name: 'n', numeric: true, width: 12 },
      { name: 'empty', numeric: false, width: 12 },
      { name: 'long column', numeric: false, width: 15 },
      { name: 'mixed', numeric: false, width: 32 },
    ]);
  });

  it('checks alignment beyond the width sample and formats new cells only on demand', () => {
    const toJSON = vi.fn(() => ({ message: 'the last row contains a long message' }));
    const { rows, columns } = buildResultTable({
      columns: ['v'],
      rows: [[null], ...Array.from({ length: 100 }, () => [1]), [{ toJSON }]],
    });
    expect(columns[0]).toEqual({ name: 'v', width: 12, numeric: false });
    expect(toJSON).not.toHaveBeenCalled();
    expect(filterRows(rows, resultPattern('last'))[0].index).toBe(101);
    expect(cellText(rows[101], 0)).toContain('message');
    expect(filterRows(rows, resultPattern('contains'))).toHaveLength(1);
    expect(toJSON).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['İstanbul', ' tan ', ['İs', 'tan', 'bul']],
    ['🙂TAN🙂tan', 'tan', ['🙂', 'TAN', '🙂', 'tan', '']],
    ['a.b', '.', ['a', '.', 'b']],
    ['[a+b](x)', '[a+b]', ['', '[a+b]', '(x)']],
    ['a\\b', '\\', ['a', '\\', 'b']],
    ['Σσς', 'σ', ['', 'Σ', '', 'σ', '', 'ς', '']],
  ] as const)('filters and highlights the original matches in %s', (value, term, expected) => {
    const pattern = resultPattern(term)!;
    const { rows } = buildResultTable({ columns: ['v'], rows: [[value], ['xyz'], [value]] });
    expect(filterRows(rows, pattern)).toEqual([rows[0], rows[2]]);
    expect(value.split(pattern)).toEqual(expected);
  });

  it('keeps the original row number and raw value for the details dialog', () => {
    const { rows } = buildResultTable({ columns: ['v'], rows: [[null], [{ key: 'First' }], ['']] });
    expect(filterRows(rows, resultPattern(''))).toBe(rows);
    expect(filterRows(rows, resultPattern('null'))).toEqual([rows[0]]);
    const [match] = filterRows(rows, resultPattern('first'));
    expect(match.index).toBe(1);
    expect(formatValue(match.values[0], true)).toBe('{\n  "key": "First"\n}');
  });
});
