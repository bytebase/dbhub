# Per-principal tool access over HTTP

**Proposed, 2026-12-22. Revised 2026-12-24.** Unscheduled. The new TOML
sections below are design examples. Existing deployments need no changes.

## Goal

Let an operator share one DBHub instance with people, AI agents and services.
A **principal** is a person, AI agent or service that authenticates to DBHub.
Each principal gets a token and sees only the tools it may invoke. The
`user` field on a source identifies the database login that DBHub uses.

Today every accepted HTTP token reaches every tool. Teams have asked for
[different permissions on one instance](https://github.com/bytebase/dbhub/issues/146#issuecomment-4047301188)
and [restricted access to a shared read-only database login](https://github.com/bytebase/dbhub/issues/66#issuecomment-4170041114).
An [authentication gateway](https://github.com/bytebase/dbhub/issues/146#issuecomment-7877752481)
can control entry to DBHub while still leaving every tool available inside.

This design covers **caller → DBHub**. How DBHub authenticates to a database
is a [separate design](2026-12-24-password-command-design.md).
Either feature can ship independently.

## Getting started

Local stdio users keep their existing setup. An HTTP deployment that needs
only shared access can keep using `--auth-token` or `DBHUB_AUTH_TOKEN`.
Add principals only when callers need individual grants or attribution.

For example, Maya already has a production source. She wants a colleague
using an MCP client to inspect its schema. She generates a random token,
sets it in DBHub's environment and gives Alice the endpoint and that token.

```toml
[[sources]]
id = "production"
dsn = "${PROD_DSN}"

[[principals]]
id = "alice"
token = "${ALICE_TOKEN}"

[[iam]]
source = "production"
tools = ["search_objects"]
members = ["alice"]
```

The source has DBHub's two default tools. Alice sees only `search_objects`.
Calling `execute_sql` returns the same error as calling an unknown tool.
Maya does not have to restate either tool or define a group.

### Upgrade and rollback

**An older DBHub binary can silently ignore the access rules.** The
[current loader](../../src/config/toml-loader.ts) returns only sources and
tools. Without an operator token, that binary would serve all tools
without authentication, even with the example above.

1. Upgrade every instance before relying on the new sections. Keep the
   existing access controls in place during the rollout.
2. Load the new configuration. Verify that an unauthenticated MCP request
   gets `401` and that Alice sees only `search_objects`. Distribute individual
   tokens and retire the shared token before relying on narrower grants.
   Every accepted token from `--auth-token` or `DBHUB_AUTH_TOKEN` retains
   full operator access.
3. Before rolling back, restrict traffic and restore a configuration that
   the older binary can enforce. Use an operator-only token or separate
   deployments if callers need different access. Verify access before
   reopening traffic. Never roll back the binary alone.

## A team and a scheduled report

Here is the complete configuration after Maya adds a coding assistant and
a reporting service. Alice and the assistant share schema access. Alice can
also query production. The report can only retrieve weekly signup counts.

```toml
[[principals]]
id = "alice"
token = "${ALICE_TOKEN}"

[[principals]]
id = "claude-code"
token = "${CLAUDE_TOKEN}"

[[principals]]
id = "weekly-report"
token = "${REPORT_TOKEN}"

[[groups]]
id = "engineering"
members = ["alice", "claude-code"]

[[sources]]
id = "production"
dsn = "${PROD_DSN}"

[[tools]]
source = "production"
name = "search_objects"

[[tools]]
source = "production"
name = "execute_sql"
readonly = true
max_rows = 1000

[[tools]]
source = "production"
name = "weekly_signups"
description = "Signups by UTC week"
statement = """
  SELECT date_trunc('week', created_at AT TIME ZONE 'UTC') AS week,
         count(*) AS signups
  FROM principal WHERE NOT deleted
  GROUP BY 1 ORDER BY 1 DESC LIMIT 5
"""
readonly = true

[[iam]]
source = "production"
tools = ["search_objects"]
members = ["group:engineering"]

[[iam]]
source = "production"
tools = ["execute_sql"]
members = ["alice"]

[[iam]]
source = "production"
tools = ["weekly_signups"]
members = ["weekly-report"]
```

The example assumes PostgreSQL and a timestamp with time zone. The first
explicit tool on a source replaces the default pair, so this example lists
both built-ins. A grant cannot enable a disabled tool.

## Configuration and evaluation

| Section | Fields | Meaning |
| --- | --- | --- |
| `[[principals]]` | `id`, `token`, optional `description` | One bearer token per named HTTP principal. |
| `[[groups]]` | `id`, `members` | An optional flat list of bare principal IDs. A caller may belong to several groups. |
| `[[iam]]` | `source`, `tools`, `members` | Allow the listed principals and groups to invoke the listed tools on exactly one source. |

Rotating a token preserves the principal ID and its grants. The token authenticates its holder.
Sharing a token also shares its permissions and attribution. The MCP client
name is self-reported and has no effect on access.

**One rule for named principals.** Allow a call if any grant matches the
source, tool and either the principal or one of its groups. Otherwise deny.
Rule order and repeated matches have no effect. There are no wildcards,
explicit denies, nested groups, conditional rules or inline grants on tools,
sources or principals. Removing a direct grant leaves group grants intact.

In IAM, a bare ID names a principal and `group:<id>` names a group.
Group members are always bare principal IDs. Resolve tools by the exact
`(source ID, configured tool name)` pair, including custom tools and defaults.
For example, grant `execute_sql` on `production` even when MCP publishes it
as `execute_sql_production`. Keep the existing naming scheme across callers.

**Tool settings stay on tools.** Every caller of a tool gets the same
`readonly`, `max_rows` and SQL definition. The default `execute_sql` can write.
Use a least-privileged database login for the source. Review changes to its
login, tool SQL or guardrails as access changes even if IAM stays identical.
Differentiated read/write access to one tool on one source is deferred.
There is no new `query` tool, per-caller override or SQL permission language.

## HTTP and stdio behavior

| HTTP request | MCP | Workbench and `/api/*` |
| --- | --- | --- |
| Started without authentication and never enabled it | Existing full access | Existing full access |
| Valid operator token | All enabled tools | Full access |
| Valid principal token | Granted tools only, possibly none | `403` |
| Missing or invalid token when authentication is enabled | `401` | `401` |

Defining a principal enables authentication even without operator tokens.
In that case there is no operator access. `/healthz` stays unauthenticated.
The Workbench exposes source details and all callers' traces. A filtered
Workbench for named principals is a separate follow-up. Humans can use
their token with any MCP client in this version.

Stdio still registers every enabled tool. Emit a startup notice when access
sections are present so operators know HTTP grants do not restrict stdio.

## Implementation

1. Extend the [TOML loader](../../src/config/toml-loader.ts) and startup path
   to retain principals, groups and grants. Build the [tool registry](../../src/tools/registry.ts)
   first so validation sees the actual default and explicit tools.
2. Expand groups once at load time. Store only the effective grants in
   `Map<PrincipalId, Map<SourceId, Set<ToolName>>>`. Keep token lookup
   separate.
3. In the [HTTP middleware](../../src/server.ts), resolve a bearer token to
   an operator or a named principal. Use timing-safe comparisons across the entire
   token set. Pass the principal through the MCP request context (`authInfo`).
4. The per-request server factory passes the principal to
   [tool registration](../../src/tools/index.ts). Register only permitted
   built-ins and custom tools. Both MCP protocol versions then use the same
   list and dispatch behavior. Never include inaccessible source details in
   generated descriptions or errors. A valid principal with no grants gets
   an empty list, even when the SDK would otherwise omit the tools capability.
5. Omit `tools/list` cache hints for named principals. Preserve existing
   hints for other callers. Always authorize each call, even if the client
   has a cached list. Record the verified principal ID separately from the
   reported client name in request traces. Leave SQL tags unchanged.

At startup and reload, log a summary such as
`Access control: 3 principals, 1 group, 3 grants`. Count IAM rules before
group expansion. Warn by ID when a principal has no grants.

### Validation

- Require unique IDs within each namespace (principals and groups). Use letters,
  digits, underscores and hyphens. Reject empty tokens, unset token variables,
  duplicate tokens and collisions with operator tokens. Redact secrets in
  parser errors, diagnostics and API responses.
- Reject empty member or tool lists, unknown members, invalid prefixes,
  nested groups, unknown sources and tools unavailable on the named source.
  Reject grants or groups without principals and unsupported grant
  fields, including `readonly` on IAM and `members`
  on tools. Report the file, section and offending reference.
- Validate the entire candidate before changing live state. Invalid startup
  fails. Invalid reload keeps the previous configuration and reports that
  the edit did not take effect. A principal with no grant is valid.

### Hot reload

**Access-only edits.** Replace the token lookup and effective grants together
without touching pools. The next request uses the new access rules. Removing
the last grant leaves named principals with zero access. Removing the last
principal without an operator token keeps protected HTTP routes locked until
a credential is added or the operator deliberately restarts without auth.
Changing process-level tokens or environment variables requires a restart.

**Source or tool edits.** Keep the [watcher's per-source rollback](../../src/utils/config-watcher.ts).
Temporarily reject affected requests with `503` while replacing a source or
its tools. Let calls already using the old source finish before replacing
it. Resume named access only where the live tools and source match the
validated grants. If a source rolls back, report it and withhold named
access there until a successful reload. Apply valid revocations even if a
source rolls back. Unaffected sources can continue serving requests.

## Verification

- Parse both examples. Test invalid references, unset variables, collisions,
  redaction, empty grants, multiple group paths and reordered rules.
- Exercise both HTTP protocol versions in
  [the integration suite](../../src/__tests__/json-rpc-integration.test.ts).
  Cover every row of the table, default and custom tools, HTTP health,
  concurrent callers, hidden tool calls, source naming and empty discovery.
- Test rotation, last-credential removal, invalid reload, partial source
  rollback and a reload racing a call. Check that an old grant cannot run
  replacement SQL, that revoked tokens stay revoked and that access-only
  edits preserve pools. Verify trace attribution and omitted cache hints.
- Confirm legacy HTTP configurations and stdio keep their existing behavior.
  Rehearse upgrade and rollback with the previous release in isolation.

## Deferred

Federation and OAuth, delegation, caller-bound tool parameters,
filtered Workbench access, differentiated read/write permissions and an
operator CLI for explaining and comparing effective access can be evaluated
independently. This proposal does not add a general policy engine.
