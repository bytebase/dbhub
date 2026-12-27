# Per-principal tool access: implementation plan

**Plan, 2026-12-25. Revised 2026-12-26 against the config reload that
shipped. Nothing is written yet.** It carries out the
[per-principal tool access design](2026-12-22-per-principal-tool-access-design.md).
Where the two disagree, the design is right and this file is the one to fix.

**Config reload came first.** [Its design](2026-12-25-config-reload-design.md)
shipped in 2.7.1 as prepare, then publish (#640, #655). This plan uses its
one configuration object, its single publish and its per-call check, and
adds no reload machinery of its own. What changed here because of how it
shipped is listed under [Decisions](#decisions).

Four pull requests, in the commit order below. Each commit leaves
`pnpm run typecheck` and `pnpm test` passing.

| PR | What | Behavior change |
| --- | --- | --- |
| 1 | Groundwork: test harness, registration takes a filter | None |
| 2 | Access control: config, enforcement, reload, docs | Yes, only when `[[principals]]` is present, except step 3's shorter syntax errors |
| 3 | Attribution: statement tag, trace field, log line | Yes, only for named principals |
| 4 | Session-state check per SQL engine | Tests and docs only |

PR 3 and PR 4 can land in either order after PR 2.

## PR 1: groundwork (no behavior change)

Two places assume every caller is the same, and nothing tests HTTP
authentication end to end:

- `createServer` in [server.ts](../../src/server.ts) takes no argument. The
  SDK calls the factory with a context that carries `authInfo`.
- `registerTools` in [tools/index.ts](../../src/tools/index.ts) registers
  every definition of the live configuration.
- [auth-token.test.ts](../../src/utils/__tests__/auth-token.test.ts) is the
  only test of bearer tokens, and it is a unit test.

### 1. HTTP test harness

- `spawnHttpServer` in
  [spawn-http-server.ts](../../src/__tests__/spawn-http-server.ts) takes an
  options object: `bindHost`, `dsn`, `config` (TOML text, written into the
  isolated directory and passed as `--config`), `env` and `args`. Update its
  three call sites.
- It also lets a test rewrite the config file and wait for the reload line
  in `logs`, the way
  [spawn-stdio-server.ts](../../src/__tests__/spawn-stdio-server.ts) does
  for stdio.
- New `src/__tests__/http-auth.integration.test.ts` pins today's behavior:
  - No token configured: `/mcp`, `/api/sources` and `/` answer.
  - `DBHUB_AUTH_TOKEN` with two tokens: `401` and `WWW-Authenticate` for a
    missing, malformed and wrong token on all three routes, success with
    either token, and `/healthz` open.

These are the first, second and fourth rows of the design's HTTP table. PR 2
adds the third.

### 2. Registration takes a filter

- `registerTools(server, allows)` registers the live configuration's
  definitions, as today, and skips each one that `allows` refuses. It asks
  with `definition.sourceId` and `definition.tool.name`: the source ID and
  the configured tool name, which is the pair a grant names, not the name
  the tool is exposed under. The default allows everything. It still
  returns the SDK's handles.
- `createServer(ctx: McpRequestContext)` accepts the SDK's context, passes
  the default and still returns the server with its handles.
  `createMcpHandler` and `serveStdio` both call the factory with that
  context.

Handlers need no change here. Each is already bound to its source and tool
objects (`ToolBinding`) and checks that both are still live, in
`assertUnchanged` in
[`runToolRequest`](../../src/utils/tool-handler-helpers.ts). The stdio
publish hook re-registers through this same function, with the default:
stdio has no principal.

**Done when:** no existing assertion is edited (imports and signatures
aside), and `tools/list` over HTTP and stdio is byte-identical before and
after for a SQL, a MongoDB and a Redis source.

## PR 2: access control

### 3. Types and loader

Types in [config.ts](../../src/types/config.ts): `PrincipalConfig`
(`id`, `token`, `description?`), `GroupConfig` (`id`, `members`),
`IamRuleConfig` (`source`, `tools`, `members`). `TomlConfig` gains
`principals?`, `groups?` and `iam?`.

Structural validation goes in a new `src/config/access-config.ts`, not in
the 1,700-line loader. `loadTomlConfig` calls it and returns the three
sections as `access`. [`resolveSourceConfigs`](../../src/config/env.ts)
passes `access` through.

- **Unset variables.** Run `findUnresolvedEnvVars` over `principals` before
  `interpolateEnvVars`, as the loader does for sources. The error names the
  principal and the variable.
- **Shape.** Each section is an array of tables. Unknown keys are rejected
  by name, which covers `readonly` on `[[iam]]`. `members` on a `[[tools]]`
  entry is rejected in `validateToolsConfig`.
- **IDs.** Letters, digits, underscores and hyphens, 1 to 64 characters,
  unique within principals and within groups.
- **Tokens.** Non-empty strings, no two principals sharing one.
- **References.** Non-empty `members` and `tools` lists. Group members are
  bare principal IDs, so a `group:` entry there is the nested-group error.
  IAM members are a bare principal ID or `group:<id>`; any other prefix is
  rejected. Unknown principals, groups and sources are rejected.
- **Orphans.** `[[groups]]` or `[[iam]]` without `[[principals]]` is
  rejected.
- **Messages** carry the file, the section with its index, and the field
  and position of what is wrong. They never carry a token, or any other
  value from the access sections.
- **Syntax errors.** `@iarna/toml` prints the offending line. Measured: a
  malformed `token = sekrit` line is echoed whole. Before rethrowing, mask
  everything after `=` on each line of the error's code frame. The row,
  the column, the caret and each key name stay. This applies to the whole
  file for every user, because a token line cannot be told from any other.
  A mistyped `password` line stops being printed too.

  As built, it is simpler and stricter: the code frame is dropped, and the
  error is the parser's first line (what it expected, row and column).
  Masking each line needed to tell a key from a value, and a short base64
  token on a line of its own ends in `=` and read as a key. Printing nothing
  of the file has no such case.

  Validation errors are covered as well. No message quotes a value from the
  access sections: an entry is named by its place (`[[iam]] entry 2`) and
  what is wrong by field and position (`member 2`, `tool 1`).
  `members = ["${OLD_TOKEN}"]`, written where `"alice"` was meant, resolves
  to a credential. Checking the value against the file's tokens is not
  enough, because during a rotation the old token is no longer in the file,
  the running configuration keeps only its digest, and a rejected reload
  leaves it working. An ID that contains a principal's or an operator's
  token is rejected when the grants are built, since IDs are logged on a
  successful load too.

Whether a tool exists on a source is not checked here. The loader runs
before the registry, and the registry is what knows a source's default
pair. That check is step 4.

Tests: `src/config/__tests__/toml-loader-access.test.ts`, one case per
bullet with its message, plus the design's examples loading clean. For
syntax errors: a malformed `token` line and a malformed source `password`
line each report their row and key and never the value.

### 4. Effective grants

A new `src/access/` directory. `grants.ts` is pure and imports no driver:

```ts
buildAccessState(access, registry, sources, operatorTokens): AccessState
```

- **Tool on source.** Each `(source, tool)` of a rule must be in
  `registry.getEnabledToolConfigs(source)`. This covers defaults, explicit
  tools and custom tools, and a command source's `execute_command` with no
  engine-specific code.
- **Engine misfit wording.** Not built. A rule naming a tool its source
  does not have gets one message whatever the tool: its position in the
  rule and the tools the source has, which already says to use
  `execute_command` on a MongoDB or Redis source. `validateToolFitsSource`
  is unchanged.
- **Collisions** between a principal token and an operator token are
  rejected here, because the loader does not know the operator tokens.
- **Expansion.** Groups are expanded once into
  `Map<PrincipalId, Map<SourceId, Set<ToolName>>>`. Rule order and repeats
  have no effect.
- **Tokens** are kept apart from grants, as SHA-256 digests mapped to
  principal IDs.
- **Summary.** Counts of principals, groups and rules before expansion, and
  the IDs of principals with no grant.

`AccessState` is immutable. It is the `access` field of
[`Config`](../../src/config/live.ts), beside `sources` and `tools`, so it
has no holder or setter of its own. The field is absent until a
configuration has a principal. Step 7 says when it stays.

Tests: `src/access/__tests__/grants.test.ts`. All three design examples, the
MongoDB one appended to the team configuration. Multiple group paths to one
tool. Shuffled rules producing an equal state. A principal with no grant. A
grant on a disabled tool. `execute_sql` on a MongoDB source and on a Redis
source. An operator-token collision.

### 5. Authentication

In [auth-token.ts](../../src/utils/auth-token.ts), `validateAuthToken`
becomes `resolveCaller(header, operatorTokens, access)`. It returns
`open`, `operator`, `principal` with its ID, or the existing `401`.

- Hash the presented token and compare the digest with every operator and
  principal digest, with `timingSafeEqual` and no early exit. Equal-length
  digests also remove today's length check.
- Authentication is on when an operator token exists or `access` is
  present. With it on and no credential left, every protected route
  answers `401`. Nothing here is a latch: step 7 keeps `access` present
  once a configuration has had it.

In the middleware in [server.ts](../../src/server.ts):

- `access` is `getLiveConfig().access`, read on every request, so a
  rotated or removed token takes effect with the publish.
- A principal on any path but `/mcp` gets `403`. `/healthz` stays ahead of
  the middleware.
- A principal sets `req.auth = { token: "", clientId: id, scopes: [] }`.
  `toNodeHandler` forwards it as `authInfo`. Operators and open callers set
  nothing.
- The startup line counts both kinds:
  `Auth: bearer token required (2 operator tokens via environment variable, 3 principals)`.

First thing to settle when starting this step: that an `authInfo` with an
empty `token` reaches the factory and the handlers unchanged. The SDK
documents the field as pass-through.

Tests: extend `auth-token.test.ts` for the four outcomes, and for `access`
present with nobody in it. In
`http-auth.integration.test.ts`, the third row of the HTTP table: a
principal token on `/mcp`, `/api/sources`, `/api/requests` and `/`.

### 6. Registration per principal

In `createServer(ctx)`:

- `ctx.authInfo?.clientId` selects the principal, and `allows` is built
  from its grants in the configuration that is live at that moment. An ID
  the live configuration no longer has gets nothing. Every other caller,
  stdio included, gets the default.
- Omit `cacheHints` for a principal. Keep them for everyone else.
- A hidden tool is simply not registered, so calling it is answered by the
  SDK exactly as a made-up name is.

First thing to settle: what the SDK answers to `tools/list` when no tool is
registered, in each era. The design requires an empty list. If the SDK
omits the tools capability instead, register one tool and `disable()` it,
or declare the capability in `ServerOptions`. Take whichever gives
`{ "tools": [] }` in both eras.

Startup and reload:

- Log the summary: `Access control: 3 principals, 1 group, 3 grants`. On a
  reload, [`reloadConfig`](../../src/config/reload.ts) logs it after
  `publishConfig` returns. An access-only edit otherwise prints only
  `Configuration reloaded: 0 sources added, 0 changed, 0 removed.`
- Warn by ID for each principal with no grant.
- On stdio, when access sections are present, log that HTTP grants do not
  restrict stdio.

Tests, in `http-auth.integration.test.ts`, each in both protocol eras:

- Alice lists only `search_objects` and can call it.
- Her call to `execute_sql` and her call to `no_such_tool` return the same
  body.
- A principal with no grant gets an empty list.
- With two sources, a principal granted one sees no string naming the
  other, in any description or error.
- The default pair on a MongoDB and on a Redis source is grantable with no
  `[[tools]]` entry. A principal sees the Redis tool's `readOnlyHint` as an
  operator does. These two belong in the MongoDB and Redis integration
  files, which have the containers.

  As built, they are in `http-auth.integration.test.ts` with the rest, on
  `lazy = true` sources. Listing tools connects to nothing, so no container
  is needed and the cases run wherever the HTTP suite does.
- A principal's `tools/list` response carries no cache fields. An
  operator's does.

  As built, the test is for `ttlMs: 0`. Measured: with no hint the SDK
  still sends `ttlMs: 0` and `cacheScope: "private"` on a 2026-07-28
  response, and a 2025-era response has the fields for nobody.

Settled when the step started, in both eras: an `authInfo` with an empty
`token` reaches the factory and the handlers unchanged. With no tool
registered the SDK answers `tools/list` with `-32601`, so the factory
declares `capabilities: { tools: { listChanged: true } }`, which gives
`{ "tools": [] }` and leaves `initialize` and `server/discover` as they
were.

### 7. Reload

Reload is already prepare, then publish. `publishConfig` does not change.
These are the additions:

- **Inputs.** `prepareConfig` is given a hand-picked `{ sources, tools }`
  by both of its callers, `main` in [server.ts](../../src/server.ts) and
  [`reloadConfig`](../../src/config/reload.ts). Both pass `access` too.
  They also pass the operator tokens, which step 4 needs for the collision
  check and which are not in the file. `main` resolves them before it
  prepares, where today it resolves them after connecting, and gives them
  to the reload callback.
- **Prepare.** `prepareConfig` runs `buildAccessState` against the
  registry it has just built and sets `access` on the `Config`. A failure
  rejects the file at startup or reload like any other. Publishing the
  `Config` publishes the access rules with it.
- **Once present, always present.** When the live configuration has
  `access` and the file has no principal, `prepareConfig` still sets
  `access`, with nobody in it. This is the design's rule that
  authentication stays on until restart. It needs no flag and no step in
  publishing, because preparation is already handed the live
  configuration.
- **The principal in a handler.** Definitions are built once per
  configuration and shared by every request, so a handler cannot be told
  its caller when it is registered. `getPrincipalId(extra)` in
  [client-identifier.ts](../../src/utils/client-identifier.ts) returns
  `extra.http?.authInfo?.clientId`, or `undefined`. Unit tests beside the
  existing ones.
- **Check.** `assertUnchanged` in `runToolRequest` also refuses when the
  caller is a principal and the live `access` does not grant it
  `tool.name` on `source.config.id`. It already runs before the body, when
  a connect fails and in the step that returns the connector, so a call
  to an ungranted tool opens no connection and a revocation reaches every
  call that has not taken its connection. The refusal is the same
  `CONFIG_CHANGED` error, word for word. A tool the caller lost reads
  exactly like a tool a reload removed, and the retry finds an unknown
  tool.

Tests:

- [reload.test.ts](../../src/config/__tests__/reload.test.ts), in process,
  with the connector whose connect that file already holds open and an
  `extra` that carries a principal:
  - An access-only edit keeps every `Source` and tool object, and a call
    waiting to connect across it runs.
  - An invalid access section changes nothing.
  - A source that changes engine under the same ID is rejected whole when
    a grant still names the old tool.
  - A file with every principal removed still has `access`.
  - A reload racing a call: one that has its connection finishes, and one
    still waiting to connect gets `CONFIG_CHANGED` when its grant is
    gone.
  - A principal whose grant is gone gets `CONFIG_CHANGED`, not the
    driver's error, when the connect it was waiting on fails.
  - An old grant cannot run replacement SQL: redefine a custom tool and
    revoke its grant in one edit, with a call waiting.
- `http-auth.integration.test.ts`, rewriting the config file:
  - Rotation: the old token gets `401`, the new one works, grants are kept.
  - Last-credential removal with no operator token: `401` for everyone,
    and still after a second edit that changes nothing else.
  - Revocation: the next request does not list the tool, and calling it
    answers as an unknown tool.

### 8. Docs

- A new `docs/docs/config/access-control.mdx`, added to
  [docs.json](../../docs/docs.json) after `read-only-mode`. It takes the
  design's three examples, the evaluation rule, the HTTP table, upgrade and
  rollback, and both tables from "What a grant reaches".
- [toml.mdx](../../docs/docs/config/toml.mdx): the three sections under
  Configuration Structure, with a link to the new page.
- [hot-reload.mdx](../../docs/docs/config/hot-reload.mdx): access sections
  go live with the rest of the file or not at all, a revocation applies
  from the next call, a call revoked while it waits gets `CONFIG_CHANGED`,
  and authentication stays on until restart. `access-control.mdx` links to
  it.
- [command-line.mdx](../../docs/docs/config/command-line.mdx): the
  `--auth-token` entry says its tokens are operator tokens with full access.
- `dbhub.toml.example`: a commented block with one principal, one group and
  one rule.
- `CLAUDE.md`: `src/access/` in the tree, the three sections under TOML
  configuration, `access` on `Config` under Live configuration, and the
  grant check beside the `CONFIG_CHANGED` check under Tool Handlers.
- The design's header changes from "Unscheduled" to the release that ships
  it.

## PR 3: attribution

### 9. The principal in a handler

Nothing to add. `getPrincipalId` arrived in step 7, which needs it for the
grant check. The three steps below read it.

### 10. Statement tag

- `SqlCommentFields` in [sql-comment.ts](../../src/utils/sql-comment.ts)
  gains `principal?`. It joins the pairs after `client`, which keeps them
  sorted.
- `runToolRequest` passes `getPrincipalId(request.extra)` to
  `buildSqlComment`.
- No connector changes. PostgreSQL, MySQL, MariaDB and SQL Server append
  the same string, ClickHouse sends it as `log_comment`, and Oracle does
  not read it.

Tests: rows in `sql-comment.test.ts`. In the "statement attribution" block
of `json-rpc-integration.test.ts`, a principal's call carries the key and
an operator's tag is byte-identical to today's.

### 11. Request trace

- `Request` in [store.ts](../../src/requests/store.ts) gains `principal?`,
  set in `trackToolRequest`.
- `src/api/openapi.yaml` gains the field. Regenerate with
  `pnpm run generate:api-types`.
- `frontend/src/types/request.ts` gains it, and
  `frontend/src/components/views/RequestView.tsx` shows a Principal column
  when any listed request has one.

As built, `openapi.yaml` is unchanged: it describes `/api/sources` only and
has never listed `/api/requests`. The column is decided over every loaded
request, not the filtered ones, so the table keeps its shape when the
source filter changes.

### 12. Log line

In the `finally` of `runToolRequest`, when there is a principal:

```
access principal=alice source=production tool=execute_sql outcome=ok duration_ms=42
```

- `outcome` is `ok` or the error code. The three failure branches each
  know their code. `tryClassifyConnectionError` returns only a response
  today, so it returns the code as well.
- `source` and `tool` go through the tag's value encoder. A source ID is
  free text.
- Nothing else is written: no SQL, no command, no arguments, no message.

As built, `tool` is the configured name (`execute_sql`), as an `[[iam]]`
rule lists it, not the name the tool is exposed under
(`execute_sql_production`): `source` is already on the line.
`tryClassifyConnectionError` returns the classification and the caller
builds the response, which is where the code is recorded. The principal's
ID goes through the encoder too, though a valid ID passes unchanged.

Changed in review: the values are percent-encoded whole (`percentEncode`),
not through the tag's encoder, which drops control characters and cuts at
64 characters. Two source IDs that differ only after their 64th character
logged the same `source`, and the line is the record that outlives the
trace. A call whose arguments fail the tool's input schema is answered by
the SDK before any handler runs, so it writes no line and no trace entry;
the docs say so.

Test, in `http-auth.integration.test.ts`: run a failing statement that
holds a sentinel string. The server's `logs` contain exactly one `access`
line for the call, with the error code and without the sentinel. An
operator's call writes none.

### 13. Docs

- [query-attribution.mdx](../../docs/docs/config/query-attribution.mdx):
  the `principal` row in the key table, the example, that it is verified
  where `client` is not, and Cloud SQL dropping it.
- [request-trace.mdx](../../docs/docs/workbench/request-trace.mdx): the
  column.
- `access-control.mdx`: an Attribution section with the design's
  three-place table and the log line's format.

## PR 4: session state

The design states that a read-only tool cannot change PostgreSQL session
state, from reading the connector. It asks for the same check on every SQL
engine before release.

### 14. A shared test

In [integration-test-base.ts](../../src/connectors/__tests__/shared/integration-test-base.ts),
`createSessionStateTests`, fed per engine by a `sessionState` entry in each
integration test: a statement that changes session state and one that
reads it back. Use one connection where the engine has a pool
(`pool_max_connections = 1` on PostgreSQL and MySQL).

- A read-only call that tries the change is refused, or the change is gone
  on the next call.
- A writable call makes the change. The test records whether the next call
  sees it.

An engine where a read-only call can leave state behind goes in a
`knownGaps` entry, as value formats do, and is fixed or documented before
release.

As built:

- The calls go through the real `execute_sql` handler of a source started
  by a `ConnectorManager`, not through the connector: the tool's own check
  is what refuses `SET` on most engines, and the engine's read-only
  transaction would let it through.
- No `pool_max_connections = 1`: MariaDB, SQL Server and Oracle have no
  such option. The state is read by 16 calls sent at once, more than any
  pool holds, so one of them is handed the session that ran the change.
- Each entry gives `changed` (what the read returns on a changed session),
  `leftByWritableTool`, and a `knownGap` where a read-only tool can make
  the change too. The tests compare the values read, so a failure shows
  them.
- Found: on MySQL and MariaDB a read-only tool can assign a user variable
  (`SELECT @v := 1`) and set `LAST_INSERT_ID(n)`. On PostgreSQL and DuckDB
  it can call `setseed()`, which has its own test because a seed cannot be
  read back. All four are documented, not refused: refusing `:=` would
  refuse the `@row := @row + 1` numbering of older MySQL queries, and
  refusing `setseed()` a repeatable sample.
- SQL Server's entries were written from the driver's behaviour (it sends
  a statement through `sp_executesql`) and first ran in CI: its 2019 image
  does not start on an ARM host. One prediction was wrong, see below.

Changed in review: the docs had said that what a read-only tool leaves
holds no data of another caller. A user variable holds whatever a query
stored in it, so it can. The docs now say so, advise against user
variables on a shared source (assigning one in the statement that reads it
is not enough, since the order of evaluation is undefined), and recommend
separate sources for callers that need session isolation, read-only ones
included. SQL Server's database case switches to `tempdb`: the suite
connects to `master`, so `USE master` changed nothing. With `USE tempdb`
the case failed in CI: a `USE` does outlast the call (`sp_executesql` sent
as an RPC keeps the database, unlike its `SET` options and temporary
tables). The entry is now `leftByWritableTool: true`, the docs row lists
the database, and the advice says to qualify names with the database on
MySQL, MariaDB and SQL Server. The assertions had compared booleans, which
hid what was read; each entry now gives the `changed` value and the tests
compare values. Run locally against `azure-sql-edge`, which starts on ARM,
by swapping the image name for the run.

### 15. Docs

A table in `access-control.mdx`: per SQL engine, what a writable tool
leaves for the next caller. Correct the design's PostgreSQL-only sentence
with what the tests found.

As built, the table has a third column for what a read-only tool can
leave, since the tests found some.

## By hand, before merging PR 2

- From Claude Code with a principal token against a local server: list,
  call a granted tool, call a hidden one.
- The design's upgrade and rollback steps against the previous release.
  Confirm that the old binary serves every tool with the new file, which is
  the hazard the design describes.

## Decisions

Decided on 2026-12-25.

| Question | Decision | Step |
| --- | --- | --- |
| Are values masked in TOML syntax errors? | The lines are not printed at all, for every user. | 3 |
| Does this plan carry its own reload machinery? | No. Reload moved to its own design, which ships first. | 7 |

Three earlier decisions went with the second one: the drain limit, who
gets `503` and what `tools/list` answers during a replacement. The reload
design refuses no request and waits for none, so the questions no longer
arise.

Decided on 2026-12-26, from the reload as it shipped.

| What shipped | What changes here | Step |
| --- | --- | --- |
| Handlers are built once per configuration and shared by every request. | A handler reads its principal from the request. `getPrincipalId` moves from PR 3 into PR 2. | 7, 9 |
| One check, `assertUnchanged`, run three times and answering `CONFIG_CHANGED`. | The grant check joins it. A revoked call gets the removed-tool answer, where this plan had said the two need not match. | 7 |
| `prepareConfig` is handed the live configuration, and publishing only assigns. | The authentication latch becomes "`access`, once present, stays present", decided in preparation. Nothing is set on publish. | 5, 7 |
| Both callers give `prepareConfig` only `{ sources, tools }`. | They also pass the access sections and the operator tokens. | 7 |
| Reload is tested in `reload.test.ts`, with a connect the test can hold. | The race tests move there from the HTTP suite, which cannot hold a connect in a spawned server. | 7 |

## Not in this plan

Everything under the design's
[Deferred](2026-12-22-per-principal-tool-access-design.md#deferred) heading.
In particular: no OAuth, no filtered Workbench, no per-caller `readonly`,
no command templates, no session reset between callers, no log line for a
call to a hidden tool, no principal on Oracle or on MongoDB commands.
