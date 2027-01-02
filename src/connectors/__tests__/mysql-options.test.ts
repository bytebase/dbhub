import { describe, expect, it } from 'vitest';
import { explainPublicKeyRefusal, mysqlOptions } from '../mysql/options.js';

describe('mysqlOptions', () => {
  const query = (...values: string[]) => new Map([['allowPublicKeyRetrieval', values]]);

  it.each<[string, Parameters<typeof mysqlOptions>, boolean]>([
    ['nothing set', [], false],
    ['an empty query', [new Map()], false],
    ['the DSN option', [query('true')], true],
    ['the DSN option off', [query('false')], false],
    ['the field', [undefined, { allowPublicKeyRetrieval: true }], true],
    ['the field off', [new Map(), { allowPublicKeyRetrieval: false }], false],
  ])('reads %s', (_label, args, expected) => {
    expect(mysqlOptions(...args)).toEqual({ allowPublicKeyRetrieval: expected });
  });

  it.each<[string, Parameters<typeof mysqlOptions>, string]>([
    ['a value that is neither true nor false', [query('1')], 'Valid values: true, false'],
    ['another spelling of true', [query('True')], 'Valid values: true, false'],
    ['an empty value', [query('')], 'Valid values: true, false'],
    ['the option twice', [query('true', 'true')], 'only once'],
    ['a field that is not a boolean', [undefined, { allowPublicKeyRetrieval: 'true' as never }], 'Must be a boolean'],
  ])('rejects %s', (_label, args, message) => {
    expect(() => mysqlOptions(...args)).toThrow(message);
  });
});

describe('explainPublicKeyRefusal', () => {
  it("says what a source can set, and keeps the driver's code", () => {
    const refusal = Object.assign(new Error('… (`ssl` option) … `serverPublicKey` …'), {
      code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED',
      fatal: true,
    });

    const explained = explainPublicKeyRefusal(refusal);

    expect(explained).toBe(refusal);
    expect(explained).toMatchObject({ code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', fatal: true });
    // The mode that checks the server comes first: require accepts any certificate.
    expect(explained.message).toMatch(/sslmode=verify-full.*sslmode=require/);
    expect(explained.message).toContain('allowPublicKeyRetrieval=true');
    // The driver's own option names are not ones a source has.
    expect(explained.message).not.toContain('serverPublicKey');
  });

  it.each([
    ['another error', Object.assign(new Error('Access denied'), { code: 'ER_ACCESS_DENIED_ERROR' })],
    ['something that is not an error', 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED'],
    ['nothing', undefined],
  ])('leaves %s as it is', (_label, thrown) => {
    const message = thrown instanceof Error ? thrown.message : undefined;
    expect(explainPublicKeyRefusal(thrown)).toBe(thrown);
    if (thrown instanceof Error) expect(thrown.message).toBe(message);
  });
});
