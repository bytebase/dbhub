# Configuration reload: validate, then swap

**Proposed, 2026-12-25.** Unscheduled. This changes how every deployment
with a TOML file reloads it, and adds no option.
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

1. **Validate.** Read the file, run the loader and build the tool registry.
   Nothing connects. If any of it fails, log the error and change nothing.
2. **Swap.** In one synchronous step, replace the source settings and the
   tool registry. Detach the connection of each removed or changed source
   and close it in the background.
3. **Connect.** Each added or changed source connects in the background,
   unless it sets `lazy = true`. The result is logged. A failure here is
   that source's problem, not a failed reload.

Validation is the only way a reload fails.

| Edit | Connections | Takes effect |
| --- | --- | --- |
| Tool settings: `readonly`, `max_rows`, a custom tool's SQL, a tool added or removed | Untouched | Next call |
| A source's settings | Old one closed, new one opened | Next call |
| A source added | Opened | Next call |
| A source removed | Closed | Next call is refused |
| An invalid file | Untouched | Never |

Sources that did not change keep their connections, as today.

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

A call takes three things in one synchronous step, after its connection
is ready: the connection, confirmation that the tool is still configured
for the source, and the tool's settings. The swap is synchronous too. A
call therefore runs entirely under the old file or entirely under the new
one.

- **A tool the file no longer has is refused.** Today it is not. Over
  stdio the tool list is fixed at startup, so a tool removed by a reload
  stays callable. The handler then finds no settings for it and treats
  that as writable. Checked against the registry: after a reload drops a
  `readonly = true` `execute_sql`, the policy the handler builds allows
  writes. Not reproduced end to end.
- **A custom tool runs the SQL the file has now.** Today its handler keeps
  the SQL from when the tool was registered. Over stdio that is the SQL
  from startup, until a restart.
- **A call already running** on a connection being closed finishes or
  fails as its driver decides. This is unchanged. The close is abandoned
  after 30 seconds, as it is for an IAM refresh.
- **A new connection waits for the old one's close.** A source never holds
  two sets of connections, and a DuckDB file is never opened twice.

## What does not change

- **Startup.** A source that cannot connect still stops startup, unless it
  is `lazy`. Someone is watching at startup and there is no running state
  to protect.
- **The trigger.** The file watcher and its 500 ms debounce.
- **In-memory databases.** Changing such a source's settings replaces it
  and drops its data. The existing exception for an in-memory DuckDB
  database whose only change is its read-only lockdown stays.
- **The stdio tool list.** Clients see added and removed tools after a
  restart. A removed one is now refused in the meantime.

## What changes for existing deployments

- **No rollback.** A changed source that cannot connect is down until the
  file is fixed. Today it keeps running on its previous settings.
- **More login attempts on a broken source.** Each call tries to connect.
  A database that locks an account after repeated failures can lock this
  one. A `lazy` source carries the same risk today.
- **A new source that cannot connect is listed.** Today it is skipped, and
  its tools are missing. Now its tools are there and return the
  connection error.
- **Log lines.** "Rolled back" and "unavailable" counts go away.

## Implementation

1. **Resolve at use.** One function returns the connection and the tool's
   settings for a source and tool name, or throws when the tool is not
   configured. `runToolRequest` in
   [tool-handler-helpers.ts](../../src/utils/tool-handler-helpers.ts) calls
   it after connecting. Built-in handlers stop reading the registry
   themselves. The [custom tool handler](../../src/tools/custom-tool-handler.ts)
   takes a tool name, not a tool's settings.
2. **Swap in the manager.** A synchronous `replaceSources` in
   [manager.ts](../../src/connectors/manager.ts) compares old and new
   sources, detaches what changed, registers new settings as lazy sources
   do, and hands each detached connection to the existing background
   close. Two guards:
   - A connection that finishes for settings no longer registered is
     closed, not kept. The manager already tells the two apart by object
     identity (`ownsSource`).
   - A connection attempt waits for a pending close of the same source.
3. **Shrink the watcher.** Validate, then call `replaceSources` and
   `initializeToolRegistry` with no `await` between them, then start the
   background connects. `applySourceDiff`, `selectTools`, the rollback and
   the take-offline branch are deleted.
4. **Docs.** Reload gets its own page, because
   [toml.mdx](../docs/config/toml.mdx) is an option reference and this is
   behavior.
   - A new `docs/docs/config/hot-reload.mdx`, added to
     [docs.json](../docs.json) right after `toml`. It takes the three
     steps, the table of edits, a source that cannot connect, what a call
     sees, and the stdio note that sits in `toml.mdx` today.
   - The Hot Reload heading stays in `toml.mdx`, so links to its anchor
     keep working. It shrinks to two sentences and a link to the new page.
   - The reload notes in `CLAUDE.md`.

Step 1 changes only what a removed or edited tool does over stdio. Step 2
changes nothing until step 3 uses it. Step 3 is the reload itself.

## Verification

- An invalid file changes nothing: same connection objects, same tools.
- A tool-only edit keeps every connection object.
- A changed source that cannot connect: its calls return the connection
  error, other sources answer, and a corrected file recovers it without a
  restart.
- A call that starts before a swap and reaches its resolve step after it
  runs under the new settings. One past that step finishes on the old
  connection.
- A connection attempt that finishes after its source was replaced or
  removed is closed and leaves nothing registered.
- A removed tool and an edited custom tool over stdio, end to end. This is
  the reproduction the finding above lacks.
- A changed DuckDB file source reopens without a lock error.
- Rewrite the tests of rollback in
  [config-watcher.test.ts](../../src/utils/__tests__/config-watcher.test.ts)
  for the new outcomes. Keep the watcher's own tests (rename, symlink,
  debounce) as they are.

## What access control gets from this

- One live file, so grants are never checked against a rolled-back source.
- One swap. Tokens and grants are replaced in the same step as tools.
- One resolve step. The grant check joins it, so a revocation applies to
  every call that has not yet reached it.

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
