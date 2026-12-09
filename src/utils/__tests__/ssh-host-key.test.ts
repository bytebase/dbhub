import { describe, it, expect } from 'vitest';
import { fingerprintHostKey, parseHostKeyFingerprints } from '../ssh-host-key.js';

// Public keys and the fingerprints `ssh-keygen -lf` (OpenSSH) printed for them.
const ED25519_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIB0AgqnYjxXi1LvMVkQ/fVuUCY6eopddWH7rpULsJ/+U';
const ED25519_FINGERPRINT = 'SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo';
const ECDSA_KEY =
  'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBJ5v9ofKPocFOgmAGnCyPqByyJaENzt7A7x8K7mGlGWpHd1Volve1tfHmjUVAmfxOPLEw7V395rld7H48ih3+9o=';
const ECDSA_FINGERPRINT = 'SHA256:uHtki2pkZT4d2BuULczrQG9tX+r2jFENlykATFpBKFY';

describe('fingerprintHostKey', () => {
  it('matches the fingerprint ssh-keygen prints for an ed25519 key', () => {
    expect(fingerprintHostKey(Buffer.from(ED25519_KEY, 'base64'))).toBe(ED25519_FINGERPRINT);
  });

  it('matches the fingerprint ssh-keygen prints for an ECDSA key', () => {
    expect(fingerprintHostKey(Buffer.from(ECDSA_KEY, 'base64'))).toBe(ECDSA_FINGERPRINT);
  });
});

describe('parseHostKeyFingerprints', () => {
  it('accepts a single fingerprint', () => {
    expect(parseHostKeyFingerprints(ED25519_FINGERPRINT)).toEqual([ED25519_FINGERPRINT]);
  });

  it('accepts several comma-separated fingerprints, trimming whitespace', () => {
    expect(parseHostKeyFingerprints(` ${ED25519_FINGERPRINT} , ${ECDSA_FINGERPRINT} `)).toEqual([
      ED25519_FINGERPRINT,
      ECDSA_FINGERPRINT,
    ]);
  });

  it('normalizes a padded fingerprint to the unpadded OpenSSH form', () => {
    expect(parseHostKeyFingerprints(`${ED25519_FINGERPRINT}=`)).toEqual([ED25519_FINGERPRINT]);
  });

  it.each(['', ' ', ',', ' , '])('rejects a value with no fingerprints: %j', (value) => {
    expect(() => parseHostKeyFingerprints(value)).toThrow('Expected at least one SSH host key fingerprint');
  });

  it.each([
    ['an MD5 fingerprint', 'MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48'],
    ['a missing prefix', 'DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo'],
    ['a lowercase prefix', 'sha256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo'],
    ['a truncated digest', 'SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftI'],
    ['a digest with invalid characters', 'SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hft-o'],
    ['a public key instead of a fingerprint', `ssh-ed25519 ${ED25519_KEY}`],
  ])('rejects %s', (_label, value) => {
    expect(() => parseHostKeyFingerprints(value)).toThrow('Invalid SSH host key fingerprint');
  });

  it('rejects the whole list when any entry is invalid', () => {
    expect(() => parseHostKeyFingerprints(`${ED25519_FINGERPRINT},not-a-fingerprint`)).toThrow(
      'Invalid SSH host key fingerprint "not-a-fingerprint"'
    );
  });
});
