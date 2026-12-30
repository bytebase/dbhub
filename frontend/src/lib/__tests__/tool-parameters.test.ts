import { describe, expect, it } from 'vitest';
import { parameterSpec, parseParameterValues, validateParameterInput, type ParameterValues } from '../tool-parameters';

describe('parseParameterValues', () => {
  it.each<[string, boolean, ParameterValues[string], ParameterValues]>([
    ['boolean', false, undefined, {}],
    ['boolean', true, undefined, { p: false }],
    ['boolean', false, false, { p: false }],
    ['boolean', false, true, { p: true }],
    ['boolean', false, 'true', { p: true }],
    ['boolean', true, 'false', { p: false }],
    ['boolean', false, '', { p: false }],
    ['string', false, '', {}],
    ['string', true, '  a  ', { p: '  a  ' }],
    ['integer', true, '0', { p: 0 }],
    ['integer', false, '', {}],
    ['integer', true, '9007199254740991', { p: Number.MAX_SAFE_INTEGER }],
    ['integer', true, '-9007199254740991', { p: Number.MIN_SAFE_INTEGER }],
    ['integer', true, '9007199254740993', {}],
    ['integer', false, '-9007199254740992', {}],
    ['integer', false, '', {}],
    ['float', true, '2.3', { p: 2.3 }],
    ['number', false, '-1.5', { p: -1.5 }],
    ['array', false, undefined, {}],
    ['array', true, ' a, ,b, ', { p: ['a', 'b'] }],
    ['array', false, ['a', 'b'], { p: ['a', 'b'] }],
    ['unknown', false, '42', { p: '42' }],
  ])('parses %s (required %s) from %j', (type, required, value, expected) => {
    const parameter = { name: 'p', type, required, description: '' };
    expect(parseParameterValues([parameter], { p: value, unrelated: 'ignored' })).toStrictEqual(expected);
  });
});

describe('validateParameterInput', () => {
  it.each([
    ['array', true, ' ,  ,', 'Enter at least one value.'],
    ['array', true, ' , ok,', ''],
    ['array', false, ' , ', ''],
    ['integer', false, '', ''],
    ['integer', true, '', 'Enter a number.', { badInput: true }],
    ['integer', true, '', 'Enter a value.', { valueMissing: true }],
    ['integer', true, '2.5', 'Enter a whole number.'],
    ['integer', true, '2.0', ''],
    ['integer', true, '9007199254740991', ''],
    ['integer', false, '-9007199254740991', ''],
    ['integer', true, '9007199254740993', 'Enter a whole number between -9007199254740991 and 9007199254740991.'],
    ['integer', false, '-9007199254740992', 'Enter a whole number between -9007199254740991 and 9007199254740991.'],
    ['float', true, '2.5', ''],
  ] as const)('validates %s (required %s) from %j with message %j', (type, required, value, expected, validity: Partial<ValidityState> = {}) => {
    const input = {
      value,
      validity,
      validationMessage: 'stale',
      setCustomValidity(message: string) { this.validationMessage = message; },
    };
    const parameter = { name: 'p', type, required, description: '' };
    expect(validateParameterInput(input as HTMLInputElement, parameter)).toBe(expected);
  });
});

describe('parameterSpec', () => {
  it.each([
    ['string', 'text', undefined, undefined],
    ['unknown', 'text', undefined, undefined],
    ['integer', 'number', 'numeric', undefined],
    ['number', 'number', 'decimal', undefined],
    ['float', 'number', 'decimal', undefined],
    ['array', 'text', undefined, 'Separate values with commas.'],
    ['boolean', 'checkbox', undefined, undefined],
  ] as const)('configures the %s input', (type, inputType, inputMode, hint) => {
    const spec = parameterSpec(type);
    expect([spec.inputType, spec.inputMode, spec.hint]).toEqual([inputType, inputMode, hint]);
  });
});

it.each(['constructor', 'toString', '__proto__'])('only parses an explicitly supplied %s', name => {
  const parameters = [{ name, type: 'string', required: false, description: '' }];
  expect(parseParameterValues(parameters, {})).toStrictEqual({});
  expect(parseParameterValues(parameters, { [name]: 'ok' })).toStrictEqual({ [name]: 'ok' });
});
