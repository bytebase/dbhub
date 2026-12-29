import { describe, expect, it } from "vitest";
import {
  classifyCommand,
  describeCommand,
  isCursorCommand,
  mongodbDenyMessage,
  type KnownMongodbCommand,
} from "../mongodb-command-policy.js";
import { CommandInputError } from "../../connectors/interface.js";
import type { StatementClass } from "../statement-class.js";
import { mongodbCommandInputSchema } from "../../tools/command-engines.js";

type Command = Record<string, unknown>;

// Keep expected classes and reply shapes independent of the policy. Adding a
// command without a case here must fail typecheck.
type CommandCase = [kind: StatementClass, reply: "cursor" | "document", command: Command];
const COMMANDS: Record<KnownMongodbCommand, CommandCase> = {
  find: ["read", "cursor", { find: "orders", filter: { status: "open" } }],
  aggregate: ["read", "cursor", { aggregate: "orders", pipeline: [{ $match: { status: "open" } }] }],
  count: ["read", "document", { count: "orders" }],
  distinct: ["read", "document", { distinct: "orders", key: "status" }],
  listCollections: ["read", "cursor", { listCollections: 1 }],
  listIndexes: ["read", "cursor", { listIndexes: "orders" }],
  listDatabases: ["read", "document", { listDatabases: 1 }],
  explain: ["read", "document", { explain: { find: "orders" }, verbosity: "queryPlanner" }],
  insert: ["dml", "document", { insert: "orders", documents: [{ a: 1 }] }],
  update: ["dml", "document", { update: "orders", updates: [{ q: {}, u: { $set: { a: 1 } } }] }],
  delete: ["dml", "document", { delete: "orders", deletes: [{ q: {}, limit: 0 }] }],
  findAndModify: ["dml", "document", { findAndModify: "orders", query: {}, remove: true }],
  create: ["ddl", "document", { create: "orders" }],
  drop: ["ddl", "document", { drop: "orders" }],
  dropDatabase: ["ddl", "document", { dropDatabase: 1 }],
  createIndexes: ["ddl", "document", { createIndexes: "orders", indexes: [{ key: { a: 1 }, name: "a_1" }] }],
  dropIndexes: ["ddl", "document", { dropIndexes: "orders", index: "a_1" }],
  collMod: ["ddl", "document", { collMod: "orders", validationLevel: "off" }],
  renameCollection: ["ddl", "document", { renameCollection: "shop.orders", to: "shop.archive" }],
};

/** Ways around read-only mode: each must be denied, and for the class shown. */
const WAYS_AROUND: Array<[string, Command, Exclude<StatementClass, "read">]> = [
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
  it.each(Object.entries(COMMANDS))("classifies and routes %s", (name, [kind, reply, command]) => {
    expect(Object.keys(command)[0]).toBe(name);
    expect(classifyCommand(command)).toBe(kind);
    expect(isCursorCommand(command)).toBe(reply === "cursor");
  });

  it("lists exactly the read commands in the refusal message", () => {
    expect(mongodbDenyMessage({ compact: "orders" })).toBe(
      "Read-only mode is enabled. Only these commands are allowed: " +
        "find, aggregate, count, distinct, listCollections, listIndexes, listDatabases, explain."
    );
  });

  it.each(["constructor", "toString", "__proto__"])("treats %s as an unknown command", (name) => {
    const command = { [name]: 1 };
    expect(classifyCommand(command)).toBe("unknown");
    expect(isCursorCommand(command)).toBe(false);
  });

  it.each(WAYS_AROUND)("denies %s in read-only mode", (_label, command, expected) => {
    expect(classifyCommand(command)).toBe(expected);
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
      expect(() => classifyCommand(command)).toThrow(CommandInputError);
    });

    it("accepts tailable: false", () => {
      expect(classifyCommand({ find: "orders", tailable: false })).toBe("read");
    });
  });

  it.each([
    [true, false],
    [false, true],
  ])("routes aggregate with explain=%s", (explain, cursor) => {
    expect(isCursorCommand({ aggregate: "orders", pipeline: [], explain })).toBe(cursor);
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
