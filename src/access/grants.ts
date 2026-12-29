import { createHash } from "node:crypto";
import { CLAIM_PREFIX, GROUP_PREFIX, PRINCIPAL_ID } from "../config/access-config.js";
import type { AccessConfig, BoundParameterConfig } from "../types/config.js";
import { isBoundParameter } from "../tools/builtin-tools.js";
import type { ToolRegistry } from "../tools/registry.js";

/**
 * Who may call what: the access sections of one configuration, with its
 * groups expanded. Built once, when the configuration is prepared, and never
 * changed. It is the `access` field of the live configuration, so it goes
 * live and is replaced with the tools it names.
 */
export interface AccessState {
  /**
   * Principal ID, then source ID, then the tools of that source the principal
   * may call, by the name each is configured under. A principal with no grant
   * has an empty map.
   */
  readonly grants: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  /** Whose token each digest is. Tokens are not kept, and not with the grants. */
  readonly tokens: ReadonlyArray<{ readonly digest: Buffer; readonly principal: string }>;
  /** Values indexed by principal ID and the parameter's exact `from` path. */
  readonly bindings: ReadonlyMap<string, ReadonlyMap<string, string | number>>;
  readonly summary: AccessSummary;
}

/** What the file defines, counted before groups are expanded. */
export interface AccessSummary {
  readonly principals: number;
  readonly groups: number;
  readonly rules: number;
  /** Principals that can call nothing, in file order. */
  readonly withoutGrant: readonly string[];
  /** Tools that take a parameter from the principal, which no other caller has. */
  readonly needPrincipal: readonly string[];
}

/** The SHA-256 digest a token is compared by. */
export function digestToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/**
 * Access with nobody in it: every principal token is refused. It is what a
 * configuration gets when its file has no principal but the one it replaces
 * had access rules, so that removing the last principal does not open HTTP.
 */
export const NO_PRINCIPALS: AccessState = Object.freeze({
  grants: new Map(),
  tokens: Object.freeze([]),
  bindings: new Map(),
  summary: Object.freeze({
    principals: 0,
    groups: 0,
    rules: 0,
    withoutGrant: Object.freeze([]),
    needPrincipal: Object.freeze([]),
  }),
});

/**
 * Build the access state of a configuration from its file's access sections,
 * which the loader has checked for shape and references. This checks what the
 * loader could not: that each granted tool is one its source has, by the
 * registry built from the same file, that each principal has the claims its
 * granted tools take, and what involves the operator tokens.
 *
 * Throws on the first problem. Like the loader, it names an entry by its
 * place and quotes no value from these sections.
 */
export function buildAccessState(access: AccessConfig, registry: ToolRegistry, operatorTokens: string[]): AccessState {
  // An ID is logged: at startup, after a reload, by whatever records who
  // called. `id = "bot-${ALICE_TOKEN}"` would put a token in each of them.
  const bearerTokens = [...access.principals.map((principal) => principal.token), ...operatorTokens];
  for (const [section, entries] of [["principals", access.principals], ["groups", access.groups]] as const) {
    entries.forEach(({ id }, index) => {
      if (bearerTokens.some((token) => id.includes(token))) {
        throw new Error(
          `[[${section}]] entry ${index + 1}: 'id' contains a bearer token. An ID is written to logs. ` +
            `Choose a name without it.`
        );
      }
    });
  }

  const operatorDigests = operatorTokens.map(digestToken);
  const tokens = access.principals.map((principal, index) => {
    const digest = digestToken(principal.token);
    if (operatorDigests.some((operator) => operator.equals(digest))) {
      throw new Error(
        `[[principals]] entry ${index + 1}: its token is also an operator token ` +
          `(--auth-token or DBHUB_AUTH_TOKEN). A principal needs a token of its own.`
      );
    }
    return Object.freeze({ digest, principal: principal.id });
  });

  const grants = new Map<string, Map<string, Set<string>>>(
    access.principals.map((principal) => [principal.id, new Map<string, Set<string>>()])
  );
  const membersOfGroup = new Map(access.groups.map((group) => [group.id, group.members]));

  access.iam.forEach((rule, index) => {
    const label = `[[iam]] entry ${index + 1}`;
    const sourceTools = registry.getEnabledToolConfigs(rule.source).map((tool) => tool.name);
    const missing = rule.tools.findIndex((tool) => !sourceTools.includes(tool));
    if (missing !== -1) {
      throw new Error(
        `${label}: tool ${missing + 1} is not a tool of source '${rule.source}'. ` +
          `Its tools are ${sourceTools.join(", ")}. A rule cannot enable a tool: add a [[tools]] entry for it.`
      );
    }

    const principals = rule.members.flatMap((member) =>
      member.startsWith(GROUP_PREFIX) ? (membersOfGroup.get(member.slice(GROUP_PREFIX.length)) ?? []) : [member]
    );
    for (const principal of principals) {
      const bySource = grants.get(principal);
      if (!bySource) {
        throw new Error(`${label}: 'members' names something that is not a principal.`);
      }
      const granted = bySource.get(rule.source) ?? new Set<string>();
      rule.tools.forEach((tool) => granted.add(tool));
      bySource.set(rule.source, granted);
    }
  });

  const bindings = new Map<string, Map<string, string | number>>();
  const toolsNeedingPrincipal = registry.getToolsNeedingPrincipal();
  access.principals.forEach(({ id, claims }, index) => {
    const label = `[[principals]] entry ${index + 1}`;
    const values = new Map<string, string | number>([[PRINCIPAL_ID, id]]);
    for (const [name, value] of Object.entries(claims ?? {})) {
      // SQL can return a claim to the caller, including an interpolated token.
      if (typeof value === "string" && bearerTokens.some((token) => value.includes(token))) {
        throw new Error(
          `${label}: claim '${name}' contains a bearer token. ` +
            `SQL can return a claim to the caller. Use a value without it.`
        );
      }
      values.set(CLAIM_PREFIX + name, value);
    }
    bindings.set(id, values);

    const granted = grants.get(id)!;
    for (const tool of toolsNeedingPrincipal) {
      if (!granted.get(tool.source)?.has(tool.name)) continue;
      for (const param of tool.parameters ?? []) {
        if (!isBoundParameter(param)) continue;
        const value = values.get(param.from);
        if (hasDeclaredType(param, value)) continue;
        const problem =
          value === undefined ? "is missing" : `must be ${param.type === "integer" ? "an integer" : "a string"}`;
        throw new Error(
          `${label}: claim '${param.from.slice(CLAIM_PREFIX.length)}' ${problem}. ` +
            `Tool '${tool.name}' on source '${tool.source}' needs it.`
        );
      }
    }
  });

  return Object.freeze({
    grants,
    tokens: Object.freeze(tokens),
    bindings,
    summary: Object.freeze({
      principals: access.principals.length,
      groups: access.groups.length,
      rules: access.iam.length,
      withoutGrant: Object.freeze(
        access.principals.map((principal) => principal.id).filter((id) => grants.get(id)!.size === 0)
      ),
      needPrincipal: Object.freeze(toolsNeedingPrincipal.map((tool) => tool.name)),
    }),
  });
}

/**
 * Whether a principal may call a tool of a source, by the name the tool is
 * configured under (`execute_sql`, not `execute_sql_prod`). False for a
 * principal the access state does not have, and when there is no access state.
 */
export function isGranted(
  access: AccessState | undefined,
  principal: string,
  sourceId: string,
  toolName: string
): boolean {
  return access?.grants.get(principal)?.get(sourceId)?.has(toolName) === true;
}

function hasDeclaredType(param: BoundParameterConfig, value: string | number | undefined): boolean {
  return typeof value === (param.type === "integer" ? "number" : "string");
}

/**
 * The value a bound parameter takes for a principal: its ID or one of its
 * claims. Undefined when the access state has no principal by that ID, or no
 * value of the parameter's type, which a configuration that loaded rules out
 * for a principal granted the tool.
 */
export function resolveBoundParameter(
  access: AccessState | undefined,
  principal: string | undefined,
  param: BoundParameterConfig
): string | number | undefined {
  if (principal === undefined) return undefined;
  const value = access?.bindings.get(principal)?.get(param.from);
  return hasDeclaredType(param, value) ? value : undefined;
}

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The lines that report an access state at startup and after a reload. */
export function describeAccess(access: AccessState): string[] {
  const { principals, groups, rules, withoutGrant, needPrincipal } = access.summary;
  if (principals === 0) {
    return [
      "Access control: the configuration has no principal left. HTTP authentication stays on until DBHub is restarted.",
    ];
  }
  return [
    `Access control: ${counted(principals, "principal")}, ${counted(groups, "group")}, ${counted(rules, "grant")}`,
    ...withoutGrant.map((id) => `Access control: principal '${id}' has no grant and can call no tool.`),
    ...(needPrincipal.length > 0
      ? [
          `Access control: ${needPrincipal.join(", ")} ${needPrincipal.length === 1 ? "needs" : "need"} a named HTTP principal. ` +
            `Operator tokens and stdio do not list ${needPrincipal.length === 1 ? "it" : "them"}.`,
        ]
      : []),
  ];
}
