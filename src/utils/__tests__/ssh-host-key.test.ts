import { describe, it, expect } from 'vitest';
import { SSH_FINGERPRINTS } from '../../__fixtures__/ssh-keys.js';
import { fingerprintHostKey, parseHostKeyFingerprints } from '../ssh-host-key.js';

// Public keys and the fingerprints `ssh-keygen -lf` (OpenSSH) printed for them.
const ED25519_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIB0AgqnYjxXi1LvMVkQ/fVuUCY6eopddWH7rpULsJ/+U';
const ECDSA_KEY =
  'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBJ5v9ofKPocFOgmAGnCyPqByyJaENzt7A7x8K7mGlGWpHd1Volve1tfHmjUVAmfxOPLEw7V395rld7H48ih3+9o=';
const [ed25519, ecdsa] = SSH_FINGERPRINTS;

it.each([
  ['Ed25519', ED25519_KEY, ed25519],
  ['ECDSA', ECDSA_KEY, ecdsa],
])('matches ssh-keygen for %s', (_type, key, fingerprint) => {
  expect(fingerprintHostKey(Buffer.from(key, 'base64'))).toBe(fingerprint);
});

describe('parseHostKeyFingerprints', () => {
  it.each([
    [undefined, undefined],
    [ed25519, [ed25519]],
    [` ${ed25519}= , , ${ecdsa} `, SSH_FINGERPRINTS],
  ] as const)('normalizes %j', (value, expected) => {
    expect(parseHostKeyFingerprints(value)).toEqual(expected);
  });

  it.each(['', ' ', ',', ' , '])('rejects a value with no fingerprints: %j', (value) => {
    expect(() => parseHostKeyFingerprints(value)).toThrow('Expected at least one SSH host key fingerprint');
  });

  it.each([
    ['an MD5 fingerprint', 'MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48'],
    ['a missing prefix', ed25519.slice(7)],
    ['a lowercase prefix', ed25519.replace('SHA256', 'sha256')],
    ['a truncated digest', ed25519.slice(0, -1)],
    ['invalid base64', ed25519.replace('/', '-')],
    ['extra padding', `${ed25519}==`],
    ['a public key', `ssh-ed25519 ${ED25519_KEY}`],
    ['a partially invalid list', `${ed25519},not-a-fingerprint`],
  ])('rejects %s', (_label, value) => {
    expect(() => parseHostKeyFingerprints(value)).toThrow('Invalid SSH host key fingerprint');
  });
});
