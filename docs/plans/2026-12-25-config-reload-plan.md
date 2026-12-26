# Configuration reload: implementation plan

**Plan, 2026-12-25. Both pull requests are merged (#640, #655) and shipped
in 2.7.1.** It carries out the
[config reload design](2026-12-25-config-reload-design.md). Where the two
disagree, the design is right and this file is the one to fix.

Two pull requests, in the commit order below. Each commit leaves
`pnpm run typecheck` and `pnpm test` passing.

| PR | What | Behavior change |
| --- | --- | --- |
| 1 | Groundwork: tool definitions, preparation, source state | Files that cannot register are rejected at startup and reload. Sources keep file order at startup |
| 2 | The reload: publish, stdio refresh, per-call checks, docs | Everything else in the design |

**The steps are not in the design's order.** The design lists the per-call
checks before publishing. They land last here. The checks compare object
identity, so they need preparation to reuse unchanged objects (step 4) and
stdio handlers to be rebuilt on every reload (step 5). Landed earlier,
every stdio tool would be refused after the first reload.

## PR 1: groundwork

### 1. Tool definitions

Registration and its metadata read two globals today:
`ConnectorManager` for the sources and `getToolRegistry()` for the tools.
Preparation has to build tools for a file that is not live yet.

- [tools/index.ts](../../src/tools/index.ts) gains
  `buildToolDefinitions({ sources, registry })`. A definition is the exposed
  name, the source ID, the tool's settings object, what `registerTool`
  takes (description, input schema, annotations) and the handler.
- `registerTools(server)` registers each live definition and returns the
  handles the SDK gives it.
- The builders in [tool-metadata.ts](../../src/utils/tool-metadata.ts)
  that call `ConnectorManager.getAvailableSourceIds()`,
  `ConnectorManager.getSourceConfig()` or `getToolRegistry()` take the
  sources and the registry as arguments. `getToolsForSource`, which the
  API and the startup table use, passes the live ones.
- The definitions are not kept yet: `registerTools` builds them on each
  call, as registration did before. Step 4 is where they are first held.

**Done when:** no existing assertion is edited (imports and signatures
aside), and `tools/list` over HTTP is byte-identical before and after for
a SQL, a MongoDB and a Redis source, with one source and with two.

### 2. Prepare

A new `src/config/prepare.ts`:

```ts
prepareConfig(config: TomlConfig): { sources; registry; definitions }
```

It is synchronous and connects to nothing. In order:

1. **Prepare each source.** Build its connection string with
   `buildDSNFromSource` and check the PostgreSQL parser. The manager in
   [manager.ts](../../src/connectors/manager.ts) keeps its own copy of the
   parser check until step 4 deletes `addSource`.
2. **Build the registry.** The registry also rejects two tools with one
   exposed name, and the message names both sources.
3. **Build the definitions** (step 1).
4. **Register them on a throwaway server.** A `McpServer` that is never
   connected. A failure is rethrown with the tool's name in front.

The loader also rejects a `description` that is not a string, on a source
or a tool, so that case gets a message about the file.

Two callers in this PR:

- [server.ts](../../src/server.ts) calls it before
  `connectWithSources`. Today the registry is built after connecting.
- The watcher calls it in place of its `new ToolRegistry(...)` check.

Tests, in `src/config/__tests__/prepare.test.ts`. Each of these is
rejected, with a message that names the offender:

| File | Rejected by |
| --- | --- |
| Sources `sales-eu` and `sales_eu` | The registry's name check |
| A custom tool named `constructor` | The throwaway server |
| A source with `description = 123` | The loader |
| A MySQL source with no `password` | Source preparation |

The throwaway registration is also tested on its own, with two
definitions of one name handed to it directly. The message checks in front
would otherwise hide whether it works, and it is the backstop the design
relies on.

[postgres-sql-load.test.ts](../../src/utils/__tests__/postgres-sql-load.test.ts)
asserts that `addSource` rejects when the parser failed to load. It stays
until step 4, and `prepare.test.ts` asserts the same of `prepareConfig`.

### 3. Source state

The manager's eight per-source collections become one
`Map<string, Source>`, with `Source` as the design defines it.

- `connectors`, `sshTunnels`, `sourceConfigs`, `sourceIds`,
  `iamRefreshTimers`, `pendingIamRefreshes`, `lazySources` and
  `pendingConnections` go. Map order is source order.
- Sources are registered in file order. Before, startup registered the
  sources that are not `lazy` first, so a `lazy` first source was not the
  default until the first reload put the file's order back.
- An IAM refresh under way is the source's `connecting`, which is what
  `removeSource` waits for.
- Until step 4 publishes in one step, the watcher still changes sources
  one at a time while the old registry is live. Three rules keep that
  window as it was:
  - A source that is not `lazy` is registered only once it has connected.
  - `removeSource` forgets the source before it awaits anything, then
    closes whatever connection the source ends up with.
  - Built-in tool names take their suffix from the registry's source
    count, not from the number of sources connected at that moment.
- `ensureConnected` returns when the source has a connection, throws when
  there is no such source, and otherwise connects, sharing
  `source.connecting` between callers.
- A failed IAM refresh drops `source.connection`. The next call connects.
- `pendingIamTokens` and `isDisconnecting` stay as they are.
- Public methods keep their signatures, including `addSource`,
  `removeSource`, `reorderSources`, `isLazyPending` and
  `settleConnection`. The watcher uses them until step 4 deletes them.

**Done when:** [manager.test.ts](../../src/connectors/__tests__/manager.test.ts)
passes with edits only where a test reads a private field, and those edits
are listed in the pull request.

## PR 2: the reload

### 4. Publish, and the watcher

**The live configuration.** A new `src/config/live.ts` holds one `Config`
behind `getLiveConfig()`. `initializeToolRegistry` is deleted, and so is
`getToolRegistry()`: the registry is `getLiveConfig().tools`. Of the
manager's static getters, the two the API uses read through the live
configuration and the rest are deleted (handlers hold their `Source`). The
test files that initialized the registry get helpers that prepare and
publish a configuration (`startConfig`, `reloadConfigTo` and
`liveToolHandler` in [helpers.ts](../../src/__fixtures__/helpers.ts)).

**Reusing objects.** `prepareConfig` takes the live configuration as a
second argument and returns the design's `Config`, whose registry now
holds the definitions. It is handed them: building them inside
[registry.ts](../../src/tools/registry.ts) would import the handlers, and
the handlers import the registry.

- A source whose settings are equal keeps its `Source` object.
  `sourceConfigEquals` moves here from
  [config-watcher.ts](../../src/utils/config-watcher.ts).
- An in-memory DuckDB source whose only change is `tools_read_only` keeps
  its object when it has a connection or is connecting. Otherwise it takes
  the new settings.
- A tool whose settings are deep-equal keeps its object.
- Definitions are always built again.

**Publishing.** `publishConfig(next)` is synchronous and cannot throw:

1. Assign the live configuration.
2. For each `Source` that is no longer live: clear its refresh timer, take
   its connection off it and queue the close.
3. Refresh stdio (step 5).
4. Queue a connect for each new `Source` that is not `lazy`.
5. Log `Configuration reloaded: N sources added, N changed, N removed.`
   Each background connect logs its own result.

**The per-source chain.** A `Map<string, Promise<void>>` in the manager,
keyed by source ID, that outlives `Source` objects.

- Each queued operation waits for the one before it, for at most 30
  seconds.
- A queued connect checks that its source is still live before it starts.
- A connect that finishes on a detached source closes what it opened.
- Closing uses the existing `closeReplacedConnection`.
- The IAM token refresh of MySQL and MariaDB runs on the same chain, so a
  reload that replaces a source mid-refresh closes the old pool and opens
  the new one after the refresh has settled.

**The watcher** takes one synchronous callback and calls it after the
debounce: `prepareConfig(loadTomlConfig(), getLiveConfig())`, then
`publishConfig`. A thrown error is logged with "nothing changed".
`isReloading`, `reloadPending`, `lastGoodSources`, `lastGoodTools`,
`initialTools`, `applySourceDiff` and `selectTools` are deleted, with the
manager's `addSource`, `removeSource`, `reorderSources`, `isLazyPending`
and `settleConnection`.

**Startup** publishes the same way, then awaits the connects of sources
that are not `lazy` and exits if one fails, as today.

Tests:

- [config-watcher.test.ts](../../src/utils/__tests__/config-watcher.test.ts)
  keeps its rename, symlink and debounce cases, now asserting that the
  callback ran. Its `applySourceDiff` and `selectTools` cases are deleted.
- [manager.test.ts](../../src/connectors/__tests__/manager.test.ts) uses
  the deleted methods in 14 places. Those cases go through `publishConfig`
  instead, and each keeps what it asserts.
- New `src/config/__tests__/reload.test.ts`, with a test connector whose
  connect and close the test resolves:
  - An invalid file leaves the same `Source` objects and connections.
  - A tool-only edit keeps every `Source` object. One that flips
    `tools_read_only` on a file-backed SQLite or DuckDB source replaces it.
  - A changed source that cannot connect returns its error per call, the
    other sources answer, and a corrected file recovers it.
  - Three reloads that change one source while it connects keep one
    connection, for the last file.
  - A source replaced twice while its first close is pending: the middle
    connect never starts.
  - A close that hangs: the next connect starts after 30 seconds (fake
    timers).
  - One source becoming two renames the built-in tools and keeps the
    first source's connection.

  The 30-second case is in `manager.test.ts`, next to the other tests
  that run on fake timers.
- The existing tests for the shared IAM credential helper and for the
  in-memory DuckDB mark pass unedited.

### 5. Stdio refresh

- [server.ts](../../src/server.ts) keeps the handles of the stdio server
  serving the connection. `serveStdio` may build a probe instance first,
  so keep those of the last one built, as the client-name provider does.
- `publishConfig` calls a refresh hook that removes every handle and
  registers the live definitions. HTTP registers no hook.
- Add `debouncedNotificationMethods: ["notifications/tools/list_changed"]`
  to the server options.
- Delete the comment in `server.ts` that says stdio clients need a
  restart.

There is no stdio test harness today. A new
`src/__tests__/spawn-stdio-server.ts` starts the server with a config file
and drives it with `@modelcontextprotocol/client`, which is already a dev
dependency. First thing to settle: that the client can open in either
protocol era, and can leave the 2026-07-28 subscription unopened.

Tests, in `src/__tests__/stdio-reload.integration.test.ts`, in both eras:

- After a reload, `tools/list` shows the new set.
- A removed tool is unknown. Before this step it ran, and ran writable.
- An edited custom tool validates against its new parameters and runs its
  new SQL.
- One notice per reload reaches a 2025-11-25 client and a subscribed
  2026-07-28 client. None reaches an unsubscribed one.
- A rejected reload leaves the registered tools as they were.

### 6. Per-call checks

- A handler is created from its definition and holds the `Source` and the
  tool's settings object.
- `runToolRequest` in
  [tool-handler-helpers.ts](../../src/utils/tool-handler-helpers.ts)
  checks `liveSource === source && liveTool === tool` before it calls the
  body, and again inside `connect()`, in the same synchronous stretch that
  returns the connector.
- A failed check is a `ToolError` with code `CONFIG_CHANGED` and a message
  that says to retry.
- `connect()` connects the handler's `Source`, not a source ID. A call
  waiting on a connect that is then overtaken fails the second check.
- [execute-sql.ts](../../src/tools/execute-sql.ts) and
  [execute-command.ts](../../src/tools/execute-command.ts) take `readonly`
  and `max_rows` from the tool object and stop reading the registry. The
  comment there, "tool is already registered, so it's enabled", goes.
- `resolveTrackedToolName` takes the name from the definition.

Tests, in `reload.test.ts`, with the held-open connector:

- A call to a removed tool on a `lazy` source opens no connection and runs
  no `init_script`.
- A call waiting to connect when its tool or its source is edited gets
  `CONFIG_CHANGED`, and a retry succeeds.
- A call whose tool and source the reload did not touch runs.
- A call past the second check finishes on the old connection.
- A call that passes an argument the old schema lacks, across a reload
  that adds it with a default, is refused.

### 7. Docs

- A new `docs/docs/config/hot-reload.mdx`, listed in
  [docs.json](../docs.json) after `toml`: the three steps, the table of
  edits, a source that cannot connect, what a call sees, and stdio.
- The Hot Reload heading stays in
  [toml.mdx](../docs/config/toml.mdx) as two sentences and a link.
- `CLAUDE.md`: the Connector Manager bullets, the stdio note under
  Transport Abstraction, and `src/config/prepare.ts` and `live.ts`.
- The design's header changes from "Unscheduled" to the release that ships
  it.

## By hand, before merging PR 2

None of these ran before the merge. The second and third ran on 2026-12-25
against 2.7.1. The design's
[Checked by hand](2026-12-25-config-reload-design.md#checked-by-hand) says
what they showed.

- **Not done.** From Claude Code over stdio, edit the file and see whether
  the tool list updates without a restart. Record which clients act on the
  notice. The design leaves this unchecked.
- **Done, passed.** Reload a PostgreSQL source with a wrong password. Check
  the three log lines, that calls return the authentication error, and that
  correcting the file recovers it. Calls return `AUTH_FAILED` with a
  message naming the source. The database's own text is only in the log.
  The design said "the real error" and is corrected.
- **Done, passed.** Reload a file-backed DuckDB source and confirm no lock
  error.

## Not in this plan

Everything under the design's
[Deferred](2026-12-25-config-reload-design.md#deferred) heading: letting
running calls finish, a `SIGHUP` trigger, a `--validate` flag, a file read
half-written, starting with an unreachable source, and running old and new
connections side by side.
