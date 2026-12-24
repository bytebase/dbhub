import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { buildDSNFromSource, loadTomlConfig } from "../toml-loader.js";
import { ToolRegistry } from "../../tools/registry.js";
import { toolsAreReadOnly } from "../../tools/builtin-tools.js";
import { resolveSourceConfigs } from "../env.js";

describe("TOML configuration: MongoDB sources", () => {
  const originalArgv = process.argv;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-mongodb-test-"));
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
id = "orders"
dsn = "mongodb+srv://reader:pw@cluster0.example.mongodb.net/shop"
`;
  const tool = (name: string, extra = "") => `
[[tools]]
name = "${name}"
source = "orders"
${extra}
`;

  describe("sources", () => {
    it("infers the type and the display fields from a mongodb+srv string", () => {
      const { sources } = load(`${SOURCE}query_timeout = 30\n`);
      expect(sources[0]).toMatchObject({
        id: "orders",
        type: "mongodb",
        host: "cluster0.example.mongodb.net",
        database: "shop",
        user: "reader",
        query_timeout: 30,
      });
      // Passed to the driver as written
      expect(buildDSNFromSource(sources[0])).toBe("mongodb+srv://reader:pw@cluster0.example.mongodb.net/shop");
    });

    it("accepts a seed list, which is not a URL", () => {
      const dsn = "mongodb://u:p@a.example.com:27017,b.example.com:27017/shop?replicaSet=rs0";
      const { sources } = load(`[[sources]]\nid = "orders"\ndsn = "${dsn}"\n`);
      expect(sources[0]).toMatchObject({ type: "mongodb", host: "a.example.com:27017,b.example.com:27017", database: "shop" });
      expect(sources[0].port).toBeUndefined();
      expect(buildDSNFromSource(sources[0])).toBe(dsn);
    });

    it("interpolates the password from the environment", () => {
      vi.stubEnv("MONGO_PASSWORD", "from-env");
      const { sources } = load(
        '[[sources]]\nid = "orders"\ndsn = "mongodb+srv://reader:${MONGO_PASSWORD}@cluster0.example.mongodb.net/shop"\n'
      );
      expect(sources[0].dsn).toContain("reader:from-env@");
    });

    it("builds a single-host string from fields; credentials and database are optional", () => {
      const full = load(
        '[[sources]]\nid = "orders"\ntype = "mongodb"\nhost = "db.internal"\nport = 27018\ndatabase = "shop"\nuser = "reader"\npassword = "p@ss"\n'
      );
      expect(buildDSNFromSource(full.sources[0])).toBe("mongodb://reader:p%40ss@db.internal:27018/shop");

      const bare = load('[[sources]]\nid = "orders"\ntype = "mongodb"\nhost = "localhost"\n');
      expect(buildDSNFromSource(bare.sources[0])).toBe("mongodb://localhost:27017/");
    });

    it.each([
      ["a database field", 'database = "other"', /conflicting database/],
      ["a user field", 'user = "writer"', /conflicting user/],
      ["a password field", 'password = "different"', /'password' field that conflicts/],
      ["a type field", 'type = "postgres"', /conflicting type/],
    ])("rejects %s that contradicts the connection string", (_label, field, message) => {
      expect(() => load(`${SOURCE}${field}\n`)).toThrow(message);
    });

    it.each([
      ["sslmode as a field", `${SOURCE}sslmode = "require"\n`, /sslmode but it is not a MongoDB option.*tls=true/],
      [
        "sslmode in the connection string",
        '[[sources]]\nid = "orders"\ndsn = "mongodb://h/shop?sslmode=require"\n',
        /sslmode but it is not a MongoDB option.*tls=true/,
      ],
      [
        "sslmode in a seed list",
        '[[sources]]\nid = "orders"\ndsn = "mongodb://a:27017,b:27017/shop?sslmode=require"\n',
        /sslmode but it is not a MongoDB option/,
      ],
      ["init_script", `${SOURCE}init_script = "SELECT 1"\n`, /init_script.*not supported for MongoDB/],
      ["search_path", `${SOURCE}search_path = "public"\n`, /search_path.*only supported for PostgreSQL/],
      ["timezone", `${SOURCE}timezone = "Z"\n`, /timezone.*only supported for MySQL and MariaDB/],
      ["charset", `${SOURCE}charset = "utf8mb4"\n`, /charset.*only supported for MySQL and MariaDB/],
      ["collation", `${SOURCE}collation = "utf8mb4_bin"\n`, /collation.*only supported for MySQL and MariaDB/],
      ["[sources.session]", `${SOURCE}[sources.session]\nlock_timeout = "5s"\n`, /\[sources\.session\].*only supported/],
      ["pool_max_connections", `${SOURCE}pool_max_connections = 5\n`, /pool_max_connections/],
      ["sslrootcert", `${SOURCE}sslrootcert = "/tmp/ca.pem"\n`, /sslrootcert.*only supported for PostgreSQL/],
      [
        "an SSH tunnel",
        `${SOURCE}ssh_host = "bastion.example.com"\nssh_user = "ubuntu"\n`,
        /ssh_host, ssh_user but SSH tunnels are not supported for MongoDB/,
      ],
    ])("rejects %s", (_label, toml, message) => {
      expect(() => load(toml)).toThrow(message);
    });

    it("keeps connection_timeout, query_timeout, lazy and description", () => {
      const { sources } = load(`${SOURCE}connection_timeout = 10\nquery_timeout = 30\nlazy = true\ndescription = "Orders"\n`);
      expect(sources[0]).toMatchObject({ connection_timeout: 10, query_timeout: 30, lazy: true, description: "Orders" });
    });
  });

  describe("tools", () => {
    it("accepts execute_command with readonly and max_rows, and search_objects", () => {
      const config = load(`${SOURCE}${tool("execute_command", "readonly = true\nmax_rows = 200")}${tool("search_objects")}`);
      expect(config.tools).toEqual([
        { name: "execute_command", source: "orders", readonly: true, max_rows: 200 },
        { name: "search_objects", source: "orders" },
      ]);
      expect(toolsAreReadOnly("orders", config.tools)).toBe(true);
      new ToolRegistry(config);
    });

    it("accepts the opt-in health_check, which reads serverStatus and not SQL", () => {
      const config = load(`${SOURCE}${tool("execute_command", "readonly = true")}${tool("health_check")}`);
      expect(config.tools).toEqual([
        { name: "execute_command", source: "orders", readonly: true },
        { name: "health_check", source: "orders" },
      ]);
      expect(toolsAreReadOnly("orders", config.tools)).toBe(true);
      expect(new ToolRegistry(config).getEnabledToolConfigs("orders").map(({ name }) => name)).toEqual([
        "execute_command",
        "health_check",
      ]);
    });

    it("gives a source with no [[tools]] execute_command and search_objects", () => {
      const config = load(SOURCE);
      const registry = new ToolRegistry(config);
      expect(registry.getEnabledToolConfigs("orders")).toEqual([
        { name: "execute_command", source: "orders" },
        { name: "search_objects", source: "orders" },
      ]);
    });

    it("rejects execute_sql with the message a bundle or plugin user reads", () => {
      let message = "";
      try {
        load(`[[sources]]\nid = "default"\ndsn = "mongodb://localhost/shop"\n\n[[tools]]\nname = "execute_sql"\nsource = "default"\nreadonly = true\n`);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('Source "default" is MongoDB, which has no execute_sql tool. Use execute_command.');
      expect(message).toContain(
        "The DBHub bundle and plugin are configured for SQL databases. To use MongoDB, run DBHub with your own configuration: https://dbhub.ai/docs/supported-databases#mongodb"
      );
    });

    it.each([
      ["explain_sql", tool("explain_sql"), /has no explain_sql tool.*"explain"/],
      [
        "a custom tool",
        tool("open_orders", 'description = "Open orders"\nstatement = "SELECT 1"'),
        /has no custom tools: tool 'open_orders' is a SQL statement/,
      ],
    ])("rejects %s on a MongoDB source", (_label, tools, message) => {
      expect(() => load(`${SOURCE}${tools}`)).toThrow(message);
    });

    it("rejects execute_command on a SQL source", () => {
      expect(() =>
        load('[[sources]]\nid = "pg"\ndsn = "postgres://u:p@localhost:5432/db"\n\n[[tools]]\nname = "execute_command"\nsource = "pg"\n')
      ).toThrow('Source "pg" is postgres, which has no execute_command tool. Use execute_sql.');
    });

    it("still rejects readonly on search_objects, naming both execute tools", () => {
      expect(() => load(`${SOURCE}${tool("search_objects", "readonly = true")}`)).toThrow(
        /only valid for the execute_sql and execute_command tools/
      );
    });

    it("reserves the execute_command name pattern from custom tools", () => {
      expect(() =>
        load(
          '[[sources]]\nid = "pg"\ndsn = "postgres://u:p@localhost:5432/db"\n\n[[tools]]\nname = "execute_command_mine"\nsource = "pg"\ndescription = "x"\nstatement = "SELECT 1"\n'
        )
      ).not.toThrow();
      expect(
        () =>
          new ToolRegistry({
            sources: [{ id: "pg", type: "postgres", dsn: "postgres://u:p@localhost:5432/db" }],
            tools: [{ name: "execute_command_mine", source: "pg", description: "x", statement: "SELECT 1" }],
          })
      ).toThrow(/conflicts with built-in tool naming pattern/);
    });
  });

  describe("without a TOML file", () => {
    beforeEach(() => {
      vi.stubEnv("DSN", "");
      for (const name of ["DB_TYPE", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"]) {
        vi.stubEnv(name, "");
      }
    });

    it("--dsn takes a seed list", async () => {
      process.argv = ["node", "test", "--dsn", "mongodb://u:p@a:27017,b:27017/shop?replicaSet=rs0"];
      const resolved = await resolveSourceConfigs();
      expect(resolved!.sources[0]).toMatchObject({
        id: "default",
        type: "mongodb",
        host: "a:27017,b:27017",
        database: "shop",
        user: "u",
      });
    });

    it("DB_TYPE=mongodb builds a connection string on port 27017", async () => {
      process.argv = ["node", "test"];
      vi.stubEnv("DB_TYPE", "mongodb");
      vi.stubEnv("DB_HOST", "localhost");
      vi.stubEnv("DB_USER", "reader");
      vi.stubEnv("DB_PASSWORD", "pw");
      vi.stubEnv("DB_NAME", "shop");
      const resolved = await resolveSourceConfigs();
      expect(resolved!.sources[0]).toMatchObject({
        type: "mongodb",
        dsn: "mongodb://reader:pw@localhost:27017/shop",
        port: 27017,
      });
    });
  });
});
