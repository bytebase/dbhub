// Accept decimal notation, including exponents, but never coerce blanks,
// hexadecimal strings or non-finite values into tool arguments.
export function parseNumericInput(value: string, integer: boolean): number | undefined {
  const match = /^[+-]?(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return;
  const [, whole, fraction = '', exponent = '0'] = match;
  if (!whole && !fraction) return;
  const number = Number(value);
  if (!Number.isFinite(number)) return;
  const digits = whole + fraction;
  if (number === 0) return /[1-9]/.test(digits) ? undefined : 0;
  if (integer) {
    if (!Number.isSafeInteger(number)) return;
    // Check the original digits too. Number('1.0000000000000001') rounds to 1.
    const point = whole.length + Number(exponent);
    if (point < digits.length && /[1-9]/.test(digits.slice(Math.max(0, point)))) return;
  }
  return number;
}
