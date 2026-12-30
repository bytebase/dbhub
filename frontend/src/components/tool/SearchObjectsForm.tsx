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

function SearchLabel({ id, label, required }: { id: string; label: string; required?: boolean }) {
  return (
    <label htmlFor={id} {...stylex.props(text.label, styles.label)}>
      {label}
      <span {...stylex.props(text.caption, text.muted, styles.requirement)}>
        {required ? 'Required' : 'Optional'}
      </span>
    </label>
  );
}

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
      <SearchLabel id={id} label={label} required={required} />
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

interface SearchFieldProps {
  name: 'pattern' | 'limit' | 'schema' | 'table';
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  required?: boolean;
  hint?: React.ReactNode;
  error?: string;
}

function SearchField({ name, label, value, onChange, placeholder, required, hint, error }: SearchFieldProps) {
  const id = useId();
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
  return (
    <div {...stylex.props(layout.stack, styles.field)}>
      <SearchLabel id={id} label={label} required={required} />
      <Input
        id={id}
        name={name}
        {...(name === 'limit'
          ? { type: 'number', inputMode: 'numeric', min: SEARCH_LIMIT.min, max: SEARCH_LIMIT.max, step: 1 } as const
          : { type: 'text', spellCheck: false, 'data-1p-ignore': true } as const)}
        value={value}
        onChange={event => onChange(event.currentTarget.value)}
        placeholder={placeholder}
        autoComplete="off"
        aria-required={required || undefined}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        sx={styles.control}
        inputSx={styles.input}
      />
      {hint && <p id={`${id}-hint`} {...stylex.props(text.caption, text.muted)}>{hint}</p>}
      {error && <p id={`${id}-error`} role="alert" {...stylex.props(text.caption, styles.error)}>{error}</p>}
    </div>
  );
}

interface SearchObjectsFormProps {
  values: SearchObjectsValues;
  errors: SearchObjectsErrors;
  onChange: (values: SearchObjectsValues) => void;
}

export function SearchObjectsForm({ values, errors, onChange }: SearchObjectsFormProps) {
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
        <SearchField
          name="pattern" label="Pattern" value={values.pattern}
          onChange={pattern => onChange({ ...values, pattern })}
          placeholder="e.g., %user% or exact_name"
          hint={<>SQL LIKE pattern (<code>%</code> = any chars, <code>_</code> = one char, default <code>{DEFAULT_SEARCH_OBJECTS_VALUES.pattern}</code>).</>}
        />
        <SearchField
          name="limit" label="Limit" value={values.limit}
          onChange={limit => onChange({ ...values, limit })}
          placeholder={DEFAULT_SEARCH_OBJECTS_VALUES.limit}
          hint={`Max ${SEARCH_LIMIT.max} (default ${DEFAULT_SEARCH_OBJECTS_VALUES.limit}).`}
          error={errors.limit}
        />
      </div>

      {showSchema && (
        <div {...stylex.props(showTable ? styles.rowTwoCol : layout.stack)}>
          <SearchField
            name="schema" label="Schema" value={values.schema}
            onChange={schema => onChange({ ...values, schema })}
            placeholder="e.g., public"
            required={Boolean(table)}
            error={errors.schema}
          />
          {showTable && (
            <SearchField
              name="table" label="Table" value={values.table}
              onChange={table => onChange({ ...values, table })}
              placeholder="e.g., users"
              hint="Filter to one table (requires schema)."
            />
          )}
        </div>
      )}
    </div>
  );
}
