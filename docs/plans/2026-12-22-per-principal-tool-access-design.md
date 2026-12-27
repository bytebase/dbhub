# Per-principal tool access over HTTP

**Proposed, 2026-12-22. Revised 2026-12-24, 2026-12-25 for MongoDB and
Redis sources, and 2026-12-26 for the config reload that shipped in 2.7.1.**
Access control (the sections, authentication, grants and reload) is
implemented and ships in the release after 2.7.2; it is documented in
[Access Control](../docs/config/access-control.mdx), with
[attribution](#attribution) and the session-state check. Existing
deployments need no changes.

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

A MongoDB or Redis source has `execute_command` where a SQL source has
`execute_sql`. The grant above reads the same there. `search_objects` is the
narrowest built-in grant on every engine, but on Redis it returns key names.
See [What a grant reaches](#what-a-grant-reaches).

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
  FROM public.users WHERE NOT deleted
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

## A MongoDB or Redis source

Maya adds the orders database, which is MongoDB. Engineering may read it.
Only Alice may write to it.

```toml
[[sources]]
id = "orders"
dsn = "${ORDERS_RW_DSN}"

[[sources]]
id = "orders_ro"
dsn = "${ORDERS_RO_DSN}"

[[tools]]
source = "orders_ro"
name = "search_objects"

[[tools]]
source = "orders_ro"
name = "execute_command"
readonly = true
max_rows = 1000

[[iam]]
source = "orders"
tools = ["execute_command"]
members = ["alice"]

[[iam]]
source = "orders_ro"
tools = ["search_objects", "execute_command"]
members = ["group:engineering"]
```

**One rule per source, naming that source's own tools.** A command source
takes `execute_command` and never `execute_sql`, with no alias between them.
A group that works across SQL and command sources therefore gets one rule
for each, and no rule needs a wildcard.

**There is no narrow grant on a command source.** Custom tools are SQL
statements, and the [registry](../../src/tools/registry.ts) rejects them on
MongoDB and Redis. A principal there gets `search_objects`,
`execute_command`, both or neither. MongoDB can also enable `health_check`.
The scheduled-report pattern above has no equivalent until command
templates exist, which the
[MongoDB design](2026-12-24-mongodb-support-design.md#deferred) defers.

**A reader and a writer take two sources with two logins.** That is what
the example does. Every caller of one tool gets the same `readonly`, so one
source cannot serve both. The second source costs a second set of
connections. Its read-only login is also the only thing behind DBHub's
command classifier: MongoDB has no engine backstop for `readonly`. The same
pattern works on a SQL source.

A Redis source needs neither the second source nor `readonly`. It has no
write mode.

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
`readonly`, `max_rows` and SQL definition. The default `execute_sql` can
write. So can the default `execute_command` on MongoDB. On Redis
`execute_command` never writes, whatever `readonly` says.
Use a least-privileged database login for the source. Review changes to its
login, tool SQL or guardrails as access changes even if IAM stays identical.
Differentiated read/write access to one tool on one source is deferred.
Until then use two sources, as in the MongoDB example.
There is no new `query` tool, per-caller override or SQL permission language.

## What a grant reaches

**A grant reaches as far as the source's database login, not the source's
`database`.** A rule names one source, but a source is a connection, not a
data boundary. The login's privileges on the server decide what the granted
tools can read or change.

| Engine | Beyond the source's own database |
| --- | --- |
| SQL engines | `execute_sql` runs whatever the login may: other schemas, other databases where the engine allows cross-database queries, and server-wide catalog views. |
| MongoDB | `execute_command` takes a `database` argument. `search_objects` lists every database the login is authorized on. `health_check` reads the server-wide `serverStatus`. |
| Redis | `SLOWLOG GET` returns the arguments of slow commands from every logical database, stored values included. `INFO` reports every database's key count. |

Two sources on one server separate principals only when they use different
logins, each limited to its own data. For Redis, leave `+slowlog|get` out of
the [ACL rule](2026-12-24-redis-support-design.md#read-only-mode) of a login
whose callers must not see other databases.

**`search_objects` is not metadata-only on every engine.**

| Engine | What `search_objects` returns |
| --- | --- |
| SQL engines | Catalog metadata: object names, column types and indexes. |
| MongoDB | Database and collection names, and field paths with their types, inferred from a sample of up to 100 documents per collection. No values. |
| Redis | Key namespaces inferred from a sample of up to 10,000 keys, each with one real key name as an example, and hash field names. |

A Redis key name can itself be data, such as `session:<token>` or
`user:<email>`. Treat `search_objects` on a Redis source as a grant to read
key names.

**Callers of one source share its connections.** DBHub does not reset a
pooled session between calls. A principal whose tool can write can leave
session state behind, and a later caller's tool runs under it. On PostgreSQL
that includes `search_path`, session settings and temporary tables; on
MySQL, MariaDB and SQL Server it includes the database a `USE` switched to,
so a later caller's unqualified names resolve in another database. A
read-only tool is refused the statements that set session state on every
SQL engine. What it can still leave is what a query sets on its own: a user
variable or `LAST_INSERT_ID(n)` on MySQL and MariaDB, and the seed of
`random()` on PostgreSQL and DuckDB. A user variable holds whatever a query
stored in it, a caller's parameter or a value from a row, so a later caller
on the same connection can read another caller's data, also when both hold
read-only tools.

- Qualify the names in a custom tool's SQL when another principal holds a
  writable tool on the same source: with the schema, as `public.users`
  above, and with the database where a `USE` can switch it.
- Keep user variables out of the queries of a shared source. Assigning one
  in the statement that reads it does not help: MySQL and MariaDB leave the
  order of evaluation undefined.
- Give callers separate sources when the session state of one must not
  reach another, read-only callers included.

Each SQL engine's integration test checks this (`createSessionStateTests`),
and [Access Control](../docs/config/access-control.mdx) lists what it found
per engine. Resetting sessions between callers is deferred. Redis is unaffected: no command on its read
list changes connection state.

**Any grant on a source can make DBHub log in to it.** A source whose
settings stopped working
[is tried again by each call](2026-12-25-config-reload-design.md#a-source-that-cannot-connect),
and each try is a login attempt. Where repeated failures lock a database
account, a principal that holds only `search_objects` can lock it for every
caller.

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

## Attribution

A call by a named principal records the verified principal ID in three
places. Operator-token, unauthenticated and stdio calls have no principal,
and everything below is unchanged for them.

| Where | What | Survives a restart |
| --- | --- | --- |
| Request trace | A `principal` field beside the self-reported `client` | No. It holds 100 requests per source in memory. |
| Server log | One line per call on stderr | Yes, wherever stderr is collected. |
| Database | A `principal` key in the statement tag | Yes, in the database's own views and logs. |

**Statement tag.** Add `principal` to the sqlcommenter tag that
[`buildSqlComment`](../../src/utils/sql-comment.ts) produces. Keys stay
sorted, so it follows `client`.

```sql
SELECT count(*) FROM orders WHERE status = 'pending'
/*action='execute_sql',application='dbhub',client='claude-code',principal='alice'*/
```

- It reaches PostgreSQL, MySQL, MariaDB and SQL Server as the trailing
  comment and ClickHouse as `log_comment`.
- The tag still holds no per-call value. One principal calling one tool from
  one client always produces the same text.
- `principal` is verified. `client` stays self-reported.
- The tag is left out of some calls, as
  [Query Attribution](../docs/config/query-attribution.mdx) lists. The log
  line is not.
- Cloud SQL Query Insights keeps a fixed set of keys and is expected to drop
  `principal`, as it drops `client`.

**Server log.** Write one line to stderr when a call by a named principal
finishes. [`runToolRequest`](../../src/utils/tool-handler-helpers.ts)
already sees every outcome.

```
access principal=alice source=production tool=execute_sql outcome=ok duration_ms=42
```

On failure `outcome` is the error code, such as `READONLY_VIOLATION`. The
line never holds the SQL, the command, its arguments or an error message.
Those can hold data, and stderr is often shipped elsewhere.

A call to a tool the principal lacks never reaches a handler, so it writes
no line. Logging those attempts is deferred.

**Engines the tag does not reach.** SQLite, DuckDB, MongoDB and Redis carry
no statement tag. MongoDB and Redis connections identify as
`dbhub/<version>` and nothing per call. Oracle reports the tool through the
session's `MODULE` and `ACTION`, which have no room for a principal. For
these engines the server log is the only durable record of who called.

**Connection identity is unchanged.** Callers share a source's connections,
so a connection name cannot carry a principal.

## Implementation

1. Extend the [TOML loader](../../src/config/toml-loader.ts) to retain
   principals, groups and grants, and hand them to
   [`prepareConfig`](../../src/config/prepare.ts), which startup and reload
   both go through. It builds the [tool registry](../../src/tools/registry.ts)
   first, so validation sees the actual default and explicit tools. The
   registry already gives a command source `execute_command` and
   `search_objects` by default, so grants there need no engine-specific code.
2. Expand groups once, in preparation. Store only the effective grants in
   `Map<PrincipalId, Map<SourceId, Set<ToolName>>>`. Keep token lookup
   separate. Both are a field of the one
   [`Config`](../../src/config/live.ts) object, beside its sources and tools.
3. In the [HTTP middleware](../../src/server.ts), resolve a bearer token to
   an operator or a named principal. Use timing-safe comparisons across the entire
   token set. Set the result on `req.auth`. The SDK's `toNodeHandler`
   forwards it as `authInfo`, the server factory receives it as
   `ctx.authInfo` and tool handlers read it at `ctx.http.authInfo`. Carry the
   principal ID in `clientId`. The type requires a `token` string. Pass an
   empty one so the secret goes no further than the middleware.
4. The per-request server factory passes the principal to
   [tool registration](../../src/tools/index.ts). Register only permitted
   built-ins and custom tools. Both MCP protocol versions then use the same
   list and dispatch behavior. Never include inaccessible source details in
   generated descriptions or errors. A valid principal with no grants gets
   an empty list, even when the SDK would otherwise omit the tools capability.
   Handlers are built once per configuration and shared by every caller, so
   a handler reads its caller's principal from the request, never from the
   registration that listed it.
5. Omit `tools/list` cache hints for named principals. Preserve existing
   hints for other callers. Always authorize each call, even if the client
   has a cached list. A 2026-07-28 response has the cache fields either way:
   with no hint the SDK sends `ttlMs: 0`, which tells the client to keep
   nothing.
6. Record the principal as [Attribution](#attribution) describes: a field on
   the trace entry and the `/api/requests` response, a key in
   `buildSqlComment`, and the log line from `runToolRequest`. Update
   [Query Attribution](../docs/config/query-attribution.mdx) with the new key.

At startup and reload, log a summary such as
`Access control: 3 principals, 1 group, 3 grants`. Count IAM rules before
group expansion. Warn by ID when a principal has no grants.

### Validation

- Require unique IDs within each namespace (principals and groups). Use letters,
  digits, underscores and hyphens, at most 64 characters, which is where the
  statement tag cuts a value. Reject empty tokens, duplicate tokens and
  collisions with operator tokens. Redact secrets in parser errors,
  diagnostics and API responses. A TOML syntax error quotes three lines of
  the file, so only its first line is kept: what the parser expected, and
  the row and column. A validation error names an entry by its place and
  what is wrong by field and position, and quotes no value from the access
  sections: one may be a credential written where a name belongs
  (`members = ["${OLD_TOKEN}"]`). An ID that contains a token is rejected.
- Reject a token that references an unset environment variable. The loader
  checks for unset variables only under `[[sources]]` today and leaves an
  unresolved placeholder in place. Without this check an unset `ALICE_TOKEN`
  makes the literal text `${ALICE_TOKEN}` a working token. Run the check
  over `[[principals]]` before interpolation, as for sources.
- Reject empty member or tool lists, unknown members, invalid prefixes,
  nested groups, unknown sources and tools unavailable on the named source.
  For a tool that does not fit the source's engine, reuse the loader's
  wording: `execute_sql` on a MongoDB or Redis source says to use
  `execute_command`, and the reverse.
- Reject grants or groups without principals and unsupported grant
  fields, including `readonly` on IAM and `members`
  on tools. Report the file, section and offending reference.
- Validate the entire candidate before changing live state. Invalid startup
  fails. Invalid reload keeps the previous configuration and reports that
  the edit did not take effect. A principal with no grant is valid.

### Hot reload

Reload is [prepare, then publish](2026-12-25-config-reload-design.md), which
shipped in 2.7.1. A valid file goes live whole and an invalid one changes
nothing, so grants are always checked against the tools of the same file.

- **Prepare** builds the access rules with the rest of the file, after the
  tool registry, as a field of the same configuration object. A grant that
  names a missing source or tool rejects the reload.
- **Publish** is the one assignment that makes the tools live, and the
  token lookup and the effective grants go live with it. An edit to access
  sections alone keeps every source and tool object. It touches no
  connection, and refuses no call whose grant still stands.
- **Each call checks its grant** where it checks that its tool and source
  are still the live ones: before it connects, when a connect fails, and in
  the step where it takes its connection. A call to a tool that is not
  granted opens no connection. A revocation applies to every call that has
  not yet taken its connection. A call past that finishes.
- **A revoked call gets `CONFIG_CHANGED`**, the answer for a tool that a
  reload removed. Its retry finds an unknown tool. The caller cannot tell a
  revoked grant from a removed tool.

Removing the last grant leaves named principals with zero access.

**Authentication, once on, stays on until restart.** When the live
configuration has access rules, the next one has them too, even from a file
with no principal left. Its rules then hold nobody. Without an operator
token the protected HTTP routes answer `401` until a credential is added or
the operator deliberately restarts without auth. Preparation decides this
from the live configuration, so publishing stays one assignment and there
is no flag beside it.

This also covers a file read half-written, which the reload design
[defers](2026-12-25-config-reload-design.md#deferred). One cut off before
its `[[principals]]` locks HTTP where it would otherwise open it. One cut
off before a `[[tools]]` entry that sets `readonly` still grants the
default, writable tool to whoever an earlier `[[iam]]` rule names. Replace
the file by renaming a complete one over it.

Changing process-level tokens or environment variables requires a restart.

A source that changes engine under the same ID, such as PostgreSQL to
MongoDB, changes its tools. A grant that still names the old tool fails
validation, and the reload is rejected whole.

## Verification

- Parse the examples, with the MongoDB one appended to the team
  configuration it extends. Test invalid references, unset token variables,
  collisions, redaction, empty grants, multiple group paths and reordered
  rules.
- Exercise both HTTP protocol versions in
  [the integration suite](../../src/__tests__/json-rpc-integration.test.ts).
  Cover every row of the HTTP table, default and custom tools, HTTP health,
  concurrent callers, hidden tool calls, source naming and empty discovery.
- Grant `search_objects` and `execute_command` on a MongoDB and a Redis
  source. Check that a grant of `execute_sql` there is rejected with the
  pointer to `execute_command`, that the default pair needs no `[[tools]]`
  entry, and that a principal sees the Redis tool advertised read-only as an
  operator does.
- Test rotation, last-credential removal, invalid reload, a source that
  changes engine and a reload racing a call. Check that an old grant cannot
  run replacement SQL, that revoked tokens stay revoked and that
  access-only edits preserve pools. Check that a call revoked while it
  waits to connect gets the answer a removed tool gets, and that a file
  with every principal removed leaves HTTP locked. Verify omitted cache
  hints.
- Check attribution. A named principal's call carries `principal` in the
  statement tag, the trace and one log line. The line holds no SQL, command
  or error text. Operator, unauthenticated and stdio calls produce the same
  tag as today and no line.
- With two principals on one source, check on each SQL engine that a
  read-only tool cannot change session state, and record what a writable
  tool leaves behind for the next caller.
- Confirm legacy HTTP configurations and stdio keep their existing behavior.
  Rehearse upgrade and rollback with the previous release in isolation.

## Deferred

Federation and OAuth, delegation, caller-bound tool parameters,
filtered Workbench access, differentiated read/write permissions and an
operator CLI for explaining and comparing effective access can be evaluated
independently. This proposal does not add a general policy engine.

The 2026-12-25 revision adds these, each small enough to take alone.

- **Narrow grants on command sources.** They wait for command templates in
  the [MongoDB design](2026-12-24-mongodb-support-design.md#deferred).
- **A DBHub setting for `SLOWLOG GET`**, as the
  [Redis design](2026-12-24-redis-support-design.md#deferred) defers. Until
  then the ACL rule is the control.
- **Resetting a pooled session between callers.**
- **Logging calls to tools a principal lacks.**
- **A principal on engines without a statement tag**: Oracle's
  `CLIENT_IDENTIFIER` and a per-command tag on MongoDB.
