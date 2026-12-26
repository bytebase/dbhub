# Configuration reload: validate, then swap

**Approved in review, 2026-12-25.** Implemented in #640 and #655, and
shipped in 2.7.1. This changes how every deployment with a TOML file reloads
it, and adds no option.
[Per-principal tool access](2026-12-22-per-principal-tool-access-design.md)
builds on it and ships after it.

## Goal

Give a reload two outcomes: the new file is live, or nothing changed.

Today [the watcher](../../src/utils/config-watcher.ts) connects each
changed source before going on, and rolls one back when it cannot connect.
The running state can be a mix of two files that nobody wrote. Access
control needs to know which file is live.

## What a reload does

1. **Prepare.** Build a complete configuration from the file: run the
   loader, prepare every source, build the tool registry and every tool's
   definition, and register the tools on a throwaway server. Nothing
   connects. If any of it fails, log the error and change nothing.
2. **Publish.** In one synchronous step, make that configuration the live
   one, detach the connections of removed and changed sources, and over
   stdio replace the registered tools.
3. **Connect.** Each added or changed source connects in the background,
   unless it sets `lazy = true`. A failure is logged and is that source's
   problem, not a failed reload.

Preparation is the only way a reload fails.

| Edit | Connections | Takes effect |
| --- | --- | --- |
| `max_rows`, a custom tool's SQL, a tool added or removed | Untouched | Next call |
| A tool's `readonly` | Untouched, except as below | Next call |
| A source's settings | Old one closed, new one opened | Next call |
| A source added | Opened | Next call |
| A source removed | Closed | Next call is refused |
| An invalid file | Untouched | Never |

The exception: the loader marks a file-backed SQLite or DuckDB source
whose tools are all read-only (`tools_read_only`). Setting or clearing the
mark changes the source, so it reconnects.

## Invariants

- **Publishing cannot fail.** Preparation does everything that can throw:
  building each connection string, checking the PostgreSQL parser, and
  registering every tool with the SDK on a server connected to nothing.
  Publishing only assigns and detaches.
- **One live configuration.** Sources, tools and, later, access rules are
  one object. Publishing is one assignment.
- **Unchanged means the same object.** Preparation compares the file with
  the live configuration once. A source or tool whose settings are equal
  keeps its existing object. A changed one gets a new object. Registration
  definitions are built again on every reload, because a built-in tool's
  name depends on how many sources the file has.
- **A call runs under the definition it was dispatched with, or is
  refused.** Each handler is bound to its source and tool objects. It
  checks `liveSource === source && liveTool === tool` before connecting
  and again in the step where it takes its connection. A failed check is a
  configuration-changed error, and the client can retry.

The first check keeps a call to a removed tool from opening a connection
or running an `init_script`. The second is where a call is cleared to
proceed. A driver may still wait for a pooled connection after it, and a
reload in that wait does not recall the call.

Any change to a call's tool or source refuses it, including a change to
`max_rows`. There is no notion of a compatible edit. The SDK has already
parsed the arguments against the old schema, so running them under new
settings can silently substitute a default.

## A source that cannot connect

The new settings are live whether or not the database answers.

```
Configuration reloaded: 0 sources added, 1 changed, 0 removed.
Source 'production' failed to connect: password authentication failed for user "report_reader"
Config reload: 'production' will retry on its next call.
```

Each call to that source tries to connect, so each is a login attempt.
A failure DBHub recognizes comes back classified, with a message that names
the source: `AUTH_FAILED`, `SOURCE_UNREACHABLE` or `TUNNEL_FAILED`. The
database's own text is in the server log, not in the response. Concurrent
calls share one attempt. Fixing the file fixes the source.

There is no rollback. A rolled-back source runs on settings the file no
longer contains, and the only sign is a log line.

## Stdio

The swap removes every tool registered on the stdio server and registers
the new configuration's. After a reload `tools/list` is current, a removed
tool is unknown, and arguments are validated against the new schema.

This fixes two bugs. Today a tool removed by a reload stays callable over
stdio and runs writable even if it was `readonly = true`, and an edited
custom tool keeps its startup SQL and schema.

- List `notifications/tools/list_changed` in the server's
  `debouncedNotificationMethods`, so a reload sends one notice.
- A 2025-11-25 client and a subscribed 2026-07-28 client receive it. An
  unsubscribed 2026-07-28 client does not, and can hold its list for the
  five minutes DBHub advertises as the cache lifetime. Its calls are
  answered from the new file meanwhile.

## State

```ts
interface Config {
  sources: Map<string, Source>; // in file order; the first is the default
  tools: ToolRegistry;          // owns the prepared tool definitions
}

interface Source {
  config: SourceConfig;
  connection?: { connector: Connector; tunnel?: SSHTunnel };
  connecting?: Promise<void>;
  refreshTimer?: NodeJS.Timeout;
}
```

This replaces the eight per-source maps and lists in
[manager.ts](../../src/connectors/manager.ts).

- **No lazy state.** A source with no connection connects on demand.
  `lazy` only decides whether a background connect starts. A failed IAM
  refresh just drops the connection.
- **Replacing a source replaces its object.** Work that finishes late
  still holds the detached object and cannot disturb the live one. Two
  guards remain, and neither needs more state:
  - A queued connect checks that its source is still live before it
    starts. Otherwise a source replaced twice in a row would log in, open
    its tunnel and run its `init_script` for settings already gone, and
    delay the connect that matters.
  - A connect that finishes after its source was detached closes what it
    opened.
- **IAM token sharing stays.** `pendingIamTokens` shares a running
  credential helper between attempts for the same settings object. A
  helper can outlive the attempt that started it.
- **One promise chain per source ID** orders closes and connects across
  replacements. Each waits at most 30 seconds for the one before it, then
  proceeds. Past that, old and new connections can exist together. For a
  DuckDB file the new open can then fail on the file lock, and the next
  call tries again.

## What changes for existing deployments

- A changed source that cannot connect is down until the file is fixed.
  Each call to it is a login attempt, which matters where repeated
  failures lock an account.
- A new source that cannot connect is listed, and its tools return the
  connection error. Today it is skipped.
- Files that could not register are rejected at startup and reload.
- Stdio follows the file without a restart.
- A call waiting to connect while its own tool or source is edited gets a
  configuration-changed error.

Unchanged:

- A source that cannot connect still stops startup, unless it is `lazy`.
- The file watcher and its debounce.
- An in-memory database loses its data when its settings change. The
  exception stays: an in-memory DuckDB database that is already open keeps
  its object, connection and data when only its `tools_read_only` mark
  changes. One that is still opening is replaced: it holds no data, and
  kept it would retry a failed open under the old mark.
- What a driver does to a statement running on a connection being closed.

## Implementation

1. **Configuration object.** `prepareConfig(file, live)` returns a
   `Config` or throws. It reuses the live objects for unchanged sources
   and tools. Startup calls it with no live configuration.
   [tools/index.ts](../../src/tools/index.ts) splits into building a
   definition and registering it, and the registry keeps the definitions.
2. **Source state.** The manager holds `Source` objects. `lazySources`,
   the pending maps and the identity helpers go.
3. **Checks.** `runToolRequest` in
   [tool-handler-helpers.ts](../../src/utils/tool-handler-helpers.ts)
   makes the identity check before and after connecting. Handlers take
   `readonly` and `max_rows` from their tool object and stop reading the
   registry.
4. **Publish.** One function assigns the configuration, queues the closes,
   re-registers stdio tools from the handles
   [server.ts](../../src/server.ts) keeps, and starts the background
   connects.
5. **Watcher.** It watches, debounces and calls a synchronous reload:
   prepare, then publish. `isReloading`, `reloadPending`,
   `lastGoodSources`, `lastGoodTools`, `initialTools`, `applySourceDiff`
   and `selectTools` are deleted. The rename and symlink handling stays.
6. **Docs.** A new `docs/docs/config/hot-reload.mdx`, listed in
   [docs.json](../docs.json) after `toml`. The Hot Reload heading stays in
   [toml.mdx](../docs/config/toml.mdx) as two sentences and a link, so its
   anchor keeps working. Update `CLAUDE.md`.

The result should be less code than today's reload.

## Verification

- An invalid file changes nothing: same source objects, connections and
  stdio tools. Four files that pass the loader and registry today must be
  rejected at startup and at reload:
  - sources `sales-eu` and `sales_eu`, which both expose
    `execute_sql_sales_eu`,
  - a custom tool named `constructor`,
  - a source with `description = 123`,
  - a MySQL source with no `password`.
- A tool-only edit keeps every connection. One that sets or clears
  `tools_read_only` on a file-backed SQLite or DuckDB source reopens it.
- A changed source that cannot connect returns its error per call, other
  sources answer, and a corrected file recovers it.
- A call to a removed tool on a `lazy` source opens no connection.
- A call waiting to connect when its tool or source is edited is refused,
  and a retry succeeds. One untouched by the reload runs. One past the
  second check finishes. Hold a test connector's connect open for these:
  SQLite runs on the event loop's thread, so a slow query races nothing.
- A call that passes an argument the old schema lacks, across a reload
  that adds it with a default, is refused.
- Over stdio, end to end: the new tool list, an unknown removed tool, an
  edited custom tool's new parameters and SQL, and one notice per reload
  for the clients that receive it.
- Three reloads in a row that change one source while it connects keep one
  connection, for the last file. No two connects overlap unless one
  outlasts the 30 seconds.
- A source replaced twice while the first close is pending: the connect
  for the middle settings never starts.
- Going from one source to two renames the built-in tools and keeps the
  first source's connection.
- The existing tests for a shared IAM credential helper and for the
  in-memory DuckDB mark still pass.
- A close that hangs lets the next connect start after 30 seconds.

## Checked by hand

On 2.7.1, 2026-12-25, with the server on HTTP, one PostgreSQL 17 source and
one file-backed DuckDB source in the same file.

- **A wrong PostgreSQL password.** The three log lines above appeared as
  written. Two calls each made one more login attempt and returned
  `AUTH_FAILED`. The DuckDB source kept answering. Restoring the password
  logged `source 'production' connected.` and the next call ran.
- **A file-backed DuckDB source.** Three edits reopened it: `READ_ONLY`
  when all its tools became read-only, read-write when one became writable
  again, and once for a changed source setting. Five more source edits
  followed, 600 ms apart, with a query after each. Every reload ended in
  `connected.` and every query answered. Rows written before a reopen were
  there after it. No lock error was logged.
- **Not checked.** Whether an MCP client over stdio shows the new tool list
  without a restart. `stdio-reload.integration.test.ts` shows the server
  sends the notice. Which clients act on it is open.

The first check also showed a noisy log on 2.7.1. The PostgreSQL connector
printed its own `Failed to connect to PostgreSQL database:` with the
driver's whole error object, before the reload's lines and again on every
call to the source. MySQL, MariaDB and SQLite did the same, and the other
engines logged nothing for a call's failed connect.

Fixed since. Connectors no longer log a failed connect. The manager opens
every connection in one function, `connectSource`, and writes one line when
that fails, the same for every engine and for startup, a reload, a tool
call and an IAM token refresh: `Source 'production' failed to connect:
<what the driver said>`. On 2.7.1 the reload's line began `Config reload:
source 'production' failed to connect:`. The caller adds one line of its
own where it has something to add. Startup says it will not start, and a
reload says the source is tried again by its next call.

## Deferred

- Letting running calls finish before a replaced connection closes.
- A `SIGHUP` trigger and a `--validate` flag.
- A file read half-written. One cut off before its `[[tools]]` is still
  valid TOML and gives a source the default, writable tools. Not
  reproduced. Renaming a new file over the old one avoids it.
- Starting with an unreachable source.
- Running old and new connections side by side.
