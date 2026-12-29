import { createHash } from 'node:crypto';

const EXAMPLE = 'SHA256:9MQTWZlOxP235yh4onUlID2jV4CXrhPlvrir7dxTNzE';

// OpenSSH prints the SHA256 digest of the raw public key without base64 padding.
export function fingerprintHostKey(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=$/, '')}`;
}

// Only an omitted setting disables verification. Allow multiple keys during rotation.
export function parseHostKeyFingerprints(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string') {
    throw new Error('Must be a string of one or more comma-separated SHA256 fingerprints.');
  }

  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) {
    throw new Error(`Expected at least one SSH host key fingerprint (e.g. ${EXAMPLE}).`);
  }

  return entries.map(entry => {
    const match = /^(SHA256:[A-Za-z0-9+/]{43})=?$/.exec(entry);
    if (!match) {
      throw new Error(
        `Invalid SSH host key fingerprint "${entry}". Expected the SHA256 form printed by \`ssh-keygen -lf\`, e.g. ${EXAMPLE}.`
      );
    }
    return match[1];
  });
}

export function hostKeyVerifier(host: string, pins: readonly string[] | undefined, reject: (error: Error) => void) {
  return (key: Buffer): boolean => {
    const fingerprint = fingerprintHostKey(key);
    if (pins === undefined) {
      console.error(`SSH host key for ${host}: ${fingerprint} (not verified)`);
    } else if (pins.includes(fingerprint)) {
      console.error(`SSH host key verified for ${host}: ${fingerprint}`);
    } else {
      // Report the mismatch before ssh2 emits its generic handshake error.
      reject(new Error(
        `SSH host key verification failed for ${host}: the server presented ${fingerprint}, ` +
        'which does not match ssh_host_key_fingerprint. ' +
        'The host key may have been changed, or the connection may be intercepted.'
      ));
      return false;
    }
    return true;
  };
}
