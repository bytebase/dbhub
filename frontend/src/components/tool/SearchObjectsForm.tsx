import { useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Input } from '../ui/input';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '../ui/select';
import { layout, text } from '../../styles';
import { colors, media } from '../../tokens.stylex';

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

const OBJECT_TYPE_ITEMS: Record<SearchObjectType, string> = Object.fromEntries(
  OBJECT_TYPE_OPTIONS.map(({ value, label }) => [value, label])
) as Record<SearchObjectType, string>;

const DETAIL_LEVEL_ITEMS: Record<SearchDetailLevel, string> = Object.fromEntries(
  DETAIL_LEVEL_OPTIONS.map(({ value, label }) => [value, label])
) as Record<SearchDetailLevel, string>;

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

const styles = stylex.create({
  form: { gap: '1.25rem' },
  rowTwoCol: {
    display: 'grid',
    gridTemplateColumns: { default: '1fr', [media.sm]: 'repeat(2, minmax(0, 1fr))' },
    gap: '1rem',
  },
  rowPatternLimit: {
    display: 'grid',
    gridTemplateColumns: { default: '1fr', [media.sm]: 'minmax(0, 1fr) 10rem' },
    gap: '1rem',
  },
  field: { gap: '0.375rem', minWidth: 0 },
  label: { display: 'block', minWidth: 0 },
  requirement: { marginLeft: '0.5rem', fontWeight: 400 },
  // Match ParameterForm: 44px touch target at 16px so inputs never trigger iOS zoom.
  control: { fontSize: '1rem' },
  input: { minHeight: '2.75rem' },
  selectTrigger: { minHeight: '2.75rem', fontSize: '1rem' },
  error: { color: colors.destructiveForeground },
});

interface SearchObjectsFormProps {
  values: SearchObjectsValues;
  errors: SearchObjectsErrors;
  onChange: (values: SearchObjectsValues) => void;
}

export function SearchObjectsForm({ values, errors, onChange }: SearchObjectsFormProps) {
  const objectTypeId = useId();
  const detailLevelId = useId();
  const patternId = useId();
  const limitId = useId();
  const schemaId = useId();
  const tableId = useId();

  const showSchema = supportsSchemaFilter(values.object_type);
  const showTable = supportsTableFilter(values.object_type);
  const schemaRequired = showTable && values.table.trim().length > 0;

  return (
    <div {...stylex.props(layout.stack, styles.form)}>
      <div {...stylex.props(styles.rowTwoCol)}>
        <div {...stylex.props(layout.stack, styles.field)}>
          <label htmlFor={objectTypeId} {...stylex.props(text.label, styles.label)}>
            Object type
            <span {...stylex.props(text.caption, text.muted, styles.requirement)}>Required</span>
          </label>
          <Select
            items={OBJECT_TYPE_ITEMS}
            value={values.object_type}
            onValueChange={(nextValue) => {
              if (nextValue) {
                onChange({ ...values, object_type: nextValue as SearchObjectType });
              }
            }}
          >
            <SelectTrigger id={objectTypeId} sx={styles.selectTrigger}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {OBJECT_TYPE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <div {...stylex.props(layout.stack, styles.field)}>
          <label htmlFor={detailLevelId} {...stylex.props(text.label, styles.label)}>
            Detail level
            <span {...stylex.props(text.caption, text.muted, styles.requirement)}>Optional</span>
          </label>
          <Select
            items={DETAIL_LEVEL_ITEMS}
            value={values.detail_level}
            onValueChange={(nextValue) => {
              if (nextValue) {
                onChange({ ...values, detail_level: nextValue as SearchDetailLevel });
              }
            }}
          >
            <SelectTrigger id={detailLevelId} sx={styles.selectTrigger}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {DETAIL_LEVEL_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>

      <div {...stylex.props(styles.rowPatternLimit)}>
        <div {...stylex.props(layout.stack, styles.field)}>
          <label htmlFor={patternId} {...stylex.props(text.label, styles.label)}>
            Pattern
            <span {...stylex.props(text.caption, text.muted, styles.requirement)}>Optional</span>
          </label>
          <Input
            id={patternId}
            name="pattern"
            type="text"
            value={values.pattern}
            onChange={(event) => onChange({ ...values, pattern: event.currentTarget.value })}
            placeholder="e.g., %user% or exact_name"
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            aria-describedby={`${patternId}-hint`}
            sx={styles.control}
            inputSx={styles.input}
          />
          <p id={`${patternId}-hint`} {...stylex.props(text.caption, text.muted)}>
            SQL LIKE pattern (<code>%</code> = any chars, <code>_</code> = one char, default <code>%</code>).
          </p>
        </div>

        <div {...stylex.props(layout.stack, styles.field)}>
          <label htmlFor={limitId} {...stylex.props(text.label, styles.label)}>
            Limit
            <span {...stylex.props(text.caption, text.muted, styles.requirement)}>Optional</span>
          </label>
          <Input
            id={limitId}
            name="limit"
            type="number"
            inputMode="numeric"
            min={1}
            max={1000}
            step={1}
            value={values.limit}
            onChange={(event) => onChange({ ...values, limit: event.currentTarget.value })}
            placeholder="100"
            autoComplete="off"
            aria-describedby={[`${limitId}-hint`, errors.limit && `${limitId}-error`].filter(Boolean).join(' ')}
            aria-invalid={errors.limit ? true : undefined}
            sx={styles.control}
            inputSx={styles.input}
          />
          <p id={`${limitId}-hint`} {...stylex.props(text.caption, text.muted)}>
            Max 1000 (default 100).
          </p>
          {errors.limit && (
            <p id={`${limitId}-error`} role="alert" {...stylex.props(text.caption, styles.error)}>
              {errors.limit}
            </p>
          )}
        </div>
      </div>

      {showSchema && (
        <div {...stylex.props(showTable ? styles.rowTwoCol : layout.stack)}>
          <div {...stylex.props(layout.stack, styles.field)}>
            <label htmlFor={schemaId} {...stylex.props(text.label, styles.label)}>
              Schema
              <span {...stylex.props(text.caption, text.muted, styles.requirement)}>
                {schemaRequired ? 'Required' : 'Optional'}
              </span>
            </label>
            <Input
              id={schemaId}
              name="schema"
              type="text"
              value={values.schema}
              onChange={(event) => onChange({ ...values, schema: event.currentTarget.value })}
              placeholder="e.g., public"
              autoComplete="off"
              spellCheck={false}
              data-1p-ignore
              aria-describedby={errors.schema ? `${schemaId}-error` : undefined}
              aria-invalid={errors.schema ? true : undefined}
              sx={styles.control}
              inputSx={styles.input}
            />
            {errors.schema && (
              <p id={`${schemaId}-error`} role="alert" {...stylex.props(text.caption, styles.error)}>
                {errors.schema}
              </p>
            )}
          </div>

          {showTable && (
            <div {...stylex.props(layout.stack, styles.field)}>
              <label htmlFor={tableId} {...stylex.props(text.label, styles.label)}>
                Table
                <span {...stylex.props(text.caption, text.muted, styles.requirement)}>Optional</span>
              </label>
              <Input
                id={tableId}
                name="table"
                type="text"
                value={values.table}
                onChange={(event) => onChange({ ...values, table: event.currentTarget.value })}
                placeholder="e.g., users"
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore
                aria-describedby={`${tableId}-hint`}
                sx={styles.control}
                inputSx={styles.input}
              />
              <p id={`${tableId}-hint`} {...stylex.props(text.caption, text.muted)}>
                Filter to one table (requires schema).
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
