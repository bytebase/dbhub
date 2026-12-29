import type { Tool } from '../types/datasource';

type Value = string | number | boolean | string[] | undefined;

/**
 * A custom tool's statement with each placeholder shown as its value, or as
 * :name while it has none. The server says where the placeholders are: a `?`
 * can also be part of a string, a comment or an operator. An array keeps its
 * placeholder, since how to write one as SQL differs by database.
 */
export function buildSqlPreview(
  { statement = '', placeholders = [], parameters }: Pick<Tool, 'statement' | 'placeholders' | 'parameters'>,
  values: Record<string, Value>
): string {
  const arrays = new Set(parameters.filter(({ type }) => type === 'array').map(({ name }) => name));
  let preview = '';
  let end = 0;
  for (const placeholder of placeholders) {
    preview += statement.slice(end, placeholder.start);
    end = placeholder.end;

    const value = values[placeholder.parameter];
    if (arrays.has(placeholder.parameter)) {
      preview += statement.slice(placeholder.start, end);
    } else if (value === undefined || value === '') {
      preview += `:${placeholder.parameter}`;
    } else {
      const literal = typeof value === 'string' ? `'${value.replace(/'/g, "''")}'` : String(value);
      // A value must not join what is before it: `10-?` with -2 would start a
      // comment, and `LIMIT?` with 5 would be one word.
      const joins = literal.startsWith('-') ? /[^\s(,]$/ : /\w$/;
      preview += joins.test(preview) ? ` ${literal}` : literal;
    }
  }
  return preview + statement.slice(end);
}
