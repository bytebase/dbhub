import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { installExactSqlServerDecimals } from "../sqlserver/exact-decimals.js";

const require = createRequire(import.meta.url);
const fromMssql = createRequire(require.resolve("mssql"));
const valueParser = fromMssql("tedious/lib/value-parser.js") as {
  readValue: (
    buf: Buffer,
    offset: number,
    metadata: { type: { name: string }; scale?: number; precision?: number },
    options: object
  ) => { value: unknown; offset: number };
};
const DecimalN = fromMssql("tedious/lib/data-types/decimaln.js") as { name: string };
const NumericN = fromMssql("tedious/lib/data-types/numericn.js") as { name: string };
const MoneyN = fromMssql("tedious/lib/data-types/moneyn.js") as { name: string };
const Money = fromMssql("tedious/lib/data-types/money.js") as { name: string };
const SmallMoney = fromMssql("tedious/lib/data-types/smallmoney.js") as { name: string };

function magnitudeBytes(precision: number): number {
  if (precision <= 9) return 4;
  if (precision <= 19) return 8;
  if (precision <= 28) return 12;
  return 16;
}

function encodeNumeric(text: string, precision: number, scale: number): Buffer {
  const negative = text.startsWith("-");
  const raw = negative ? text.slice(1) : text;
  const [whole, frac = ""] = raw.split(".");
  const digits = `${whole}${frac.padEnd(scale, "0")}`.replace(/^0+(?=\d)/, "") || "0";
  const magnitude = BigInt(digits);
  const magBytes = magnitudeBytes(precision);
  const buf = Buffer.alloc(1 + 1 + magBytes);
  buf[0] = 1 + magBytes;
  buf[1] = negative && magnitude !== 0n ? 0 : 1;
  let rest = magnitude;
  for (let i = 0; i < magBytes; i++) {
    buf[2 + i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return buf;
}

function encodeMoney(text: string): Buffer {
  const negative = text.startsWith("-");
  const raw = negative ? text.slice(1) : text;
  const [whole, frac = ""] = raw.split(".");
  const scaled = BigInt(`${whole}${frac.padEnd(4, "0")}`) * (negative ? -1n : 1n);
  const buf = Buffer.alloc(9);
  buf[0] = 8;
  buf.writeInt32LE(Number(scaled >> 32n), 1);
  buf.writeUInt32LE(Number(scaled & 0xffffffffn), 5);
  return buf;
}

function encodeSmallMoney(text: string): Buffer {
  const negative = text.startsWith("-");
  const raw = negative ? text.slice(1) : text;
  const [whole, frac = ""] = raw.split(".");
  const scaled = Number(BigInt(`${whole}${frac.padEnd(4, "0")}`)) * (negative ? -1 : 1);
  const buf = Buffer.alloc(5);
  buf[0] = 4;
  buf.writeInt32LE(scaled, 1);
  return buf;
}

function read(buf: Buffer, type: { name: string }, scale?: number, precision?: number): unknown {
  return valueParser.readValue(buf, 0, { type, scale, precision }, {}).value;
}

describe("SQL Server DECIMAL, NUMERIC and MONEY precision", () => {
  beforeAll(() => {
    installExactSqlServerDecimals();
  });

  it.each([
    ["DECIMAL(20,0)", DecimalN, 20, 0, "9007199254740993", "9007199254740993"],
    ["DECIMAL(18,2)", DecimalN, 18, 2, "1234567890123456.78", "1234567890123456.78"],
    ["NUMERIC(38,19)", NumericN, 38, 19, "0.1234567890123456789", "0.1234567890123456789"],
    ["DECIMAL(10,2) keeps scale", DecimalN, 10, 2, "1.10", "1.10"],
    ["negative DECIMAL", DecimalN, 20, 0, "-9007199254740993", "-9007199254740993"],
  ] as const)("keeps every digit of %s", (_name, type, precision, scale, encoded, expected) => {
    expect(read(encodeNumeric(encoded, precision, scale), type, scale, precision)).toBe(expected);
  });

  it("returns NULL for a null DECIMAL", () => {
    expect(read(Buffer.from([0]), DecimalN, 2, 18)).toBeNull();
  });

  it.each([
    ["MONEY", "900719925474.0993", "900719925474.0993"],
    ["negative MONEY", "-922337203685477.5808", "-922337203685477.5808"],
    ["small MONEY", "1.2300", "1.2300"],
  ] as const)("keeps every digit of %s", (_name, encoded, expected) => {
    expect(read(encodeMoney(encoded), MoneyN)).toBe(expected);
    expect(read(encodeMoney(encoded).subarray(1), Money)).toBe(expected);
  });

  it("keeps every digit of SMALLMONEY", () => {
    expect(read(encodeSmallMoney("214748.3647"), MoneyN)).toBe("214748.3647");
    expect(read(encodeSmallMoney("214748.3647").subarray(1), SmallMoney)).toBe("214748.3647");
  });

  it("returns NULL for a null MONEY", () => {
    expect(read(Buffer.from([0]), MoneyN)).toBeNull();
  });
});
