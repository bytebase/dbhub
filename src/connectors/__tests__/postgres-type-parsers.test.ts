import { describe, it, expect } from 'vitest';
import pg from 'pg';
import { postgresTypeParsers, VERBATIM_DATE_TIME_OIDS } from '../postgres/type-parsers.js';

const OID_DATE = 1082;
const OID_TIMESTAMP = 1114;
const OID_TIMESTAMPTZ = 1184;
const OID_TIME = 1083;
const OID_INT4 = 23;
const OID_TIMESTAMP_ARRAY = 1115;
const OID_INTERVAL = 1186;
const OID_INTERVAL_ARRAY = 1187;
const OID_NUMERIC = 1700;
const OID_NUMERIC_ARRAY = 1231;

// Regression test for https://github.com/bytebase/dbhub/issues/416:
// `timestamp without time zone` and `date` values were parsed into JavaScript
// Dates in the host's local timezone, so the JSON output was shifted by the
// host's UTC offset. The parsers below are pure functions, so the behavior can
// be checked without a database.
describe('PostgreSQL type parsers', () => {
  it.each([
    ['timestamp without time zone', OID_TIMESTAMP, '2026-01-01 12:00:00'],
    ['timestamp without time zone, including microseconds', OID_TIMESTAMP, '2026-01-01 12:00:00.123456'],
    ['date, instead of a host-local midnight instant', OID_DATE, '2026-01-01'],
    ['timestamp with time zone, preserving the session offset', OID_TIMESTAMPTZ, '2026-01-01 12:00:00+00'],
    // pg's TypeId enum lists scalar types only; array OIDs are valid at runtime
    ['the element text of timestamp[]', OID_TIMESTAMP_ARRAY, '{"2026-01-01 12:00:00"}'],
    // https://github.com/bytebase/dbhub/issues/591: interval was a postgres-interval object
    ['interval, instead of a postgres-interval object', OID_INTERVAL, '1 year 2 mons 3 days 04:05:06'],
    ['a zero interval, instead of an empty object', OID_INTERVAL, '00:00:00'],
    ['the element text of interval[]', OID_INTERVAL_ARRAY, '{"1 day",-01:30:00}'],
  ])('returns %s verbatim', (_type, oid, text) => {
    expect(postgresTypeParsers.getTypeParser(oid, 'text')(text)).toBe(text);
    // The text format is the default when none is given
    expect(postgresTypeParsers.getTypeParser(oid)(text)).toBe(text);
  });

  it('is independent of the host timezone', () => {
    const originalTz = process.env.TZ;
    process.env.TZ = 'America/Chicago';
    try {
      const parse = postgresTypeParsers.getTypeParser(OID_TIMESTAMP, 'text');
      // JSON.stringify is what the response formatter applies to row values.
      expect(JSON.stringify(parse('2026-01-01 12:00:00'))).toBe('"2026-01-01 12:00:00"');
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  // node-postgres parses these with JSON.parse, which rounds integers above 2^53
  it.each([
    ['json', 114, '{"id": 9007199254740993, "n": 1}', { id: '9007199254740993', n: 1 }],
    ['jsonb', 3802, '{"id": 9007199254740993, "n": 1}', { id: '9007199254740993', n: 1 }],
    ['json[]', 199, '{"{\\"id\\": 9007199254740993}",NULL}', [{ id: '9007199254740993' }, null]],
    ['jsonb[]', 3807, '{"{\\"id\\": 9007199254740993}",NULL}', [{ id: '9007199254740993' }, null]],
    ['a 2D jsonb[]', 3807, '{{1,2},{9007199254740993,4}}', [[1, 2], ['9007199254740993', 4]]],
  ])('keeps large integers inside %s exact', (_type, oid, text, expected) => {
    expect(postgresTypeParsers.getTypeParser(oid, 'text')(text)).toEqual(expected);
  });

  // pg-types parses numeric[] elements with parseFloat, while a scalar numeric stays text
  it.each([
    ['numeric', OID_NUMERIC, '12345678901234567890.12', '12345678901234567890.12'],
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
    expect(postgresTypeParsers.getTypeParser(OID_INT4, 'text')('42')).toBe(42);
    expect(postgresTypeParsers.getTypeParser(OID_TIME, 'text')('12:00:00.123456')).toBe('12:00:00.123456');
    expect(postgresTypeParsers.getTypeParser(OID_INT4, 'binary')).toBe(pg.types.getTypeParser(OID_INT4, 'binary'));
  });

  it('does not mutate the process-wide pg.types registry', () => {
    for (const oid of VERBATIM_DATE_TIME_OIDS) {
      expect(pg.types.getTypeParser(oid, 'text')).not.toBe(postgresTypeParsers.getTypeParser(oid, 'text'));
    }
    expect(pg.types.getTypeParser(OID_TIMESTAMP, 'text')('2026-01-01 12:00:00')).toBeInstanceOf(Date);
    expect(pg.types.getTypeParser(OID_INTERVAL, 'text')('1 day')).not.toBe('1 day');
  });
});
