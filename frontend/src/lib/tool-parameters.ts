import { parseNumericInput } from './numeric-input';
import { ownValue } from './utils';
import type { ToolParameter } from '../types/datasource';

type ParameterValue = string | number | boolean | string[] | undefined;
export type ParameterValues = Record<string, ParameterValue>;

// Named controls become properties of their form and can hide methods like checkValidity.
export function parameterInputName(name: string): string {
  return `dbhub-param-${name}`;
}

interface ParameterSpec {
  inputType: 'text' | 'checkbox';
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

function numericSpec(integer: boolean): ParameterSpec {
  return {
    // A number input hides invalid URL values by replacing them with an empty string.
    inputType: 'text',
    inputMode: integer ? 'numeric' : 'decimal',
    parse: value => typeof value === 'string' || typeof value === 'number'
      ? parseNumericInput(String(value), integer) : undefined,
    validate: value => {
      if (value === '' || parseNumericInput(value, integer) !== undefined) return '';
      if (!integer) return 'Enter a finite number.';
      return Math.abs(Number(value)) > Number.MAX_SAFE_INTEGER
        ? `Enter a whole number between ${Number.MIN_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`
        : 'Enter a whole number.';
    },
  };
}

const decimal = numericSpec(false);
const specs = new Map<string, ParameterSpec>([
  ['string', text],
  ['float', decimal],
  ['number', decimal],
  ['integer', numericSpec(true)],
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
