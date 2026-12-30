import type { ParameterValues } from './tool-parameters';
import type { Tool } from '../types/datasource';
import {
  DEFAULT_SEARCH_OBJECTS_VALUES as defaults,
  getSearchFilters,
  isSearchDetailLevel,
  isSearchObjectType,
  type SearchObjectsValues,
} from './search-objects';

export interface ToolInputs {
  sql: string;
  params: ParameterValues;
  searchValues: SearchObjectsValues;
}

export function readToolInputs(query: URLSearchParams, parameters: Tool['parameters']): ToolInputs {
  const objectType = query.get('object_type');
  const detailLevel = query.get('detail_level');
  return {
    sql: query.get('sql') ?? '',
    params: Object.fromEntries(parameters.flatMap(({ name }) => {
      const value = query.get(name);
      // A single-line input silently drops CR/LF. Keep tokens separate so the
      // displayed value, validation, SQL preview and submitted argument agree.
      return value === null ? [] : [[name, value.replace(/\r\n?|\n/g, ' ')]];
    })),
    searchValues: {
      object_type: isSearchObjectType(objectType) ? objectType : defaults.object_type,
      detail_level: isSearchDetailLevel(detailLevel) ? detailLevel : defaults.detail_level,
      pattern: query.get('pattern') ?? defaults.pattern,
      schema: query.get('schema') ?? defaults.schema,
      table: query.get('table') ?? defaults.table,
      limit: query.get('limit') ?? defaults.limit,
    },
  };
}

function writeSql(query: URLSearchParams, { sql }: ToolInputs): void {
  if (sql.trim()) query.set('sql', sql);
  else query.delete('sql');
}

function writeCustomParams(query: URLSearchParams, { params }: ToolInputs): void {
  // Preserve editor SQL unless the custom form has its own parameter named sql.
  for (const key of Array.from(query.keys())) {
    if (key !== 'sql' || 'sql' in params) query.delete(key);
  }
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') query.set(key, String(value));
  }
}

function writeSearchFilters(query: URLSearchParams, { searchValues }: ToolInputs): void {
  const { schema, table } = getSearchFilters(searchValues);
  const filters = {
    ...searchValues,
    schema,
    table,
    limit: searchValues.limit.trim() || defaults.limit,
  };
  for (const key of Object.keys(defaults) as (keyof SearchObjectsValues)[]) {
    query.delete(key);
    if (filters[key] !== defaults[key]) query.set(key, filters[key]);
  }
}

type QueryWriter = (query: URLSearchParams, inputs: ToolInputs) => void;

export const toolQueryWriters = {
  execute_sql: writeSql,
  explain_sql: writeSql,
  custom: writeCustomParams,
  search_objects: writeSearchFilters,
  execute_command: null,
  health_check: null,
} satisfies Record<Tool['kind'], QueryWriter | null>;
