import { createRequire } from "node:module";

/**
 * Tedious converts DECIMAL/NUMERIC with `value / 10^scale` and MONEY with a
 * divide by 10000, both of which become IEEE-754 numbers. Digits past 2^53
 * are already gone by the time node-mssql hands DBHub a row, and tedious has
 * no option to keep the original scale. Decode those TDS payloads here as
 * strings so every digit and the declared scale survive.
 */

const require = createRequire(import.meta.url);
const fromMssql = createRequire(require.resolve("mssql"));

interface TediousResult {
  value: unknown;
  offset: number;
}

interface TediousMetadata {
  type?: { name?: string };
  scale?: number;
}

interface ValueParser {
  readValue: (
    buf: Buffer,
    offset: number,
    metadata: TediousMetadata,
    options: unknown
  ) => TediousResult;
}

interface TokenHelpers {
  Result: new (value: unknown, offset: number) => TediousResult;
  NotEnoughDataError: new (byteCount: number) => Error;
}

const MONEY_SCALE = 4;

let installed = false;

function loadParser(): { parser: ValueParser; helpers: TokenHelpers } {
  return {
    parser: fromMssql("tedious/lib/value-parser.js") as ValueParser,
    helpers: fromMssql("tedious/lib/token/helpers.js") as TokenHelpers,
  };
}

function ensure(
  buf: Buffer,
  offset: number,
  bytes: number,
  NotEnoughDataError: TokenHelpers["NotEnoughDataError"]
): void {
  if (buf.length < offset + bytes) {
    throw new NotEnoughDataError(offset + bytes);
  }
}

function formatScaled(magnitude: bigint, negative: boolean, scale: number): string {
  const sign = negative && magnitude !== 0n ? "-" : "";
  if (scale <= 0) return sign + magnitude.toString();
  const digits = magnitude.toString().padStart(scale + 1, "0");
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function readMagnitude(buf: Buffer, offset: number, bytes: number): bigint {
  let value = 0n;
  for (let i = 0; i < bytes; i++) {
    value |= BigInt(buf[offset + i]) << BigInt(i * 8);
  }
  return value;
}

function readExactNumeric(
  buf: Buffer,
  offset: number,
  dataLength: number,
  scale: number,
  helpers: TokenHelpers
): TediousResult {
  const magnitudeBytes = dataLength - 1;
  if (
    magnitudeBytes !== 4 &&
    magnitudeBytes !== 8 &&
    magnitudeBytes !== 12 &&
    magnitudeBytes !== 16
  ) {
    throw new Error(`Unsupported numeric dataLength ${dataLength}`);
  }
  ensure(buf, offset, dataLength, helpers.NotEnoughDataError);
  const negative = buf[offset] !== 1;
  const magnitude = readMagnitude(buf, offset + 1, magnitudeBytes);
  return new helpers.Result(formatScaled(magnitude, negative, scale), offset + dataLength);
}

function readExactNumericN(
  buf: Buffer,
  offset: number,
  scale: number,
  helpers: TokenHelpers
): TediousResult {
  ensure(buf, offset, 1, helpers.NotEnoughDataError);
  const dataLength = buf[offset];
  offset += 1;
  if (dataLength === 0) return new helpers.Result(null, offset);
  return readExactNumeric(buf, offset, dataLength, scale, helpers);
}

function readExactSmallMoney(buf: Buffer, offset: number, helpers: TokenHelpers): TediousResult {
  ensure(buf, offset, 4, helpers.NotEnoughDataError);
  const scaled = BigInt(buf.readInt32LE(offset));
  const negative = scaled < 0n;
  return new helpers.Result(
    formatScaled(negative ? -scaled : scaled, negative, MONEY_SCALE),
    offset + 4
  );
}

function readExactMoney(buf: Buffer, offset: number, helpers: TokenHelpers): TediousResult {
  ensure(buf, offset, 8, helpers.NotEnoughDataError);
  const high = BigInt(buf.readInt32LE(offset));
  const low = BigInt(buf.readUInt32LE(offset + 4));
  const scaled = (high << 32n) + low;
  const negative = scaled < 0n;
  return new helpers.Result(
    formatScaled(negative ? -scaled : scaled, negative, MONEY_SCALE),
    offset + 8
  );
}

function readExactMoneyN(buf: Buffer, offset: number, helpers: TokenHelpers): TediousResult {
  ensure(buf, offset, 1, helpers.NotEnoughDataError);
  const dataLength = buf[offset];
  offset += 1;
  if (dataLength === 0) return new helpers.Result(null, offset);
  if (dataLength === 4) return readExactSmallMoney(buf, offset, helpers);
  if (dataLength === 8) return readExactMoney(buf, offset, helpers);
  throw new Error(`Unsupported dataLength ${dataLength} for MoneyN`);
}

export function installExactSqlServerDecimals(): void {
  if (installed) return;
  const { parser, helpers } = loadParser();
  const original = parser.readValue.bind(parser);
  parser.readValue = (buf, offset, metadata, options) => {
    const typeName = metadata?.type?.name;
    const scale = metadata?.scale ?? 0;
    switch (typeName) {
      case "NumericN":
      case "DecimalN":
        return readExactNumericN(buf, offset, scale, helpers);
      case "MoneyN":
        return readExactMoneyN(buf, offset, helpers);
      case "Money":
        return readExactMoney(buf, offset, helpers);
      case "SmallMoney":
        return readExactSmallMoney(buf, offset, helpers);
      default:
        return original(buf, offset, metadata, options);
    }
  };
  installed = true;
}

installExactSqlServerDecimals();
