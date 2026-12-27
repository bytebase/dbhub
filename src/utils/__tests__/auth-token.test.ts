import { describe, it, expect } from 'vitest';
import { authStartupLine, resolveCaller } from '../auth-token.js';
import { NO_PRINCIPALS, digestToken, type AccessState } from '../../access/grants.js';

const digests = (tokens: string[]): Buffer[] => tokens.map(digestToken);

/** Access rules that know these principals' tokens. Grants play no part in authentication. */
const accessWith = (tokens: Record<string, string>): AccessState => ({
  ...NO_PRINCIPALS,
  tokens: Object.entries(tokens).map(([principal, token]) => ({ digest: digestToken(token), principal })),
});

describe('resolveCaller', () => {
  describe('with operator tokens only', () => {
    it.each<[string, string | undefined, string[]]>([
      ['any request when no tokens are configured', undefined, []],
      ['any header when no tokens are configured', 'Bearer whatever', []],
    ])('serves %s without authentication', (_label, header, tokens) => {
      expect(resolveCaller(header, digests(tokens), undefined)).toEqual({ kind: 'open' });
    });

    it.each<[string, string | undefined, string[]]>([
      ['a matching bearer token', 'Bearer secret123', ['secret123']],
      ['a lowercase bearer scheme (the scheme is case-insensitive)', 'bearer secret123', ['secret123']],
      ['an uppercase BEARER scheme', 'BEARER secret123', ['secret123']],
      ['a token that matches any entry in a multi-token list', 'Bearer second-token', ['first-token', 'second-token', 'third-token']],
    ])('allows %s', (_label, header, tokens) => {
      expect(resolveCaller(header, digests(tokens), undefined)).toEqual({ kind: 'operator' });
    });

    const malformed = 'Missing or malformed Authorization header. Expected: Bearer <token>';
    const invalid = 'Invalid bearer token';

    it.each<[string, string | undefined, string]>([
      ['a missing Authorization header', undefined, malformed],
      ['a header without the Bearer scheme', 'secret123', malformed],
      ['a wrong scheme such as Basic auth', 'Basic dXNlcjpwYXNz', malformed],
      ['an incorrect token', 'Bearer wrong-token', invalid],
      ['an empty bearer token', 'Bearer ', invalid],
      ['a token differing only in length from a configured one', 'Bearer secret1234extra', invalid],
      ['a token differing only in case (comparison is case sensitive)', 'Bearer SECRET123', invalid],
    ])('rejects %s', (_label, header, message) => {
      expect(resolveCaller(header, digests(['secret123']), undefined)).toEqual({ kind: 'refused', status: 401, message });
    });
  });

  describe('with principals', () => {
    const access = accessWith({ alice: 'alice-token', 'weekly-report': 'report-token' });
    const operators = digests(['operator-token']);
    const invalid = { kind: 'refused', status: 401, message: 'Invalid bearer token' };
    const malformed = {
      kind: 'refused',
      status: 401,
      message: 'Missing or malformed Authorization header. Expected: Bearer <token>',
    };

    it.each<[string, string | undefined, Buffer[], AccessState | undefined, unknown]>([
      ['a principal by its token', 'Bearer alice-token', operators, access, { kind: 'principal', id: 'alice' }],
      ['the principal whose token it is', 'Bearer report-token', operators, access, { kind: 'principal', id: 'weekly-report' }],
      ['a principal under any case of the scheme', 'bearer alice-token', operators, access, { kind: 'principal', id: 'alice' }],
      ['an operator beside principals', 'Bearer operator-token', operators, access, { kind: 'operator' }],
      ['a principal when there is no operator token', 'Bearer alice-token', [], access, { kind: 'principal', id: 'alice' }],
      ['no token as refused, once a principal turns authentication on', undefined, [], access, malformed],
      ['an unknown token as refused', 'Bearer carol-token', operators, access, invalid],
      ['a principal ID presented as a token as refused', 'Bearer alice', operators, access, invalid],
      ['an operator token as refused when none is configured', 'Bearer operator-token', [], access, invalid],
    ])('resolves %s', (_label, header, operatorDigests, state, caller) => {
      expect(resolveCaller(header, operatorDigests, state)).toEqual(caller);
    });

    it.each<[string, string | undefined, unknown]>([
      ['a request with no token', undefined, malformed],
      ['a token that was a principal\'s', 'Bearer alice-token', invalid],
      ['an empty token', 'Bearer ', invalid],
    ])('refuses %s when access rules are present with nobody in them', (_label, header, caller) => {
      expect(resolveCaller(header, [], NO_PRINCIPALS)).toEqual(caller);
    });

    it('still serves an operator when access rules are present with nobody in them', () => {
      expect(resolveCaller('Bearer operator-token', operators, NO_PRINCIPALS)).toEqual({ kind: 'operator' });
    });
  });
});

describe('authStartupLine', () => {
  it.each<[string, [number, string, number?], string]>([
    [
      'no token and no principal',
      [0, 'default'],
      'Auth: disabled (set --auth-token or DBHUB_AUTH_TOKEN to require a bearer token)',
    ],
    [
      'operator tokens alone, as before principals existed',
      [2, 'environment variable'],
      'Auth: bearer token required (2 token(s) configured via environment variable)',
    ],
    [
      'operator tokens and principals',
      [2, 'environment variable', 3],
      'Auth: bearer token required (2 operator tokens via environment variable, 3 principals)',
    ],
    [
      'one of each',
      [1, 'command line argument', 1],
      'Auth: bearer token required (1 operator token via command line argument, 1 principal)',
    ],
    ['principals and no operator token', [0, 'default', 2], 'Auth: bearer token required (no operator token, 2 principals)'],
  ])('says who is asked for a token with %s', (_label, args, line) => {
    expect(authStartupLine(...args)).toBe(line);
  });
});
