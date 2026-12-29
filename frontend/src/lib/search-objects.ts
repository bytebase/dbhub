export type SearchObjectType =
  | 'schema'
  | 'table'
  | 'view'
  | 'column'
  | 'procedure'
  | 'function'
  | 'index';

export type SearchDetailLevel = 'names' | 'summary' | 'full';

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

export const OBJECT_TYPE_OPTIONS: ReadonlyArray<{ value: SearchObjectType; label: string }> = [
  { value: 'schema', label: 'Schema' },
  { value: 'table', label: 'Table' },
  { value: 'view', label: 'View' },
  { value: 'column', label: 'Column' },
  { value: 'procedure', label: 'Procedure' },
  { value: 'function', label: 'Function' },
  { value: 'index', label: 'Index' },
];

export const DETAIL_LEVEL_OPTIONS: ReadonlyArray<{ value: SearchDetailLevel; label: string }> = [
  { value: 'names', label: 'Names (minimal)' },
  { value: 'summary', label: 'Summary (metadata)' },
  { value: 'full', label: 'Full (all details)' },
];

const OBJECT_TYPE_SET = new Set<string>(OBJECT_TYPE_OPTIONS.map((o) => o.value));
const DETAIL_LEVEL_SET = new Set<string>(DETAIL_LEVEL_OPTIONS.map((o) => o.value));

export const DEFAULT_SEARCH_OBJECTS_VALUES: SearchObjectsValues = {
  object_type: 'table',
  detail_level: 'names',
  pattern: '%',
  schema: '',
  table: '',
  limit: '100',
};

export function isSearchObjectType(value: string | null): value is SearchObjectType {
  return value !== null && OBJECT_TYPE_SET.has(value);
}

export function isSearchDetailLevel(value: string | null): value is SearchDetailLevel {
  return value !== null && DETAIL_LEVEL_SET.has(value);
}

export function supportsSchemaFilter(objectType: SearchObjectType): boolean {
  return objectType !== 'schema';
}

export function supportsTableFilter(objectType: SearchObjectType): boolean {
  return objectType === 'column' || objectType === 'index';
}

export function validateSearchObjects(values: SearchObjectsValues): SearchObjectsErrors {
  const errors: SearchObjectsErrors = {};

  if (supportsTableFilter(values.object_type) && values.table.trim() && !values.schema.trim()) {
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

  if (supportsSchemaFilter(values.object_type) && values.schema.trim()) {
    args.schema = values.schema.trim();
  }
  if (supportsTableFilter(values.object_type) && values.table.trim()) {
    args.table = values.table.trim();
  }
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
