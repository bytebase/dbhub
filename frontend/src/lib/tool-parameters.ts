import { ownValue } from './utils';
import type { ToolParameter } from '../types/datasource';

type ParameterValue = string | number | boolean | string[] | undefined;
export type ParameterValues = Record<string, ParameterValue>;

interface ParameterSpec {
  inputType: 'text' | 'number' | 'checkbox';
  inputMode?: 'numeric' | 'decimal';
  hint?: string;
  parse: (value: ParameterValue, required: boolean) => ParameterValue;
  validate?: (value: string, required: boolean) => string;
}

function arrayItems(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(Boolean);
}

const text: ParameterSpec = {
  inputType: 'text',
  parse: value => value === '' ? undefined : value,
};

const decimal: ParameterSpec = {
  inputType: 'number',
  inputMode: 'decimal',
  parse: value => value === undefined || value === '' ? undefined : Number(value),
};

const specs = new Map<string, ParameterSpec>([
  ['string', text],
  ['float', decimal],
  ['number', decimal],
  ['integer', {
    ...decimal,
    inputMode: 'numeric',
    // Keep rounded integers out of the SQL preview as well as the submitted arguments.
    parse: value => value !== '' && Number.isSafeInteger(Number(value)) ? Number(value) : undefined,
    validate: value => {
      if (value === '') return '';
      const number = Number(value);
      if (!Number.isInteger(number)) return 'Enter a whole number.';
      return Number.isSafeInteger(number) ? '' : `Enter a whole number between ${Number.MIN_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`;
    },
  }],
  ['array', {
    inputType: 'text',
    hint: 'Separate values with commas.',
    parse: value => value === undefined || value === '' ? undefined : arrayItems(String(value)),
    validate: (value, required) => required && !arrayItems(value).length ? 'Enter at least one value.' : '',
  }],
  ['boolean', {
    inputType: 'checkbox',
    // An untouched optional checkbox leaves the server's default in effect.
    parse: (value, required) => value === undefined && !required ? undefined : value === true || value === 'true',
  }],
]);

export function parameterSpec(type: string): ParameterSpec {
  return specs.get(type) ?? text;
}

export function parseParameterValues(parameters: ToolParameter[], values: ParameterValues): ParameterValues {
  return Object.fromEntries(parameters.flatMap(({ name, type, required }) => {
    const parsed = parameterSpec(type).parse(ownValue(values, name), required);
    return parsed === undefined ? [] : [[name, parsed]];
  }));
}

export function validateParameterInput(input: HTMLInputElement, { type, required }: ToolParameter): string {
  const { validate } = parameterSpec(type);
  input.setCustomValidity(validate?.(input.value, required) ?? '');
  if (input.validity.badInput) return 'Enter a number.';
  if (input.validity.valueMissing) return 'Enter a value.';
  return input.validationMessage;
}
