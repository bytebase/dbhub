import ssh2 from 'ssh2';

/**
 * A new ed25519 key pair from ssh2 that ssh2 can also read.
 *
 * `ssh2.utils.generateKeyPairSync` drops every leading zero byte of the public
 * key, so when the key itself starts with one (1 in 256) the pair comes out a
 * byte short and ssh2's own parser refuses it with "Malformed OpenSSH private
 * key". A test that used such a pair failed about once in 256 runs, so draw
 * again until the pair parses.
 */
export function generateEd25519KeyPair(options?: ssh2.utils.KeyPairOptions): ssh2.utils.KeyPairReturn {
  const passphrase = options && 'passphrase' in options ? options.passphrase : undefined;
  for (;;) {
    const keys = ssh2.utils.generateKeyPairSync('ed25519', options);
    if (!(ssh2.utils.parseKey(keys.private, passphrase) instanceof Error)) {
      return keys;
    }
  }
}
