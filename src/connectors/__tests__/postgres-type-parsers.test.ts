import { describe, it, expect } from 'vitest';
import pg from 'pg';
import { postgresTypeParsers } from '../postgres/type-parsers.js';

const { builtins } = pg.types;
const OID_NUMERIC_ARRAY = 1231;

describe('PostgreSQL type parsers', () => {
  // Keep the server's text for both scalars and array literals (#416, #591).
  it.each([
    [builtins.DATE, '2026-01-01'],
    [builtins.TIMESTAMP, '2026-01-01 12:00:00.123456'],
    [builtins.TIMESTAMPTZ, '2026-01-01 12:00:00+05:30'],
    [builtins.INTERVAL, '1 year 2 mons 3 days 04:05:06'],
    [1182, '{2026-01-01,NULL}'],
    [1115, '{"2026-01-01 12:00:00"}'],
    [1185, '{"2026-01-01 12:00:00+05:30"}'],
    [1187, '{"1 day",-01:30:00}'],
  ])('preserves text for OID %i without changing the global parser', (oid, text) => {
    const parse = postgresTypeParsers.getTypeParser(oid);
    expect(parse(text)).toBe(text);
    expect(parse).not.toBe(pg.types.getTypeParser(oid, 'text'));
    expect(postgresTypeParsers.getTypeParser(oid, 'binary')).toBe(pg.types.getTypeParser(oid, 'binary'));
  });

  it.each([
    ["json", 114, 199],
    ["jsonb", 3802, 3807],
  ])("keeps large integers inside %s and its arrays exact", (_type, scalar, array) => {
    const parse = postgresTypeParsers.getTypeParser(array, "text");
    expect(postgresTypeParsers.getTypeParser(scalar, "text")('{"id": 9007199254740993, "n": 1}'))
      .toEqual({ id: "9007199254740993", n: 1 });
    expect(parse('{"{\\"id\\": 9007199254740993}",NULL}')).toEqual([{ id: "9007199254740993" }, null]);
    expect(parse('{{1,2},{9007199254740993,4}}')).toEqual([[1, 2], ["9007199254740993", 4]]);
  });

  // pg-types parses numeric[] elements with parseFloat, while a scalar numeric stays text
  it.each([
    ['numeric', builtins.NUMERIC, '12345678901234567890.12', '12345678901234567890.12'],
    ['numeric[]', OID_NUMERIC_ARRAY, '{12345678901234567890.12,0.10,NULL,NaN}', ['12345678901234567890.12', '0.10', null, 'NaN']],
    ['a 2D numeric[]', OID_NUMERIC_ARRAY, '{{1.0,2.50},{3,4}}', [['1.0', '2.50'], ['3', '4']]],
  ])('keeps every digit of %s', (_type, oid, text, expected) => {
    expect(postgresTypeParsers.getTypeParser(oid, 'text')(text)).toEqual(expected);
  });

  // pg-types has no parser for these arrays, so they came back as the literal text
  it.each([
    ['name[]', 1003, '{pg_catalog,"my schema",NULL}', ['pg_catalog', 'my schema', null]],
    ['aclitem[]', 1034, '{postgres=arwdDxtm/postgres,=r/postgres}', ['postgres=arwdDxtm/postgres', '=r/postgres']],
    ['int4range[]', 3905, '{"[1,5)","[7,9)"}', ['[1,5)', '[7,9)']],
    ['a 2D bit[]', 1561, '{{101,010},{111,000}}', [['101', '010'], ['111', '000']]],
  ])('returns the elements of %s as an array', (_type, oid, text, expected) => {
    expect(postgresTypeParsers.getTypeParser(oid, 'text')(text)).toEqual(expected);
  });

  it('delegates every other type to the default pg-types parsers', () => {
    expect(postgresTypeParsers.getTypeParser(builtins.INT4, 'text')('42')).toBe(42);
    expect(postgresTypeParsers.getTypeParser(builtins.TIME, 'text')('12:00:00.123456')).toBe('12:00:00.123456');
    expect(postgresTypeParsers.getTypeParser(builtins.INT4, 'binary')).toBe(pg.types.getTypeParser(builtins.INT4, 'binary'));
  });

  it('does not mutate the process-wide pg.types registry', () => {
    expect(pg.types.getTypeParser(builtins.TIMESTAMP, 'text')('2026-01-01 12:00:00')).toBeInstanceOf(Date);
    expect(pg.types.getTypeParser(builtins.INTERVAL, 'text')('1 day')).not.toBe('1 day');
  });
});
