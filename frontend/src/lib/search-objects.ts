export const OBJECT_TYPE_OPTIONS = [
  { value: 'schema', label: 'Schema', showSchema: false, showTable: false },
  { value: 'table', label: 'Table', showSchema: true, showTable: false },
  { value: 'view', label: 'View', showSchema: true, showTable: false },
  { value: 'column', label: 'Column', showSchema: true, showTable: true },
  { value: 'procedure', label: 'Procedure', showSchema: true, showTable: false },
  { value: 'function', label: 'Function', showSchema: true, showTable: false },
  { value: 'index', label: 'Index', showSchema: true, showTable: true },
] as const;

export const DETAIL_LEVEL_OPTIONS = [
  { value: 'names', label: 'Names (minimal)' },
  { value: 'summary', label: 'Summary (metadata)' },
  { value: 'full', label: 'Full (all details)' },
] as const;

type SearchObjectType = typeof OBJECT_TYPE_OPTIONS[number]['value'];
type SearchDetailLevel = typeof DETAIL_LEVEL_OPTIONS[number]['value'];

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
  detail_level: 'names',
  pattern: '%',
  schema: '',
  table: '',
  limit: '100',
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
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
      errors.limit = 'Enter a whole number between 1 and 1000.';
    }
  }

  return errors;
}

export function buildSearchObjectsArgs(values: SearchObjectsValues): Record<string, unknown> {
  const args: Record<string, unknown> = {
    object_type: values.object_type,
    pattern: values.pattern.trim() || '%',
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
