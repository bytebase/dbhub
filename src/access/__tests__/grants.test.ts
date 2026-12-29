import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { loadTomlConfig } from "../../config/toml-loader.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ACCESS_EXAMPLES } from "../../__fixtures__/access-examples.js";
import {
  NO_PRINCIPALS,
  buildAccessState,
  describeAccess,
  digestToken,
  isGranted,
  resolveBoundParameter,
  type AccessState,
} from "../grants.js";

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
  const principal = (id: string, token = `${id}-token`, extra = ""): string =>
    `[[principals]]\nid = "${id}"\ntoken = "${token}"\n${extra}\n`;
  /** A custom tool that takes one parameter from the principal. */
  const boundTool = (name: string, from: string, type: string): string =>
    `[[tools]]\nname = "${name}"\nsource = "production"\ndescription = "d"\nstatement = "SELECT $1"\n` +
    `[[tools.parameters]]\nname = "actor"\ntype = "${type}"\nfrom = "${from}"\n`;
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
      expect(state.summary).toEqual({ principals: 1, groups: 0, rules: 1, withoutGrant: [], needPrincipal: [] });
    });

    it("a team and a scheduled report: a group, a direct grant and a custom tool", () => {
      const state = stateOfExample("a team and a scheduled report");

      expect(grantsOf(state)).toEqual({
        alice: { production: ["execute_sql", "search_objects"] },
        "claude-code": { production: ["search_objects"] },
        "weekly-report": { production: ["weekly_signups"] },
      });
      expect(state.summary).toEqual({ principals: 3, groups: 1, rules: 3, withoutGrant: [], needPrincipal: [] });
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
      expect(state.summary).toEqual({ principals: 3, groups: 1, rules: 5, withoutGrant: [], needPrincipal: [] });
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

    // SQL can return a claim to the caller that has it.
    it.each<[string, string, string[]]>([
      ["an operator token", "operator-secret-42", ["operator-secret-42"]],
      ["an operator token within other text", "id:operator-secret-42@example.com", ["operator-secret-42"]],
      ["the principal's own token", "bob-token", []],
      ["the token of another principal, defined after it", "carol-token", []],
    ])("rejects a claim that contains %s, without printing it", (_name, value, operatorTokens) => {
      vi.stubEnv("CLAIM_VALUE", value);
      const toml =
        POSTGRES +
        principal("alice") +
        principal("bob", "bob-token", 'claims = { employee_id = 7, email = "${CLAIM_VALUE}" }') +
        principal("carol");

      // Whether or not a tool takes the claim.
      expect(() => stateOf(toml, operatorTokens)).toThrow(
        new Error(
          "[[principals]] entry 2: claim 'email' contains a bearer token. " +
            "SQL can return a claim to the caller. Use a value without it."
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

  describe("parameters taken from the principal", () => {
    const BY_EMPLOYEE = boundTool("approve", "principal.claims.employee_id", "integer");
    const alice = principal("alice", "alice-token", "claims = { employee_id = 42 }");
    const actor = { name: "actor", type: "integer", from: "principal.claims.employee_id" } as const;

    // The page's example, so one that stops loading fails here.
    it("loads the example of the Custom Tools page", () => {
      const page = fs.readFileSync(path.resolve("docs/docs/tools/custom-tools.mdx"), "utf8");
      const example = [...page.matchAll(/```toml[^\n]*\n([\s\S]*?)```/g)]
        .map((match) => match[1])
        .find((block) => block.includes('from = "principal.claims.employee_id"'))!;
      vi.stubEnv("SQLSERVER_DSN", "sqlserver://u:p@localhost:1433/orders");
      vi.stubEnv("ALICE_TOKEN", "alice-token");

      const state = stateOf(example);

      expect(grantsOf(state)).toEqual({ alice: { orders: ["approve_order"] } });
      expect(state.summary.needPrincipal).toEqual(["approve_order"]);
      expect(resolveBoundParameter(state, "alice", actor)).toBe(42);
    });

    it("resolve to the principal's own ID or claim, and to nothing for anyone else", () => {
      const state = stateOf(
        POSTGRES +
          BY_EMPLOYEE +
          alice +
          principal("bob", "bob-token", "claims = { employee_id = 7 }") +
          principal("carol") +
          rule("production", ["approve"], ["alice", "bob"])
      );

      expect(resolveBoundParameter(state, "alice", actor)).toBe(42);
      expect(resolveBoundParameter(state, "bob", actor)).toBe(7);
      const id = { name: "actor", type: "string", from: "principal.id" } as const;
      expect(resolveBoundParameter(state, "alice", id)).toBe("alice");
      // No claim, a claim of another type, a name every object has, and no such principal.
      expect(resolveBoundParameter(state, "carol", actor)).toBeUndefined();
      expect(resolveBoundParameter(state, "alice", { ...actor, type: "string" })).toBeUndefined();
      expect(resolveBoundParameter(state, "alice", { ...actor, type: "string", from: "principal.claims.constructor" })).toBeUndefined();
      expect(resolveBoundParameter(state, "nobody", id)).toBeUndefined();
      expect(resolveBoundParameter(state, undefined, id)).toBeUndefined();
      expect(resolveBoundParameter(NO_PRINCIPALS, "alice", id)).toBeUndefined();
      expect(resolveBoundParameter(undefined, "alice", id)).toBeUndefined();
    });

    it.each([
      ["missing", "", "is missing"],
      ["missing beside another", 'claims = { email = "b@example.com" }', "is missing"],
      ["a string where an integer is declared", 'claims = { employee_id = "42" }', "must be an integer"],
    ])("reject a file where a granted principal's claim is %s", (_name, claims, problem) => {
      const head = POSTGRES + BY_EMPLOYEE + alice + principal("bob", "bob-token", claims);
      const message = `[[principals]] entry 2: claim 'employee_id' ${problem}. Tool 'approve' on source 'production' needs it.`;

      expect(() => stateOf(head + rule("production", ["approve"], ["alice", "bob"]))).toThrow(new Error(message));
      expect(() =>
        stateOf(head + group("staff", ["alice", "bob"]) + rule("production", ["approve"], ["group:staff"]))
      ).toThrow(new Error(message));
      // Bob needs no claim for a tool he is not granted.
      expect(() => stateOf(head + rule("production", ["approve"], ["alice"]))).not.toThrow();
    });

    it("reject an integer claim where a string is declared, without printing it", () => {
      const toml =
        POSTGRES +
        boundTool("approve", "principal.claims.employee_id", "string") +
        principal("alice", "alice-token", "claims = { employee_id = 987654 }") +
        rule("production", ["approve"], ["alice"]);

      expect(() => stateOf(toml)).toThrow(
        new Error("[[principals]] entry 1: claim 'employee_id' must be a string. Tool 'approve' on source 'production' needs it.")
      );
    });
  });

  describe("the lines that report it", () => {
    it.each([
      [["whoami"], "whoami needs a named HTTP principal. Operator tokens and stdio do not list it."],
      [["whoami", "me"], "whoami, me need a named HTTP principal. Operator tokens and stdio do not list them."],
    ])("names the tools that need a principal: %j", (names, line) => {
      const tools = names.map((name) => boundTool(name, "principal.id", "string")).join("");

      expect(describeAccess(stateOf(POSTGRES + tools + principal("alice") + rule("production", names, ["alice"])))).toEqual([
        "Access control: 1 principal, 0 groups, 1 grant",
        `Access control: ${line}`,
      ]);
    });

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
