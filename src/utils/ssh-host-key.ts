import { createHash } from 'crypto';

/**
 * An OpenSSH SHA256 fingerprint: `SHA256:` followed by the unpadded base64 of a
 * 32-byte digest (43 characters). The trailing `=` some tools keep is tolerated.
 */
const SHA256_FINGERPRINT_PATTERN = /^SHA256:([A-Za-z0-9+/]{43})=?$/;

/**
 * Fingerprint a raw SSH public key blob the way `ssh-keygen -lf` and `ssh` print
 * it: `SHA256:` plus the unpadded base64 SHA-256 digest of the key.
 */
export function fingerprintHostKey(key: Buffer): string {
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

/**
 * Parse a comma-separated list of expected SSH host key fingerprints.
 * Several entries allow for a server with more than one host key type, or a
 * key rotation. Returns the fingerprints in canonical (unpadded) form and
 * throws on any entry that is not a SHA256 fingerprint.
 */
export function parseHostKeyFingerprints(value: string): string[] {
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length === 0) {
    throw new Error(
      'Expected at least one SSH host key fingerprint (e.g. SHA256:9MQTWZlOxP235yh4onUlID2jV4CXrhPlvrir7dxTNzE).'
    );
  }

  return entries.map((entry) => {
    const match = SHA256_FINGERPRINT_PATTERN.exec(entry);
    if (!match) {
      throw new Error(
        `Invalid SSH host key fingerprint "${entry}". ` +
          'Expected the SHA256 form printed by `ssh-keygen -lf`, ' +
          'e.g. SHA256:9MQTWZlOxP235yh4onUlID2jV4CXrhPlvrir7dxTNzE.'
      );
    }
    return `SHA256:${match[1]}`;
  });
}
