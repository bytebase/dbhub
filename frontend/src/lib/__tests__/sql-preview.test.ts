import { describe, expect, it } from 'vitest';
import { buildSqlPreview } from '../sql-preview';

type Values = Parameters<typeof buildSqlPreview>[1];

/** The preview of a statement whose placeholders are `mark`, one per parameter in order. */
function preview(statement: string, mark: string, values: Values, types: Record<string, string> = {}): string {
  const names = Object.keys(values);
  let from = 0;
  const placeholders = names.map((parameter) => {
    const start = statement.indexOf(mark, from);
    from = start + mark.length;
    return { start, end: from, parameter };
  });
  const parameters = names.map((name) => ({ name, type: types[name] ?? 'string', required: true, description: '' }));
  return buildSqlPreview({ statement, placeholders, parameters }, values);
}

describe('buildSqlPreview', () => {
  it('fills in values and shows the name of a parameter without one', () => {
    expect(preview('SELECT ?, ?, ?, ?', '?', { a: "it's :b", b: 5, c: undefined, d: '' })).toBe(
      "SELECT 'it''s :b', 5, :c, :d"
    );
  });

  it('replaces only the ranges the server gave', () => {
    const statement = "SELECT '?' AS label, ? AS actor";
    const start = statement.lastIndexOf('?');
    const parameters = [{ name: 'actor', type: 'string', required: true, description: '' }];
    const placeholders = [{ start, end: start + 1, parameter: 'actor' }];
    expect(buildSqlPreview({ statement, placeholders, parameters }, { actor: 'x' })).toBe("SELECT '?' AS label, 'x' AS actor");
  });

  it.each([
    ['SELECT 10-@p1 AS n', '@p1', -2, 'SELECT 10- -2 AS n'],
    ['SELECT 10-@p1 AS n', '@p1', 2, 'SELECT 10-2 AS n'],
    ['SELECT 10%$1', '$1', -2, 'SELECT 10% -2'],
    ['SELECT abs(?), 10 - ?', '?', -2, 'SELECT abs(-2), 10 - ?'],
    ['SELECT 1 LIMIT?', '?', 5, 'SELECT 1 LIMIT 5'],
  ])('keeps a value apart from what is before it: %s', (statement, mark, value, expected) => {
    expect(preview(statement, mark, { n: value })).toBe(expected);
  });

  it.each([
    ['SELECT * FROM t WHERE id IN {p1:Array(UInt32)}', '{p1:Array(UInt32)}', ['1', '2']],
    ['SELECT * FROM t WHERE status = ANY($1)', '$1', ['red', 'blue']],
    ['SELECT * FROM t WHERE status = ANY($1)', '$1', undefined],
  ])('keeps the placeholder of an array: %s', (statement, mark, value) => {
    expect(preview(statement, mark, { ids: value }, { ids: 'array' })).toBe(statement);
  });
});
