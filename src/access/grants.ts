import { createHash } from "node:crypto";
import type { AccessConfig, SourceConfig } from "../types/config.js";
import type { ToolRegistry } from "../tools/registry.js";
import { isBuiltinToolName, toolMisfitMessage } from "../tools/builtin-tools.js";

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
  readonly summary: AccessSummary;
}

/** What the file defines, counted before groups are expanded. */
export interface AccessSummary {
  readonly principals: number;
  readonly groups: number;
  readonly rules: number;
  /** Principals that can call nothing, in file order. */
  readonly withoutGrant: readonly string[];
}

const GROUP_PREFIX = "group:";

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
  summary: Object.freeze({ principals: 0, groups: 0, rules: 0, withoutGrant: Object.freeze([]) }),
});

/**
 * Build the access state of a configuration from its file's access sections,
 * which the loader has checked for shape and references. This checks what the
 * loader could not: that each granted tool is one its source has, by the
 * registry built from the same file, and that no principal's token is also an
 * operator token.
 *
 * Throws on the first problem. No message holds a token: like the loader, it
 * quotes a name only when it is known to be one (src/config/access-config.ts).
 */
export function buildAccessState(
  access: AccessConfig,
  registry: ToolRegistry,
  sources: SourceConfig[],
  operatorTokens: string[]
): AccessState {
  const operatorDigests = operatorTokens.map(digestToken);
  const tokens = access.principals.map((principal, index) => {
    const digest = digestToken(principal.token);
    if (operatorDigests.some((operator) => operator.equals(digest))) {
      throw new Error(
        `[[principals]] entry ${index + 1} ('${principal.id}'): its token is also an operator token ` +
          `(--auth-token or DBHUB_AUTH_TOKEN). A principal needs a token of its own.`
      );
    }
    return Object.freeze({ digest, principal: principal.id });
  });

  const grants = new Map<string, Map<string, Set<string>>>(
    access.principals.map((principal) => [principal.id, new Map<string, Set<string>>()])
  );
  const membersOfGroup = new Map(access.groups.map((group) => [group.id, group.members]));
  const toolNames = new Set(
    sources.flatMap((source) => registry.getEnabledToolConfigs(source.id).map((tool) => tool.name))
  );

  access.iam.forEach((rule, index) => {
    const source = sources.find((candidate) => candidate.id === rule.source);
    if (!source) {
      throw new Error(`[[iam]] entry ${index + 1}: 'source' is not a source of this file.`);
    }
    const label = `[[iam]] entry ${index + 1} (source '${rule.source}')`;
    const sourceTools = registry.getEnabledToolConfigs(rule.source).map((tool) => tool.name);
    rule.tools.forEach((tool, position) => {
      if (sourceTools.includes(tool)) {
        return;
      }
      // A built-in of the other kind of engine gets the loader's wording.
      const misfit = isBuiltinToolName(tool) ? toolMisfitMessage(tool, source) : null;
      if (misfit) {
        throw new Error(`${label}: ${misfit}`);
      }
      // Quoted when it is a tool's name, here or on another source. Anything
      // else is given by its place in the list: it may not be a name at all.
      const what =
        isBuiltinToolName(tool) || toolNames.has(tool)
          ? `source '${rule.source}' has no tool '${tool}'`
          : `tool ${position + 1} is not a tool of source '${rule.source}'`;
      throw new Error(
        `${label}: ${what}. Its tools are ${sourceTools.join(", ")}. ` +
          `A rule cannot enable a tool: add a [[tools]] entry for it.`
      );
    });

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

  return Object.freeze({
    grants,
    tokens: Object.freeze(tokens),
    summary: Object.freeze({
      principals: access.principals.length,
      groups: access.groups.length,
      rules: access.iam.length,
      withoutGrant: Object.freeze(
        access.principals.map((principal) => principal.id).filter((id) => grants.get(id)!.size === 0)
      ),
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

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The lines that report an access state at startup and after a reload. */
export function describeAccess(access: AccessState): string[] {
  const { principals, groups, rules, withoutGrant } = access.summary;
  if (principals === 0) {
    return [
      "Access control: the configuration has no principal left. HTTP authentication stays on until DBHub is restarted.",
    ];
  }
  return [
    `Access control: ${counted(principals, "principal")}, ${counted(groups, "group")}, ${counted(rules, "grant")}`,
    ...withoutGrant.map((id) => `Access control: principal '${id}' has no grant and can call no tool.`),
  ];
}
