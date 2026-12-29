import { useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Input } from '../ui/input';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '../ui/select';
import { layout, text } from '../../styles';
import { colors, media } from '../../tokens.stylex';
import {
  DETAIL_LEVEL_OPTIONS,
  OBJECT_TYPE_OPTIONS,
  supportsSchemaFilter,
  supportsTableFilter,
  type SearchDetailLevel,
  type SearchObjectType,
  type SearchObjectsErrors,
  type SearchObjectsValues,
} from '../../lib/search-objects';

const OBJECT_TYPE_ITEMS: Record<SearchObjectType, string> = Object.fromEntries(
  OBJECT_TYPE_OPTIONS.map(({ value, label }) => [value, label])
) as Record<SearchObjectType, string>;

const DETAIL_LEVEL_ITEMS: Record<SearchDetailLevel, string> = Object.fromEntries(
  DETAIL_LEVEL_OPTIONS.map(({ value, label }) => [value, label])
) as Record<SearchDetailLevel, string>;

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
