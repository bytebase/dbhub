import { SEARCH_SAMPLING } from "../search-sampling.js";
import { RedisConnector } from "../redis/index.js";
import { describe, expect, it } from "vitest";
import { freshKeys, groupKeyNamespaces, type SampledKey } from "../redis/namespace-sample.js";

const keys = (...names: string[]): SampledKey[] => names.map((key) => ({ key }));
const names = (sample: SampledKey[]) => groupKeyNamespaces(sample).map((ns) => [ns.name, ns.keys.length]);

describe("Redis key namespaces", () => {
  it("folds numeric, UUID and long hex segments into {id}", () => {
    const sample = keys(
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
    expect(names(keys(...users))).toEqual([["profile:{id}", 21]]);
  });

  it("keeps 20 distinct values as 20 names", () => {
    const users = Array.from({ length: 20 }, (_, i) => `profile:user${String.fromCharCode(97 + i)}`);
    expect(groupKeyNamespaces(keys(...users))).toHaveLength(20);
  });

  it("counts values per prefix, and after earlier positions were folded", () => {
    const sample = [
      // 30 tenants, each with the same two named keys: the names stay names
      ...Array.from({ length: 30 }, (_, i) => `tenant:${i}:settings`),
      ...Array.from({ length: 30 }, (_, i) => `tenant:${i}:quota`),
    ];
    expect(names(keys(...sample))).toEqual([
      ["tenant:{id}:quota", 30],
      ["tenant:{id}:settings", 30],
    ]);
  });

  it("lists a key with no {id} under its own name, and never folds keys without a colon", () => {
    const words = Array.from({ length: 30 }, (_, i) => `flag${String.fromCharCode(65 + i)}`);
    const result = groupKeyNamespaces(keys("config", "feature:flags", ...words));
    expect(result).toHaveLength(32);
    expect(result.map((ns) => ns.name)).toContain("config");
    expect(result.map((ns) => ns.name)).toContain("feature:flags");
  });

  it("deduplicates SCAN by bytes within and across batches", () => {
    const seen = new Set<string>();
    const raw = Buffer.from([0xff]);
    const text = Buffer.from("0xff");
    expect(freshKeys([raw, text, Buffer.from(raw)], seen)).toEqual([raw, text]);
    expect(freshKeys([Buffer.from(text), raw], seen)).toEqual([]);
  });

  it("prefers a readable example when a text key matches a binary key's hex", () => {
    const binary = { key: "0xff", raw: Buffer.from([0xff]) };
    const text = { key: "0xff" };
    expect(groupKeyNamespaces([binary])[0]).toMatchObject({ example: "0xff", exampleReadable: false });
    expect(groupKeyNamespaces([binary, text])[0]).toMatchObject({
      keys: [binary, text], example: "0xff", exampleReadable: true,
    });
  });

  it("treats {id} as exactly one segment, unlike a SCAN pattern", () => {
    // SCAN MATCH user:* returns all three
    expect(names(keys("user:1", "user:settings", "user:1:events"))).toEqual([
      ["user:{id}", 1],
      ["user:{id}:events", 1],
      ["user:settings", 1],
    ]);
  });

  it("uses only the names until a namespace needs types, then shares the lookup", async () => {
    const connector = new RedisConnector();
    const commands: string[] = [];
    const keys = ["item:1", "item:2", "item:3", "other:1"];
    const send = async ([command, key]: [string, string]) => {
      commands.push(command);
      if (command === "SCAN") return [Buffer.from("0"), keys.map(key => Buffer.from(key))];
      if (command === "TYPE") return Buffer.from(key === "item:1" ? "string" : "hash");
      if (command === "HSCAN") return [Buffer.from("0"), []];
      throw new Error(command);
    };
    Object.assign(connector, { send });
    expect(await connector.getTables()).toEqual(["item:{id}", "other:{id}"]);
    expect(await connector.getTableRowCount("item:{id}")).toBe(3);
    expect(commands).toEqual(["SCAN"]);
    const [comment] = await Promise.all([
      connector.getTableComment("item:{id}"), connector.getTableSchema("item:{id}"),
    ]);
    expect(comment).toMatch(/^hash, string; e.g. item:1/);
    expect(commands.filter(cmd => cmd === "TYPE")).toHaveLength(3);
    expect(commands.filter(cmd => cmd === "HSCAN")).toHaveLength(2);
  });

  it("shares DBSIZE only for estimates and retries a failed lookup", async () => {
    const connector = new RedisConnector();
    const size = SEARCH_SAMPLING.redis.keyTarget;
    let lookups = 0;
    Object.assign(connector, {
      async send([command]: string[]) {
        if (command === "SCAN") {
          return [Buffer.from("1"), Array.from({ length: size }, (_, i) => Buffer.from(`item:${i}`))];
        }
        if (command === "TYPE") return Buffer.from("string");
        if (command === "DBSIZE") {
          if (++lookups === 1) throw new Error("unavailable");
          return String(size * 2);
        }
        throw new Error(command);
      },
    });
    expect(await connector.getTables()).toEqual(["item:{id}"]);
    expect(lookups).toBe(0);
    const first = connector.beginSearch();
    await expect(first.getTableRowCount!("item:{id}")).rejects.toThrow("unavailable");
    await expect(first.getTableComment!("item:{id}")).rejects.toThrow("unavailable");
    expect(lookups).toBe(1);
    const next = connector.beginSearch();
    const count = () => next.getTableRowCount!("item:{id}");
    expect(await Promise.all([count(), count()])).toEqual([size * 2, size * 2]);
    expect(await connector.getTableComment("item:{id}")).toContain("estimated from");
    expect(lookups).toBe(2);
  });

  it("returns nothing for an empty sample", () => {
    expect(groupKeyNamespaces([])).toEqual([]);
  });
});
