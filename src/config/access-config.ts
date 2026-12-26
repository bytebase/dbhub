import type {
  AccessConfig,
  GroupConfig,
  IamRuleConfig,
  ParameterConfig,
  PrincipalConfig,
  SourceConfig,
  ToolConfig,
} from "../types/config.js";
import { NOT_SHOWN, TokenGuard } from "../access/token-guard.js";

/**
 * The access sections of the configuration file: `[[principals]]`,
 * `[[groups]]` and `[[iam]]`. This is the structural check, made by the
 * loader. Whether a granted tool exists on its source is checked later, with
 * the tool registry (src/access/grants.ts).
 *
 * No message here holds a token. Every value a message quotes from the file
 * goes through a TokenGuard, because a token can be written where a name
 * belongs.
 */

/** Letters, digits, underscores and hyphens. 64 is where the statement tag cuts a value. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RULE = "Use 1 to 64 letters, digits, underscores or hyphens.";

const GROUP_PREFIX = "group:";

const PRINCIPAL_FIELDS = ["id", "token", "description"];
const GROUP_FIELDS = ["id", "members"];
const IAM_FIELDS = ["source", "tools", "members"];

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * `[[iam]] entry 2 (source 'production')`: the section, the entry's place in
 * it, and what it names. `name` is what the guard let through, if anything.
 */
function entryLabel(section: string, index: number, name?: string, nameKind = ""): string {
  return `[[${section}]] entry ${index + 1}${name === undefined ? "" : ` (${nameKind}${name})`}`;
}

/** The entries of a section, each checked to be a table. An absent section has none. */
function readSection(value: unknown, section: string): Table[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`'${section}' must be an array of tables. Write each entry under a [[${section}]] header.`);
  }
  value.forEach((entry, index) => {
    if (!isTable(entry)) {
      throw new Error(`${entryLabel(section, index)} must be a table.`);
    }
  });
  return value as Table[];
}

function rejectUnknownFields(entry: Table, allowed: string[], label: string): void {
  for (const key of Object.keys(entry)) {
    if (allowed.includes(key)) {
      continue;
    }
    // A caller-specific readonly is the setting most likely to be tried here.
    const hint =
      key === "readonly" || key === "max_rows"
        ? ` '${key}' is a tool setting: set it on the [[tools]] entry, where it applies to every caller.`
        : "";
    throw new Error(`${label}: unknown field '${key}'. Its fields are ${allowed.join(", ")}.${hint}`);
  }
}

function requireId(entry: Table, label: string, guard: TokenGuard): string {
  const { id } = entry;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new Error(`${label}: 'id' is ${id === undefined ? "missing" : "not a valid ID"}. ${ID_RULE}`);
  }
  // An ID is printed: in the startup summary, in errors, in whatever records who called.
  if (guard.isToken(id)) {
    throw new Error(`${label}: 'id' is a bearer token. An ID is written to logs and error messages. Choose a name.`);
  }
  return id;
}

/** A non-empty list of non-empty strings. */
function requireStringList(entry: Table, field: string, label: string): string[] {
  const value = entry[field];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label}: '${field}' must be a non-empty list.`);
  }
  for (const item of value) {
    if (typeof item !== "string" || item === "") {
      throw new Error(`${label}: every entry of '${field}' must be a non-empty string.`);
    }
  }
  return value as string[];
}

/**
 * Check the access sections of a parsed file and return them, or undefined
 * when the file has no principal. Throws on the first problem, naming the
 * section, the entry and the offending ID.
 *
 * `raw` is the file after `${VAR}` interpolation. `sources` are the file's
 * sources, which a rule must name one of. `operatorTokens` are the server's
 * own, which no message may print either.
 */
export function validateAccessConfig(
  raw: { principals?: unknown; groups?: unknown; iam?: unknown },
  sources: SourceConfig[],
  operatorTokens: string[] = []
): AccessConfig | undefined {
  const principals = readSection(raw.principals, "principals");
  const groups = readSection(raw.groups, "groups");
  const iam = readSection(raw.iam, "iam");
  // Before anything is quoted: every token of the file, valid or not.
  const guard = new TokenGuard([...principals.map((entry) => entry.token), ...operatorTokens]);

  if (principals.length === 0) {
    for (const [section, entries] of [["groups", groups], ["iam", iam]] as const) {
      if (entries.length > 0) {
        throw new Error(
          `[[${section}]] is present but the file has no [[principals]]. ` +
            `Add the principals it refers to, or remove [[${section}]].`
        );
      }
    }
    return undefined;
  }

  const principalIds = new Set<string>();
  const tokens = new Set<string>();
  principals.forEach((entry, index) => {
    const label = entryLabel("principals", index, guard.quote(entry.id));
    rejectUnknownFields(entry, PRINCIPAL_FIELDS, label);
    const id = requireId(entry, label, guard);
    if (principalIds.has(id)) {
      throw new Error(`${label}: duplicate principal ID. Each principal needs its own.`);
    }
    principalIds.add(id);

    const { token, description } = entry;
    if (typeof token !== "string" || token === "") {
      throw new Error(`${label}: 'token' must be a non-empty string.`);
    }
    // A header cannot carry it, so such a token would never be accepted.
    if (/\s/.test(token)) {
      throw new Error(`${label}: 'token' contains whitespace, which a bearer token cannot.`);
    }
    if (tokens.has(token)) {
      throw new Error(`${label}: its token is also the token of an earlier principal. Each principal needs its own.`);
    }
    tokens.add(token);
    if (description !== undefined && typeof description !== "string") {
      throw new Error(`${label}: 'description' must be a string.`);
    }
  });

  const groupIds = new Set<string>();
  groups.forEach((entry, index) => {
    const label = entryLabel("groups", index, guard.quote(entry.id));
    rejectUnknownFields(entry, GROUP_FIELDS, label);
    const id = requireId(entry, label, guard);
    if (groupIds.has(id)) {
      throw new Error(`${label}: duplicate group ID. Each group needs its own.`);
    }
    groupIds.add(id);

    requireStringList(entry, "members", label).forEach((member, position) => {
      const named = guard.entry("member", member, position);
      if (member.startsWith(GROUP_PREFIX)) {
        throw new Error(`${label}: ${named} is a group. Groups cannot be nested: list its principals.`);
      }
      if (!principalIds.has(member)) {
        throw new Error(`${label}: ${named} is not a principal. A group lists principal IDs.`);
      }
    });
  });

  const sourceIds = new Set(sources.map((source) => source.id));
  iam.forEach((entry, index) => {
    const label = entryLabel("iam", index, guard.quote(entry.source), "source ");
    rejectUnknownFields(entry, IAM_FIELDS, label);
    const { source } = entry;
    if (typeof source !== "string" || source === "") {
      throw new Error(`${label}: 'source' must name one source.`);
    }
    if (!sourceIds.has(source)) {
      throw new Error(
        `${label}: unknown source ${guard.quote(source) ?? NOT_SHOWN}. The sources are ${[...sourceIds].join(", ")}.`
      );
    }
    requireStringList(entry, "tools", label);

    requireStringList(entry, "members", label).forEach((member, position) => {
      const named = guard.entry("member", member, position);
      if (member.startsWith(GROUP_PREFIX)) {
        const group = member.slice(GROUP_PREFIX.length);
        if (!groupIds.has(group)) {
          throw new Error(`${label}: ${named} names a group that is not defined.`);
        }
      } else if (member.includes(":")) {
        throw new Error(
          `${label}: ${named} has an unknown prefix. Use a principal ID, or ${GROUP_PREFIX}<id> for a group.`
        );
      } else if (!principalIds.has(member)) {
        throw new Error(
          `${label}: ${named} is not a principal. Use a principal ID, or ${GROUP_PREFIX}<id> for a group.`
        );
      }
    });
  });

  return {
    principals: principals as unknown as AccessConfig["principals"],
    groups: groups as unknown as AccessConfig["groups"],
    iam: iam as unknown as AccessConfig["iam"],
  };
}

/**
 * The principal an unset-variable error names: its ID as the file has it
 * before interpolation, or its place in the file. A literal token written as
 * the ID is not printed.
 */
export function principalName(principal: unknown, index: number): string {
  const { id, token } = isTable(principal) ? principal : ({} as Table);
  return new TokenGuard([token]).quote(id) ?? `#${index + 1}`;
}

type KeysOf<T> = T extends unknown ? keyof T : never;
type SettingName = KeysOf<SourceConfig | ToolConfig | ParameterConfig | PrincipalConfig | GroupConfig | IamRuleConfig>;

/**
 * Every setting the file can have, by the name written before its `=`. A
 * setting added to one of these types has to be added here, or typecheck
 * fails: an unlisted name is treated as a value below.
 */
const SETTING_NAMES: Record<SettingName, true> = {
  // [[sources]]
  id: true,
  description: true,
  dsn: true,
  type: true,
  host: true,
  port: true,
  database: true,
  user: true,
  password: true,
  aws_iam_auth: true,
  aws_region: true,
  aws_profile: true,
  instanceName: true,
  sslmode: true,
  sslrootcert: true,
  sslcert: true,
  sslkey: true,
  wallet_location: true,
  wallet_password: true,
  ssl_server_cert_dn: true,
  authentication: true,
  domain: true,
  applicationIntent: true,
  connection_timeout: true,
  query_timeout: true,
  pool_max_connections: true,
  init_script: true,
  lazy: true,
  search_path: true,
  timezone: true,
  charset: true,
  collation: true,
  session: true,
  tools_read_only: true,
  ssh_host: true,
  ssh_port: true,
  ssh_user: true,
  ssh_password: true,
  ssh_key: true,
  ssh_passphrase: true,
  ssh_key_discovered: true,
  ssh_agent: true,
  ssh_proxy_jump: true,
  ssh_keepalive_interval: true,
  ssh_keepalive_count_max: true,
  ssh_host_key_fingerprint: true,
  // [[tools]] and [[tools.parameters]]
  name: true,
  source: true,
  statement: true,
  parameters: true,
  readonly: true,
  max_rows: true,
  required: true,
  default: true,
  allowed_values: true,
  // [[principals]], [[groups]] and [[iam]]
  token: true,
  members: true,
  tools: true,
};

const KNOWN_SETTINGS = new Set(Object.keys(SETTING_NAMES));
const TABLE_HEADER = /^\s*\[\[?[^\]"'=]*\]\]?\s*$/;
const KEY_AND_EQUALS = /^(\s*([A-Za-z0-9_]+)\s*=)/;
const MASK = "***";

/** One line of the file with whatever could be a value taken out. */
function maskLine(line: string): string {
  if (line.trim() === "" || TABLE_HEADER.test(line)) {
    return line;
  }
  const key = KEY_AND_EQUALS.exec(line);
  // The start of a line is kept only when it is a setting DBHub knows. A
  // value can look like `key =` too: a base64 token on a line of its own ends
  // in `=`. Anything else may be the inside of a value as well: a line of a
  // multi-line string, `token: "..."` written as YAML, a [sources.session]
  // setting, whose names are the database's.
  return key && KNOWN_SETTINGS.has(key[2]) ? `${key[1]} ${MASK}` : MASK;
}

/**
 * A TOML syntax error's message with the values taken out of its code frame.
 *
 * The parser prints the offending line and its neighbours as they are in the
 * file, so a mistyped `token = ...` or `password = ...` line would reach the
 * log whole. This keeps what locates the mistake: the parser's description,
 * the row and column, each line's key and the caret. It applies to every
 * line, because a secret's line cannot be told from any other.
 *
 * Returns undefined for an error that is not a syntax error with a position.
 */
export function maskedSyntaxErrorMessage(error: unknown, fileContent: string): string | undefined {
  const { fromTOML, line, col, message } = error as { fromTOML?: boolean; line?: number; col?: number; message?: string };
  if (fromTOML !== true || typeof line !== "number" || typeof col !== "number" || typeof message !== "string") {
    return undefined;
  }

  // The parser's own first line: what it expected, then the row, column and position.
  const frame = [message.split("\n")[0]];
  const lines = fileContent.split("\n");
  const last = Math.min(lines.length, line + 2);
  const width = String(last).length;
  for (let index = Math.max(0, line - 1); index < last; index++) {
    const number = String(index + 1).padStart(width);
    const masked = maskLine(lines[index].replace(/\r$/, ""));
    if (index === line) {
      frame.push(`${number}> ${masked}`);
      // Under the column, when the mask left the line that long.
      frame.push(`${" ".repeat(width + 2 + Math.min(col, masked.length))}^`);
    } else {
      frame.push(`${number}: ${masked}`);
    }
  }
  return frame.join("\n");
}
