import { describe, expect, it } from "vitest";
import {
  buildMongodbDSN,
  isMongodbDsn,
  mongodbConnectTimeouts,
  mongodbDsnDatabase,
  mongodbHostLabel,
  obfuscateMongodbDsn,
  parseMongodbDsn,
} from "../mongodb-dsn.js";
import { getDatabaseTypeFromDSN, obfuscateDSNPassword, parseConnectionInfoFromDSN, REDACTED_DSN } from "../dsn-obfuscate.js";

describe("MongoDB connection strings", () => {
  it("recognizes both schemes and nothing else", () => {
    expect(isMongodbDsn("mongodb://localhost/db")).toBe(true);
    expect(isMongodbDsn("mongodb+srv://cluster0.example.net/db")).toBe(true);
    expect(isMongodbDsn("postgres://localhost/db")).toBe(false);
    expect(getDatabaseTypeFromDSN("mongodb://localhost/db")).toBe("mongodb");
    expect(getDatabaseTypeFromDSN("mongodb+srv://cluster0.example.net/db")).toBe("mongodb");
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

  // What connect() sets the driver's own limits to. A connect the driver
  // never ends leaves a client nothing can close, one for each retry.
  describe("the driver's limits on a connect", () => {
    const DEFAULT_MS = 30_000;
    const BOTH = { serverSelectionTimeoutMS: DEFAULT_MS, connectTimeoutMS: DEFAULT_MS };

    it.each<[string, string, number | undefined, Record<string, number>]>([
      ["leaves the driver's defaults alone", "", undefined, {}],
      ["replaces a limit that is turned off", "serverSelectionTimeoutMS=0&connectTimeoutMS=0", undefined, BOTH],
      ["replaces a longer limit", "serverSelectionTimeoutMS=60000&connectTimeoutMS=30001", undefined, BOTH],
      ["keeps a shorter limit", "serverSelectionTimeoutMS=5000&connectTimeoutMS=30000", undefined, {}],
      ["judges each limit on its own", "serverSelectionTimeoutMS=5000&connectTimeoutMS=0", undefined, { connectTimeoutMS: DEFAULT_MS }],
      ["reads option names in any case", "serverselectiontimeoutms=0&CONNECTTIMEOUTMS=0", undefined, BOTH],
      ["replaces a repeated option when any of them is off", "connectTimeoutMS=5000&connectTimeoutMS=0", undefined, { connectTimeoutMS: DEFAULT_MS }],
      ["leaves a value that is not a number to the driver", "connectTimeoutMS=soon", undefined, {}],
      ["sets both to connection_timeout", "serverSelectionTimeoutMS=0&connectTimeoutMS=500", 2000, { serverSelectionTimeoutMS: 2000, connectTimeoutMS: 2000 }],
    ])("%s", (_name, query, connectionTimeoutMs, expected) => {
      expect(mongodbConnectTimeouts(query, connectionTimeoutMs, DEFAULT_MS)).toEqual(expected);
    });
  });

  describe("redaction", () => {
    it.each([
      ["mongodb://reader:hunter2@db.example.com:27017/shop", "mongodb://reader:*******@db.example.com:27017/shop"],
      [
        "mongodb://u:averylongpassword@a:27017,b:27017/shop?replicaSet=rs0",
        "mongodb://u:********@a:27017,b:27017/shop?replicaSet=rs0",
      ],
      ["mongodb+srv://u:p%40ss@cluster0.example.net/shop", "mongodb+srv://u:****@cluster0.example.net/shop"],
      ["mongodb://localhost:27017/shop", "mongodb://localhost:27017/shop"],
      ["mongodb://localhost:27017", "mongodb://localhost:27017"],
      ["mongodb://u:p@localhost/?tls=true", "mongodb://u:*@localhost/?tls=true"],
      [
        "mongodb://u:p@h/db?tlsCertificateKeyFilePassword=hunter2&tls=true",
        "mongodb://u:*@h/db?tlsCertificateKeyFilePassword=*******&tls=true",
      ],
      [
        "mongodb://key:secret@h/db?authMechanism=MONGODB-AWS&authMechanismProperties=AWS_SESSION_TOKEN:tok123",
        "mongodb://key:******@h/db?authMechanism=MONGODB-AWS&authMechanismProperties=AWS_SESSION_TOKEN:********",
      ],
    ])("%s", (dsn, expected) => {
      expect(obfuscateMongodbDsn(dsn)).toBe(expected);
      expect(obfuscateDSNPassword(dsn)).toBe(expected);
    });

    it.each([
      ["an unencoded /", "mongodb://u:pa/ss@host/db"],
      // The ? ends the authority early, and the rest of the password reads as options
      ["an unencoded ?", "mongodb://u:pa?ss@host/db"],
      ["an unencoded ? in a seed list", "mongodb://u:pa?ss@a:27017,b:27017/db?replicaSet=rs0"],
      ["an unencoded ? and no user", "mongodb://:pa?ss@host/db"],
    ])("fails closed on a password with %s", (_label, dsn) => {
      expect(obfuscateDSNPassword(dsn)).toBe(REDACTED_DSN);
      expect(() => obfuscateMongodbDsn(dsn)).toThrow();
    });

    it("still shows a string whose options hold an encoded @", () => {
      const dsn = "mongodb://u:p@host/db?appName=team%40example";
      expect(obfuscateDSNPassword(dsn)).toBe("mongodb://u:*@host/db?appName=team%40example");
    });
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
