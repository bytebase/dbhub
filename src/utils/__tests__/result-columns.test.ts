import { describe, expect, it } from "vitest";
import { objectRows } from "../result-columns.js";

describe("objectRows", () => {
  it.each([
    [[], []],
    [
      ["id", "name"],
      ["id", "name"],
    ],
    [
      ["", ""],
      ["", "_1"],
    ],
    [
      ["a", "a", "b", "b"],
      ["a", "a_1", "b", "b_1"],
    ],
    [
      ["a", "a_1", "a"],
      ["a", "a_1", "a_2"],
    ],
    [
      ["a", "a", "a_1"],
      ["a", "a_2", "a_1"],
    ],
    [
      ["a", "a", "a_1", "a", "a_3", "a_1"],
      ["a", "a_2", "a_1", "a_4", "a_3", "a_1_1"],
    ],
  ])("preserves each value and explicit alias in %j", (names, keys) => {
    const values = names.map((_, i) => i);
    const [row] = objectRows(names, [values]);
    expect(Object.keys(row)).toEqual(keys);
    expect(Object.values(row)).toEqual(values);
  });

  it("uses the same names for every row and leaves keyed rows intact", () => {
    const keyed = { n: 5, n_1: 6 };
    const rows = objectRows(["n", "n"], [[1, 2], [3, 4], keyed]);
    expect(rows).toEqual([{ n: 1, n_1: 2 }, { n: 3, n_1: 4 }, keyed]);
    expect(rows[2]).toBe(keyed);
    expect(objectRows(["n"], [])).toEqual([]);
  });

  it("keeps __proto__ as a serializable own property", () => {
    const [row] = objectRows(["__proto__", "__proto__"], [[1, 2]]);
    expect(Object.getPrototypeOf(row)).toBeNull();
    expect(JSON.stringify(row)).toBe('{"__proto__":1,"__proto___1":2}');
  });
});
