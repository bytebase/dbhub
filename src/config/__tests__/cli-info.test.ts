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

  it("lists every flag the server reads", () => {
    const out = cliInfoOutput(["--help"], "1.2.3")!;
    for (const flag of [
      "--dsn", "--config", "--id", "--demo", "--transport", "--port", "--host", "--allowed-hosts",
      "--auth-token", "--ssh-host", "--ssh-port", "--ssh-user", "--ssh-password", "--ssh-key",
      "--ssh-passphrase", "--ssh-agent", "--ssh-proxy-jump", "--ssh-keepalive-interval",
      "--ssh-keepalive-count-max",
    ]) {
      expect(out).toContain(`${flag} `);
    }
  });
});
