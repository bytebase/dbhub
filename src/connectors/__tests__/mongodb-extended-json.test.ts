import { describe, expect, it } from "vitest";
import { BSON } from "mongodb";
import { decodeCommand, serializeDocument } from "../mongodb/extended-json.js";
import { inferFields } from "../mongodb/field-sample.js";
import { CommandInputError } from "../interface.js";

const { ObjectId, Long, Int32, Double, Decimal128, Binary, UUID, Timestamp, BSONRegExp, MinKey, MaxKey } = BSON;

describe("MongoDB Extended JSON", () => {
  describe("decoding a command", () => {
    it("decodes each recognized wrapper to its BSON type", () => {
      const decoded = decodeCommand({
        insert: "c",
        documents: [
          {
            oid: { $oid: "65f0c0ffee0000000000abcd" },
            date: { $date: "2024-03-01T12:34:56.123Z" },
            early: { $date: { $numberLong: "-86400000" } },
            long: { $numberLong: "9007199254740993" },
            int: { $numberInt: "5" },
            double: { $numberDouble: "5.0" },
            decimal: { $numberDecimal: "12.50" },
            binary: { $binary: { base64: "AAEC", subType: "00" } },
            uuid: { $uuid: "00112233-4455-6677-8899-aabbccddeeff" },
            timestamp: { $timestamp: { t: 1, i: 2 } },
            regex: { $regularExpression: { pattern: "^a", options: "i" } },
            min: { $minKey: 1 },
            max: { $maxKey: 1 },
          },
        ],
      });
      const document = (decoded.documents as Record<string, unknown>[])[0];
      expect(document.oid).toBeInstanceOf(ObjectId);
      expect(document.date).toEqual(new Date("2024-03-01T12:34:56.123Z"));
      expect(document.early).toEqual(new Date(-86400000));
      // Every digit kept: a JavaScript number would round this to ...992
      expect(document.long).toBe(9007199254740993n);
      // The number types stay apart: 5.0 as a bare number would be stored as an Int32
      expect(document.int).toBeInstanceOf(Int32);
      expect(document.double).toBeInstanceOf(Double);
      expect(document.decimal).toBeInstanceOf(Decimal128);
      expect(document.binary).toBeInstanceOf(Binary);
      expect(document.uuid).toBeInstanceOf(UUID);
      expect(document.timestamp).toBeInstanceOf(Timestamp);
      expect(document.regex).toBeInstanceOf(BSONRegExp);
      expect(document.min).toBeInstanceOf(MinKey);
      expect(document.max).toBeInstanceOf(MaxKey);
    });

    it("leaves a wrapper key beside another key as written", () => {
      // EJSON.deserialize reads each of these as the wrapper and drops the other key
      const filter = {
        name: { $regex: "^acme", $nin: ["Acme"] },
        _id: { $oid: "65f0c0ffee0000000000abcd", $exists: true },
      };
      expect(decodeCommand({ find: "c", filter }).filter).toEqual(filter);
      expect(BSON.EJSON.deserialize({ $regex: "^acme", $nin: ["Acme"] })).not.toHaveProperty("$nin");
    });

    it("leaves $regex, the deprecated wrappers and a DBRef alone", () => {
      const filter = {
        a: { $regex: "^acme" },
        b: { $code: "function() {}" },
        c: { $undefined: true },
        d: { $ref: "users", $id: { $oid: "65f0c0ffee0000000000abcd" } },
      };
      const decoded = decodeCommand({ find: "c", filter }).filter as Record<string, any>;
      expect(decoded.a).toEqual({ $regex: "^acme" });
      expect(decoded.b).toEqual({ $code: "function() {}" });
      expect(decoded.c).toEqual({ $undefined: true });
      // The DBRef's own $id is a wrapper and is decoded
      expect(decoded.d.$ref).toBe("users");
      expect(decoded.d.$id).toBeInstanceOf(ObjectId);
    });

    it("decodes at depth and inside arrays, keeping key order", () => {
      const decoded = decodeCommand({
        find: "c",
        filter: { $or: [{ _id: { $in: [{ $oid: "65f0c0ffee0000000000abcd" }] } }, { n: { $gt: { $numberLong: "1" } } }] },
        limit: 5,
      });
      expect(Object.keys(decoded)).toEqual(["find", "filter", "limit"]);
      const [first, second] = (decoded.filter as any).$or;
      expect(first._id.$in[0]).toBeInstanceOf(ObjectId);
      expect(second.n.$gt).toBe(1n);
    });

    it("decodes both ends of the signed 64-bit range", () => {
      const decoded = decodeCommand({
        find: "c",
        filter: { max: { $numberLong: "9223372036854775807" }, min: { $numberLong: "-9223372036854775808" } },
      }).filter as Record<string, unknown>;
      expect(decoded.max).toBe(9223372036854775807n);
      expect(decoded.min).toBe(-9223372036854775808n);
    });

    it.each([
      [{ $numberLong: "8640000000000000" }, "+275760-09-13T00:00:00.000Z"],
      [{ $numberLong: "-8640000000000000" }, "-271821-04-20T00:00:00.000Z"],
      [86400000, "1970-01-02T00:00:00.000Z"],
      ["2024-03-01", "2024-03-01T00:00:00.000Z"],
      ["2024-03-01T12:34:56.123Z", "2024-03-01T12:34:56.123Z"],
      ["2024-03-01T12:34:56+02:00", "2024-03-01T10:34:56.000Z"],
      ["2024-02-29", "2024-02-29T00:00:00.000Z"],
      ["2000-02-29T00:00:00Z", "2000-02-29T00:00:00.000Z"],
      ["2025-04-30T23:59:59.999Z", "2025-04-30T23:59:59.999Z"],
      ["2025-12-31T23:00:00-05:00", "2026-01-01T04:00:00.000Z"],
    ])("decodes $date %j as %s", (value, iso) => {
      const decoded = decodeCommand({ find: "c", filter: { at: { $date: value } } });
      expect(decoded.filter).toEqual({ at: new Date(iso) });
    });

    it("decodes both ends of the $timestamp range", () => {
      const decoded = decodeCommand({
        find: "c",
        filter: { a: { $timestamp: { t: 0, i: 0 } }, b: { $timestamp: { t: 4294967295, i: 4294967295 } } },
      }).filter as Record<string, any>;
      expect([decoded.a.t, decoded.a.i]).toEqual([0, 0]);
      expect([decoded.b.t, decoded.b.i]).toEqual([4294967295, 4294967295]);
    });

    it.each([
      ["", "0", []],
      ["AQ==", "80", [1]],
      ["AQI=", "00", [1, 2]],
      ["+/8A", "00", [251, 255, 0]],
    ])("decodes padded base64 %j with subtype %s", (base64, subType, bytes) => {
      const { filter } = decodeCommand({ find: "c", filter: { blob: { $binary: { base64, subType } } } });
      expect(filter).toEqual({ blob: new Binary(Buffer.from(bytes), parseInt(subType, 16)) });
    });

    it("decodes doubles in decimal syntax and non-finite values", () => {
      const decoded = decodeCommand({
        insert: "c",
        documents: [
          {
            a: { $numberDouble: "-1.5e3" },
            b: { $numberDouble: ".5" },
            c: { $numberDouble: "NaN" },
            d: { $numberDouble: "-Infinity" },
          },
        ],
      }).documents as Record<string, any>[];
      expect(decoded[0].a.valueOf()).toBe(-1500);
      expect(decoded[0].b.valueOf()).toBe(0.5);
      expect(decoded[0].c.valueOf()).toBeNaN();
      expect(decoded[0].d.valueOf()).toBe(-Infinity);
    });

    it("does not change the command it was given", () => {
      const command = { find: "c", filter: { _id: { $oid: "65f0c0ffee0000000000abcd" } } };
      decodeCommand(command);
      expect(command.filter._id).toEqual({ $oid: "65f0c0ffee0000000000abcd" });
    });

    it("keeps a field named __proto__ as an own property instead of changing the prototype", () => {
      const command = JSON.parse(
        '{"find":"c","filter":{"__proto__":{"id":{"$oid":"65f0c0ffee0000000000abcd"}}},"__proto__":{"$numberLong":"9007199254740993"}}'
      ) as Record<string, unknown>;
      const decoded = decodeCommand(command);

      expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(decoded, "__proto__")).toBe(true);
      expect(Object.getOwnPropertyDescriptor(decoded, "__proto__")?.value).toBe(9007199254740993n);

      const filter = decoded.filter as Record<string, unknown>;
      expect(Object.getPrototypeOf(filter)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(filter, "__proto__")).toBe(true);
      const nested = Object.getOwnPropertyDescriptor(filter, "__proto__")?.value as Record<string, unknown>;
      expect(nested.id).toBeInstanceOf(ObjectId);
      expect(filter.id).toBeUndefined();
    });

    it.each<[string, unknown, string]>([
      ["a malformed $oid", { $oid: "not-an-id" }, "filter.a[0].b"],
      ["a $date that is not a date", { $date: "nope" }, "filter.a[0].b"],
      // EJSON.deserialize reads this as 0
      ["a $numberInt that is not a number", { $numberInt: "x" }, "filter.a[0].b"],
      ["a $numberInt beyond 32 bits", { $numberInt: "2147483648" }, "filter.a[0].b"],
      ["a $numberLong written as a number", { $numberLong: 5 }, "filter.a[0].b"],
      // bson wraps these: 2^63 becomes -2^63 and 2^64 becomes 0
      ["a $numberLong one past the largest Int64", { $numberLong: "9223372036854775808" }, "filter.a[0].b"],
      ["a $numberLong one past the smallest Int64", { $numberLong: "-9223372036854775809" }, "filter.a[0].b"],
      ["a $numberLong of 2^64", { $numberLong: "18446744073709551616" }, "filter.a[0].b"],
      ["a $numberDouble that is not a number", { $numberDouble: "abc" }, "filter.a[0].b"],
      // bson reads this as 0
      ["a $numberDouble in hexadecimal", { $numberDouble: "0x1a" }, "filter.a[0].b"],
      ["a $numberDouble that overflows to infinity", { $numberDouble: "1e999" }, "filter.a[0].b"],
      ["an empty $numberDouble", { $numberDouble: "" }, "filter.a[0].b"],
      // An invalid Date, which BSON writes as the epoch
      ["a $date one millisecond past the Date range", { $date: { $numberLong: "8640000000000001" } }, "filter.a[0].b"],
      ["a $date one millisecond before the Date range", { $date: { $numberLong: "-8640000000000001" } }, "filter.a[0].b"],
      ["a numeric $date past the Date range", { $date: 8640000000000001 }, "filter.a[0].b"],
      ["a fractional numeric $date", { $date: 1.5 }, "filter.a[0].b"],
      ["a $date with an invalid time", { $date: "2024-03-01T25:00:00Z" }, "filter.a[0].b"],
      ["a $date with fractional epoch text", { $date: { $numberLong: "0.1" } }, "filter.a[0].b"],
      // Read in the host's own timezone
      ["a $date with a time and no zone", { $date: "2024-03-01T12:00:00" }, "filter.a[0].b"],
      ["a $date that is not ISO-8601", { $date: "March 1, 2024" }, "filter.a[0].b"],
      // Date.parse rolls these forward to March 1 and May 1
      ["a $date of February 29 in a common year", { $date: "2025-02-29" }, "filter.a[0].b"],
      ["a $date of April 31", { $date: "2025-04-31T12:00:00Z" }, "filter.a[0].b"],
      ["a $date of February 29 in 1900, not a leap year", { $date: "1900-02-29" }, "filter.a[0].b"],
      ["a $date in month 13", { $date: "2025-13-01" }, "filter.a[0].b"],
      ["a $date on day 0", { $date: "2025-01-00" }, "filter.a[0].b"],
      // The day is judged as written, before the offset moves it
      ["a $date of February 30 with an offset", { $date: "2024-02-30T23:00:00+05:00" }, "filter.a[0].b"],
      ["a $binary with padding in the middle", { $binary: { base64: "AA==AAEC", subType: "00" } }, "filter.a[0].b"],
      ["a $binary with three padding characters", { $binary: { base64: "A===", subType: "00" } }, "filter.a[0].b"],
      // bson decodes this to empty binary
      ["a $binary that is not base64", { $binary: { base64: "!", subType: "00" } }, "filter.a[0].b"],
      ["a $binary with unpadded base64", { $binary: { base64: "AAE", subType: "00" } }, "filter.a[0].b"],
      ["a $binary with whitespace", { $binary: { base64: "A A=", subType: "00" } }, "filter.a[0].b"],
      ["a $binary with non-string data", { $binary: { base64: 1234, subType: "00" } }, "filter.a[0].b"],
      ["a $binary with a subtype that is not hex", { $binary: { base64: "AAEC", subType: "zz" } }, "filter.a[0].b"],
      ["a $binary with a subtype beyond one byte", { $binary: { base64: "AAEC", subType: "100" } }, "filter.a[0].b"],
      ["a $timestamp beyond 32 bits", { $timestamp: { t: 4294967296, i: 1 } }, "filter.a[0].b"],
      ["a $numberDecimal that is not a decimal", { $numberDecimal: "abc" }, "filter.a[0].b"],
      ["a $uuid that is not a UUID", { $uuid: "zz" }, "filter.a[0].b"],
      ["a legacy $binary", { $binary: "AAEC" }, "filter.a[0].b"],
      ["a $minKey that is not 1", { $minKey: 2 }, "filter.a[0].b"],
    ])("refuses %s, naming its path", (_label, wrapper, path) => {
      const command = { find: "c", filter: { a: [{ b: wrapper }] } };
      expect(() => decodeCommand(command)).toThrow(CommandInputError);
      expect(() => decodeCommand(command)).toThrow(path);
    });
  });

  describe("serializing a document", () => {
    it("writes each type in relaxed Extended JSON", () => {
      expect(
        serializeDocument({
          _id: new ObjectId("65f0c0ffee0000000000abcd"),
          date: new Date("2024-03-01T12:34:56.123Z"),
          early: new Date(-86400000),
          int: 5,
          double: 2.5,
          decimal: Decimal128.fromString("12.50"),
          binary: new Binary(Buffer.from([0, 1, 2])),
          text: "plain",
          nothing: null,
        })
      ).toEqual({
        _id: { $oid: "65f0c0ffee0000000000abcd" },
        date: { $date: "2024-03-01T12:34:56.123Z" },
        early: { $date: { $numberLong: "-86400000" } },
        int: 5,
        double: 2.5,
        decimal: { $numberDecimal: "12.50" },
        binary: { $binary: { base64: "AAEC", subType: "00" } },
        text: "plain",
        nothing: null,
      });
    });

    it("keeps an Int64 exact, as a bigint or as a Long, at any depth", () => {
      expect(
        serializeDocument({
          small: 5n,
          edge: 9007199254740991n,
          big: 9007199254740993n,
          negative: -9007199254740993n,
          long: Long.fromString("9007199254740993"),
          smallLong: Long.fromNumber(7),
          nested: [{ big: 9007199254740993n }],
        })
      ).toEqual({
        small: 5,
        edge: 9007199254740991,
        big: { $numberLong: "9007199254740993" },
        negative: { $numberLong: "-9007199254740993" },
        long: { $numberLong: "9007199254740993" },
        smallLong: 7,
        nested: [{ big: { $numberLong: "9007199254740993" } }],
      });
    });

    it("keeps an Int64 exact inside a reference, which bson reads as a DBRef", () => {
      const stored = {
        big: { $ref: "users", $id: Long.fromString("9007199254740993") },
        zero: { $ref: "users", $id: Long.fromNumber(0) },
        compound: { $ref: "users", $id: { region: "eu", n: Long.fromString("9007199254740993") } },
        extra: { $ref: "users", $id: new ObjectId("65f0c0ffee0000000000abcd"), $db: "crm", tenant: Long.fromString("9007199254740993") },
        emptyDb: { $ref: "users", $id: 1, $db: "" },
      };
      const read = BSON.deserialize(BSON.serialize(stored), { useBigInt64: true });
      expect(read.big).toBeInstanceOf(BSON.DBRef);
      const written = serializeDocument(read);
      expect(written).toEqual({
        big: { $ref: "users", $id: { $numberLong: "9007199254740993" } },
        zero: { $ref: "users", $id: 0 },
        compound: { $ref: "users", $id: { region: "eu", n: { $numberLong: "9007199254740993" } } },
        extra: { $ref: "users", $id: { $oid: "65f0c0ffee0000000000abcd" }, $db: "crm", tenant: { $numberLong: "9007199254740993" } },
        emptyDb: { $ref: "users", $id: 1, $db: "" },
      });
      // MongoDB compares documents field by field, in order
      expect(Object.keys(written.extra)).toEqual(["$ref", "$id", "$db", "tenant"]);
    });

    it("keeps an Int64 exact inside the scope of a Code", () => {
      const stored = { js: new BSON.Code("f", { n: Long.fromString("9007199254740993"), in: [Long.fromNumber(5)] }), plain: new BSON.Code("g") };
      const read = BSON.deserialize(BSON.serialize(stored), { useBigInt64: true });
      expect(serializeDocument(read)).toEqual({
        js: { $code: "f", $scope: { n: { $numberLong: "9007199254740993" }, in: [5] } },
        plain: { $code: "g" },
      });
    });

    it("keeps a Timestamp, which extends Long, as a $timestamp", () => {
      expect(serializeDocument({ ts: new Timestamp({ t: 1700000000, i: 2 }), in: [new Timestamp({ t: 1, i: 2 })] })).toEqual({
        ts: { $timestamp: { t: 1700000000, i: 2 } },
        in: [{ $timestamp: { t: 1, i: 2 } }],
      });
    });

    it("keeps a regular expression's options", () => {
      expect(serializeDocument({ re: new BSONRegExp("^a", "isx") })).toEqual({
        re: { $regularExpression: { pattern: "^a", options: "isx" } },
      });
    });

    it("what it writes decodes back to the same value", () => {
      const original = { big: 9007199254740993n, at: new Date(-86400000), id: new ObjectId("65f0c0ffee0000000000abcd") };
      const decoded = decodeCommand({ insert: "c", documents: [serializeDocument(original)] });
      expect((decoded.documents as unknown[])[0]).toEqual(original);
    });

    it("keeps a field named __proto__ as an own property when serializing a BSON document", () => {
      const stored = Object.fromEntries([
        ["__proto__", { big: Long.fromString("9007199254740993"), id: new ObjectId("65f0c0ffee0000000000abcd") }],
        ["name", "x"],
      ]);
      const read = BSON.deserialize(BSON.serialize(stored), { useBigInt64: true });
      const written = serializeDocument(read);

      expect(Object.getPrototypeOf(written)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(written, "__proto__")).toBe(true);
      expect(written.big).toBeUndefined();
      expect(JSON.parse(JSON.stringify(written))).toEqual(
        JSON.parse('{"__proto__":{"big":{"$numberLong":"9007199254740993"},"id":{"$oid":"65f0c0ffee0000000000abcd"}},"name":"x"}')
      );
    });
  });

  describe("inferring fields from a sample", () => {
    it("names types as $type does and marks a path some documents lack as nullable", () => {
      const fields = inferFields([
        { _id: new ObjectId(), n: new Int32(1), big: Long.fromNumber(1), tags: ["a"], sub: { x: new Double(1.5) } },
        { _id: new ObjectId(), n: new Double(1.5), tags: [], sub: null },
      ]);
      expect(fields.map(({ column_name, data_type, is_nullable }) => [column_name, data_type, is_nullable])).toEqual([
        ["_id", "objectId", "NO"],
        ["n", "int | double", "NO"],
        ["big", "long", "YES"],
        ["tags", "array<string>", "NO"],
        ["sub", "object | null", "YES"],
        ["sub.x", "double", "YES"],
      ]);
    });

    it("lists a reference as the object it is stored as, with its fields", () => {
      const stored = {
        owner: { $ref: "users", $id: new ObjectId(), $db: "crm", tenant: new Int32(5) },
        watchers: [{ $ref: "users", $id: Long.fromNumber(1) }],
      };
      const read = BSON.deserialize(BSON.serialize(stored), { promoteValues: false });
      expect(read.owner).toBeInstanceOf(BSON.DBRef);
      const types = Object.fromEntries(inferFields([read]).map((field) => [field.column_name, field.data_type]));
      expect(types).toEqual({
        owner: "object",
        "owner.$ref": "string",
        "owner.$id": "objectId",
        "owner.$db": "string",
        "owner.tenant": "int",
        watchers: "array<object>",
        "watchers.$ref": "string",
        "watchers.$id": "long",
      });
    });

    it.each<[string, unknown, string]>([
      ["a GeoJSON line", [[1.5, 2.5], [3.5, 4.5]], "array<array<double>>"],
      ["a GeoJSON polygon", [[[0.5, 0.5], [1.5, 0.5], [0.5, 0.5]]], "array<array<array<double>>>"],
      ["an array beside its elements' types", [1, "a", [true]], "array<int | string | array<bool>>"],
      ["empty inner arrays", [[], []], "array<array>"],
    ])("keeps the element types of nested arrays apart: %s", (_label, value, type) => {
      expect(inferFields([{ value }])[0].data_type).toBe(type);
    });

    it.each<[string, unknown, string]>([
      ["Decimal128", Decimal128.fromString("1.25"), "decimal"],
      ["Binary", new Binary(), "binData"],
      ["UUID", new UUID(), "binData"],
      ["Timestamp", new Timestamp({ t: 1, i: 2 }), "timestamp"],
      ["BSONRegExp", new BSONRegExp("abc"), "regex"],
      ["MinKey", new MinKey(), "minKey"],
      ["MaxKey", new MaxKey(), "maxKey"],
      ["BSONSymbol", new BSON.BSONSymbol("symbol"), "symbol"],
      ["an unknown tag", { _bsontype: "constructor" }, "object"],
      ["a non-string tag", { _bsontype: ["Int32"] }, "object"],
    ])("reports the field type for %s", (_label, value, type) => {
      expect(inferFields([{ value }])[0].data_type).toBe(type);
    });

    it("tells a Code with a scope from one without", () => {
      const fields = inferFields([{ plain: new BSON.Code("f"), scoped: new BSON.Code("f", { n: 1 }) }]);
      expect(fields.map((field) => field.data_type)).toEqual(["javascript", "javascriptWithScope"]);
    });

    it("returns nothing for an empty sample", () => {
      expect(inferFields([])).toEqual([]);
    });
  });
});
