import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadTomlConfig } from "../toml-loader.js";
import { ACCESS_EXAMPLES, ACCESS_EXAMPLE_BLOCKS } from "../../__fixtures__/access-examples.js";

/**
 * The access sections of the configuration file, as the loader reads them:
 * [[principals]], [[groups]] and [[iam]]. Whether a granted tool exists on its
 * source is checked later, with the tool registry (grants.test.ts).
 */
describe("access sections of the configuration file", () => {
  let dir: string;
  let configPath: string;
  let originalArgv: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-access-"));
    configPath = path.join(dir, "dbhub.toml");
    originalArgv = process.argv;
    process.argv = ["node", "dbhub", `--config=${configPath}`];
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const load = (toml: string) => {
    fs.writeFileSync(configPath, toml);
    return loadTomlConfig()!;
  };

  /** The message a file is rejected with, without the part that names the file. */
  const rejection = (toml: string): string => {
    try {
      load(toml);
    } catch (error) {
      const message = (error as Error).message;
      expect(message.startsWith(`Failed to load TOML configuration from ${configPath}: `)).toBe(true);
      return message.slice(`Failed to load TOML configuration from ${configPath}: `.length);
    }
    throw new Error("The file was accepted");
  };

  const SOURCE = `[[sources]]\nid = "production"\ndsn = "postgres://u:p@localhost/app"\n`;
  const principal = (id: string, token = `${id}-token`, extra = ""): string =>
    `[[principals]]\nid = "${id}"\ntoken = "${token}"\n${extra}\n`;
  const group = (id: string, members: string): string => `[[groups]]\nid = "${id}"\nmembers = ${members}\n`;
  const rule = (members: string, extra = ""): string =>
    `[[iam]]\nsource = "production"\ntools = ["search_objects"]\nmembers = ${members}\n${extra}\n`;

  describe("a file that loads", () => {
    it("has no access sections when it defines no principal", () => {
      expect(load(SOURCE).access).toBeUndefined();
      expect(load(`${SOURCE}principals = []\n`).access).toBeUndefined();
    });

    it("returns the three sections as they are written", () => {
      const { access } = load(
        SOURCE +
          principal("alice", "alice-token", 'description = "Alice, data team"') +
          principal("claude-code") +
          group("engineering", '["alice", "claude-code"]') +
          rule('["group:engineering", "alice"]')
      );

      expect(access).toEqual({
        principals: [
          { id: "alice", token: "alice-token", description: "Alice, data team" },
          { id: "claude-code", token: "claude-code-token" },
        ],
        groups: [{ id: "engineering", members: ["alice", "claude-code"] }],
        iam: [{ source: "production", tools: ["search_objects"], members: ["group:engineering", "alice"] }],
      });
    });

    it("takes a principal with no group and no rule", () => {
      expect(load(SOURCE + principal("alice")).access).toEqual({
        principals: [{ id: "alice", token: "alice-token" }],
        groups: [],
        iam: [],
      });
    });

    it("lets a principal and a group share an ID, and a rule repeat a member", () => {
      const { access } = load(
        SOURCE + principal("data") + group("data", '["data"]') + rule('["data", "group:data", "data"]')
      );
      expect(access!.iam[0].members).toEqual(["data", "group:data", "data"]);
    });

    it("reads a token from the environment", () => {
      vi.stubEnv("ALICE_TOKEN", "from-the-environment");
      expect(load(SOURCE + principal("alice", "${ALICE_TOKEN}")).access!.principals[0].token).toBe(
        "from-the-environment"
      );
    });

    // The examples loaded below are copies. This keeps them the ones on the page.
    it("has the examples the Access Control page shows", () => {
      const page = fs.readFileSync(path.resolve("docs/docs/config/access-control.mdx"), "utf8");
      const blocks = [...page.matchAll(/```toml[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1].trim());

      expect(blocks).toEqual(ACCESS_EXAMPLE_BLOCKS.map((block) => block.trim()));
    });

    it.each(Object.entries(ACCESS_EXAMPLES))("loads the documentation's example: %s", (_name, example) => {
      for (const [name, value] of Object.entries(example.env)) {
        vi.stubEnv(name, value);
      }
      const { access, sources } = load(example.toml);

      expect(access!.principals.map(({ id }) => id)).toEqual(example.principals);
      expect(access!.iam.map(({ source }) => source).every((id) => sources.some((source) => source.id === id))).toBe(true);
    });
  });

  describe("a file that is rejected", () => {
    it.each([
      [
        "a token whose variable is unset",
        SOURCE + principal("alice", "${DBHUB_TEST_UNSET_TOKEN}"),
        "principal 'alice' references unset environment variable(s): DBHUB_TEST_UNSET_TOKEN",
      ],
      [
        "an unset variable in a principal with no ID",
        `${SOURCE}[[principals]]\ntoken = "\${DBHUB_TEST_UNSET_TOKEN}"\n`,
        "principal #1 references unset environment variable(s): DBHUB_TEST_UNSET_TOKEN",
      ],
      [
        "principals that are not an array of tables",
        `principals = "alice"\n${SOURCE}`,
        "'principals' must be an array of tables. Write each entry under a [[principals]] header.",
      ],
      [
        "an entry that is not a table",
        `iam = ["alice"]\n${SOURCE}${principal("alice")}`,
        "[[iam]] entry 1 must be a table.",
      ],
      [
        "an unknown field on a principal",
        SOURCE + principal("alice", "alice-token", 'role = "admin"'),
        "[[principals]] entry 1 ('alice'): unknown field 'role'. Its fields are id, token, description.",
      ],
      [
        "an unknown field on a group",
        `${SOURCE}${principal("alice")}${group("engineering", '["alice"]')}tools = ["execute_sql"]\n`,
        "[[groups]] entry 1 ('engineering'): unknown field 'tools'. Its fields are id, members.",
      ],
      [
        "readonly on a rule",
        SOURCE + principal("alice") + rule('["alice"]', "readonly = true"),
        "[[iam]] entry 1 (source 'production'): unknown field 'readonly'. Its fields are source, tools, members. " +
          "'readonly' is a tool setting: set it on the [[tools]] entry, where it applies to every caller.",
      ],
      [
        "members on a tool",
        `${SOURCE}${principal("alice")}[[tools]]\nname = "execute_sql"\nsource = "production"\nmembers = ["alice"]\n`,
        `Configuration file CONFIG_PATH: tool 'execute_sql' cannot have a 'members' field. Grant a tool to callers with an [[iam]] rule.`,
      ],
      [
        "a principal with no ID",
        `${SOURCE}[[principals]]\ntoken = "t"\n`,
        "[[principals]] entry 1: 'id' is missing. Use 1 to 64 letters, digits, underscores or hyphens.",
      ],
      [
        "an ID with a character outside the set",
        SOURCE + principal("alice@example.com"),
        "[[principals]] entry 1 ('alice@example.com'): 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.",
      ],
      [
        "an ID of 65 characters",
        SOURCE + principal("a".repeat(65)),
        `[[principals]] entry 1 ('${"a".repeat(65)}'): 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.`,
      ],
      [
        "a group ID with a colon",
        SOURCE + principal("alice") + group("group:engineering", '["alice"]'),
        "[[groups]] entry 1 ('group:engineering'): 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.",
      ],
      [
        "two principals with one ID",
        SOURCE + principal("alice", "first") + principal("alice", "second"),
        "[[principals]] entry 2 ('alice'): duplicate principal ID. Each principal needs its own.",
      ],
      [
        "two groups with one ID",
        SOURCE + principal("alice") + group("engineering", '["alice"]') + group("engineering", '["alice"]'),
        "[[groups]] entry 2 ('engineering'): duplicate group ID. Each group needs its own.",
      ],
      [
        "a principal with no token",
        `${SOURCE}[[principals]]\nid = "alice"\n`,
        "[[principals]] entry 1 ('alice'): 'token' must be a non-empty string.",
      ],
      [
        "an empty token",
        SOURCE + principal("alice", ""),
        "[[principals]] entry 1 ('alice'): 'token' must be a non-empty string.",
      ],
      [
        "a token that is not a string",
        `${SOURCE}[[principals]]\nid = "alice"\ntoken = 12345\n`,
        "[[principals]] entry 1 ('alice'): 'token' must be a non-empty string.",
      ],
      [
        "a token with whitespace",
        SOURCE + principal("alice", "two words"),
        "[[principals]] entry 1 ('alice'): 'token' contains whitespace, which a bearer token cannot.",
      ],
      [
        "two principals with one token",
        SOURCE + principal("alice", "shared-secret") + principal("bob", "shared-secret"),
        "[[principals]] entry 2 ('bob'): its token is also the token of an earlier principal. Each principal needs its own.",
      ],
      [
        "a description that is not a string",
        SOURCE + principal("alice", "alice-token", "description = 7"),
        "[[principals]] entry 1 ('alice'): 'description' must be a string.",
      ],
      [
        "a group with no members",
        SOURCE + principal("alice") + group("engineering", "[]"),
        "[[groups]] entry 1 ('engineering'): 'members' must be a non-empty list.",
      ],
      [
        "a rule with no tools",
        `${SOURCE}${principal("alice")}[[iam]]\nsource = "production"\ntools = []\nmembers = ["alice"]\n`,
        "[[iam]] entry 1 (source 'production'): 'tools' must be a non-empty list.",
      ],
      [
        "a rule with no members field",
        `${SOURCE}${principal("alice")}[[iam]]\nsource = "production"\ntools = ["search_objects"]\n`,
        "[[iam]] entry 1 (source 'production'): 'members' must be a non-empty list.",
      ],
      [
        "an empty member",
        SOURCE + principal("alice") + rule('["alice", ""]'),
        "[[iam]] entry 1 (source 'production'): every entry of 'members' must be a non-empty string.",
      ],
      [
        "a group inside a group",
        SOURCE + principal("alice") + group("engineering", '["alice"]') + group("everyone", '["group:engineering"]'),
        "[[groups]] entry 2 ('everyone'): member 'group:engineering' is a group. Groups cannot be nested: list its principals.",
      ],
      [
        "a group member that is not a principal",
        SOURCE + principal("alice") + group("engineering", '["alice", "bob"]'),
        "[[groups]] entry 1 ('engineering'): member 'bob' is not a principal. A group lists principal IDs.",
      ],
      [
        "a rule member that is not a principal",
        SOURCE + principal("alice") + rule('["bob"]'),
        "[[iam]] entry 1 (source 'production'): member 'bob' is not a principal. Use a principal ID, or group:<id> for a group.",
      ],
      [
        "a rule member naming a group that is not defined",
        SOURCE + principal("alice") + rule('["group:engineering"]'),
        "[[iam]] entry 1 (source 'production'): member 'group:engineering' names a group that is not defined.",
      ],
      [
        "a rule member with another prefix",
        SOURCE + principal("alice") + rule('["user:alice"]'),
        "[[iam]] entry 1 (source 'production'): member 'user:alice' has an unknown prefix. Use a principal ID, or group:<id> for a group.",
      ],
      [
        "a rule on a source the file does not have",
        `${SOURCE}${principal("alice")}[[iam]]\nsource = "staging"\ntools = ["search_objects"]\nmembers = ["alice"]\n`,
        "[[iam]] entry 1 (source 'staging'): unknown source 'staging'. The sources are production.",
      ],
      [
        "a rule with no source",
        `${SOURCE}${principal("alice")}[[iam]]\ntools = ["search_objects"]\nmembers = ["alice"]\n`,
        "[[iam]] entry 1: 'source' must name one source.",
      ],
      [
        "the second rule, by its place in the file",
        SOURCE + principal("alice") + rule('["alice"]') + rule('["carol"]'),
        "[[iam]] entry 2 (source 'production'): member 'carol' is not a principal. Use a principal ID, or group:<id> for a group.",
      ],
      [
        "groups without principals",
        `${SOURCE}${group("engineering", '["alice"]')}`,
        "[[groups]] is present but the file has no [[principals]]. Add the principals it refers to, or remove [[groups]].",
      ],
      [
        "rules without principals",
        SOURCE + rule('["alice"]'),
        "[[iam]] is present but the file has no [[principals]]. Add the principals it refers to, or remove [[iam]].",
      ],
    ])("rejects %s", (_name, toml, message) => {
      expect(rejection(toml)).toBe(message.replace("CONFIG_PATH", configPath));
    });

    it("never puts a token in a message", () => {
      const secret = "s3cr3t-value-0123456789";
      const files = [
        SOURCE + principal("alice", secret) + principal("bob", secret),
        SOURCE + principal("alice", secret, 'role = "admin"'),
        SOURCE + principal("alice", secret) + rule('["bob"]'),
        SOURCE + principal("not valid", secret),
        SOURCE + principal("alice", `${secret} with-space`),
      ];
      for (const toml of files) {
        expect(rejection(toml)).not.toContain(secret);
      }
    });
  });

  describe("a syntax error", () => {
    it("reports a malformed token line by its row and key, without its value", () => {
      const message = rejection(`${SOURCE}\n[[principals]]\nid = "alice"\ntoken = sekrit-value\n`);

      expect(message).toBe(
        [
          "Unexpected character, expecting string, number, datetime, boolean, inline array or inline table at row 7, col 9, pos 105:",
          "6: id = ***",
          "7> token = ***",
          "           ^",
          "8: ",
        ].join("\n")
      );
    });

    it("reports a malformed source password line the same way", () => {
      const message = rejection(`[[sources]]\nid = "production"\npassword = "pa ss=word\nhost = "db.internal"\n`);

      expect(message).toBe(
        // The caret stays under the column, or goes to the end of a line the mask made shorter.
        ["Unterminated string at row 3, col 23, pos 53:", "2: id = ***", "3> password = ***", `${" ".repeat(17)}^`, "4: host = ***"].join("\n")
      );
    });

    it.each([
      ["a value written the YAML way", `[[principals]]\ntoken: "sekrit-value"\n`, ["1: [[principals]]", "2> ***"]],
      [
        "the lines of a multi-line string",
        `[[principals]]\ntoken = """sekrit\nsekrit-value\n`,
        ["3: ***"],
      ],
      [
        "a value on a line of its own that ends like a key",
        `[[principals]]\ntoken =\nc2Vrcml0LXZhbHVlLXNla3JpdC12YWx1ZS0wMTIzNDU2Nzg5=\n`,
        ["2> token = ***", "3: ***"],
      ],
      ["a commented-out value", `# token = "sekrit-value"\n[[sources]\n`, ["1: ***", "2> [[sources]"]],
    ])("masks %s", (_name, toml, lines) => {
      const message = rejection(toml);

      for (const line of lines) {
        expect(message.split("\n")).toContain(line);
      }
      expect(message).not.toMatch(/sekrit|c2Vrcml0/);
    });

    it("keeps the header of the table the mistake is in", () => {
      expect(rejection(`[[sources]]\nid = \n`).split("\n")).toEqual(
        expect.arrayContaining(["1: [[sources]]", "2> id = ***"])
      );
    });
  });
});
