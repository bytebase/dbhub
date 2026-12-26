import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { buildDSNFromSource, loadTomlConfig } from "../toml-loader.js";
import { ToolRegistry } from "../../tools/registry.js";
import { resolveSourceConfigs } from "../env.js";
import { obfuscateDSNPassword, parseConnectionInfoFromDSN } from "../../utils/dsn-obfuscate.js";
import { buildRedisDSN, parseRedisDsn } from "../../utils/redis-dsn.js";
import { classifyConnectionError } from "../../utils/error-classifier.js";

describe("TOML configuration: Redis sources", () => {
  const originalArgv = process.argv;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-redis-test-"));
    process.argv = ["node", "test", "--config", path.join(tempDir, "dbhub.toml")];
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    process.argv = originalArgv;
    vi.unstubAllEnvs();
  });

  const load = (toml: string) => {
    fs.writeFileSync(path.join(tempDir, "dbhub.toml"), toml);
    return loadTomlConfig()!;
  };

  const SOURCE = `
[[sources]]
id = "cache"
dsn = "rediss://inspector:pw@cache.example.com:6380/2"
`;
  const tool = (name: string, extra = "") => `
[[tools]]
name = "${name}"
source = "cache"
${extra}
`;

  describe("sources", () => {
    it("infers the type and the display fields from a rediss string", () => {
      const { sources } = load(SOURCE);
      expect(sources[0]).toMatchObject({
        id: "cache",
        type: "redis",
        host: "cache.example.com",
        port: 6380,
        database: "2",
        user: "inspector",
      });
      expect(sources[0].sslmode).toBeUndefined();
      expect(buildDSNFromSource(sources[0])).toBe("rediss://inspector:pw@cache.example.com:6380/2");
    });

    it("builds a DSN from fields, where only the host is required", () => {
      const { sources } = load(`[[sources]]\nid = "cache"\ntype = "redis"\nhost = "localhost"\n`);
      expect(buildDSNFromSource(sources[0])).toBe("redis://localhost:6379");

      const full = load(
        `[[sources]]\nid = "cache"\ntype = "redis"\nhost = "localhost"\nport = 6380\ndatabase = "3"\nuser = "inspector"\npassword = "p@ss:word"\n`
      );
      const dsn = buildDSNFromSource(full.sources[0]);
      expect(dsn).toBe("redis://inspector:p%40ss%3Aword@localhost:6380/3");
      expect(parseRedisDsn(dsn)).toEqual({
        host: "localhost",
        port: 6380,
        database: 3,
        tls: false,
        user: "inspector",
        password: "p@ss:word",
      });
    });

    it("builds a DSN for a password with no user", () => {
      expect(buildRedisDSN({ host: "localhost", password: "pw" })).toBe("redis://:pw@localhost:6379");
    });

    it("brackets an IPv6 host, once", () => {
      expect(buildRedisDSN({ host: "2001:db8::1", port: 6380, database: "2" })).toBe("redis://[2001:db8::1]:6380/2");
      expect(buildRedisDSN({ host: "[::1]" })).toBe("redis://[::1]:6379");
    });

    it.each([
      ["sslmode in the DSN", `[[sources]]\nid = "cache"\ndsn = "redis://localhost:6379/0?sslmode=require"\n`, /rediss:\/\//],
      ["sslmode as a field", `${SOURCE}sslmode = "require"\n`, /rediss:\/\//],
      ["query_timeout", `${SOURCE}query_timeout = 30\n`, /cannot stop a command once it is sent/],
      ["init_script", `${SOURCE}init_script = "SELECT 1"\n`, /SQL script/],
      ["an SSH tunnel", `${SOURCE}ssh_host = "bastion"\nssh_user = "me"\n`, /SSH tunnels are not supported for Redis/],
      ["search_path", `${SOURCE}search_path = "public"\n`, /only supported for PostgreSQL/],
      ["timezone", `${SOURCE}timezone = "Z"\n`, /only supported for MySQL and MariaDB/],
      ["charset", `${SOURCE}charset = "utf8mb4"\n`, /only supported for MySQL and MariaDB/],
      ["collation", `${SOURCE}collation = "utf8mb4_bin"\n`, /only supported for MySQL and MariaDB/],
      ["[sources.session]", `${SOURCE}[sources.session]\nx = "1"\n`, /only supported for MySQL, PostgreSQL and ClickHouse/],
      [
        "a named user with no password in the DSN",
        `[[sources]]\nid = "cache"\ndsn = "redis://inspector@localhost:6379/0"\n`,
        /user 'inspector' has no password, so the connection would run as the default user/,
      ],
      [
        "a named user with no password in the fields",
        `[[sources]]\nid = "cache"\ntype = "redis"\nhost = "localhost"\nuser = "inspector"\n`,
        /user 'inspector' but no password, so the connection would run as the default user/,
      ],
      ["a database that is not a number", `[[sources]]\nid = "cache"\ndsn = "redis://localhost/shop"\n`, /database/],
      [
        "a database field that is not a number",
        `[[sources]]\nid = "cache"\ntype = "redis"\nhost = "localhost"\ndatabase = "shop"\n`,
        /a Redis database is a number/,
      ],
    ])("rejects %s", (_label, toml, message) => {
      expect(() => load(toml)).toThrow(message);
    });
  });

  describe("tools", () => {
    it("gives a Redis source execute_command and search_objects by default", () => {
      const config = load(SOURCE);
      const registry = new ToolRegistry(config);
      expect(registry.getEnabledToolConfigs("cache").map((t) => t.name)).toEqual(["execute_command", "search_objects"]);
    });

    it.each([["unset", ""], ["true", "readonly = true"], ["false", "readonly = false"]])(
      "accepts readonly %s on execute_command, without effect",
      (_label, extra) => {
        expect(() => load(`${SOURCE}${tool("execute_command", `${extra}\nmax_rows = 200`)}`)).not.toThrow();
      }
    );

    it.each([
      ["execute_sql", tool("execute_sql"), /is Redis, which has no execute_sql tool\. Use execute_command\./],
      ["explain_sql", tool("explain_sql"), /is Redis, which has no explain_sql tool/],
      ["health_check", tool("health_check"), /is Redis, which has no health_check tool\. Run \["INFO"\]/],
      [
        "a custom tool",
        tool("top_users", 'description = "x"\nstatement = "SELECT 1"'),
        /is Redis, which has no custom tools/,
      ],
    ])("rejects %s, naming execute_command", (_label, tools, message) => {
      expect(() => load(`${SOURCE}${tools}`)).toThrow(message);
    });

    it("rejects execute_command on a SQL source, as before", () => {
      expect(() =>
        load(`[[sources]]\nid = "cache"\ndsn = "postgres://u:p@localhost/db"\n${tool("execute_command")}`)
      ).toThrow(/has no execute_command tool/);
    });
  });

  describe("without a config file", () => {
    beforeEach(() => {
      process.argv = ["node", "test"];
    });

    it("reads a redis:// DSN from the environment", async () => {
      vi.stubEnv("DSN", "redis://localhost:6379/1");
      const { sources } = (await resolveSourceConfigs())!;
      expect(sources[0]).toMatchObject({ type: "redis", dsn: "redis://localhost:6379/1" });
    });

    it("builds a DSN from DB_TYPE=redis, with the default port", async () => {
      vi.stubEnv("DB_TYPE", "redis");
      vi.stubEnv("DB_HOST", "cache.example.com");
      vi.stubEnv("DB_USER", "inspector");
      vi.stubEnv("DB_PASSWORD", "pw");
      vi.stubEnv("DB_NAME", "0");
      const { sources } = (await resolveSourceConfigs())!;
      expect(sources[0]).toMatchObject({ type: "redis", dsn: "redis://inspector:pw@cache.example.com:6379/0" });
    });
  });

  describe("logs and errors", () => {
    it.each(["redis", "rediss"])("redacts the password of a %s:// DSN", (scheme) => {
      const redacted = obfuscateDSNPassword(`${scheme}://inspector:hunter2@cache.example.com:6379/0`);
      expect(redacted).not.toContain("hunter2");
      expect(redacted).toContain("inspector");
      expect(parseConnectionInfoFromDSN(`${scheme}://inspector:hunter2@cache.example.com/0`)).toMatchObject({
        type: "redis",
        host: "cache.example.com",
        database: "0",
        user: "inspector",
      });
    });

    it.each([
      ["WRONGPASS invalid username-password pair or user is disabled."],
      ["NOAUTH Authentication required."],
      ["NOPERM User inspector has no permissions to run the 'set' command"],
    ])("classifies %s as an authentication failure", (message) => {
      expect(classifyConnectionError(new Error(message), "redis", "cache")?.code).toBe("AUTH_FAILED");
    });

    it("leaves other error replies, and the same words on another engine, alone", () => {
      expect(classifyConnectionError(new Error("WRONGTYPE Operation against a key"), "redis", "cache")).toBeNull();
      expect(classifyConnectionError(new Error("NOPERMISSION is not a prefix"), "redis", "cache")).toBeNull();
      expect(classifyConnectionError(new Error("NOPERM x"), "postgres", "db")).toBeNull();
    });

    it("classifies the client's socket failures as unreachable", () => {
      for (const name of ["ConnectionTimeoutError", "SocketClosedUnexpectedlyError", "SocketTimeoutError"]) {
        const error = Object.assign(new Error("x"), { name });
        expect(classifyConnectionError(error, "redis", "cache")?.code).toBe("SOURCE_UNREACHABLE");
      }
    });
  });
});
