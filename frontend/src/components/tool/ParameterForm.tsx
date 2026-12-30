import { ownValue } from '../../lib/utils';
import { useId, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Input } from '../ui/input';
import { Checkbox } from '../ui/checkbox';
import { parameterInputName, parameterSpec, validateParameterInput, type ParameterValues } from '../../lib/tool-parameters';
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

interface ParameterFormProps {
  parameters: ToolParameter[];
  values: ParameterValues;
  onChange: (values: ParameterValues) => void;
}

export function ParameterForm({ parameters, values, onChange }: ParameterFormProps) {
  return (
    <div {...stylex.props(layout.stack, styles.form)}>
      {parameters.map(parameter => (
        <ParameterInput
          key={parameter.name}
          parameter={parameter}
          value={ownValue(values, parameter.name)}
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
  const spec = parameterSpec(type);
  const hint = [description, spec.hint].filter(Boolean).join(' ');
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
  const label = (
    <span {...stylex.props(text.label, text.anywhere, styles.label)}>
      <span {...stylex.props(text.mono)}>{name}</span>
      <span {...stylex.props(text.caption, text.muted, styles.requirement)}>{' '}{required ? 'Required' : 'Optional'}</span>
    </span>
  );

  return (
    <div {...stylex.props(layout.stack, styles.field)}>
      {spec.inputType === 'checkbox' ? (
        <label htmlFor={id} {...stylex.props(styles.checkboxLabel)}>
          <Checkbox id={id} name={parameterInputName(name)} checked={spec.parse(value, required) === true} onCheckedChange={onChange} aria-describedby={describedBy} />
          {label}
        </label>
      ) : (
        <>
          <label htmlFor={id} {...stylex.props(styles.inputLabel)}>{label}</label>
          <Input
            id={id}
            name={parameterInputName(name)}
            type={spec.inputType}
            inputMode={spec.inputMode}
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
