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

    it("takes claims that are strings or integers, a string from the environment", () => {
      vi.stubEnv("ALICE_EMAIL", "alice@example.com");
      const claims = 'claims = { employee_id = 42, badge = "0042", email = "${ALICE_EMAIL}", A_1 = -7 }';

      expect(load(SOURCE + principal("alice", "alice-token", claims)).access!.principals[0].claims).toEqual({
        employee_id: 42,
        badge: "0042",
        email: "alice@example.com",
        A_1: -7,
      });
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
        "[[principals]] entry 1 references unset environment variable(s): DBHUB_TEST_UNSET_TOKEN",
      ],
      [
        "an unset variable in a principal with no ID",
        `${SOURCE}[[principals]]\ntoken = "\${DBHUB_TEST_UNSET_TOKEN}"\n`,
        "[[principals]] entry 1 references unset environment variable(s): DBHUB_TEST_UNSET_TOKEN",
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
        "[[principals]] entry 1: unknown field 'role'. Its fields are id, token, description, claims.",
      ],
      [
        "an unknown field on a group",
        `${SOURCE}${principal("alice")}${group("engineering", '["alice"]')}tools = ["execute_sql"]\n`,
        "[[groups]] entry 1: unknown field 'tools'. Its fields are id, members.",
      ],
      [
        "readonly on a rule",
        SOURCE + principal("alice") + rule('["alice"]', "readonly = true"),
        "[[iam]] entry 1: unknown field 'readonly'. Its fields are source, tools, members. " +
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
        "[[principals]] entry 1: 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.",
      ],
      [
        "an ID of 65 characters",
        SOURCE + principal("a".repeat(65)),
        "[[principals]] entry 1: 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.",
      ],
      [
        "a group ID with a colon",
        SOURCE + principal("alice") + group("group:engineering", '["alice"]'),
        "[[groups]] entry 1: 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.",
      ],
      [
        "two principals with one ID",
        SOURCE + principal("alice", "first") + principal("alice", "second"),
        "[[principals]] entry 2: duplicate principal ID. Each principal needs its own.",
      ],
      [
        "two groups with one ID",
        SOURCE + principal("alice") + group("engineering", '["alice"]') + group("engineering", '["alice"]'),
        "[[groups]] entry 2: duplicate group ID. Each group needs its own.",
      ],
      [
        "a principal with no token",
        `${SOURCE}[[principals]]\nid = "alice"\n`,
        "[[principals]] entry 1: 'token' must be a non-empty string.",
      ],
      [
        "an empty token",
        SOURCE + principal("alice", ""),
        "[[principals]] entry 1: 'token' must be a non-empty string.",
      ],
      [
        "a token that is not a string",
        `${SOURCE}[[principals]]\nid = "alice"\ntoken = 12345\n`,
        "[[principals]] entry 1: 'token' must be a non-empty string.",
      ],
      [
        "a token with whitespace",
        SOURCE + principal("alice", "two words"),
        "[[principals]] entry 1: 'token' contains whitespace, which a bearer token cannot.",
      ],
      [
        "two principals with one token",
        SOURCE + principal("alice", "shared-secret") + principal("bob", "shared-secret"),
        "[[principals]] entry 2: its token is also the token of an earlier principal. Each principal needs its own.",
      ],
      [
        "a description that is not a string",
        SOURCE + principal("alice", "alice-token", "description = 7"),
        "[[principals]] entry 1: 'description' must be a string.",
      ],
      [
        "a claim whose variable is unset",
        SOURCE + principal("alice", "alice-token", 'claims = { email = "${DBHUB_TEST_UNSET_EMAIL}" }'),
        "[[principals]] entry 1 references unset environment variable(s): DBHUB_TEST_UNSET_EMAIL",
      ],
      [
        "claims that are not a table",
        SOURCE + principal("alice", "alice-token", "claims = 42"),
        "[[principals]] entry 1: 'claims' must be a table, such as claims = { employee_id = 42 }.",
      ],
      ...["employee-id", "_id", "1st", ""].map((name): [string, string, string] => [
        `a claim named "${name}"`,
        SOURCE + principal("alice", "alice-token", `claims = { email = "a@b.c", "${name}" = 42 }`),
        "[[principals]] entry 1: the name of claim 2 is not valid. Use a letter followed by letters, digits or underscores.",
      ]),
      ...['""', '"  "', "true", "4.5", "9007199254740993", "[42]", "{ id = 42 }", "2026-12-28T00:00:00Z"].map(
        (value): [string, string, string] => [
          `a claim of ${value}`,
          SOURCE + principal("alice") + principal("bob", "bob-token", `claims = { employee_id = ${value} }`),
          "[[principals]] entry 2: claim 'employee_id' must be a nonblank string or an integer. " +
            "Write an integer beyond 9007199254740991 as a string.",
        ]
      ),
      [
        "a group with no members",
        SOURCE + principal("alice") + group("engineering", "[]"),
        "[[groups]] entry 1: 'members' must be a non-empty list.",
      ],
      [
        "a rule with no tools",
        `${SOURCE}${principal("alice")}[[iam]]\nsource = "production"\ntools = []\nmembers = ["alice"]\n`,
        "[[iam]] entry 1: 'tools' must be a non-empty list.",
      ],
      [
        "a rule with no members field",
        `${SOURCE}${principal("alice")}[[iam]]\nsource = "production"\ntools = ["search_objects"]\n`,
        "[[iam]] entry 1: 'members' must be a non-empty list.",
      ],
      [
        "an empty member",
        SOURCE + principal("alice") + rule('["alice", ""]'),
        "[[iam]] entry 1: every entry of 'members' must be a non-empty string.",
      ],
      [
        "a group inside a group",
        SOURCE + principal("alice") + group("engineering", '["alice"]') + group("everyone", '["group:engineering"]'),
        "[[groups]] entry 2: member 1 is a group. Groups cannot be nested: list its principals.",
      ],
      [
        "a group member that is not a principal",
        SOURCE + principal("alice") + group("engineering", '["alice", "bob"]'),
        "[[groups]] entry 1: member 2 is not a principal. A group lists principal IDs.",
      ],
      [
        "a rule member that is not a principal",
        SOURCE + principal("alice") + rule('["bob"]'),
        "[[iam]] entry 1: member 1 is not a principal. Use a principal ID, or group:<id> for a group.",
      ],
      [
        "a rule member naming a group that is not defined",
        SOURCE + principal("alice") + rule('["group:engineering"]'),
        "[[iam]] entry 1: member 1 names a group that is not defined.",
      ],
      [
        "a rule member with another prefix",
        SOURCE + principal("alice") + rule('["user:alice"]'),
        "[[iam]] entry 1: member 1 is not a principal. Use a principal ID, or group:<id> for a group.",
      ],
      [
        "a rule on a source the file does not have",
        `${SOURCE}${principal("alice")}[[iam]]\nsource = "staging"\ntools = ["search_objects"]\nmembers = ["alice"]\n`,
        "[[iam]] entry 1: 'source' must be one of this file's sources: production.",
      ],
      [
        "a rule with no source",
        `${SOURCE}${principal("alice")}[[iam]]\ntools = ["search_objects"]\nmembers = ["alice"]\n`,
        "[[iam]] entry 1: 'source' must be one of this file's sources: production.",
      ],
      [
        "the second rule, by its place in the file",
        SOURCE + principal("alice") + rule('["alice"]') + rule('["carol"]'),
        "[[iam]] entry 2: member 1 is not a principal. Use a principal ID, or group:<id> for a group.",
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

  // `members = ["${OLD_TOKEN}"]`, where "alice" was meant, is a reference
  // whose value is a credential. DBHub cannot know that: during a rotation
  // the old token is not in the file, and a rejected reload leaves it
  // working. So no message quotes a value from the access sections.
  describe("a credential written where a name belongs", () => {
    const SECRET = "s3cr3t-value-0123456789";
    const OLD_SECRET = "0ld-s3cr3t-value-9876543210";
    const ALICE = principal("alice", "${ALICE_TOKEN}");

    beforeEach(() => {
      vi.stubEnv("ALICE_TOKEN", SECRET);
      vi.stubEnv("OLD_TOKEN", OLD_SECRET);
    });

    describe.each([
      ["the file's own token", "${ALICE_TOKEN}"],
      ["a token the file does not define, such as the one being rotated out", "${OLD_TOKEN}"],
      ["that token written out", OLD_SECRET],
    ])("%s", (_kind, value) => {
      it.each<[string, string, string]>([
        [
          "a rule's member",
          ALICE + rule(`["alice", "${value}"]`),
          "[[iam]] entry 1: member 2 is not a principal. Use a principal ID, or group:<id> for a group.",
        ],
        [
          "a rule's member, as a group",
          ALICE + rule(`["group:${value}"]`),
          "[[iam]] entry 1: member 1 names a group that is not defined.",
        ],
        [
          "a rule's source",
          `${ALICE}[[iam]]\nsource = "${value}"\ntools = ["search_objects"]\nmembers = ["alice"]\n`,
          "[[iam]] entry 1: 'source' must be one of this file's sources: production.",
        ],
        [
          "a group's member",
          ALICE + group("engineering", `["alice", "${value}"]`),
          "[[groups]] entry 1: member 2 is not a principal. A group lists principal IDs.",
        ],
        [
          "a group's member, as a group",
          ALICE + group("engineering", `["group:${value}"]`),
          "[[groups]] entry 1: member 1 is a group. Groups cannot be nested: list its principals.",
        ],
        [
          "an ID, in an entry that is wrong some other way",
          principal(value, "${ALICE_TOKEN}", 'role = "admin"'),
          "[[principals]] entry 1: unknown field 'role'. Its fields are id, token, description, claims.",
        ],
        [
          "an ID that is not a valid one",
          principal(`${value}@example.com`, "${ALICE_TOKEN}"),
          "[[principals]] entry 1: 'id' is not a valid ID. Use 1 to 64 letters, digits, underscores or hyphens.",
        ],
        [
          "an ID, when another variable of the entry is unset",
          principal(value, "${ALICE_TOKEN}", 'description = "${NOT_SET_ANYWHERE}"'),
          "[[principals]] entry 1 references unset environment variable(s): NOT_SET_ANYWHERE",
        ],
      ])("is not printed as %s", (_name, access, message) => {
        const rejected = rejection(SOURCE + access);

        expect(rejected).toBe(message);
        expect(rejected).not.toContain(SECRET);
        expect(rejected).not.toContain(OLD_SECRET);
      });
    });
  });

  // The parser follows its message with the offending line and the lines
  // around it, as they are in the file. Only its first line is kept.
  describe("a syntax error", () => {
    it.each([
      [
        "a malformed token line",
        `${SOURCE}\n[[principals]]\nid = "alice"\ntoken = sekrit-value\n`,
        "Unexpected character, expecting string, number, datetime, boolean, inline array or inline table at row 7, col 9, pos 105",
      ],
      [
        "a malformed source password line",
        `[[sources]]\nid = "production"\npassword = "pa ss=word\nhost = "db.internal"\n`,
        "Unterminated string at row 3, col 23, pos 53",
      ],
    ])("reports %s by what is wrong and where, without the line", (_name, toml, message) => {
      expect(rejection(toml)).toBe(message);
    });

    it.each([
      ["a value written the YAML way", `[[principals]]\ntoken: "sekrit-value"\n`],
      ["a line of a multi-line string", `[[principals]]\ntoken = """sekrit\nsekrit-value\n`],
      ["a base64 value on a line of its own", `[[principals]]\ntoken =\nc2Vrcml0LXZhbHVlLXNla3JpdA==\n`],
      ["the line before the mistake", `[[principals]]\ntoken = "sekrit-value"\nid = \n`],
      ["the line after the mistake", `[[principals]]\nid = \ntoken = "sekrit-value"\n`],
    ])("prints nothing of %s", (_name, toml) => {
      const message = rejection(toml);

      expect(message).toMatch(/ at row \d+, col \d+, pos \d+$/);
      expect(message).not.toContain("\n");
      expect(message).not.toMatch(/sekrit|c2Vrcml0|token|principals/);
    });
  });
});
