import { describe, it, expect } from 'vitest';
import { parseJsonColumn } from '../json-parser.js';

describe('parseJsonColumn', () => {
  it.each([
    ['a large ID', '{"id": 9007199254740993}', { id: '9007199254740993' }],
    ['a negative one', '{"id": -9007199254740993}', { id: '-9007199254740993' }],
    ['one nested in arrays and objects', '{"a": [{"b": 12345678901234567890}, 5]}', { a: [{ b: '12345678901234567890' }, 5] }],
    ['a bare top-level value', '9007199254740993', '9007199254740993'],
    // 2^53 is even, so JSON.parse happens to get it right, but it is outside the safe range
    ['the first integer outside the safe range', '9007199254740992', '9007199254740992'],
  ])('returns the exact digits of %s as a string', (_name, text, expected) => {
    expect(parseJsonColumn(text)).toEqual(expected);
  });

  it.each([
    ['the largest safe integer', '{"id": 9007199254740991}'],
    ['the smallest safe integer', '{"id": -9007199254740991}'],
    ['digits inside a string', '{"id": "9007199254740993"}'],
    ['a long fraction', '{"n": 0.1234567890123456789}'],
    ['exponent notation next to a long string', '{"n": 1e20, "s": "1234567890123456"}'],
    ['null, booleans and empty containers', '[null, true, {}, [], ""]'],
  ])('matches JSON.parse for %s', (_name, text) => {
    expect(parseJsonColumn(text)).toEqual(JSON.parse(text));
  });

  it('throws on invalid JSON like JSON.parse', () => {
    expect(() => parseJsonColumn('{"id": 9007199254740993')).toThrow(SyntaxError);
  });
});
