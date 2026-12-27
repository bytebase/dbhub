import { useId, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Input } from '../ui/input';
import { Checkbox } from '../ui/checkbox';
import type { ToolParameter } from '../../types/datasource';
import { layout, text } from '../../styles';
import { colors, radius } from '../../tokens.stylex';

const styles = stylex.create({
  form: { gap: '1.25rem' },
  field: { gap: '0.375rem' },
  label: { minWidth: 0 },
  requirement: { marginLeft: '0.5rem', fontWeight: 400 },
  checkboxLabel: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.75rem',
    minHeight: '2.75rem',
    borderRadius: radius.md,
    cursor: 'pointer',
  },
  inputLabel: { display: 'block' },
  // A 44px field at 16px on every screen: parameters are typed on phones too.
  control: { fontSize: '1rem' },
  input: { minHeight: '2.75rem' },
  error: { color: colors.destructiveForeground },
});

export type ParameterValues = Record<string, string | number | boolean | string[] | undefined>;

interface ParameterFormProps {
  parameters: ToolParameter[];
  values: ParameterValues;
  onChange: (values: ParameterValues) => void;
}

export function parseParameterValues(parameters: ToolParameter[], values: ParameterValues): ParameterValues {
  return Object.fromEntries(parameters.flatMap(({ name, type, required }) => {
    const value = values[name];
    if (type === 'boolean') {
      if (value === undefined && !required) return [];
      return [[name, value === true || value === 'true']];
    }
    if (value === undefined || value === '') return [];
    if (['integer', 'number', 'float'].includes(type)) return [[name, Number(value)]];
    if (type === 'array') return [[name, String(value).split(',').map(item => item.trim()).filter(Boolean)]];
    return [[name, value]];
  }));
}

export function ParameterForm({ parameters, values, onChange }: ParameterFormProps) {
  return (
    <div {...stylex.props(layout.stack, styles.form)}>
      {parameters.map(parameter => (
        <ParameterInput
          key={parameter.name}
          parameter={parameter}
          value={values[parameter.name]}
          onChange={value => onChange({ ...values, [parameter.name]: value })}
        />
      ))}
    </div>
  );
}

function ParameterInput({ parameter, value, onChange }: {
  parameter: ToolParameter;
  value: ParameterValues[string];
  onChange: (value: ParameterValues[string]) => void;
}) {
  const id = useId();
  const [error, setError] = useState('');
  const { name, type, required, description } = parameter;
  const isBoolean = type === 'boolean';
  const isNumeric = ['integer', 'number', 'float'].includes(type);
  const hint = [description, type === 'array' ? 'Separate values with commas.' : ''].filter(Boolean).join(' ');
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
  const label = (
    <span {...stylex.props(text.label, text.anywhere, styles.label)}>
      <span {...stylex.props(text.mono)}>{name}</span>
      <span {...stylex.props(text.caption, text.muted, styles.requirement)}>{' '}{required ? 'Required' : 'Optional'}</span>
    </span>
  );

  return (
    <div {...stylex.props(layout.stack, styles.field)}>
      {isBoolean ? (
        <label htmlFor={id} {...stylex.props(styles.checkboxLabel)}>
          <Checkbox id={id} name={name} checked={value === true || value === 'true'} onCheckedChange={onChange} aria-describedby={describedBy} />
          {label}
        </label>
      ) : (
        <>
          <label htmlFor={id} {...stylex.props(styles.inputLabel)}>{label}</label>
          <Input
            id={id}
            name={name}
            type={isNumeric ? 'number' : 'text'}
            step="any"
            inputMode={isNumeric ? (type === 'integer' ? 'numeric' : 'decimal') : undefined}
            required={required}
            value={Array.isArray(value) ? value.join(', ') : typeof value === 'boolean' ? String(value) : value ?? ''}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            aria-describedby={describedBy}
            aria-invalid={error ? true : undefined}
            sx={styles.control}
            inputSx={styles.input}
            onChange={event => {
              const message = validateParameterInput(event.currentTarget, parameter);
              if (error) setError(message);
              onChange(event.currentTarget.value);
            }}
            onBlur={event => setError(validateParameterInput(event.currentTarget, parameter))}
            onInvalid={event => {
              event.preventDefault();
              setError(validateParameterInput(event.currentTarget, parameter));
            }}
          />
        </>
      )}
      {hint && <p id={`${id}-hint`} {...stylex.props(text.caption, text.muted, text.prose, text.pretty, text.anywhere)}>{hint}</p>}
      {error && <p id={`${id}-error`} role="alert" {...stylex.props(text.caption, styles.error)}>{error}</p>}
    </div>
  );
}

export function validateParameterInput(input: HTMLInputElement, { type, required }: ToolParameter) {
  input.setCustomValidity('');
  if (required && type === 'array' && !input.value.split(',').some(item => item.trim())) {
    input.setCustomValidity('Enter at least one value.');
  }
  if (type === 'integer' && input.value !== '' && !Number.isInteger(Number(input.value))) {
    input.setCustomValidity('Enter a whole number.');
  }
  if (input.validity.badInput) return 'Enter a number.';
  if (input.validity.valueMissing) return 'Enter a value.';
  return input.validationMessage;
}
