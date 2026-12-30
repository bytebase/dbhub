import { ownValue } from './utils';
import type { DatabaseType, Tool } from '../types/datasource';
import type { ParameterValues } from './tool-parameters';

/** Where a backslash in a string starts an escape (in MySQL and MariaDB, unless sql_mode turns it off). */
const BACKSLASH_ESCAPES: ReadonlySet<DatabaseType> = new Set<DatabaseType>(['mysql', 'mariadb', 'clickhouse']);

function toLiteral(value: string | number | boolean, database: DatabaseType): string {
  if (typeof value === 'string') {
    const text = BACKSLASH_ESCAPES.has(database) ? value.replace(/\\/g, '\\\\') : value;
    return `'${text.replace(/'/g, "''")}'`;
  }
  // SQL Server has no boolean literal; DBHub sends it a bit.
  if (typeof value === 'boolean' && database === 'sqlserver') return value ? '1' : '0';
  return String(value);
}

/**
 * A custom tool's statement with each placeholder shown as its value, or as
 * :name while it has none. The server says where the placeholders are: a `?`
 * can also be part of a string, a comment or an operator. An array keeps its
 * placeholder, since how to write one as SQL differs by database.
 */
export function buildSqlPreview(
  { statement = '', placeholders = [], parameters }: Pick<Tool, 'statement' | 'placeholders' | 'parameters'>,
  values: ParameterValues,
  database: DatabaseType
): string {
  const arrays = new Set(parameters.filter(({ type }) => type === 'array').map(({ name }) => name));
  let preview = '';
  let end = 0;
  for (const placeholder of placeholders) {
    preview += statement.slice(end, placeholder.start);
    end = placeholder.end;

    const value = ownValue(values, placeholder.parameter);
    if (arrays.has(placeholder.parameter)) {
      preview += statement.slice(placeholder.start, end);
    } else if (value === undefined || value === '' || Array.isArray(value)) {
      preview += `:${placeholder.parameter}`;
    } else {
      const literal = toLiteral(value, database);
      // A value must not join what is before it: `10-?` with -2 would start a
      // comment, and `LIMIT?` with 5 would be one word.
      const joins = literal.startsWith('-') ? /[^\s(,]$/ : /\w$/;
      preview += joins.test(preview) ? ` ${literal}` : literal;
    }
  }
  return preview + statement.slice(end);
}
