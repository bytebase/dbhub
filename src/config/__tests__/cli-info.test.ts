import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cliInfoOutput } from "../cli-info.js";

describe("cliInfoOutput", () => {
  it.each([["--help"], ["-h"]])("prints the usage for %s", (flag) => {
    const out = cliInfoOutput([flag], "1.2.3");
    expect(out).toMatch(/^Usage: dbhub \[options\]/);
    expect(out).toContain("--dsn <dsn>");
    expect(out).toContain("--ssh-keepalive-count-max <n>");
  });

  it.each([["--version"], ["-v"]])("prints only the version for %s", (flag) => {
    expect(cliInfoOutput([flag], "1.2.3")).toBe("1.2.3\n");
  });

  it("prefers --help when both are given, wherever they appear", () => {
    expect(cliInfoOutput(["--transport", "http", "--version", "--help"], "1.2.3")).toMatch(/^Usage:/);
  });

  it("returns null so the server starts when neither is given", () => {
    expect(cliInfoOutput(["--dsn", "postgres://u:p@h/db", "--transport=http"], "1.2.3")).toBeNull();
    expect(cliInfoOutput([], "1.2.3")).toBeNull();
  });

  it("lists every flag the server reads, so a new flag cannot be left out", () => {
    // Every CLI flag is read from parseCommandLineArgs() as args["name"] or
    // args.name, or through requireFlagValue("name", ...). Scan the files that
    // call it, so adding a flag without documenting it in --help fails here.
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
      .map((file) => readFileSync(join(srcDir, file), "utf8"))
      .filter((source) => source.includes("parseCommandLineArgs("));
    const ignored = new Set(["length", "includes", "slice"]);
    const flags = new Set<string>();
    for (const source of sources) {
      for (const [, name] of source.matchAll(/\bargs\["([a-z-]+)"\]/g)) flags.add(name);
      for (const [, name] of source.matchAll(/\bargs\.([a-z][a-zA-Z]*)\b/g)) {
        if (!ignored.has(name)) flags.add(name);
      }
      for (const [, name] of source.matchAll(/requireFlagValue\(\s*"([a-z-]+)"/g)) flags.add(name);
    }

    expect(flags.size).toBeGreaterThan(10);
    const help = cliInfoOutput(["--help"], "1.2.3")!;
    const undocumented = [...flags].filter((flag) => !help.includes(`--${flag} `));
    expect(undocumented).toEqual([]);
  });
});
