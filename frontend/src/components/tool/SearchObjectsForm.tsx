import { useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Input } from '../ui/input';
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '../ui/select';
import { layout, text } from '../../styles';
import { colors, media } from '../../tokens.stylex';
import {
  DEFAULT_SEARCH_OBJECTS_VALUES,
  DETAIL_LEVEL_OPTIONS,
  OBJECT_TYPE_OPTIONS,
  SEARCH_LIMIT,
  getSearchFilters,
  type SearchObjectsErrors,
  type SearchObjectsValues,
} from '../../lib/search-objects';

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

interface SearchSelectProps<Value extends string> {
  label: string;
  required?: boolean;
  options: ReadonlyArray<{ value: Value; label: string }>;
  value: Value;
  onChange: (value: Value) => void;
}

function SearchSelect<Value extends string>({ label, required, options, value, onChange }: SearchSelectProps<Value>) {
  const id = useId();
  return (
    <div {...stylex.props(layout.stack, styles.field)}>
      <label htmlFor={id} {...stylex.props(text.label, styles.label)}>
        {label}
        <span {...stylex.props(text.caption, text.muted, styles.requirement)}>
          {required ? 'Required' : 'Optional'}
        </span>
      </label>
      <Select<Value>
        items={options}
        value={value}
        onValueChange={next => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger id={id} sx={styles.selectTrigger}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {options.map(option => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

interface SearchObjectsFormProps {
  values: SearchObjectsValues;
  errors: SearchObjectsErrors;
  onChange: (values: SearchObjectsValues) => void;
}

export function SearchObjectsForm({ values, errors, onChange }: SearchObjectsFormProps) {
  const patternId = useId();
  const limitId = useId();
  const schemaId = useId();
  const tableId = useId();

  const { showSchema, showTable, table } = getSearchFilters(values);

  return (
    <div {...stylex.props(layout.stack, styles.form)}>
      <div {...stylex.props(styles.rowTwoCol)}>
        <SearchSelect
          label="Object type"
          required
          options={OBJECT_TYPE_OPTIONS}
          value={values.object_type}
          onChange={object_type => onChange({ ...values, object_type })}
        />
        <SearchSelect
          label="Detail level"
          options={DETAIL_LEVEL_OPTIONS}
          value={values.detail_level}
          onChange={detail_level => onChange({ ...values, detail_level })}
        />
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
            SQL LIKE pattern (<code>%</code> = any chars, <code>_</code> = one char, default <code>{DEFAULT_SEARCH_OBJECTS_VALUES.pattern}</code>).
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
            min={SEARCH_LIMIT.min}
            max={SEARCH_LIMIT.max}
            step={1}
            value={values.limit}
            onChange={(event) => onChange({ ...values, limit: event.currentTarget.value })}
            placeholder={DEFAULT_SEARCH_OBJECTS_VALUES.limit}
            autoComplete="off"
            aria-describedby={[`${limitId}-hint`, errors.limit && `${limitId}-error`].filter(Boolean).join(' ')}
            aria-invalid={errors.limit ? true : undefined}
            sx={styles.control}
            inputSx={styles.input}
          />
          <p id={`${limitId}-hint`} {...stylex.props(text.caption, text.muted)}>
            Max {SEARCH_LIMIT.max} (default {DEFAULT_SEARCH_OBJECTS_VALUES.limit}).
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
                {table ? 'Required' : 'Optional'}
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
