# Redis support

**Design, 2026-12-24, revised the same day after [review](#review).
Implemented as designed, with the differences listed under
[As built](#as-built).** This adds DBHub's second non-SQL connector, after
[MongoDB](2026-12-24-mongodb-support-design.md), and no new tool. Existing
sources and configurations keep their current behavior.

## Goal

Let an agent inspect and debug an application's Redis through the same
server, TOML file and HTTP deployment it already uses for that application's
SQL database, with the same two-tools-per-source footprint.

**Use case (decided 2026-12-24): inspect and debug only.** Redis is the
cache, queue or session store next to a database DBHub already serves, and
the agent answers questions about what is in it. Two other uses are out of
scope, because Redis ships a server built for each:

- **Redis as the agent's own memory.** This is what
  [mcp-redis](https://github.com/redis/mcp-redis) is announced for: sessions,
  conversation history, caching, vector search for RAG. Its README's example
  prompts are all writes.
- **Retrieval over a search index.** This is RedisVL MCP, which binds to one
  existing index.

**v1 is read-only (decided 2026-12-24, after review).** A Redis source has
no write mode. See [Read-only mode](#read-only-mode).

**Scope of v1.** The MongoDB rule applies unchanged: v1 holds only what
Redis support cannot do without. Remove the item and Redis either does not
work through DBHub or gives wrong answers. What Redis works without, and
what would improve every engine, is listed under [Deferred](#deferred).

## What the vendor server does, and what we take from it

Studied at commit `4171db8` of the local checkout, with its issue tracker.

| Vendor server | DBHub |
| --- | --- |
| 54 tools, one per operation (`hset`, `lrange`, `xadd`, ...), each with its own argument types | One tool that takes the command's argument list. See [Query surface](#query-surface) |
| Per-tool wrappers re-type arguments and re-word replies. A large share of its bug reports are of this kind: numbers and JSON-looking strings rejected (#12, #16, #237, #241), an empty range reported as a missing key (#192, #245, #249) | Nothing to wrap. Arguments go to the server as written and the reply comes back as sent |
| No read of a TTL in any tool description, so a model asked when a key expires called `expire` with 0 and deleted it (#195) | The read list covers `TTL` and `TYPE` from the start, and no write can run |
| `MCP_REDIS_ALLOWED_TOOLS` hides tools. With `hdel` hidden, an agent removed a hash field through `hgetall`, `delete` and `hset` (#218). The maintainers' answer is a Redis ACL user | Only commands on a read list run, and the docs pair that with an ACL user |
| `scan_keys` and `scan_all_keys`, with a cursor contract that broke on Redis Cluster (#215) | `SCAN` through the command tool, and a namespace overview in `search_objects`. Cluster is deferred |
| One logical database per server process, from the URL. Runtime `SELECT` declined (#19, #90) | The same, and for the same reason. Several databases are several sources |
| SSH tunnels declined (#31). Pub/sub subscriptions, vector index creation, a docs-search tool, Entra ID sign-in | Skip in v1 |

The vendor code is MIT. This design reuses ideas, not source.

## Query surface

A Redis source gets `execute_command`, the tool a MongoDB source has. Its
`command` is the argument list, as `redis-cli` would receive it:

```json
{ "command": ["HGETALL", "user:1"] }
```

```json
{ "command": ["SCAN", "0", "MATCH", "session:*", "COUNT", "200"] }
```

Each argument is a string, or an integer within ±2<sup>53</sup> that is sent
as its decimal text. Any other number is rejected with a message to pass it
as a string. JSON parsing has rounded it before the tool sees it:
`9007199254740993` arrives as `9007199254740992` and `1.10` as `1.1`, and
`GET` with the rounded text reads another key.

One call runs one command. Multi-source configurations name the tool
`execute_command_{source_id}`, as today.

Decided 2026-12-24: the argument list, over the alternatives.

- **Per-operation tools** (the vendor design) are the source of the wrapper
  bugs in the table above, and multiply by the number of sources.
- **A command string** (`HGETALL user:1`) reads naturally but needs
  `redis-cli`'s quoting rules re-implemented, and a value with a space or a
  quote in it becomes a parsing question.
- **The argument list** is already JSON, so nothing is parsed. The command
  name is its first element, which is what the server dispatches on, so the
  read-only decision reads the same value the server will.

The tool name is shared and the schema is not. A tool is registered per
source, so a MongoDB source's `command` stays a document and a Redis
source's is an array.

### Results

One command, so one reply, in a flat payload:

```json
{ "result": { "name": "ada", "age": "36" }, "source_id": "cache" }
```

`max_rows` applies to the commands whose reply is one list of elements:
`HGETALL`, `HKEYS`, `HVALS`, `LRANGE`, `SMEMBERS`, `ZRANGE`, `XRANGE`,
`XREVRANGE` and `SLOWLOG GET`. That list is trimmed to `max_rows` elements,
or that map to `max_rows` fields, with `"truncated": true`. Every other
reply is returned whole. The server has already sent the whole reply by
then, so the cap bounds what the agent reads and not what Redis does.

The four scan commands are never trimmed. Their reply is a cursor and a
batch, and a caller that advances the cursor after a trimmed batch would
skip entries without knowing it. Their `COUNT` is a hint and not a limit.
Measured on 8.12.2: `HSCAN ... COUNT 1` returned all 200 fields of a small
hash in one batch, and one field of a 2,000-field hash. The tool description
says so, and tells agents to use the scan commands and ranges.

Values follow the [Value Formats](../docs/tools/execute-sql.mdx) contract
the SQL engines use. The connection speaks RESP3, so replies are typed:

| Reply | Returned as |
| --- | --- |
| String, valid UTF-8 | A JSON string |
| String, not valid UTF-8 | `0x`-prefixed hex |
| Integer within ±2<sup>53</sup> | A JSON number |
| Integer beyond ±2<sup>53</sup> | A string with every digit |
| Double | A JSON number |
| Null | `null` |
| Array, set | A JSON array |
| Map (`HGETALL`, `XINFO`), every name valid UTF-8 | A JSON object |
| Map with a name that is not valid UTF-8 | A JSON array of names and values, as Redis sent them |

The client's defaults give three of these rows wrong. Measured on
`@redis/client` 6.4.0:

- An integer reply arrives as a JavaScript number with no range check.
- A value holding the bytes `ff 00 48` arrives as a string with a
  replacement character in it.
- A map arrives as an object whose keys were decoded the same way. Two hash
  fields named with the single bytes `fe` and `ff` both became the
  replacement character, and `HGETALL` returned one field for the two.

With a type mapping of blob strings to `Buffer`, numbers to `String` and
maps to `Array`, all three arrive exact. A map then comes as a flat list of
names and values, and the connector builds the object itself. It does so
only when every name is valid UTF-8. Otherwise it returns the list, each
element converted by the string rows, because an object could not keep a
field named with the byte `ff` apart from one named with the text `0xff`.

A stored text value that happens to begin with `0x` is indistinguishable
from hex in the output. The docs page says so.

`JSON.GET` replies with the document as JSON text, and the connector passes
that text through as a string without parsing it. A number in it beyond
±2<sup>53</sup> therefore keeps every digit (measured with
`9007199254740993`). `INFO` is likewise one string of `name:value` lines.

An argument cannot carry bytes that are not UTF-8 in v1. Reading does not
need it. See [Deferred](#deferred).

### No timeout in v1

Redis has no per-command time limit, and it runs commands one at a time.
Measured on 8.12.2: the client's `abortSignal` has no effect once a command
is sent (a 1.45 s command given a 300 ms abort completed after 1.47 s), and
a `PING` on a second connection waited 1.3 s behind it. So a deadline can
only abandon the reply, never stop the work.

v1 has no client-side deadline, as MongoDB's v1 has none. `query_timeout` on
a Redis source is rejected at load with that explanation: accepting and
ignoring it would promise a limit that is not there.

## Read-only mode

`execute_command` on a Redis source runs the commands on its read list and
nothing else (decided 2026-12-24, after review). There is no write mode in
v1, so `readonly` has nothing to switch: the handler never reads it, and the
loader accepts it in either value without effect. A configuration that sets
`readonly = true` on every execute tool keeps working, and one that sets
`false` learns from the first refused write that Redis has no write mode.
The one thing that must not follow the setting is the tool's label. See
step 5 of [Implementation](#implementation). Two reasons for no write mode:

- **The default would be wrong for the use case.** Every other engine's
  execute tool is writable unless configured otherwise. A Redis source given
  only a DSN would inherit that, and with ordinary application credentials
  an inspection tool would reach `FLUSHALL`.
- **A write mode needs a second list, and the first draft got it wrong.** A
  source holds one connection, so a writable tool must refuse every command
  that changes that connection's state or holds it. The draft listed
  eleven state commands, six that turn the connection into a stream and ten
  blocking ones. Review found five it missed. `UNSUBSCRIBE`, `PUNSUBSCRIBE`
  and `SUNSUBSCRIBE` are acknowledged as pub/sub messages, not replies.
  Measured: after `UNSUBSCRIBE test` on the command connection, neither it
  nor the two `PING`s that followed returned. `BLMOVEM` and `BZMOVE` are
  blocking commands the draft did not name. An allowlist has no such list
  to keep complete: nothing on it subscribes, blocks or changes connection
  state.

A new `src/utils/redis-command-policy.ts` classifies a command by its name,
compared without case. `XINFO`, `OBJECT`, `MEMORY` and `SLOWLOG` hold
subcommands, so for those the subcommand is part of the name: `SLOWLOG GET`
is a read, and `SLOWLOG RESET` and `MEMORY PURGE` are not. The class feeds
the same [access policy](../../src/utils/sql-access-policy.ts) the other
engines use, compiled as it is for `readonly = true`.

| Class | Commands |
| --- | --- |
| `read` | Keyspace: `SCAN`, `TYPE`, `TTL`, `PTTL`, `EXISTS`, `DBSIZE` |
| | Strings: `GET`, `MGET`, `STRLEN`, `GETRANGE` |
| | Hashes: `HGET`, `HMGET`, `HGETALL`, `HKEYS`, `HVALS`, `HLEN`, `HEXISTS`, `HSCAN` |
| | Lists: `LRANGE`, `LLEN`, `LINDEX` |
| | Sets: `SMEMBERS`, `SCARD`, `SISMEMBER`, `SSCAN` |
| | Sorted sets: `ZRANGE`, `ZCARD`, `ZSCORE`, `ZRANK`, `ZCOUNT`, `ZSCAN` |
| | Streams: `XRANGE`, `XREVRANGE`, `XLEN`, `XPENDING`, `XINFO STREAM`, `XINFO GROUPS`, `XINFO CONSUMERS` |
| | JSON documents: `JSON.GET`, `JSON.MGET`, `JSON.TYPE`, `JSON.OBJKEYS`, `JSON.OBJLEN`, `JSON.ARRLEN`, `JSON.STRLEN` |
| | One key's cost: `MEMORY USAGE`, `OBJECT ENCODING`, `OBJECT IDLETIME`, `OBJECT FREQ` |
| | Server: `INFO`, `SLOWLOG GET`, `SLOWLOG LEN` |
| `unknown` | Everything else |

A command off the list is refused as `READONLY_VIOLATION`. The message
carries the list and says a Redis source has no write mode. The list is 52
commands in three parts (decided 2026-12-24):

- **Reading the six core types.** Without these Redis cannot be inspected.
- **Reading JSON documents.** Redis 8 bundles the JSON type, so
  `search_objects` lists a JSON namespace whether or not the tool can read
  it. Without these reads it would show keys the tool cannot open.
- **Memory and slowness.** The use case is debugging, and the data reads
  cannot say why a server is full or slow. `INFO` answers the first with
  `MEMORY USAGE` for a single key, and `SLOWLOG GET` answers the second.
  MongoDB's v1 left `serverStatus` out because its reply is over 100 KB;
  `INFO` measured 7 KB by default and 9.5 KB with every section.

More are one line each when someone asks. See [Deferred](#deferred).

The list is written by hand because the server's own flags cannot stand in
for it. Measured on 8.12.2, which reports 670 commands and subcommands:

- 273 carry `readonly`. Among them are `KEYS`, the blocking `XREAD`,
  `EVAL_RO`, and module commands with side effects, such as `CF.COMPACT`
  and `_FT.DEBUG GC_FORCEINVOKE`.
- 177 carry neither `readonly` nor `write`. That group holds `INFO` and
  `SLOWLOG GET` beside `SHUTDOWN`, `CONFIG SET` and `REPLICAOF`.

The flags are still useful as a check. An integration test reads the live
server's command table and fails if a command on the read list is missing
from it, is flagged `write`, `blocking` or `pubsub`, or lacks the `readonly`
flag without being one of three the test names: `INFO`, which has neither
flag, and `SLOWLOG GET` and `SLOWLOG LEN`, which are flagged `admin`. All 52
pass today.

Redis has no session-level read-only switch, so there is no engine backstop
behind the classifier. One candidate was tested and rejected: running each
command as `EVAL_RO "return redis.call(unpack(ARGV))"` does make the server
refuse writes, but Lua drops everything after a nil, so `MGET` with one
missing key among three returned one value.

The docs tell operators to pair the tool with an ACL user:

```
ACL SETUSER inspector on >password ~* +@read -@dangerous +info
```

By the server's command table, 49 of the 52 are in `@read` and none of
those is in `@dangerous`. `INFO` is in `@dangerous`, so the rule adds it by
name. Two more are added when they apply:

- **`+select`**, when the DSN names a database other than 0. The client
  sends `SELECT` only then. Measured with the rule above: `/0` connects, and
  `/1` fails with `NOPERM` until `+select` is added.
- **`+slowlog|get +slowlog|len`**, for the slow log.

Measured with that user: the connection opens, a read of each group in the
table runs, and `SET`, `JSON.SET`, `KEYS`, `CONFIG GET` and `CLIENT LIST`
are refused by the server.

`SLOWLOG GET` is server-wide. It returns the arguments of every client's
slow commands, in every logical database, which can include stored values.
Measured: a user connected to database 1 read the key and value of a `SET`
run in database 0. It is the one command on the list that shows another
database's data. `INFO` also looks past the source's database, but at
statistics: its keyspace section lists every database's key count. It stays
on the list (decided 2026-12-24), the docs
page says what it shows, and the ACL rule is where an operator leaves it
out. A setting in DBHub to turn it on is [deferred](#deferred).

## Schema exploration

Redis has no tables. `search_objects` shows key namespaces in their place
(decided 2026-12-24), through the existing introspection methods.

| `search_objects` | Redis | Source |
| --- | --- | --- |
| `schema` | The source's logical database, named by its number | The DSN |
| `table` | Key namespace: keys of one shape, named like `user:{id}` or `app:cache:session:{id}` | Sampled, see below |
| `column` | Hash field | Sampled, see below |
| Row count | Keys in the namespace | Counted or estimated, see below |
| `view`, `index`, `procedure`, `function` | None | Empty result |

Namespaces come from one sample per call:

1. `SCAN` from cursor 0 with `COUNT 1000`, until 10,000 distinct keys are
   read, the cursor returns to 0, or 5 seconds pass. Never `KEYS`. `SCAN`
   may return a key twice, so keys are deduplicated before anything is
   counted.
2. `TYPE` for each sampled key, sent as one batch per `SCAN` reply.
3. Each key is split on `:`. A segment becomes `{id}` when it looks like an
   identifier (digits only, a UUID, or 16 or more hex characters), or when
   more than 20 distinct values follow the same prefix. Keys that end up
   with the same shape form a namespace. A key with no `{id}` in its shape
   is listed under its own name.

A namespace name is a label for a group DBHub inferred. It is not a `SCAN`
pattern. `{id}` stands for exactly one segment, and a glob `*` does not:
among `user:1`, `user:settings` and `user:1:events`, the namespace
`user:{id}` holds one key, while `SCAN MATCH user:*` returns all three. So
each namespace's summary carries one sampled key, which the agent can read
as it is.

`SCAN` walks the server's hash table, where a key's position depends on a
hash of its name, so the first 10,000 keys are a fair sample of the
namespaces. A namespace's key count is one of two kinds, and the summary's
comment says which:

- **Counted**, when the cursor returned to 0. Every key present throughout
  the scan was seen. A key written or deleted while it ran may be missed,
  which is all `SCAN` promises.
- **Estimated**, otherwise: the namespace's share of the sample scaled to
  `DBSIZE`.

The comment also carries the types seen and the example key:
`hash; e.g. user:1; estimated from 10,000 of 1,200,000 keys`.

Fields come from up to 100 sampled hash keys of the namespace, one `HSCAN`
call each. A small hash returns every field in that call and a large one
returns a part (see [Results](#results)), so the list can miss fields, and
it cannot say which keys lack one. Each distinct field is a `TableColumn`
with `data_type` `string`, which is what Redis stores, and `is_nullable`
`YES`, since no hash field is required. A namespace of another type lists
no fields. That includes JSON documents, whose type Redis reports as
`ReJSON-RL`: `JSON.OBJKEYS` and `JSON.GET` read one, and inferring paths
across a namespace is deferred.

The connector keeps the latest sample for 30 seconds. One `search_objects`
call asks for names, then counts, then fields, and they must describe the
same namespaces.

The response carries a `note` that namespaces, estimated counts and fields
are inferred from a sample, and that a namespace name is not a pattern.

A sample that fails is an error, not an empty result. `search_objects`
skips a schema it cannot read, which suits an engine with many. Redis has
one, so a user who may not run `SCAN` would see a successful response with
no results, and an agent would take the database for empty. For a Redis
source the handler returns the error.

## Configuration

```toml
[[sources]]
id = "cache"
dsn = "rediss://inspector:${REDIS_PASSWORD}@cache.example.com:6379/0"

[[tools]]
name = "execute_command"
source = "cache"
max_rows = 200

[[tools]]
name = "search_objects"
source = "cache"
```

A source with no `[[tools]]` entries gets `execute_command` and
`search_objects`. Both are read-only on a Redis source with or without an
entry. `--dsn redis://...` and `DB_TYPE=redis` work as for other engines.

The DSN is `redis://` or, for TLS, `rediss://`: an optional ACL user and
password, host, port (default 6379) and the logical database as the path
(default 0). Both are ordinary URLs, so [SafeURL](../../src/utils/safe-url.ts)
reads them. `sslmode` is rejected with a pointer to `rediss://`, as it is
rejected for MongoDB. The field form (`type = "redis"`, `host`, `port`,
`database`, `user`, `password`) builds the same DSN; only `host` is
required.

A source is one logical database. An application that uses several gets one
source per database, and tool-name routing tells them apart.

### Connecting

A connection is one attempt with one deadline. `lazy` works as elsewhere.

- **One attempt.** The client's own reconnection is switched off
  (`reconnectStrategy: false`). Measured with the default strategy and a
  user who may not `SELECT` the DSN's database: the client retried the same
  `NOPERM` five times in 1.5 s and `connect()` had still not settled. With
  reconnection off, that `NOPERM` was reported in 3 ms and a wrong password
  in 2 ms.
- **One deadline.** The connector runs its own timer around `connect()`,
  set to `connection_timeout`, or to 5 seconds without one, which is the
  client's default for the socket. The client's `connectTimeout` covers the
  TCP connect only. Measured with reconnection off and a 300 ms timeout: an
  unreachable address failed at 302 ms, and a server that accepted the
  connection and never answered left `connect()` pending after 3 s.

DBHub [connects eager sources one after another](../../src/connectors/manager.ts)
and stops at the first that fails, so without both, one Redis source could
hold startup open with no error to read.

The connector keeps the attempt in flight as one promise. Calls that arrive
meanwhile wait on it, so they share its deadline and its mode check.
Measured without that: two calls that each connected a client that was not
ready gave `PONG` and "Socket already opened".

A connection that drops leaves the client closed, and the next tool call
connects again, once. Measured: after the server killed the connection, the
next command failed at once with "The client is closed", and `connect()` on
the same client then succeeded.

During the handshake the connector reads the `mode` field of the `HELLO`
reply and refuses `cluster` and `sentinel`, naming the mode. Without the
check a cluster node would answer `search_objects` with its own share of the
keys and present it as the whole. `INFO` would say the same, but an ACL
user may not be allowed to run it.

The connection is RESP3, which needs Redis 6 or later. An older server
fails at the handshake, and the error says so.

### What the loader rejects

Each with a message naming the alternative:

- `execute_sql`, `explain_sql`, `health_check` and custom tools on a Redis
  source.
- Source options that belong to other engines: `query_timeout` (see
  [No timeout in v1](#no-timeout-in-v1)), `init_script`, `search_path`,
  `session`, `timezone`, `charset`, `collation`.
- An SSH tunnel, as for MongoDB and DuckDB. `ConnectorManager` refuses
  `--dsn` with `--ssh-host` the same way.

## Implementation

1. **Types.** In [interface.ts](../../src/connectors/interface.ts),
   `ConnectorType` gains `"redis"`, and a `CommandConnectorType`
   (`"mongodb" | "redis"`) names the engines that take commands.
   `DocumentConnector` becomes `CommandConnector`, with
   `executeCommand(command: unknown, options)`. Tables for every engine
   (`AUTH_CODES`, default ports) gain a `redis` entry, so a missing one
   fails `pnpm run typecheck`.
2. **Command engines.** [execute-command.ts](../../src/tools/execute-command.ts)
   imports MongoDB's policy directly today. Move what differs by engine into
   a table keyed by `CommandConnectorType`: the input schema, the check for
   input refused in every mode (MongoDB's; Redis has none), the classifier,
   the read list for the error message, whether the engine has a write mode,
   the trace description and the usage text. The handler and
   `getExecuteCommandMetadata` read the table. No MongoDB behavior changes.
3. **Connector.** `src/connectors/redis/index.ts` on `@redis/client` as an
   optional dependency, registered in the lazy loader table in
   [index.ts](../../src/index.ts) with schemes `redis` and `rediss`. One
   client per source, named [`dbhub/<version>`](../../src/utils/app-identity.ts),
   opened as [Connecting](#connecting) describes. `executeSQL` throws.
4. **Policy.** `redis-command-policy.ts` as above, with a matrix test: one
   row per read command, and one per way around (mixed case, a subcommand
   off the list such as `SLOWLOG RESET`, `MEMORY PURGE` or `OBJECT HELP`, a
   bare `SLOWLOG`, an unknown command, an empty list). One more row for each
   command the first draft's denylist named or missed, all refused as off
   the list.
5. **The read-only label.** `execute_command` takes its `readOnlyHint`
   annotation and its workbench badge from the `readonly` setting
   ([tool-metadata.ts](../../src/utils/tool-metadata.ts)). Left alone, a
   Redis source without `readonly = true` would advertise a tool that cannot
   write as one that can, and clients that ask before calling a writing tool
   would ask before every read. For a Redis source both report read-only
   whatever the setting says.
6. **Namespaces.** `src/connectors/redis/namespace-sample.ts` holds the
   grouping as a pure function over sampled keys, so it is tested without a
   server. For a Redis source `search_objects` adds the `note` and returns
   a failed sample as an error where it skips a schema today.
7. **Trace.** `/api/requests` records the command name and, for a command on
   the read list, its first argument (a key, a cursor or a subcommand). A
   refused command is recorded by name only, since an attempted `AUTH` or
   `SET` carries a secret or a value. A failure is recorded as its error
   prefix (`WRONGTYPE`, `NOPERM`), because the server's message can quote
   the arguments.
8. **Loader, errors and logs.** `redis` in the type lists of
   [toml-loader.ts](../../src/config/toml-loader.ts) and
   [env.ts](../../src/config/env.ts), with the rejections above.
   `WRONGPASS`, `NOAUTH` and `NOPERM` as `AUTH_FAILED` in
   [error-classifier.ts](../../src/utils/error-classifier.ts), the client's
   connect and socket errors as connection failures, port 6379 in
   [dsn-obfuscate.ts](../../src/utils/dsn-obfuscate.ts).
9. **Workbench.** `redis` in the datasource type and logo list and in the
   source `type` enum of `src/api/openapi.yaml`. Running `execute_command`
   from the workbench stays deferred, as for MongoDB.
10. **Build.** `redis` in the chunk pattern of
    `scripts/smoke-test-build.mjs`. The driver is pure JavaScript with no
    dependencies, so the MCPB bundle carries it.
11. **Docs.** A Redis section in `docs/docs/tools/execute-command.mdx` with
    the read list, the value table, the ACL rule and what `SLOWLOG GET`
    shows; a `docs/docs/redis.mdx` page nested under Supported Databases;
    Redis sections in `toml.mdx`, `read-only-mode.mdx` and
    `search-objects.mdx`; `dbhub.toml.example`, the README database list and
    `CLAUDE.md`.

One deliverable. Steps 1 and 2 are a refactor with no behavior change and
can merge first.

### Driver

`@redis/client` 6.4.0: maintained by Redis, MIT, Node 20 or later, no
dependencies, 12 MB installed. The `redis` package wraps it with one package
per module's typed commands, which DBHub does not use since it sends
argument lists. Everything marked "measured" in this document was measured
against this client and Redis 8.12.2. `ioredis` 6.2.0 was not tried.

## Verification

- **Policy matrix**, as in step 4, and the live command-table check from
  [Read-only mode](#read-only-mode).
- **Integration**, `src/connectors/__tests__/redis.integration.test.ts` on a
  `redis:8` container, seeded through the client. Cover one read per group
  of the read list, a write refused with `readonly` unset, `true` and
  `false`, the tool advertised as read-only in all three, an unknown command
  refused, and `UNSUBSCRIBE` refused with the next command still answered.
- **Limits**: `max_rows` trims `HGETALL` and `LRANGE` with `truncated`, and
  leaves an `HSCAN` reply whole at `max_rows = 1`, cursor and batch both.
- **ACL user**: the same reads through a user created with the documented
  rule, a write the server itself refuses, and a nonzero database with and
  without `+select`.
- **Values**: `9007199254740993` read back with every digit as an integer
  reply and inside a `JSON.GET` document, a value that is not UTF-8 as hex,
  `MGET` with a missing key as `null` in place, `HGETALL` as an object, and
  `HGETALL` of a hash with a field named by the byte `ff` and one named by
  the text `0xff` returning both, as a list.
- **Arguments**: `["GET", 9007199254740993]` and `["ZCOUNT", "z", 1.5, 2]`
  rejected with the pass-it-as-a-string message, and the same values as
  strings accepted.
- **Connecting**: a wrong password, a user who may not `SELECT`, an
  unreachable address and a server that accepts and never answers each fail
  within the timeout, once, with the cause in the error; a call after a
  dropped connection succeeds, and so do two made at once; a cluster-mode
  server is refused.
- **Namespaces**: the grouping function on keys with numeric, UUID and named
  segments, a prefix with more than 20 values, keys without `:`, a key
  given twice, and the `user:1`, `user:settings`, `user:1:events` case.
  Against a server: a database smaller than the sample reports counted
  totals, a larger one reports estimates within a stated margin of the
  seeded truth, and every listed field is nullable. An empty database
  returns no results, and a user who may not `SCAN` returns an error.
- **Trace**: a refused `SET` and a failed read leave no value and no message
  in `/api/requests`.
- **Loader**: each rejection above with its message, and DSN redaction for
  `redis://` and `rediss://`.
- `builtin-tool-table.integration.test.ts`, `pnpm test:build` and
  `pnpm run test:mcpb`, which must still report no connector skipped.
- MongoDB's existing tests pass unchanged after step 2.
- By hand: `search_objects`, an `HGETALL` and a refused `DEL` from Claude
  Code against a local container.

## As built

- **Maps.** A reply arrives as a flat list whether it was a map or an array,
  so the connector names the commands whose reply is a map: `HGETALL` and
  `XINFO STREAM`, and each element of `XINFO GROUPS` and `XINFO CONSUMERS`.
  A map nested elsewhere (`XINFO STREAM ... FULL`) stays the list Redis sent.
- **Doubles.** `inf`, `-inf` and `nan` are returned as those strings, since
  JSON has no number for them.
- **The mode check** sends `HELLO` with no arguments after connecting. The
  client does not expose its handshake reply.
- **The ACL rule** also takes `+hello`. Redis 6.0 refuses the mode check
  without it; Redis 8 allows `HELLO` either way.
- **Keys and fields that are not UTF-8** are told apart and read by their
  bytes. The hex they are shown as is display only: an example key is a text
  key when the namespace has one, and a binary field's name takes a suffix
  when a text field already has it.
- **A stale sample.** A sampled hash that has become another type is left
  out of the field sample, and searches that begin afterwards take a new
  sample. Each `search_objects` call reads through its own view of the
  connector (`beginSearch`), which keeps the sample of its first lookup, so
  another search or the sample's age cannot change it midway.
- **Valkey** works through the connector as it is and is listed as a
  compatible database. The Redis integration suite, run unchanged against
  Valkey 8.1 with the JSON module, passed apart from one fixture that starts
  a cluster with a Redis 8 flag. It is not run in CI.
- **Error names.** Every error class of the client reports the name
  `Error`, so the connector gives a failure its class name before the
  classifier and the trace read it.
- **`health_check`** is rejected at load, as the design says. Other engines
  without it report `UNSUPPORTED` at call time.
- **Docs.** Redis is a section of the Supported Databases page, as MongoDB
  is, and not a page of its own.

## Review

Reviewed 2026-12-24 at commit `572f203`. Each finding was reproduced on
Redis 8.12.2 and `@redis/client` 6.4.0 before the design changed.

| Finding | Change |
| --- | --- |
| The draft's list of commands refused in every mode missed the three unsubscribe commands, which break the shared connection, and two blocking commands | No write mode, so no such list. See [Read-only mode](#read-only-mode) |
| A source given only a DSN was writable, as every other engine's is | The tool is read-only whatever the configuration says |
| The ACL rule lacked `+select`, and the client retried a permanent failure without end | `+select` documented; one bounded attempt. See [Connecting](#connecting) |
| `COUNT` was treated as a limit, and `max_rows` would have cut a scan reply's batch | Scan replies are never trimmed, and `max_rows` names the commands it applies to. See [Results](#results) |
| A namespace named `user:*` counted one key where the same text as a `SCAN` pattern matches three; `SCAN` repeats keys; one `HSCAN` batch cannot show a field is absent | `{id}` names, an example key, deduplicated samples, "counted" in place of "exact", every field nullable. See [Schema exploration](#schema-exploration) |
| Map keys that are not UTF-8 collided | Maps are read as arrays and converted by the connector. See [Results](#results) |

One suggestion was not taken as written. Review asked for `SLOWLOG GET` to
be opt-in. It stays on the read list, as decided earlier the same day, with
its reach across logical databases stated and the opt-in placed in the ACL
rule. A DBHub setting for it is deferred.

Reviewed again at commit `f069961`, with each finding reproduced the same
way and given the smallest change that fixes it.

| Finding | Change |
| --- | --- |
| A user who may not `SCAN` got a successful, empty `search_objects` response | A failed sample is an error. See [Schema exploration](#schema-exploration) |
| Two calls reconnecting at once: one failed with "Socket already opened" | One in-flight connect per connector. See [Connecting](#connecting) |
| A field named by the byte `ff` and one named by the text `0xff` became the same object key | A map with a name that is not UTF-8 is returned as a list. See [Results](#results) |
| `["GET", 9007199254740993]` read key `9007199254740992` | Numbers are integers within ±2<sup>53</sup>; anything else is passed as a string. See [Query surface](#query-surface) |
| "`SLOWLOG GET` alone reaches past the source's database" was wrong: `INFO` lists other databases' key counts | Statement corrected |

Not taken: rejecting `readonly = false` at load. The setting is accepted
without effect, as decided after the first review. A configuration that
says `false` has asked for writes, so getting them when a write mode ships
is what it says.

## Deferred

Left out of v1 under the [scope rule](#goal).

Redis works without these:

- **A write mode**, turned on by `readonly = false`, so a v1 configuration
  that does not say so stays read-only when it arrives. Redis's default
  then differs from every other engine's, whose
  execute tool is writable unless told otherwise. It needs a complete list
  of commands to refuse on a shared connection. The live
  command table's `pubsub` and `blocking` flags give most of that list, and
  the state commands (`SELECT`, `AUTH`, `HELLO`, `RESET`, `QUIT`, `MULTI`
  and its companions, `CLIENT REPLY`) the rest.
- **Redis Cluster and Sentinel.** Cluster needs a scan per node and keys
  routed to their slots; mcp-redis#215 shows what the cursor has to carry.
- **A client-side deadline** for `query_timeout`: abandon the reply, drop
  the connection, and say the command may still be running.
- **`CLIENT NO-TOUCH ON` at connect** (Redis 7.2). Measured: a plain `GET`
  reset a key's idle time from 4 s to 0, and with it set the idle time
  stayed at 4. Without it, inspecting a cache changes what it evicts next.
- **More `read` commands**: `CLIENT LIST`, `LATENCY`, `MEMORY STATS`, the
  bitmap, HyperLogLog and geo reads, the remaining JSON reads, and the
  time-series reads. `CLIENT LIST` replies with one string that grows with
  the connections, about 420 bytes each (measured: 84,672 bytes for 201),
  and only its `TYPE` and `ID` filters narrow it; `INFO` already gives the
  counts and the memory clients hold. It fits once a response byte cap
  exists. The search reads (`FT.SEARCH`, `FT.AGGREGATE`) belong
  to the retrieval use case this design leaves out, and `FT.AGGREGATE` can
  open a cursor on the server. `CONFIG GET` and `ACL LIST` return passwords
  and need redaction first.
- **A setting that turns `SLOWLOG GET` on**, so a source's tool cannot read
  other databases' command arguments unless its operator asks for that.
- **A `database` argument** on `execute_command`, with a connection per
  logical database, and every non-empty database listed as a schema.
- **More in `search_objects`**: the share of keys with a TTL, field value
  types, which keys lack a field, JSON document paths (the MongoDB field
  sampler applies), stream entry fields, search indexes as `index`, Redis
  Functions as `function`.
- **`health_check`**, from `INFO`: memory against `maxmemory`, connected
  clients, evictions and the keyspace hit rate.
- **SSH tunnels.** A standalone Redis is one host and port, so a tunnel
  works in principle. It is untested, and it cannot serve a cluster.
- **Custom CA and client certificate options.** v1 verifies `rediss://`
  against the system trust store.
- **RESP2**, for Redis 5 and older (mcp-redis#149).
- **Binary arguments**, with a wrapper form for bytes that are not UTF-8.
- **A guard against reading a very large key** in one reply.
- **A bundle and plugin**, and running `execute_command` in the workbench,
  as for MongoDB.

These would serve every engine and are already listed in the
[MongoDB design](2026-12-24-mongodb-support-design.md#deferred): a response
byte cap, redaction in the request trace, and confirmation before
destructive commands.
