# Redis support: implementation plan

**Plan, 2026-12-24. Both pull requests are written: the refactor merged as
#635, and Redis follows it.** It carries out the
[Redis design](2026-12-24-redis-support-design.md) and decides nothing new.
Where the two disagree, the design is right and this file is the one to fix.

Two pull requests. The first is a refactor with no behavior change, so it
can merge on its own. The second is Redis, in the commit order below; each
commit leaves `pnpm run typecheck` and `pnpm test` passing.

## PR 1: command engines (no behavior change)

`execute_command` is written for MongoDB alone today. Three places assume
it, and Redis needs each to vary by engine:

- [execute-command.ts](../../src/tools/execute-command.ts) imports
  MongoDB's policy and returns MongoDB's payload (`rows`, `count`).
- `BUILTIN_TOOL_HANDLERS` in [tools/index.ts](../../src/tools/index.ts)
  holds one `inputSchema` per tool name. A Redis source's `command` is an
  array and a MongoDB source's is a document, so the schema has to be chosen
  per source when the tool is registered.
- `getExecuteCommandMetadata` in
  [tool-metadata.ts](../../src/utils/tool-metadata.ts) uses one usage text
  and one schema.

### 1. Types

In [interface.ts](../../src/connectors/interface.ts):

- `CommandConnectorType = "mongodb"` for now, and
  `ConnectorType = SqlConnectorType | CommandConnectorType`.
- Rename `DocumentConnector` to `CommandConnector` and
  `isDocumentConnector` to `isCommandConnector`. `id` becomes
  `CommandConnectorType`, and `executeCommand` takes `command: unknown`.
- `defaultBuiltinTools` in
  [builtin-tools.ts](../../src/tools/builtin-tools.ts) tests
  `isCommandConnectorType(sourceType)` in place of `=== "mongodb"`.

### 2. The engine table

A new `src/tools/command-engines.ts` exports
`COMMAND_ENGINES: Record<CommandConnectorType, CommandEngine>`. Keyed that
way, adding `"redis"` to the type in PR 2 fails typecheck until Redis has an
entry. One entry holds what differs by engine, and nothing else:

| Field | MongoDB's value (moved, not changed) |
| --- | --- |
| `schema` | Today's `executeCommandSchema` |
| `usage` | Today's `EXECUTE_COMMAND_USAGE` |
| `hasWriteMode` | `true` |
| `assertRunnable(args)` | `assertRunnableCommand` |
| `classify(args)` | `classifyCommand` |
| `denyMessage(args)` | The read list and the `$out`/`$where` sentence |
| `describe(args, database)` | `describeCommand` |
| `traceError(error)` | `traceSafeErrorMessage` |
| `run(connector, args, { maxRows })` | Calls `executeCommand`, returns `{ rows, count, truncated? }` |

The handler keeps its shape: describe, assert, connect, classify against
`policyFromReadonly`, run, add `source_id`. The engine is looked up from the
source's configured type before connecting (the trace description and
`assertRunnable` run before a lazy connection opens) and never from the
connector.

Registration and metadata pick `COMMAND_ENGINES[type].schema` for
`execute_command`. `BUILTIN_TOOL_HANDLERS` gains an optional
`inputSchemaFor(sourceType)` that only `execute_command` sets.

**Done when:** `execute-command.test.ts`, `mongodb-command-policy.test.ts`,
`mongodb.integration.test.ts`, `builtin-tool-table.integration.test.ts` and
`toml-loader-mongodb.test.ts` pass with no assertion edited (imports and the
renamed type aside), and the registered MongoDB tool's description and JSON
schema are byte-identical before and after.

## PR 2: Redis

### 3. Policy

`src/utils/redis-command-policy.ts`, pure, no driver import:

- `REDIS_READ_COMMANDS`: the 52 names from the design's table, upper case,
  subcommand included for `XINFO`, `OBJECT`, `MEMORY` and `SLOWLOG`.
- `redisCommandName(args)`: first argument upper-cased, joined with the
  second for those four. A bare `SLOWLOG` is its own name and off the list.
- `classifyRedisCommand(args)`: `read` or `unknown`.
- `assertRedisArguments(args)`: non-empty; the first is a string; each is a
  string or `Number.isSafeInteger`. Otherwise `CommandInputError` with the
  pass-it-as-a-string message.
- `describeRedisCommand(args)`: name, plus the first argument when the
  command is on the read list. `redisTraceError(error)`: the reply's leading
  upper-case word (`WRONGTYPE`, `NOPERM`), else the error's class name.
- `REDIS_ROW_CAPPED_COMMANDS`: the nine `max_rows` applies to.

Test: `src/utils/__tests__/redis-command-policy.test.ts`, the matrix from
step 4 of the design. One row per read command; mixed case; `SLOWLOG RESET`,
`MEMORY PURGE`, `OBJECT HELP`, bare `SLOWLOG`; an unknown command; an empty
list; and every command the first draft's denylist named or missed
(`KEYS`, `SELECT`, `AUTH`, `MULTI`, the subscribe and unsubscribe families,
the blocking commands including `BLMOVEM` and `BZMOVE`).

### 4. Types, loader, errors

- `CommandConnectorType` gains `"redis"`. Fill what typecheck then reports:
  `AUTH_CODES` (`WRONGPASS`, `NOAUTH`, `NOPERM`, matched on the reply's
  prefix), the default-port and scheme tables in
  [dsn-obfuscate.ts](../../src/utils/dsn-obfuscate.ts) (`redis` and `rediss`
  → `redis`, 6379), and the `COMMAND_ENGINES` entry (stubbed `run` until
  step 5).
- The client's connect and socket error classes in
  `NETWORK_ERROR_NAMES_BY_TYPE`
  ([error-classifier.ts](../../src/utils/error-classifier.ts)). Take the
  names from the installed client, not from memory.
- `redis` in the type lists: `SourceConfig.type`
  ([config.ts](../../src/types/config.ts)), `validTypes`
  ([toml-loader.ts](../../src/config/toml-loader.ts)), `supportedTypes` and
  the DSN builder and protocol switch in
  [env.ts](../../src/config/env.ts).
- Loader, in `toml-loader.ts`:
  - `validateToolFitsSource` handles any command engine: `execute_sql`,
    `explain_sql`, `health_check` and custom tools are rejected on Redis,
    each message naming `execute_command`.
  - `validateRedisSource` rejects `sslmode` (pointing at `rediss://`),
    `query_timeout` (with the design's explanation), `init_script` and
    `ssh_*`. Confirm that `search_path`, `session`, `timezone`, `charset`
    and `collation` are already refused by their own per-engine checks, as
    the MongoDB comment says, and add only what is not.
  - The field form builds `redis://[user[:password]@]host[:port][/database]`.
  - `readonly` on a Redis `execute_command` is accepted in either value.
- `ConnectorManager` refuses `--dsn redis://` with `--ssh-host`, beside the
  MongoDB check.

Tests: `src/config/__tests__/toml-loader-redis.test.ts` (each rejection with
its message, the field form, `readonly` true/false/unset all loading) and
rows in `error-classifier.test.ts` and the DSN obfuscation tests.

### 5. Connector

`@redis/client` as an optional dependency and `@testcontainers/redis` (or a
`GenericContainer` on `redis:8`) as a dev dependency.

`src/connectors/redis/index.ts`, registered in the loader table of
[index.ts](../../src/index.ts) with schemes `redis` and `rediss`:

- **Connect** as the design's [Connecting](2026-12-24-redis-support-design.md#connecting)
  section: RESP3, `reconnectStrategy: false`, client name `dbhub/<version>`,
  one timer around `connect()` (`connection_timeout`, default 5 s), one
  in-flight promise shared by concurrent callers, reconnect once on the next
  call after a drop.
- **Mode check**: refuse `cluster` and `sentinel` from the `HELLO` reply's
  `mode`. First thing to settle when starting this step: whether the client
  exposes its handshake reply. If not, send `HELLO` with no arguments after
  connecting and read `mode` from that, and confirm the documented ACL user
  may run it.
- **`executeCommand(args, { maxRows })`**: `sendCommand` with numbers as
  decimal text, under the type mapping the design measured (blob strings →
  `Buffer`, numbers → `String`, maps → `Array`).
- **`executeSQL`** throws.

`src/connectors/redis/reply.ts`, pure: converts a reply by the design's
value table (UTF-8 check, `0x` hex, ±2<sup>53</sup>, map → object only when
every name is UTF-8) and trims the nine capped commands to `maxRows`. Unit
test `src/connectors/__tests__/redis-reply.test.ts` covers each row of the
table, the `ff` / `0xff` field pair, and trimming of a list and of a map.

The `COMMAND_ENGINES.redis` entry: `hasWriteMode: false`, no
`assertRunnable` beyond `assertRedisArguments`, a `denyMessage` that carries
the read list and says a Redis source has no write mode, and a `run` that
returns `{ result, truncated? }`. The handler compiles the policy as for
`readonly = true` when `hasWriteMode` is false, without reading the setting.

### 6. The read-only label

In [tool-metadata.ts](../../src/utils/tool-metadata.ts), both places that
read `toolConfig.readonly` for `execute_command` (`getExecuteCommandMetadata`
and `buildBuiltinTool`) go through one helper,
`isExecuteCommandReadOnly(sourceType, toolConfig)`, true whenever the engine
has no write mode. That sets `readOnlyHint`, `destructiveHint`, the
`[READ-ONLY MODE]` note and the API's `readonly` field together. The
`max_rows` note says "elements" for Redis and names the nine commands.

### 7. Namespaces and `search_objects`

- `src/connectors/redis/namespace-sample.ts`, pure: keys and their types in,
  namespaces out (shape, types seen, example key, sampled count). Unit test
  `redis-namespace-sample.test.ts` with the cases the design's Verification
  section lists.
- The connector's introspection methods run the sample (`SCAN COUNT 1000`
  to 10,000 distinct keys, cursor 0 or 5 s; `TYPE` batched per reply; up to
  100 `HSCAN` calls per hash namespace) and keep it for 30 seconds. Counts
  are scaled to `DBSIZE` unless the cursor returned to 0, and the comment
  says which.
- [search-objects.ts](../../src/tools/search-objects.ts): the Redis `note`
  beside MongoDB's; the Redis sentence in `getSearchObjectsMetadata`; and
  the catch blocks that skip an unreadable schema rethrow for a Redis
  source. Find those blocks by test (a user who may not `SCAN` must get an
  error for every `object_type` and `detail_level`), not by reading.

### 8. Integration tests

`src/connectors/__tests__/redis.integration.test.ts` on `redis:8`, seeded
through the client. It covers the design's Verification list: reads per
group, refusal with `readonly` unset, `true` and `false`, the read-only
label in all three, `UNSUBSCRIBE` refused with the next command answered,
`max_rows` and the untrimmed `HSCAN`, the ACL user (with and without
`+select` on database 1), values, arguments, connecting (wrong password,
`NOPERM` on `SELECT`, unreachable, accepts-and-never-answers, drop then
call, two calls at once, a cluster-mode server), namespaces against a
database smaller and larger than the sample, and the trace for a refused
`SET` and a failed read.

The live command-table check goes here too: every name in
`REDIS_READ_COMMANDS` exists on the server, is not flagged `write`,
`blocking` or `pubsub`, and is flagged `readonly` unless it is `INFO`,
`SLOWLOG GET` or `SLOWLOG LEN`.

### 9. Workbench, build, docs

- `redis` in `DatabaseType` (`frontend/src/types/datasource.ts`), a logo in
  `frontend/src/lib/db-logos.ts`, the `type` enum in `src/api/openapi.yaml`
  and the regenerated `openapi.d.ts`.
- `redis` in the chunk pattern of `scripts/smoke-test-build.mjs`; `redis` in
  the `package.json` keywords. Run `pnpm test:build` and
  `pnpm run test:mcpb`, which must report no connector skipped.
- Docs, as step 11 of the design: `execute-command.mdx`, the Redis page
  under Supported Databases, `toml.mdx`, `read-only-mode.mdx`,
  `search-objects.mdx`, `dbhub.toml.example`, the README list and
  `CLAUDE.md`.
- The design's header changes from "Not implemented" to the release that
  ships it.

### By hand, before merging

`search_objects`, an `HGETALL` and a refused `DEL` from Claude Code against
a local container, once with the default user and once with the documented
ACL user.

## Not in this plan

Everything under the design's
[Deferred](2026-12-24-redis-support-design.md#deferred) heading. In
particular: no write mode, no `CLIENT NO-TOUCH`, no client-side deadline, no
Cluster or Sentinel, no `health_check`, no bundle or plugin configuration.
