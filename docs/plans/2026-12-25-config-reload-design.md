# Configuration reload: validate, then swap

**Proposed, 2026-12-25.** Unscheduled. Revised three times the same day
after review, and approved there.
This changes how every deployment with a TOML file reloads it, and adds no
option.
[Per-principal tool access](2026-12-22-per-principal-tool-access-design.md)
builds on it and ships after it.

## Goal

Give a reload two outcomes: the new file is live, or nothing changed.

Today it has more. [The watcher](../../src/utils/config-watcher.ts) applies
sources one at a time and connects each before going on. A source that
fails to connect is rolled back to its previous settings, or is left
offline when the rollback fails too. A rolled-back source keeps its old
tools, or is taken offline when those conflict with the new file. The
running state can be a mix of two files that nobody wrote.

Access control needs to know which file is live. So does an operator
reading the log.

## What a reload does

1. **Validate.** Read the file, run the loader, prepare every source,
   build the tool registry, build every tool's definition and register
   them all on a throwaway server. Nothing connects. If any of it fails,
   log the error and change nothing.
2. **Swap.** In one synchronous step:
   - publish the source settings, the registry and the tool definitions
     that step 1 built, without building them again,
   - detach the connection of each removed or changed source,
   - over stdio, replace the tools registered on the connected server.
3. **Connect.** Each added or changed source connects in the background,
   unless it sets `lazy = true`. The result is logged. A failure here is
   that source's problem, not a failed reload.

Validation is the only way a reload fails.

| Edit | Connections | Takes effect |
| --- | --- | --- |
| Tool settings: `max_rows`, a custom tool's SQL, a tool added or removed | Untouched | Next call |
| A tool's `readonly` | Untouched, with one exception below | Next call |
| A source's settings | Old one closed, new one opened | Next call |
| A source added | Opened | Next call |
| A source removed | Closed | Next call is refused |
| An invalid file | Untouched | Never |

Sources that did not change keep their connections, as today.

The exception: the loader marks a file-backed SQLite or DuckDB source
whose tools are all read-only (`tools_read_only`). An edit that sets or
clears the mark is a change to the source, so it reconnects. DuckDB then
opens the file read-only. For SQLite the mark only requires the file to
exist already.

## Validation registers the tools for real

Once a file passes validation, the swap must not be able to fail. A swap
that throws halfway leaves new sources live and, over stdio, the old tools
already removed.

Checking for known mistakes is not enough. Four files pass the loader and
the registry today and then fail in a step the swap would run. All four
were reproduced, the failures themselves in review:

| File | Fails in | With |
| --- | --- | --- |
| Sources `sales-eu` and `sales_eu` | Registration | Two tools named `execute_sql_sales_eu` |
| A custom tool named `constructor` | Registration | `Tool constructor is already registered` |
| A source with `description = 123` | Registration | `description?.trim is not a function` |
| A MySQL source with no `password` | Building its connection string | `password is required` |

So validation does everything the swap would do that can throw, and the
swap only publishes the results.

- **Sources are prepared.** Each source's connection string is built, and
  a PostgreSQL source is checked for its SQL parser. The manager does both
  today while registering a source, which is after the old one is gone.
- **Tools are registered.** Each tool's definition (name, description,
  input schema, annotations, handler) is built from the candidate file and
  registered on a server that is connected to nothing.

If both succeed, the swap publishes those prepared sources and those same
definitions. HTTP requests and the stdio refresh register from the
published list and build nothing.

A source that did not change keeps its existing settings object, and
validation binds its tools' definitions to that object. Calls are checked
by the identity of that object, so a reload that does not touch a source
must not replace it.

Two cheap checks sit in front for the sake of their messages: the
[tool registry](../../src/tools/registry.ts) rejects two tools with one
exposed name and names both sources, and the loader rejects a
`description` that is not a string.

Startup validates the same way.

## A source that cannot connect

The new settings are live whether or not the database answers. A changed
source with a mistyped password logs its failure at reload:

```
Configuration reloaded: 0 sources added, 1 changed, 0 removed.
Config reload: source 'production' failed to connect: password authentication failed for user "report_reader"
Config reload: 'production' will retry on its next call.
```

Each call to that source then tries to connect and returns the real error.
Concurrent calls share one attempt. Fixing the file fixes the source.

This is how a `lazy` source already behaves, and how a source whose AWS
IAM token refresh fails already recovers.

It replaces rollback. A rolled-back source runs on settings the file no
longer contains, and the only sign is a log line. A source that is down
says so on every call.

nginx draws the same line. Its reload opens log files and listen sockets
and keeps the old configuration if that fails
([nginx: controlling nginx](https://nginx.org/en/docs/control.html)).
Reaching the servers it proxies to is not part of the reload.

## What a call sees

A call runs under the definition it was dispatched with, or it is refused.
It never runs under settings that arrived later.

Each handler is bound to its tool's definition and its source's settings.
It makes the same check twice:

1. **Before connecting.** So a call to a tool the file no longer has
   cannot open a lazy source's connection or run its `init_script`.
2. **After connecting**, in the synchronous step where it takes the
   connection.

The check passes when the live file still has this tool with equal
settings, and the source's settings are still the registered ones. If not,
the call fails with a configuration-changed error and the client can
retry.

The second check is the point at which a call is cleared to proceed. It
and the swap are both synchronous, so a call is cleared under one file or
the other. A driver may still wait for a pooled connection before it
sends the statement. A swap in that wait does not recall the call. It
finishes or fails with its connection, as a running call does.

Reading the live settings at the second check instead would be wrong. The
SDK parses arguments against the registered schema before the handler
runs, and drops fields the schema does not have. Reproduced in review:

1. A call passes `region = "east"` to a custom tool that has no `region`
   parameter. The SDK drops it.
2. While the call waits for its connection, a reload adds `region` with a
   default of `"all"`.
3. The new settings accept the arguments, and the new SQL runs for
   `"all"`.

**Decided, 2026-12-25: any change refuses.** The alternative was to
refuse only when the input schema or the engine changed, and let other
edits apply to a waiting call. Refusing on any change to the tool or its
source is one comparison, with no notion of a compatible edit. The cost is
a retry for a call that was waiting to connect while its own tool or
source was edited.

A call already running on a connection being closed finishes or fails as
its driver decides. This is unchanged.

## Stdio

The stdio tool list is fixed at startup today. Reproduced end to end with
SQLite during review of this design:

- A tool removed by a reload stays callable. The handler finds no settings
  for it and treats that as writable, so a tool that was
  `readonly = true` runs writes.
- An edited custom tool keeps the SQL and the input schema it had at
  startup.

Reading current settings in the handler does not fix the second one. The
SDK validates arguments against the registered schema before the handler
runs, and the tool's read-only annotation is registered too.

So the swap replaces the registrations. The SDK pins one server instance
to a stdio connection. Removing and re-registering tools on a connected
server was tested in review against the installed SDK:

| Protocol | New schema and annotations served | Change notices for two tools |
| --- | --- | --- |
| 2025-11-25 | Yes | 4 |
| 2026-07-28, client subscribed | Yes | 4 |
| 2026-07-28, client not subscribed | Yes | 0 |

After a reload:

- `tools/list` returns the tools of the new file.
- A removed tool is unknown.
- Arguments are validated against the new schema.

**One notice per reload.** List `notifications/tools/list_changed` in the
server's `debouncedNotificationMethods`. In review that turned the four
notices into one.

**Delivery depends on the client.** A 2026-07-28 client hears of the
change only if it subscribed. One that did not keeps its list until it
asks again, which can be the five minutes DBHub advertises as the list's
cache lifetime. Its calls are answered from the new file meanwhile. Which
clients subscribe has not been checked.

## Connections

Each source has one queue for opening and closing its connections.

- **One at a time.** Operations on a source run in order: the close of a
  replaced connection, then the connect for the new settings.
- **Thirty seconds.** Each operation waits at most 30 seconds for the one
  before it, then proceeds. The earlier one is left to finish on its own.
  This is the limit an IAM refresh already gives a close.
- **Overtaken work is discarded.** A connect whose settings are no longer
  the registered ones is skipped if it has not started. If it has, what it
  opened is closed when it finishes and nothing is registered. A call that
  was waiting on it gets the configuration-changed error.
- **Identity, everywhere.** Every step that runs later (a finished
  connect, a failed one cleaning up its tunnel, an IAM refresh, clearing
  the pending-attempt entry) checks that it still belongs to the
  registered settings before it touches the manager's state. The manager
  already tells settings apart by object identity (`ownsSource`).

This does not guarantee that a source never holds two sets of connections.
Past the 30 seconds, old and new exist together until the old one lets go.
For a DuckDB file that means the new open can fail on the file lock. The
call returns that error and the next call tries again.

Several reloads in a row are the case this is for. Each one overtakes the
connect of the one before, and only the last file's connection is kept.

## What does not change

- **Startup.** A source that cannot connect still stops startup, unless it
  is `lazy`. Someone is watching at startup and there is no running state
  to protect.
- **The trigger.** The file watcher and its 500 ms debounce.
- **In-memory databases.** Changing such a source's settings replaces it
  and drops its data. The existing exception for an in-memory DuckDB
  database whose only change is its read-only lockdown stays.

## What changes for existing deployments

- **No rollback.** A changed source that cannot connect is down until the
  file is fixed. Today it keeps running on its previous settings.
- **More login attempts on a broken source.** Each call tries to connect.
  A database that locks an account after repeated failures can lock this
  one. A `lazy` source carries the same risk today.
- **A new source that cannot connect is listed.** Today it is skipped, and
  its tools are missing. Now its tools are there and return the
  connection error.
- **Files that could not register are rejected** at startup and reload:
  colliding tool names, a custom tool named after a built-in JavaScript
  property, a `description` that is not text. Today they fail later, when
  the tools are registered.
- **A call can be refused for a changed configuration.** Only one that was
  waiting to connect while its own tool or source was edited.
- **Stdio follows the file.** Added, removed and edited tools take effect
  without a restart.
- **Log lines.** "Rolled back" and "unavailable" counts go away.

## Implementation

1. **Definitions.** Split registration in
   [tools/index.ts](../../src/tools/index.ts) into building a tool's
   definition and registering it. Validation builds the list from a
   candidate file and registers it on a throwaway server. The validated
   registry and list are published as they are. Add the two message checks
   to the registry and the loader.
2. **Check twice.** A handler is created with its definition and its
   source's settings. `runToolRequest` in
   [tool-handler-helpers.ts](../../src/utils/tool-handler-helpers.ts) runs
   the check before connecting and after. Built-in handlers take
   `readonly` and `max_rows` from their definition and stop reading the
   registry. The custom tool handler keeps the settings it is given, as
   today.
3. **Swap in the manager.** Source preparation moves out of
   `registerLazySource` and `addSource` in
   [manager.ts](../../src/connectors/manager.ts) into a function that
   validation calls. A synchronous `replaceSources` then takes prepared
   sources, detaches what changed and registers the new settings. It calls
   nothing that can throw. The per-source queue and the identity checks under
   [Connections](#connections) go here.
4. **Refresh stdio.** Registering returns the handles the SDK gives it.
   [server.ts](../../src/server.ts) keeps the handles of the stdio server
   serving the connection, and the swap removes them and registers the
   published list. Turn on the debounced notice.
5. **Shrink the watcher.** Validate, then call `replaceSources`, publish
   the validated registry and definitions, and refresh stdio, with no
   `await` between them. Then start the background connects. `applySourceDiff`,
   `selectTools`, the rollback and the take-offline branch are deleted.
6. **Docs.** Reload gets its own page, because
   [toml.mdx](../docs/config/toml.mdx) is an option reference and this is
   behavior.
   - A new `docs/docs/config/hot-reload.mdx`, added to
     [docs.json](../docs.json) right after `toml`. It takes the three
     steps, the table of edits, a source that cannot connect, what a call
     sees, and stdio.
   - The Hot Reload heading stays in `toml.mdx`, so links to its anchor
     keep working. It shrinks to two sentences and a link to the new page.
     Its note that stdio needs a restart is replaced by how a client
     learns of the change.
   - The reload notes in `CLAUDE.md`.

Steps 1 to 4 can each land alone. Step 2 closes the writable removed tool
over stdio before anything else changes: its check refuses a tool the
live file no longer has. Step 5 is the reload itself.

## Verification

- An invalid file changes nothing: same connection objects, same tools.
- Each of the four files in the table above is rejected at startup and
  at reload. After the rejected reload, sources, connections and the
  tools registered over stdio are the previous ones. The MySQL case is
  the regression test for source preparation: nothing is detached.
- A tool-only edit keeps every connection object. One that flips a
  file-backed SQLite or DuckDB source between read-only and writable
  reopens it.
- A changed source that cannot connect: its calls return the connection
  error, other sources answer, and a corrected file recovers it without a
  restart.
- A call to a removed tool on a `lazy` source opens no connection and runs
  no `init_script`.
- A call waiting to connect when its tool or source is edited gets the
  configuration-changed error, and a retry succeeds. One whose tool and
  source are untouched by the reload runs. One past the second check
  finishes on the old connection. Use a connector whose connect the test
  holds open: SQLite runs on the event loop's thread, so a slow query
  cannot race anything.
- The `region` sequence above is refused, not run with the default.
- Over stdio, end to end: after a reload `tools/list` shows the new set, a
  removed tool is unknown, and an edited custom tool validates against its
  new parameters and runs its new SQL. One notice per reload reaches a
  2025-11-25 client and a subscribed 2026-07-28 client, and none reaches
  an unsubscribed one.
- Three reloads in a row that change one source while its connect is
  pending: one connection is kept, for the last file. No two connects to
  that source overlap unless one has outlasted the 30 seconds.
- A close that hangs: the next connect starts after 30 seconds, and the
  hung close registers nothing when it ends.
- A connect that finishes after its source was removed is closed.
- Rewrite the tests of rollback in
  [config-watcher.test.ts](../../src/utils/__tests__/config-watcher.test.ts)
  for the new outcomes. Keep the watcher's own tests (rename, symlink,
  debounce) as they are.

## What access control gets from this

- One live file, so grants are never checked against a rolled-back source.
- One swap. Tokens and grants are replaced in the same step as tools.
- Two checks per call. The grant check joins both, so a call to a tool
  that is not granted connects to nothing, and a revocation applies to
  every call that has not passed the second check.
- One published list of definitions. Registration for a principal is that
  list, filtered.

The access design's request gate, its `503` responses, its drain limit and
its withheld sources are no longer needed.

## Deferred

- **Letting running calls finish** before a replaced connection closes.
- **A `SIGHUP` trigger and a `--validate` flag.** Caddy's documentation
  recommends an explicit reload over file watching in production
  ([Caddy: command line](https://caddyserver.com/docs/command-line)).
- **A file read half-written.** A file cut off at a table boundary is
  still valid TOML. Cut off before its `[[tools]]`, a source falls back to
  the default tools, which are writable. Not reproduced. Writing a new
  file and renaming it over the old one avoids it, and the watcher follows
  renames.
- **Starting with an unreachable source.**
- **Old and new connections side by side**, as nginx and Caddy run old and
  new workers. It needs every handler to carry its generation and does not
  fit in-memory databases.
