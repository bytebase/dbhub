import { describe, expect, it } from "vitest";
import { convertReply, shapeReply } from "../redis/reply.js";

const b = (text: string): Buffer => Buffer.from(text, "utf8");

describe("Redis reply conversion", () => {
  it.each([
    ["a string that is valid UTF-8", b("héllo"), "héllo"],
    ["a string that is not valid UTF-8", Buffer.from([0xff, 0x00, 0x48]), "0xff0048"],
    ["an empty string", Buffer.alloc(0), ""],
    ["an integer", "36", 36],
    ["a negative integer", "-1", -1],
    ["the largest safe integer", "9007199254740991", 9007199254740991],
    ["an integer beyond 2^53", "9007199254740993", "9007199254740993"],
    ["a negative integer beyond 2^53", "-9007199254740993", "-9007199254740993"],
    ["a double", 1.5, 1.5],
    ["positive infinity", Number.POSITIVE_INFINITY, "inf"],
    ["negative infinity", Number.NEGATIVE_INFINITY, "-inf"],
    ["NaN", Number.NaN, "nan"],
    ["null", null, null],
    ["an array with a missing element in place", [b("a"), null, b("c")], ["a", null, "c"]],
    ["a nested array", [b("0"), [b("k"), "1"]], ["0", ["k", 1]]],
  ])("returns %s exactly", (_label, reply, expected) => {
    expect(convertReply(reply)).toEqual(expected);
  });

  it("keeps a stored number as the text it is, not an integer reply", () => {
    // GET of a key holding "9007199254740993" is a string reply
    expect(convertReply(b("9007199254740993"))).toBe("9007199254740993");
  });
});

describe("Redis reply shaping", () => {
  it("returns a map as an object", () => {
    expect(shapeReply("HGETALL", [b("name"), b("ada"), b("age"), b("36")])).toEqual({
      result: { name: "ada", age: "36" },
    });
  });

  it.each([
    [Buffer.from([0xff]), b("0xff")],
    [b("0xff"), b("0xff")],
  ])("keeps all pairs when field names are binary or repeated (%j, %j)", (first, second) => {
    const reply = [first, b("a"), second, b("b")];
    expect(shapeReply("HGETALL", reply).result).toEqual(["0xff", "a", "0xff", "b"]);
  });

  it("keeps a field named __proto__", () => {
    const { result } = shapeReply("HGETALL", [b("__proto__"), b("x"), b("a"), b("1")]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(JSON.parse('{"__proto__":"x","a":"1"}'));
    expect(Object.keys(result as object)).toEqual(["__proto__", "a"]);
  });

  it.each(["XINFO GROUPS", "XINFO CONSUMERS"])("returns every %s element as an object", (command) => {
    const reply = [[b("name"), b("a"), b("pending"), "2"], [b("name"), b("b")]];
    expect(shapeReply(command, reply, 1)).toEqual({ result: [{ name: "a", pending: 2 }, { name: "b" }] });
  });

  it("converts only the top-level map of XINFO STREAM", () => {
    expect(shapeReply("XINFO STREAM", [b("length"), "1", b("first-entry"), [b("1-0"), [b("k"), b("v")]]]).result).toEqual({
      length: 1,
      "first-entry": ["1-0", ["k", "v"]],
    });
  });

  it("does not take another command's list for a map", () => {
    expect(shapeReply("LRANGE", [b("a"), b("b")]).result).toEqual(["a", "b"]);
    expect(shapeReply("HSCAN", [b("0"), [b("name"), b("ada")]]).result).toEqual(["0", ["name", "ada"]]);
  });

  describe("max_rows", () => {
    it.each(["HKEYS", "HVALS", "LRANGE", "SMEMBERS", "ZRANGE", "XRANGE", "XREVRANGE", "SLOWLOG GET"])(
      "trims %s to max_rows elements", (command) => {
        expect(shapeReply(command, [b("a"), b("b"), b("c")], 2)).toEqual({ result: ["a", "b"], truncated: true });
      }
    );

    it("trims a map to max_rows fields", () => {
      expect(shapeReply("HGETALL", [b("a"), b("1"), b("b"), b("2"), b("c"), b("3")], 2)).toEqual({
        result: { a: "1", b: "2" },
        truncated: true,
      });
    });

    it("does not flag a reply that fits", () => {
      expect(shapeReply("LRANGE", [b("a"), b("b")], 2)).toEqual({ result: ["a", "b"] });
      expect(shapeReply("HGETALL", [b("a"), b("1"), b("b"), b("2")], 2)).toEqual({ result: { a: "1", b: "2" } });
    });

    it.each(["SCAN", "HSCAN", "SSCAN", "ZSCAN"])("keeps the entire %s batch for its cursor", (command) => {
      const reply = [b("17"), [b("a"), b("1"), b("b"), b("2"), b("c"), b("3")]];
      expect(shapeReply(command, reply, 1)).toEqual({ result: ["17", ["a", "1", "b", "2", "c", "3"]] });
    });

    it("leaves every other reply whole", () => {
      expect(shapeReply("MGET", [b("a"), b("b"), b("c")], 1)).toEqual({ result: ["a", "b", "c"] });
      expect(shapeReply("GET", b("value"), 1)).toEqual({ result: "value" });
    });
  });
});
