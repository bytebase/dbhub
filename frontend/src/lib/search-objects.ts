import {
  SEARCH_DEFAULTS,
  SEARCH_DETAIL_LEVELS,
  SEARCH_LIMIT,
  SEARCH_OBJECT_TYPES,
} from '../../../src/tools/search-options';

export { SEARCH_LIMIT };

type SearchObjectType = typeof SEARCH_OBJECT_TYPES[number];
type SearchDetailLevel = typeof SEARCH_DETAIL_LEVELS[number];

export const OBJECT_TYPE_OPTIONS = SEARCH_OBJECT_TYPES.map(value => ({
  value,
  label: value[0].toUpperCase() + value.slice(1),
  showSchema: value !== 'schema',
  showTable: value === 'column' || value === 'index',
}));

const detailLabels: Record<SearchDetailLevel, string> = {
  names: 'Names (minimal)',
  summary: 'Summary (metadata)',
  full: 'Full (all details)',
};

export const DETAIL_LEVEL_OPTIONS = SEARCH_DETAIL_LEVELS.map(value => ({ value, label: detailLabels[value] }));

export interface SearchObjectsValues {
  object_type: SearchObjectType;
  detail_level: SearchDetailLevel;
  pattern: string;
  schema: string;
  table: string;
  limit: string;
}

export interface SearchObjectsErrors {
  schema?: string;
  limit?: string;
}

export const DEFAULT_SEARCH_OBJECTS_VALUES: SearchObjectsValues = {
  object_type: 'table',
  detail_level: SEARCH_DEFAULTS.detail_level,
  pattern: SEARCH_DEFAULTS.pattern,
  schema: '',
  table: '',
  limit: String(SEARCH_DEFAULTS.limit),
};

export function isSearchObjectType(value: string | null): value is SearchObjectType {
  return OBJECT_TYPE_OPTIONS.some(option => option.value === value);
}

export function isSearchDetailLevel(value: string | null): value is SearchDetailLevel {
  return DETAIL_LEVEL_OPTIONS.some(option => option.value === value);
}

// Keep hidden inputs in the form so switching back restores them, but ignore them
// for validation, URLs and tool calls.
export function getSearchFilters(values: SearchObjectsValues) {
  const { showSchema, showTable } = OBJECT_TYPE_OPTIONS.find(option => option.value === values.object_type)!;
  return {
    showSchema,
    showTable,
    schema: showSchema ? values.schema.trim() : '',
    table: showTable ? values.table.trim() : '',
  };
}

export function validateSearchObjects(values: SearchObjectsValues): SearchObjectsErrors {
  const errors: SearchObjectsErrors = {};

  const { schema, table } = getSearchFilters(values);
  if (table && !schema) {
    errors.schema = 'Enter a schema when filtering by table.';
  }

  const trimmedLimit = values.limit.trim();
  if (trimmedLimit !== '') {
    const parsed = Number(trimmedLimit);
    if (!Number.isInteger(parsed) || parsed < SEARCH_LIMIT.min || parsed > SEARCH_LIMIT.max) {
      errors.limit = `Enter a whole number between ${SEARCH_LIMIT.min} and ${SEARCH_LIMIT.max}.`;
    }
  }

  return errors;
}

export function buildSearchObjectsArgs(values: SearchObjectsValues): Record<string, unknown> {
  const args: Record<string, unknown> = {
    object_type: values.object_type,
    pattern: values.pattern.trim() || SEARCH_DEFAULTS.pattern,
    detail_level: values.detail_level,
  };

  const { schema, table } = getSearchFilters(values);
  if (schema) args.schema = schema;
  if (table) args.table = table;
  const trimmedLimit = values.limit.trim();
  if (trimmedLimit !== '') {
    args.limit = Number(trimmedLimit);
  }

  return args;
}

export function formatSearchObjectsCall(toolName: string, args: Record<string, unknown>): string {
  const parts = Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${value}`);
  return `${toolName}(${parts.join(', ')})`;
}
