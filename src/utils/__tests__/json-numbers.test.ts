import { describe, expect, it } from "vitest";
import { jsonInteger, parseClickHouseJson, parseJsonColumn } from "../json-numbers.js";

describe("JSON numbers", () => {
  it.each([
    ["42", 42, 42],
    ["9007199254740991", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ["-9007199254740991", Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
    // ClickHouse leaves an unsafe integer numeric if its digits round-trip.
    ["9007199254740992", "9007199254740992", 9007199254740992],
    ["-9007199254740992", "-9007199254740992", -9007199254740992],
    ["9007199254740993", "9007199254740993", "9007199254740993"],
    ["-9007199254740993", "-9007199254740993", "-9007199254740993"],
    ["18446744073709551615", "18446744073709551615", "18446744073709551615"],
    ["123456789012345680000", "123456789012345680000", 123456789012345680000],
  ])(
    "reads integer %s from driver values, JSON columns and ClickHouse",
    (text, expected, clickhouse) => {
      expect(jsonInteger(text)).toBe(expected);
      expect(jsonInteger(BigInt(text))).toBe(expected);
      expect(parseJsonColumn(text)).toBe(expected);
      expect(parseClickHouseJson(text)).toBe(clickhouse);
    }
  );

  it.each([
    "12345678901234567890.12",
    "-99999999999999999.99",
    "0.1234567890123456789",
    "0.0000001",
  ])("keeps the original decimal %s only for ClickHouse", (text) => {
    expect(parseJsonColumn(text)).toBe(JSON.parse(text));
    expect(parseClickHouseJson(text)).toBe(text);
  });

  it.each([parseJsonColumn, parseClickHouseJson])(
    "%s preserves nested values and rejects invalid JSON",
    (parse) => {
      const text = '[{"a":[18446744073709551615,5],"b":"9007199254740993"},null,true,{},[]]';
      expect(parse(text)).toEqual([
        { a: ["18446744073709551615", 5], b: "9007199254740993" },
        null,
        true,
        {},
        [],
      ]);
      expect(() => parse('{"id":9007199254740993')).toThrow(SyntaxError);
      expect(() => parse("[1,]")).toThrow(SyntaxError);
    }
  );

  it("keeps floats, signed zero and exponent notation numeric even next to long tokens", () => {
    const text = '[0.1,0.30000000000000004,1.50,-0.00,1e-7,1E+20,"1234567890123456"]';
    expect(parseJsonColumn(text)).toEqual(JSON.parse(text));
    expect(parseClickHouseJson(text)).toEqual(JSON.parse(text));
  });
});
