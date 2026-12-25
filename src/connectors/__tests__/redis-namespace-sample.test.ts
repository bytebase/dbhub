import { describe, expect, it } from "vitest";
import { groupKeyNamespaces, type SampledKey } from "../redis/namespace-sample.js";

const keys = (type: string, ...names: string[]): SampledKey[] => names.map((key) => ({ key, type }));
const names = (sample: SampledKey[]) => groupKeyNamespaces(sample).map((ns) => [ns.name, ns.keys.length]);

describe("Redis key namespaces", () => {
  it("folds numeric, UUID and long hex segments into {id}", () => {
    const sample = keys(
      "hash",
      "user:1",
      "user:2",
      "session:0b0e7a52-6f0c-4b6e-9d57-0d8a8d2c1f11",
      "session:5f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
      "blob:9f86d081884c7d659a2feaa0c55ad015",
      "app:cache:session:42"
    );
    expect(names(sample)).toEqual([
      ["session:{id}", 2],
      ["user:{id}", 2],
      ["app:cache:session:{id}", 1],
      ["blob:{id}", 1],
    ]);
  });

  it("folds a position with more than 20 distinct values after one prefix", () => {
    const users = Array.from({ length: 21 }, (_, i) => `profile:user${String.fromCharCode(97 + i)}`);
    expect(names(keys("hash", ...users))).toEqual([["profile:{id}", 21]]);
  });

  it("keeps 20 distinct values as 20 names", () => {
    const users = Array.from({ length: 20 }, (_, i) => `profile:user${String.fromCharCode(97 + i)}`);
    expect(groupKeyNamespaces(keys("hash", ...users))).toHaveLength(20);
  });

  it("counts values per prefix, and after earlier positions were folded", () => {
    const sample = [
      // 30 tenants, each with the same two named keys: the names stay names
      ...Array.from({ length: 30 }, (_, i) => `tenant:${i}:settings`),
      ...Array.from({ length: 30 }, (_, i) => `tenant:${i}:quota`),
    ];
    expect(names(keys("hash", ...sample))).toEqual([
      ["tenant:{id}:quota", 30],
      ["tenant:{id}:settings", 30],
    ]);
  });

  it("lists a key with no {id} under its own name, and never folds keys without a colon", () => {
    const words = Array.from({ length: 30 }, (_, i) => `flag${String.fromCharCode(65 + i)}`);
    const result = groupKeyNamespaces(keys("string", "config", "feature:flags", ...words));
    expect(result).toHaveLength(32);
    expect(result.map((ns) => ns.name)).toContain("config");
    expect(result.map((ns) => ns.name)).toContain("feature:flags");
  });

  it("counts a key given twice once", () => {
    expect(names(keys("hash", "user:1", "user:1", "user:2"))).toEqual([["user:{id}", 2]]);
  });

  it("tells keys apart by their bytes when it has them, not by how they are shown", () => {
    // The byte ff is shown as "0xff", which is also a key someone can name in text
    const sample: SampledKey[] = [
      { key: "0xff", type: "hash", raw: Buffer.from([0xff]) },
      { key: "0xff", type: "string", raw: Buffer.from("0xff") },
      { key: "0xff", type: "hash", raw: Buffer.from([0xff]) },
    ];
    const [ns] = groupKeyNamespaces(sample);
    expect(ns.keys).toHaveLength(2);
    expect(ns.keys.map((entry) => entry.raw?.length)).toEqual([1, 4]);
  });

  it("gives an example that can be read by its name, and says when there is none", () => {
    const binary = { key: "0xfd", type: "hash", raw: Buffer.from([0xfd]) };
    const text = { key: "0xab", type: "hash", raw: Buffer.from("0xab") };
    // Both shapes are "{id}"-free single segments, so each is its own namespace
    expect(groupKeyNamespaces([binary])[0]).toMatchObject({ example: "0xfd", exampleReadable: false });
    expect(groupKeyNamespaces([text])[0]).toMatchObject({ example: "0xab", exampleReadable: true });

    // In one namespace, the readable key is the example even when sampled second
    const mixed = groupKeyNamespaces([
      { key: "blob:0xfd", type: "hash", raw: Buffer.concat([Buffer.from("blob:"), Buffer.from([0xfd])]) },
      { key: "blob:0xfd", type: "hash", raw: Buffer.from("blob:0xfd") },
    ]);
    expect(mixed).toHaveLength(1);
    expect(mixed[0]).toMatchObject({ exampleReadable: true });
    expect(mixed[0].keys.find((entry) => entry.key === mixed[0].example && entry.raw?.length === 9)).toBeDefined();
  });

  it("treats {id} as exactly one segment, unlike a SCAN pattern", () => {
    // SCAN MATCH user:* returns all three
    expect(names(keys("hash", "user:1", "user:settings", "user:1:events"))).toEqual([
      ["user:{id}", 1],
      ["user:{id}:events", 1],
      ["user:settings", 1],
    ]);
  });

  it("reports the types seen, most common first, and a sampled key as the example", () => {
    const [ns] = groupKeyNamespaces([
      { key: "item:1", type: "string" },
      { key: "item:2", type: "hash" },
      { key: "item:3", type: "hash" },
    ]);
    expect(ns).toMatchObject({ name: "item:{id}", types: ["hash", "string"], example: "item:1" });
  });

  it("returns nothing for an empty sample", () => {
    expect(groupKeyNamespaces([])).toEqual([]);
  });
});
