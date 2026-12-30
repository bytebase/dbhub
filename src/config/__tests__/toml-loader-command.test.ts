import { describe, expect, it } from "vitest";
import { parseTomlConfig } from "../toml-loader.js";
import { buildDSNFromSource } from "../source-dsn.js";
import { ToolRegistry } from "../../tools/registry.js";
import { toolsAreReadOnly } from "../../tools/builtin-tools.js";
import { buildRedisDSN, parseRedisDsn } from "../../utils/redis-dsn.js";

const load = (fields: string) => parseTomlConfig(`[[sources]]\nid = "db"\n${fields}\n`, "dbhub.toml");
const tool = (name: string, extra = "") => `\n[[tools]]\nname = "${name}"\nsource = "db"\n${extra}\n`;

const mongo = "mongodb+srv://reader:pw@cluster.example.com/shop";
const redis = "rediss://inspector:pw@cache.example.com:6380/2";

describe.each([
  ["mongodb", "MongoDB", mongo, /tls=true/],
  ["redis", "Redis", redis, /rediss:\/\//],
] as const)("%s sources", (type, name, dsn, tlsHint) => {
  const source = `dsn = "${dsn}"\n`;

  it("keeps the original DSN and infers the display fields", () => {
    const [db] = load(source).sources;
    expect(db.type).toBe(type);
    expect(db.sslmode).toBeUndefined();
    expect(db).toMatchObject(type === "redis"
      ? { host: "cache.example.com", port: 6380, database: "2", user: "inspector" }
      : { host: "cluster.example.com", database: "shop", user: "reader" });
    expect(buildDSNFromSource(db)).toBe(dsn);
  });

  it("needs only a host when configured with fields", () => {
    const [db] = load(`type = "${type}"\nhost = "localhost"`).sources;
    expect(buildDSNFromSource(db)).toBe(type === "redis" ? "redis://localhost:6379" : "mongodb://localhost:27017/");
  });

  it.each([
    ['sslmode = "require"', tlsHint],
    ['init_script = "SELECT 1"', /SQL script/],
    ['ssh_host = "bastion"\nssh_user = "me"', new RegExp(`ssh_host, ssh_user but SSH tunnels are not supported for ${name}`)],
    ['user = "writer"', /conflicting user/],
    ['password = "different"', /'password' field that conflicts/],
    ['type = "postgres"', /conflicting type/],
  ] as const)("rejects %s", (fields, message) => {
    expect(() => load(source + fields)).toThrow(message);
  });

  it("rejects sslmode in the DSN", () => {
    expect(() => load(`dsn = "${dsn}?sslmode=require"`)).toThrow(tlsHint);
  });

  it("defaults to execute_command and search_objects", () => {
    expect(new ToolRegistry(load(source)).getEnabledToolConfigs("db")).toEqual([
      { name: "execute_command", source: "db" },
      { name: "search_objects", source: "db" },
    ]);
  });

  it.each(["", "readonly = true", "readonly = false"])("accepts execute_command with %s", (extra) => {
    const config = load(source + tool("execute_command", `${extra}\nmax_rows = 200`) + tool("search_objects"));
    expect(config.tools).toMatchObject([{ name: "execute_command", max_rows: 200 }, { name: "search_objects" }]);
    if (extra === "readonly = true") expect(toolsAreReadOnly(config.tools)).toBe(true);
  });

  it("rejects a fractional command limit", () => {
    expect(() => load(source + tool("execute_command", "max_rows = 1.5"))).toThrow("invalid max_rows");
  });

  it("explains how to configure the bundle for commands", () => {
    expect(() => load(source + tool("execute_sql"))).toThrow(
      `Source "db" is ${name}, which has no execute_sql tool. Use execute_command.\n` +
      `The DBHub bundle and plugin are configured for SQL databases. To use ${name}, run DBHub with your own configuration: https://dbhub.ai/docs/supported-databases#${type}`
    );
  });

  it("rejects SQL-only tools", () => {
    expect(() => load(source + tool("explain_sql"))).toThrow(type === "redis" ? /has no explain_sql tool/ : /has no explain_sql tool.*"explain"/);
    expect(() => load(source + tool("custom", 'description = "x"\nstatement = "SELECT 1"'))).toThrow(/has no custom tools/);
    expect(() => load(source + tool("search_objects", "readonly = true"))).toThrow(/only valid for the execute_sql and execute_command tools/);
  });
});

describe("MongoDB", () => {
  const seeds = "mongodb://u:p@a:27017,b:27017/shop?replicaSet=rs0";

  it("checks the seed list password without copying or echoing it", () => {
    const dsn = 'dsn = "mongodb://u:private%40word@a,b/shop"';
    expect(load(dsn).sources[0].password).toBeUndefined();
    expect(() => load(dsn + '\npassword = "private@word"')).not.toThrow();
    const conflict = () => load(dsn + '\npassword = "different"');
    expect(conflict).toThrow(/conflicts with the password/);
    expect(conflict).not.toThrow(/private|different/);
  });

  it("preserves the seed list and rejects conflicting fields", () => {
    const [source] = load(`dsn = "${seeds}"`).sources;
    expect(source).toMatchObject({ type: "mongodb", host: "a:27017,b:27017", database: "shop" });
    expect(source.port).toBeUndefined();
    expect(buildDSNFromSource(source)).toBe(seeds);
    expect(() => load(`dsn = "${seeds}"\ndatabase = "other"`)).toThrow(/conflicting database/);
    expect(() => load(`dsn = "${seeds}&sslmode=require"`)).toThrow(/sslmode but it is not a MongoDB option/);
  });

  it("keeps source options and allows the opt-in health check", () => {
    const config = load(`dsn = "${mongo}"\nconnection_timeout = 10\nquery_timeout = 30\nlazy = true\ndescription = "Orders"` +
      tool("execute_command", "readonly = true") + tool("health_check"));
    expect(config.sources[0]).toMatchObject({ connection_timeout: 10, query_timeout: 30, lazy: true, description: "Orders" });
    expect(toolsAreReadOnly(config.tools)).toBe(true);
    expect(new ToolRegistry(config).getEnabledToolConfigs("db").map(t => t.name)).toEqual(["execute_command", "health_check"]);
  });

  it("encodes credentials from fields", () => {
    const [source] = load('type = "mongodb"\nhost = "db"\nport = 27018\ndatabase = "shop"\nuser = "reader"\npassword = "p@ss"').sources;
    expect(buildDSNFromSource(source)).toBe("mongodb://reader:p%40ss@db:27018/shop");
  });
});

describe("Redis", () => {
  it.each(["sslmode", "sslmode=", "%73slmode=require", "%53SLMode=", "SSLMode=disable"])(
    "rejects %s in direct and configured DSNs", query => {
      const dsn = `${redis}?${query}`;
      expect(() => parseRedisDsn(dsn)).toThrow(/sslmode.*rediss:/);
      expect(() => load(`dsn = "${dsn}"`)).toThrow(/sslmode.*rediss:/);
    }
  );

  it("infers mixed-case Redis schemes and preserves TLS", () => {
    const [source] = load('dsn = "ReDiSs://cache/3"').sources;
    expect(source).toMatchObject({ type: "redis", host: "cache", database: "3" });
    expect(parseRedisDsn(buildDSNFromSource(source)).tls).toBe(true);
  });

  it.each([
    [`dsn = "${redis}"\nquery_timeout = 30`, /cannot stop a command once it is sent/],
    [`dsn = "${redis}"${tool("health_check")}`, /has no health_check tool\. Run \["INFO"\]/],
    ['dsn = "redis://inspector@localhost:6379/0"', /user 'inspector' has no password/],
    ['type = "redis"\nhost = "localhost"\nuser = "inspector"', /user 'inspector' but no password/],
    ['dsn = "redis://localhost/shop"', /database/],
    ['type = "redis"\nhost = "localhost"\ndatabase = "shop"', /a Redis database is a number/],
    ['dsn = "redis://cache"\ndatabase = ""', /a Redis database is a number/],
  ] as const)("rejects %s", (fields, message) => {
    expect(() => load(fields)).toThrow(message);
  });

  it.each(["0", "65536", "1e3", "0x18eb", "1.5", "22oops"])("rejects Redis port %j", port => {
    expect(() => parseRedisDsn(`redis://cache:${port}/0`)).toThrow(/port/);
    expect(() => parseRedisDsn(`rediss://[::1]:${port}/0`)).toThrow(/port/);
  });

  it.each(["9007199254740992", "9007199254740993", "9".repeat(310), "-1", "1e2", "1.5"])(
    "rejects invalid database %s in DSNs and fields",
    database => {
      const dsn = `redis://cache/${database}`;
      expect(() => parseRedisDsn(dsn)).toThrow(/Redis database/);
      expect(() => load(`dsn = "${dsn}"`)).toThrow(/Redis database/);
      expect(() => load(`type = "redis"\nhost = "cache"\ndatabase = "${database}"`)).toThrow(/Redis database/);
      expect(() => buildRedisDSN({ host: "cache", database })).toThrow(/Redis database/);
    }
  );

  it.each(["0", "003", String(Number.MAX_SAFE_INTEGER)])("preserves database %s", database => {
    const dsn = buildRedisDSN({ host: "cache", database });
    expect(parseRedisDsn(dsn).database).toBe(Number(database));
  });

  it("round-trips a logical database and encoded credentials", () => {
    const [source] = load('type = "redis"\nhost = "localhost"\nport = 6380\ndatabase = "3"\nuser = "inspector"\npassword = "p@ss:word"').sources;
    const dsn = buildDSNFromSource(source);
    expect(dsn).toBe("redis://inspector:p%40ss%3Aword@localhost:6380/3");
    expect(parseRedisDsn(dsn)).toEqual({ host: "localhost", port: 6380, database: 3, tls: false, user: "inspector", password: "p@ss:word" });
  });

  it("allows a password without a user and brackets IPv6 once", () => {
    expect(buildRedisDSN({ host: "localhost", password: "pw" })).toBe("redis://:pw@localhost:6379");
    expect(buildRedisDSN({ host: "2001:db8::1", port: 6380, database: "2" })).toBe("redis://[2001:db8::1]:6380/2");
    expect(buildRedisDSN({ host: "[::1]" })).toBe("redis://[::1]:6379");
  });
});

it("rejects execute_command on SQL sources and reserves its name pattern for the registry", () => {
  const pg = 'dsn = "postgres://u:p@localhost/db"';
  expect(() => load(pg + tool("execute_command"))).toThrow('Source "db" is postgres, which has no execute_command tool. Use execute_sql.');
  const config = load(pg + tool("execute_command_mine", 'description = "x"\nstatement = "SELECT 1"'));
  expect(() => new ToolRegistry(config)).toThrow(/conflicts with built-in tool naming pattern/);
});
