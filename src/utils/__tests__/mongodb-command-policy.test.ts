import { describe, expect, it } from "vitest";
import {
  assertRunnableCommand,
  classifyCommand,
  CommandInputError,
  commandVerdict,
  describeCommand,
  isCursorCommand,
  MONGODB_COMMAND_CLASSES,
  MONGODB_READ_COMMANDS,
  type KnownMongodbCommand,
} from "../mongodb-command-policy.js";
import { policyFromReadonly, type StatementClass } from "../sql-access-policy.js";
import { mongodbCommandInputSchema } from "../../tools/command-engines.js";

type Command = Record<string, unknown>;

/**
 * One example per command the policy names. Typed by KnownMongodbCommand, so
 * a command added to MONGODB_COMMAND_CLASSES without a row here fails
 * `pnpm run typecheck`.
 */
const COMMANDS: Record<KnownMongodbCommand, Command> = {
  find: { find: "orders", filter: { status: "open" } },
  aggregate: { aggregate: "orders", pipeline: [{ $match: { status: "open" } }] },
  count: { count: "orders" },
  distinct: { distinct: "orders", key: "status" },
  listCollections: { listCollections: 1 },
  listIndexes: { listIndexes: "orders" },
  listDatabases: { listDatabases: 1 },
  explain: { explain: { find: "orders" }, verbosity: "queryPlanner" },
  insert: { insert: "orders", documents: [{ a: 1 }] },
  update: { update: "orders", updates: [{ q: {}, u: { $set: { a: 1 } } }] },
  delete: { delete: "orders", deletes: [{ q: {}, limit: 0 }] },
  findAndModify: { findAndModify: "orders", query: {}, update: { $set: { a: 1 } } },
  create: { create: "orders" },
  drop: { drop: "orders" },
  dropDatabase: { dropDatabase: 1 },
  createIndexes: { createIndexes: "orders", indexes: [{ key: { a: 1 }, name: "a_1" }] },
  dropIndexes: { dropIndexes: "orders", index: "*" },
  collMod: { collMod: "orders", validationLevel: "off" },
  renameCollection: { renameCollection: "shop.orders", to: "shop.archive" },
};

/** Ways around read-only mode: each must be denied, and for the class shown. */
const WAYS_AROUND: Array<[string, Command, StatementClass]> = [
  ["an unknown command", { compact: "orders" }, "unknown"],
  ["a command DBHub has never heard of", { someFutureCommand: 1 }, "unknown"],
  ["a lowercased alias of a write", { findandmodify: "orders", remove: true }, "unknown"],
  ["getMore", { getMore: 1, collection: "orders" }, "unknown"],
  ["mapReduce, which can write", { mapReduce: "orders", map: "function(){}", reduce: "function(){}", out: "x" }, "unknown"],
  ["$out as the last stage", { aggregate: "orders", pipeline: [{ $out: "copy" }] }, "ddl"],
  ["$merge as the last stage", { aggregate: "orders", pipeline: [{ $merge: { into: "copy" } }] }, "ddl"],
  [
    "$out nested in a $facet",
    { aggregate: "orders", pipeline: [{ $facet: { a: [{ $match: {} }, { $out: "copy" }] } }] },
    "ddl",
  ],
  [
    "$merge inside a $lookup pipeline",
    { aggregate: "orders", pipeline: [{ $lookup: { from: "x", pipeline: [{ $merge: "copy" }], as: "y" } }] },
    "ddl",
  ],
  [
    "$out inside a $unionWith",
    { aggregate: "orders", pipeline: [{ $unionWith: { coll: "x", pipeline: [{ $out: "copy" }] } }] },
    "ddl",
  ],
  ["explain around a delete", { explain: { delete: "orders", deletes: [{ q: {}, limit: 0 }] } }, "dml"],
  ["explain around a $out pipeline", { explain: { aggregate: "orders", pipeline: [{ $out: "copy" }], cursor: {} } }, "ddl"],
  ["explain around an unknown command", { explain: { compact: "orders" } }, "unknown"],
  ["explain around explain", { explain: { explain: { delete: "orders" } } }, "unknown"],
  ["explain that wraps nothing", { explain: "orders" }, "unknown"],
  ["$where in a filter", { find: "orders", filter: { $where: "this.a > 1" } }, "admin"],
  ["$where under $or", { find: "orders", filter: { $or: [{ a: 1 }, { $where: "true" }] } }, "admin"],
  [
    "$function in a pipeline",
    { aggregate: "orders", pipeline: [{ $addFields: { x: { $function: { body: "function(){}", args: [], lang: "js" } } } }] },
    "admin",
  ],
  [
    "$accumulator in a $group",
    { aggregate: "orders", pipeline: [{ $group: { _id: null, x: { $accumulator: { init: "function(){}" } } } }] },
    "admin",
  ],
  // The command name is the first key, which is what the server dispatches on.
  ["a write whose read-looking key comes second", { delete: "orders", find: "orders", deletes: [] }, "dml"],
  // JavaScript orders an integer-like key first, and the driver serializes in
  // that same order, so the server too reads "0" as the command name.
  ["an integer-like key, which sorts ahead of the command", { find: "orders", 0: 1 }, "unknown"],
];

describe("MongoDB command policy", () => {
  const readOnly = policyFromReadonly(true);
  const readWrite = policyFromReadonly(false);

  describe.each(Object.entries(COMMANDS))("%s", (name, command) => {
    const cls = MONGODB_COMMAND_CLASSES[name as KnownMongodbCommand];

    it(`is classified ${cls}`, () => {
      expect(classifyCommand(command)).toBe(cls);
    });

    it(`is ${cls === "read" ? "allowed" : "denied"} by a read-only tool and allowed by a writable one`, () => {
      expect(commandVerdict(readOnly, command)).toBe(cls === "read" ? "allow" : "deny");
      expect(commandVerdict(readWrite, command)).toBe("allow");
    });
  });

  it("reads exactly eight commands in read-only mode", () => {
    expect(MONGODB_READ_COMMANDS).toEqual([
      "find",
      "aggregate",
      "count",
      "distinct",
      "listCollections",
      "listIndexes",
      "listDatabases",
      "explain",
    ]);
  });

  describe.each(WAYS_AROUND)("%s", (_label, command, cls) => {
    it(`is classified ${cls} and denied by a read-only tool`, () => {
      expect(classifyCommand(command)).toBe(cls);
      expect(commandVerdict(readOnly, command)).toBe("deny");
    });
  });

  it("does not mistake a value for a key", () => {
    expect(classifyCommand({ find: "orders", filter: { stage: "$out", note: "$where" } })).toBe("read");
    expect(classifyCommand({ aggregate: "$out", pipeline: [] })).toBe("read");
  });

  it("keeps the key order of a command through the tool's input schema", () => {
    const parsed = mongodbCommandInputSchema.parse({
      command: { delete: "orders", find: "orders", deletes: [] },
    });
    expect(Object.keys(parsed.command)).toEqual(["delete", "find", "deletes"]);
    expect(classifyCommand(parsed.command)).toBe("dml");
  });

  describe("input refused in every mode", () => {
    const refused: Array<[string, Command]> = [
      ["an empty command", {}],
      ["bulkWrite", { bulkWrite: 1, ops: [], nsInfo: [] }],
      ["$changeStream", { aggregate: "orders", pipeline: [{ $changeStream: {} }] }],
      ["$changeStream at depth", { aggregate: 1, pipeline: [{ $facet: { a: [{ $changeStream: {} }] } }] }],
      ["tailable", { find: "orders", tailable: true }],
      ["awaitData", { find: "orders", awaitData: true }],
      ["tailable under explain", { explain: { find: "orders", tailable: true } }],
      ["an $_internal stage", { aggregate: "orders", pipeline: [{ $_internalInhibitOptimization: {} }] }],
      ["an $_internal operator in a filter", { find: "orders", filter: { $_internalExprEq: 1 } }],
    ];

    it.each(refused)("refuses %s", (_label, command) => {
      expect(() => assertRunnableCommand(command)).toThrow(CommandInputError);
    });

    it("accepts every command the policy names, and tailable: false", () => {
      for (const command of Object.values(COMMANDS)) {
        expect(() => assertRunnableCommand(command)).not.toThrow();
      }
      expect(() => assertRunnableCommand({ find: "orders", tailable: false })).not.toThrow();
    });
  });

  describe("cursor commands", () => {
    it.each(["find", "aggregate", "listCollections", "listIndexes"] as const)("%s replies with a cursor", (name) => {
      expect(isCursorCommand(COMMANDS[name])).toBe(true);
    });

    it("an aggregate with explain replies with a document", () => {
      expect(isCursorCommand({ aggregate: "orders", pipeline: [], explain: true })).toBe(false);
      expect(isCursorCommand({ aggregate: "orders", pipeline: [], explain: false })).toBe(true);
    });

    it("other commands reply with a document", () => {
      expect(isCursorCommand(COMMANDS.count)).toBe(false);
      expect(isCursorCommand(COMMANDS.listDatabases)).toBe(false);
      expect(isCursorCommand(COMMANDS.explain)).toBe(false);
    });
  });

  describe("request trace text", () => {
    it.each<[Command, string | undefined, string]>([
      [{ find: "orders", filter: { secret: "x" } }, "shop", "find shop.orders"],
      [{ find: "orders" }, undefined, "find orders"],
      [{ listDatabases: 1 }, "admin", "listDatabases admin"],
      [{ listCollections: 1 }, undefined, "listCollections"],
      [{ createUser: "bob", pwd: "hunter2", roles: [] }, "admin", "createUser admin.bob"],
      [{ insert: "orders", documents: [{ card: "4111" }] }, "shop", "insert shop.orders"],
      [{ explain: { find: "orders", filter: { secret: "x" } } }, "shop", "explain find shop.orders"],
      [{ explain: "orders" }, "shop", "explain shop.orders"],
      [{}, "shop", "(empty command)"],
    ])("%j on %s is recorded as %s", (command, database, expected) => {
      expect(describeCommand(command, database)).toBe(expected);
    });

    it("bounds a long name", () => {
      expect(describeCommand({ find: "c".repeat(500) }, "shop").length).toBeLessThan(140);
    });
  });
});
