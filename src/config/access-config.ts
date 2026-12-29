import type { AccessConfig, SourceConfig } from "../types/config.js";

/**
 * The access sections of the configuration file: `[[principals]]`,
 * `[[groups]]` and `[[iam]]`. This is the structural check, made by the
 * loader. What needs the tool registry or the operator tokens is checked
 * later (src/access/grants.ts).
 *
 * No message here quotes a value from these sections. An entry is named by
 * its place (`[[iam]] entry 2`), and what is wrong in it by field and
 * position (`member 2`). A value can be a credential written where a name
 * belongs, as in `members = ["${OLD_TOKEN}"]`, and DBHub cannot tell that
 * from a mistyped name: a token being rotated out is in neither the file nor
 * memory, and a rejected reload leaves it working.
 */

/** Letters, digits, underscores and hyphens. 64 is where the statement tag cuts a value. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RULE = "Use 1 to 64 letters, digits, underscores or hyphens.";

export const GROUP_PREFIX = "group:";
export const PRINCIPAL_ID = "principal.id";
export const CLAIM_PREFIX = "principal.claims.";

/** A claim's name, which a parameter refers to as `principal.claims.<name>`. */
export const CLAIM_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

const PRINCIPAL_FIELDS = ["id", "token", "description", "claims"];
const GROUP_FIELDS = ["id", "members"];
const IAM_FIELDS = ["source", "tools", "members"];

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `[[iam]] entry 2`: the section and the entry's place in it. */
const entryLabel = (section: string, index: number): string => `[[${section}]] entry ${index + 1}`;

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

function requireId(entry: Table, label: string): string {
  const { id } = entry;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new Error(`${label}: 'id' is ${id === undefined ? "missing" : "not a valid ID"}. ${ID_RULE}`);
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
 * A principal's claims: names to nonblank strings or safe integers. A name
 * that is not valid is given by position, like any value written in a place
 * it does not belong.
 */
function checkClaims(claims: unknown, label: string): void {
  if (!isTable(claims)) {
    throw new Error(`${label}: 'claims' must be a table, such as claims = { employee_id = 42 }.`);
  }
  Object.entries(claims).forEach(([name, value], index) => {
    if (!CLAIM_NAME_PATTERN.test(name)) {
      throw new Error(
        `${label}: the name of claim ${index + 1} is not valid. Use a letter followed by letters, digits or underscores.`
      );
    }
    const valid = typeof value === "string" ? value.trim() !== "" : Number.isSafeInteger(value);
    if (!valid) {
      throw new Error(
        `${label}: claim '${name}' must be a nonblank string or an integer. ` +
          `Write an integer beyond ${Number.MAX_SAFE_INTEGER} as a string.`
      );
    }
  });
}

/**
 * Check the access sections of a parsed file and return them, or undefined
 * when the file has no principal. Throws on the first problem.
 *
 * `raw` is the file after `${VAR}` interpolation. `sources` are the file's
 * sources, which a rule must name one of.
 */
export function validateAccessConfig(
  raw: { principals?: unknown; groups?: unknown; iam?: unknown },
  sources: SourceConfig[]
): AccessConfig | undefined {
  const principals = readSection(raw.principals, "principals");
  const groups = readSection(raw.groups, "groups");
  const iam = readSection(raw.iam, "iam");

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
    const label = entryLabel("principals", index);
    rejectUnknownFields(entry, PRINCIPAL_FIELDS, label);
    const id = requireId(entry, label);
    if (principalIds.has(id)) {
      throw new Error(`${label}: duplicate principal ID. Each principal needs its own.`);
    }
    principalIds.add(id);

    const { token, description, claims } = entry;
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
    if (claims !== undefined) {
      checkClaims(claims, label);
    }
  });

  const groupIds = new Set<string>();
  groups.forEach((entry, index) => {
    const label = entryLabel("groups", index);
    rejectUnknownFields(entry, GROUP_FIELDS, label);
    const id = requireId(entry, label);
    if (groupIds.has(id)) {
      throw new Error(`${label}: duplicate group ID. Each group needs its own.`);
    }
    groupIds.add(id);

    requireStringList(entry, "members", label).forEach((member, position) => {
      if (member.startsWith(GROUP_PREFIX)) {
        throw new Error(`${label}: member ${position + 1} is a group. Groups cannot be nested: list its principals.`);
      }
      if (!principalIds.has(member)) {
        throw new Error(`${label}: member ${position + 1} is not a principal. A group lists principal IDs.`);
      }
    });
  });

  const sourceIds = new Set(sources.map((source) => source.id));
  iam.forEach((entry, index) => {
    const label = entryLabel("iam", index);
    rejectUnknownFields(entry, IAM_FIELDS, label);
    const { source } = entry;
    if (typeof source !== "string" || !sourceIds.has(source)) {
      throw new Error(`${label}: 'source' must be one of this file's sources: ${[...sourceIds].join(", ")}.`);
    }
    requireStringList(entry, "tools", label);

    requireStringList(entry, "members", label).forEach((member, position) => {
      const where = `${label}: member ${position + 1}`;
      if (member.startsWith(GROUP_PREFIX)) {
        if (!groupIds.has(member.slice(GROUP_PREFIX.length))) {
          throw new Error(`${where} names a group that is not defined.`);
        }
      } else if (!principalIds.has(member)) {
        throw new Error(`${where} is not a principal. Use a principal ID, or ${GROUP_PREFIX}<id> for a group.`);
      }
    });
  });

  return {
    principals: principals as unknown as AccessConfig["principals"],
    groups: groups as unknown as AccessConfig["groups"],
    iam: iam as unknown as AccessConfig["iam"],
  };
}
