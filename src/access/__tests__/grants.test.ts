import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { loadTomlConfig } from "../../config/toml-loader.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ACCESS_EXAMPLES } from "../../__fixtures__/access-examples.js";
import { NO_PRINCIPALS, buildAccessState, describeAccess, digestToken, isGranted, type AccessState } from "../grants.js";

/**
 * The access state of a configuration file: its rules checked against the
 * tools the same file gives each source, and its groups expanded.
 */
describe("effective grants", () => {
  let dir: string;
  let configPath: string;
  let originalArgv: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-grants-"));
    configPath = path.join(dir, "dbhub.toml");
    originalArgv = process.argv;
    process.argv = ["node", "dbhub", `--config=${configPath}`];
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Load a file as the server does, and build its access state from its own registry. */
  const stateOf = (toml: string, operatorTokens: string[] = []): AccessState => {
    fs.writeFileSync(configPath, toml);
    const file = loadTomlConfig()!;
    return buildAccessState(file.access!, new ToolRegistry(file), operatorTokens);
  };

  /** The grants as plain data, sorted: { alice: { production: ["execute_sql", "search_objects"] } }. */
  const grantsOf = (state: AccessState): Record<string, Record<string, string[]>> =>
    Object.fromEntries(
      [...state.grants].sort().map(([principal, bySource]) => [
        principal,
        Object.fromEntries([...bySource].sort().map(([source, tools]) => [source, [...tools].sort()])),
      ])
    );

  const POSTGRES = `[[sources]]\nid = "production"\ndsn = "postgres://u:p@localhost/app"\n`;
  const MONGODB = `[[sources]]\nid = "orders"\ndsn = "mongodb://u:p@localhost:27017/orders"\n`;
  const REDIS = `[[sources]]\nid = "cache"\ndsn = "redis://localhost:6379/0"\n`;
  const principal = (id: string, token = `${id}-token`): string => `[[principals]]\nid = "${id}"\ntoken = "${token}"\n`;
  const group = (id: string, members: string[]): string =>
    `[[groups]]\nid = "${id}"\nmembers = ${JSON.stringify(members)}\n`;
  const rule = (source: string, tools: string[], members: string[]): string =>
    `[[iam]]\nsource = "${source}"\ntools = ${JSON.stringify(tools)}\nmembers = ${JSON.stringify(members)}\n`;

  describe("the design's examples", () => {
    const stateOfExample = (name: string): AccessState => {
      const example = ACCESS_EXAMPLES[name];
      for (const [variable, value] of Object.entries(example.env)) {
        vi.stubEnv(variable, value);
      }
      return stateOf(example.toml);
    };

    it("getting started: Alice gets one of the source's two default tools", () => {
      const state = stateOfExample("getting started");

      expect(grantsOf(state)).toEqual({ alice: { production: ["search_objects"] } });
      expect(state.summary).toEqual({ principals: 1, groups: 0, rules: 1, withoutGrant: [] });
    });

    it("a team and a scheduled report: a group, a direct grant and a custom tool", () => {
      const state = stateOfExample("a team and a scheduled report");

      expect(grantsOf(state)).toEqual({
        alice: { production: ["execute_sql", "search_objects"] },
        "claude-code": { production: ["search_objects"] },
        "weekly-report": { production: ["weekly_signups"] },
      });
      expect(state.summary).toEqual({ principals: 3, groups: 1, rules: 3, withoutGrant: [] });
    });

    it("a MongoDB source: one rule per source, each naming that source's own tools", () => {
      const state = stateOfExample("a MongoDB source");

      expect(grantsOf(state)).toEqual({
        alice: {
          orders: ["execute_command"],
          orders_ro: ["execute_command", "search_objects"],
          production: ["execute_sql", "search_objects"],
        },
        "claude-code": { orders_ro: ["execute_command", "search_objects"], production: ["search_objects"] },
        "weekly-report": { production: ["weekly_signups"] },
      });
      expect(state.summary).toEqual({ principals: 3, groups: 1, rules: 5, withoutGrant: [] });
    });
  });

  describe("expansion", () => {
    it("grants a tool once however many paths lead to it", () => {
      const state = stateOf(
        POSTGRES +
          principal("alice") +
          group("engineering", ["alice"]) +
          group("on-call", ["alice", "alice"]) +
          rule("production", ["search_objects"], ["alice", "group:engineering"]) +
          rule("production", ["search_objects", "execute_sql"], ["group:on-call"])
      );

      expect(grantsOf(state)).toEqual({ alice: { production: ["execute_sql", "search_objects"] } });
    });

    it("builds an equal state from the same rules in another order", () => {
      const head = POSTGRES + MONGODB + principal("alice") + principal("bob") + group("engineering", ["alice", "bob"]);
      const rules = [
        rule("production", ["search_objects"], ["group:engineering"]),
        rule("production", ["execute_sql"], ["alice"]),
        rule("orders", ["execute_command", "search_objects"], ["bob"]),
      ];

      const inOrder = stateOf(head + rules.join(""));
      const shuffled = stateOf(head + [rules[2], rules[0], rules[1], rules[0]].join(""));

      expect(grantsOf(shuffled)).toEqual(grantsOf(inOrder));
      expect(grantsOf(inOrder)).toEqual({
        alice: { production: ["execute_sql", "search_objects"] },
        bob: { orders: ["execute_command", "search_objects"], production: ["search_objects"] },
      });
    });

    it("keeps a principal with no grant, and names it in the summary", () => {
      const state = stateOf(
        POSTGRES + principal("alice") + principal("bob") + rule("production", ["search_objects"], ["alice"])
      );

      expect(grantsOf(state)).toEqual({ alice: { production: ["search_objects"] }, bob: {} });
      expect(state.summary.withoutGrant).toEqual(["bob"]);
    });

    it("grants the default pair of a MongoDB and of a Redis source with no [[tools]] entry", () => {
      const state = stateOf(
        MONGODB +
          REDIS +
          principal("alice") +
          rule("orders", ["execute_command", "search_objects"], ["alice"]) +
          rule("cache", ["execute_command", "search_objects"], ["alice"])
      );

      expect(grantsOf(state)).toEqual({
        alice: { cache: ["execute_command", "search_objects"], orders: ["execute_command", "search_objects"] },
      });
    });
  });

  describe("a rule that is rejected", () => {
    const ONLY_SEARCH = `[[tools]]\nname = "search_objects"\nsource = "production"\n`;

    it.each([
      [
        "a tool the source has disabled",
        POSTGRES + ONLY_SEARCH + principal("alice") + rule("production", ["search_objects", "execute_sql"], ["alice"]),
        "[[iam]] entry 1: tool 2 is not a tool of source 'production'. " +
          "Its tools are search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
      [
        "a tool nothing defines",
        POSTGRES + principal("alice") + rule("production", ["weekly_signups"], ["alice"]),
        "[[iam]] entry 1: tool 1 is not a tool of source 'production'. " +
          "Its tools are execute_sql, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
      [
        "a tool by the name it is exposed under",
        POSTGRES + MONGODB + principal("alice") + rule("production", ["execute_sql_production"], ["alice"]),
        "[[iam]] entry 1: tool 1 is not a tool of source 'production'. " +
          "Its tools are execute_sql, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
      [
        "execute_sql on a MongoDB source",
        MONGODB + principal("alice") + rule("orders", ["execute_sql"], ["alice"]),
        "[[iam]] entry 1: tool 1 is not a tool of source 'orders'. " +
          "Its tools are execute_command, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
      [
        "execute_command on a SQL source",
        POSTGRES + principal("alice") + rule("production", ["search_objects", "execute_command"], ["alice"]),
        "[[iam]] entry 1: tool 2 is not a tool of source 'production'. " +
          "Its tools are execute_sql, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
      [
        "a custom tool's name on a MongoDB source",
        MONGODB + principal("alice") + rule("orders", ["weekly_signups"], ["alice"]),
        "[[iam]] entry 1: tool 1 is not a tool of source 'orders'. " +
          "Its tools are execute_command, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
      [
        "the second rule, by its place in the file",
        POSTGRES +
          principal("alice") +
          rule("production", ["search_objects"], ["alice"]) +
          rule("production", ["explain_sql"], ["alice"]),
        "[[iam]] entry 2: tool 1 is not a tool of source 'production'. " +
          "Its tools are execute_sql, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it.",
      ],
    ])("rejects %s", (_name, toml, message) => {
      expect(() => stateOf(toml)).toThrow(new Error(message));
    });

    // A name that matches no tool may not be a name at all. During a rotation
    // the old token is not in the file, so it cannot be told from a typo.
    it.each<[string, string, string[]]>([
      ["a principal's token", "alice-token", []],
      ["an operator token", "operator-secret-42", ["operator-secret-42"]],
      ["a token the file does not define", "0ld-s3cr3t-value-9876543210", []],
    ])("does not print %s written where a tool name belongs", (_name, secret, operatorTokens) => {
      const toml = POSTGRES + principal("alice") + rule("production", ["search_objects", secret], ["alice"]);

      expect(() => stateOf(toml, operatorTokens)).toThrow(
        new Error(
          "[[iam]] entry 1: tool 2 is not a tool of source 'production'. " +
            "Its tools are execute_sql, search_objects. A rule cannot enable a tool: add a [[tools]] entry for it."
        )
      );
    });

    // An ID is logged on a load that succeeds: the summary names every
    // principal without a grant, which this principal would be.
    it.each<[string, string, string[], string]>([
      ["its own token", principal("alice-token", "alice-token"), [], "principals"],
      ["its own token after a prefix", principal("bot-alice-token", "alice-token"), [], "principals"],
      ["the token of a principal defined after it", principal("bot-bob-token-1", "alice-secret") + principal("bob"), [], "principals"],
      ["an operator token", principal("bot-operator-secret-42"), ["operator-secret-42"], "principals"],
      ["a principal's token, in a group's ID", principal("alice") + group("team-alice-token", ["alice"]), [], "groups"],
    ])("rejects an ID that contains %s", (_name, access, operatorTokens, section) => {
      expect(() => stateOf(POSTGRES + access, operatorTokens)).toThrow(
        new Error(
          `[[${section}]] entry 1: 'id' contains a bearer token. An ID is written to logs. Choose a name without it.`
        )
      );
    });

    it("rejects a principal whose token is also an operator token, without printing it", () => {
      const toml = POSTGRES + principal("alice") + principal("bob", "shared-with-operators");

      expect(() => stateOf(toml, ["another-operator-token", "shared-with-operators"])).toThrow(
        new Error(
          "[[principals]] entry 2: its token is also an operator token (--auth-token or DBHUB_AUTH_TOKEN). " +
            "A principal needs a token of its own."
        )
      );
      expect(() => stateOf(toml, ["another-operator-token"])).not.toThrow();
    });
  });

  describe("tokens", () => {
    it("keeps a digest of each token, by principal, and never the token", () => {
      const state = stateOf(POSTGRES + principal("alice", "alice-secret-token") + principal("bob", "bob-secret-token"));

      expect(state.tokens).toEqual([
        { digest: digestToken("alice-secret-token"), principal: "alice" },
        { digest: digestToken("bob-secret-token"), principal: "bob" },
      ]);
      expect(state.tokens[0].digest).toHaveLength(32);
      expect(inspect(state, { depth: 10 })).not.toMatch(/secret-token/);
    });
  });

  describe("isGranted", () => {
    it("answers by principal, source and configured tool name, and no for anything it does not hold", () => {
      const state = stateOf(
        POSTGRES + MONGODB + principal("alice") + principal("bob") + rule("production", ["search_objects"], ["alice"])
      );

      expect(isGranted(state, "alice", "production", "search_objects")).toBe(true);
      expect(isGranted(state, "alice", "production", "execute_sql")).toBe(false);
      expect(isGranted(state, "alice", "production", "search_objects_production")).toBe(false);
      expect(isGranted(state, "alice", "orders", "search_objects")).toBe(false);
      expect(isGranted(state, "bob", "production", "search_objects")).toBe(false);
      expect(isGranted(state, "carol", "production", "search_objects")).toBe(false);
      expect(isGranted(NO_PRINCIPALS, "alice", "production", "search_objects")).toBe(false);
      expect(isGranted(undefined, "alice", "production", "search_objects")).toBe(false);
    });
  });

  describe("the lines that report it", () => {
    it.each([
      [
        "counts principals, groups and rules as written",
        POSTGRES +
          principal("alice") +
          principal("bob") +
          principal("carol") +
          group("engineering", ["alice", "bob"]) +
          rule("production", ["search_objects"], ["group:engineering"]) +
          rule("production", ["execute_sql"], ["alice"]) +
          rule("production", ["search_objects"], ["carol"]),
        ["Access control: 3 principals, 1 group, 3 grants"],
      ],
      [
        "warns about each principal with no grant",
        POSTGRES + principal("alice") + principal("bob") + rule("production", ["search_objects"], ["alice"]),
        [
          "Access control: 2 principals, 0 groups, 1 grant",
          "Access control: principal 'bob' has no grant and can call no tool.",
        ],
      ],
      [
        "uses the singular for one of each",
        POSTGRES + principal("alice") + group("engineering", ["alice"]) + rule("production", ["search_objects"], ["alice"]),
        ["Access control: 1 principal, 1 group, 1 grant"],
      ],
    ])("%s", (_name, toml, lines) => {
      expect(describeAccess(stateOf(toml))).toEqual(lines);
    });

    it("says that authentication stays on when no principal is left", () => {
      expect(describeAccess(NO_PRINCIPALS)).toEqual([
        "Access control: the configuration has no principal left. HTTP authentication stays on until DBHub is restarted.",
      ]);
    });
  });
});
