import { describe, expect, it } from "vitest";
import {
  buildMongodbDSN,
  isMongodbDsn,
  mongodbDsnDatabase,
  mongodbHostLabel,
  parseMongodbDsn,
} from "../mongodb-dsn.js";
import { parseConnectionInfoFromDSN } from "../dsn-obfuscate.js";

describe("MongoDB connection strings", () => {
  it("recognizes both schemes and nothing else", () => {
    expect(isMongodbDsn("mongodb://localhost/db")).toBe(true);
    expect(isMongodbDsn("mongodb+srv://cluster0.example.net/db")).toBe(true);
    expect(isMongodbDsn("postgres://localhost/db")).toBe(false);
  });

  it("reads a single host", () => {
    expect(parseMongodbDsn("mongodb://reader:s%40cret@db.example.com:27018/shop?authSource=admin")).toEqual({
      srv: false,
      hosts: [{ host: "db.example.com", port: 27018 }],
      user: "reader",
      password: "s@cret",
      database: "shop",
      query: "authSource=admin",
    });
  });

  it("reads a seed list, which is not a URL", () => {
    const parsed = parseMongodbDsn("mongodb://u:p@a.example.com:27017,b.example.com:27018,c.example.com/shop?replicaSet=rs0");
    expect(parsed.hosts).toEqual([
      { host: "a.example.com", port: 27017 },
      { host: "b.example.com", port: 27018 },
      { host: "c.example.com" },
    ]);
    expect(parsed.database).toBe("shop");
    expect(mongodbHostLabel(parsed.hosts)).toBe("a.example.com:27017,b.example.com:27018,c.example.com");
  });

  it("reads mongodb+srv, an IPv6 host and a string with no database", () => {
    expect(parseMongodbDsn("mongodb+srv://u:p@cluster0.example.net/shop")).toMatchObject({
      srv: true,
      hosts: [{ host: "cluster0.example.net" }],
    });
    expect(parseMongodbDsn("mongodb://[::1]:27017/shop").hosts).toEqual([{ host: "[::1]", port: 27017 }]);
    expect(mongodbDsnDatabase("mongodb://localhost:27017")).toBeUndefined();
    expect(mongodbDsnDatabase("mongodb://localhost:27017/?tls=true")).toBeUndefined();
    expect(mongodbDsnDatabase("mongodb://localhost/my%20db")).toBe("my db");
  });

  it("rejects what it cannot read", () => {
    expect(() => parseMongodbDsn("postgres://localhost/db")).toThrow();
    expect(() => parseMongodbDsn("mongodb:///db")).toThrow(/no host/);
    expect(() => parseMongodbDsn("mongodb://host:port/db")).toThrow(/port/);
    // An unencoded / and @ in the password
    expect(() => parseMongodbDsn("mongodb://u:pa/ss@host/db")).toThrow(/percent-encode/);
  });

  it.each(["0", "65536", "1e3", "0x20", "1.5", "22oops", ""])("rejects port %j on any seed", port => {
    for (const host of ["db", "[::1]"]) {
      expect(() => parseMongodbDsn(`mongodb://a:27017,${host}:${port}/shop`)).toThrow(/port/);
    }
  });

  it("accepts both port boundaries in a seed list", () => {
    expect(parseMongodbDsn("mongodb://a:1,[::1]:65535/shop").hosts.map(h => h.port)).toEqual([1, 65535]);
  });

  it("gives the startup table and API a host, port, database and user", () => {
    expect(parseConnectionInfoFromDSN("mongodb://reader:pw@db.example.com:27018/shop")).toEqual({
      type: "mongodb",
      host: "db.example.com",
      port: 27018,
      database: "shop",
      user: "reader",
    });
    expect(parseConnectionInfoFromDSN("mongodb://a:27017,b:27017/shop")).toEqual({
      type: "mongodb",
      host: "a:27017,b:27017",
      database: "shop",
    });
  });

  it("builds a single-host string from fields", () => {
    expect(buildMongodbDSN({ host: "localhost" })).toBe("mongodb://localhost:27017/");
    expect(buildMongodbDSN({ host: "db", port: 27018, database: "shop", user: "re ader", password: "p@ss/word" })).toBe(
      "mongodb://re%20ader:p%40ss%2Fword@db:27018/shop"
    );
    expect(buildMongodbDSN({ host: "::1", database: "shop" })).toBe("mongodb://[::1]:27017/shop");
    expect(buildMongodbDSN({ host: "[::1]", database: "shop" })).toBe("mongodb://[::1]:27017/shop");
    const built = buildMongodbDSN({ host: "db", database: "shop", user: "u", password: "p@ss/word" });
    expect(parseMongodbDsn(built)).toMatchObject({ user: "u", password: "p@ss/word", database: "shop" });
  });
});
