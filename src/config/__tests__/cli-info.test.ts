import { describe, expect, it } from "vitest";
import { cliInfoOutput } from "../cli-info.js";

describe("cliInfoOutput", () => {
  it.each([["--version"], ["-v"]])("prints only the version for %s", (flag) => {
    expect(cliInfoOutput([flag], "1.2.3")).toBe("1.2.3\n");
  });

  it("prints the version wherever the flag appears", () => {
    expect(cliInfoOutput(["--transport", "http", "--version"], "1.2.3")).toBe("1.2.3\n");
  });

  it("returns null so the server starts when the flag is not given", () => {
    expect(cliInfoOutput(["--dsn", "postgres://u:p@h/db", "--transport=http"], "1.2.3")).toBeNull();
    expect(cliInfoOutput([], "1.2.3")).toBeNull();
  });
});
