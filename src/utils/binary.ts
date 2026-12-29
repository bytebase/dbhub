/** Hex for the bytes in this view, including slices of a larger buffer. */
export function hexBytes(bytes: Uint8Array): string {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return "0x" + buffer.toString("hex");
}

// A repeated group of four characters can overflow the stack on a large
// value. Check length separately so the regex repeats only a character class.
export function isPaddedBase64(value: unknown): boolean {
  return typeof value === "string" && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}
