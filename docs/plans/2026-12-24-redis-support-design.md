# Redis support

**Design, 2026-12-24. Not implemented.** This adds DBHub's second non-SQL
connector, after [MongoDB](2026-12-24-mongodb-support-design.md), and no new
tool. Existing sources and configurations keep their current behavior.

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
| No read of a TTL in any tool description, so a model asked when a key expires called `expire` with 0 and deleted it (#195) | The read list covers `TTL` and `TYPE` from the start |
| `MCP_REDIS_ALLOWED_TOOLS` hides tools. With `hdel` hidden, an agent removed a hash field through `hgetall`, `delete` and `hset` (#218). The maintainers' answer is a Redis ACL user | Read-only is decided per command, and the docs pair it with an ACL user |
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

Each argument is a string or a number; a number is sent as its decimal text.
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

`max_rows` trims a top-level array or map to that many elements and adds
`"truncated": true`. The server has already sent the whole reply by then, so
the cap bounds what the agent reads and not what Redis does. A `SCAN`-family
reply is a cursor and a batch, two elements, and is bounded by its own
`COUNT`. The tool description tells agents to use `SCAN`, `HSCAN`, `SSCAN`,
`ZSCAN` and ranges.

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
| Map (`HGETALL`, `XINFO`) | A JSON object |

The client's defaults give two of these rows wrong. Measured on
`@redis/client` 6.4.0: an integer reply arrives as a JavaScript number with
no range check, and a value holding the bytes `ff 00 48` arrives as a string
with a replacement character in it. With a type mapping of blob strings to
`Buffer` and numbers to `String`, both arrive exact, so the connector reads
with that mapping and converts by the table itself.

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

`[[tools]] readonly = true` on `execute_command` compiles to the same
[access policy](../../src/utils/sql-access-policy.ts). A new
`src/utils/redis-command-policy.ts` classifies a command by its name,
compared without case. `XINFO`, `OBJECT`, `MEMORY` and `SLOWLOG` hold
subcommands, so for those the subcommand is part of the name: `SLOWLOG GET`
is a read, and `SLOWLOG RESET` and `MEMORY PURGE` are not.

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

Read-only allows `read` and nothing more, so a command DBHub has never heard
of is denied. The list is 52 commands in three parts (decided 2026-12-24):

- **Reading the six core types.** Without these Redis cannot be inspected.
- **Reading JSON documents.** Redis 8 bundles the JSON type, so
  `search_objects` lists a JSON namespace whether or not the tool can read
  it. Without these reads it would show keys that read-only mode cannot
  open.
- **Memory and slowness.** The use case is debugging, and the data reads
  cannot say why a server is full or slow. `INFO` answers the first with
  `MEMORY USAGE` for a single key, and `SLOWLOG GET` answers the second.
  MongoDB's v1 left `serverStatus` out because its reply is over 100 KB;
  `INFO` measured 7 KB by default and 9.5 KB with every section.

More are one line each when someone asks. See [Deferred](#deferred).

`SLOWLOG GET` returns the arguments of other clients' slow commands, which
can include stored values. It is a read, and the docs page says what it
shows.

The list is written by hand because the server's own flags cannot stand in
for it. Measured on 8.12.2, which reports 670 commands and subcommands:

- 273 carry `readonly`. Among them are `KEYS`, the blocking `XREAD`,
  `EVAL_RO`, and module commands with side effects, such as `CF.COMPACT`
  and `_FT.DEBUG GC_FORCEINVOKE`.
- 177 carry neither `readonly` nor `write`. That group holds `INFO` and
  `SLOWLOG GET` beside `SHUTDOWN`, `CONFIG SET` and `REPLICAOF`.

The flags are still useful as a check. An integration test reads the live
server's command table and fails if a command on the read list is missing
from it, is flagged `write` or `blocking`, or lacks the `readonly` flag
without being one of three the test names: `INFO`, which has neither flag,
and `SLOWLOG GET` and `SLOWLOG LEN`, which are flagged `admin`. All 52 pass
today.

A few commands are refused in every mode as `INVALID_INPUT`. Each would
break the one connection a source holds, or hold the tool call open:

- `SELECT`, `AUTH`, `HELLO`, `RESET`, `QUIT`, `MULTI`, `EXEC`, `DISCARD`,
  `WATCH`, `UNWATCH` and `CLIENT REPLY`. After a `SELECT` every later call
  would read another database; after `MULTI` every later reply is `QUEUED`.
- `SUBSCRIBE`, `PSUBSCRIBE`, `SSUBSCRIBE`, `MONITOR`, `SYNC` and `PSYNC`,
  which turn the connection into a stream.
- The blocking commands (`BLPOP`, `BRPOP`, `BLMOVE`, `BLMPOP`, `BRPOPLPUSH`,
  `BZPOPMIN`, `BZPOPMAX`, `BZMPOP`, `WAIT`, `WAITAOF`), and `XREAD` or
  `XREADGROUP` with a `BLOCK` argument.

Redis has no session-level read-only switch, so there is no engine backstop
behind the classifier. One candidate was tested and rejected: running each
command as `EVAL_RO "return redis.call(unpack(ARGV))"` does make the server
refuse writes, but Lua drops everything after a nil, so `MGET` with one
missing key among three returned one value.

The docs tell operators to pair a read-only tool with an ACL user:

```
ACL SETUSER inspector on >password ~* +@read -@dangerous +info +slowlog|get +slowlog|len
```

By the server's command table, 49 of the 52 are in `@read` and none of
those is in `@dangerous`. The other three are `INFO` and the two `SLOWLOG`
reads, which Redis puts in `@dangerous`, so the rule adds them by name.
Measured with that user: the connection opens, a read of each group in the
table runs, and `SET`, `JSON.SET`, `KEYS`, `CONFIG GET` and `CLIENT LIST`
are refused by the server. Without `+info`, `INFO` is refused too.

## Schema exploration

Redis has no tables. `search_objects` shows key namespaces in their place
(decided 2026-12-24), through the existing introspection methods.

| `search_objects` | Redis | Source |
| --- | --- | --- |
| `schema` | The source's logical database, named by its number | The DSN |
| `table` | Key namespace, named as a `SCAN` pattern: `user:*`, `app:cache:session:*` | Sampled, see below |
| `column` | Hash field | Sampled, see below |
| Row count | Keys in the namespace | Exact or estimated, see below |
| `view`, `index`, `procedure`, `function` | None | Empty result |

Namespaces come from one sample per call:

1. `SCAN` from cursor 0 with `COUNT 1000`, until 10,000 keys are read, the
   cursor returns to 0, or 5 seconds pass. Never `KEYS`.
2. `TYPE` for each sampled key, sent as one batch per `SCAN` reply.
3. Each key is split on `:`. A segment becomes `*` when it looks like an
   identifier (digits only, a UUID, or 16 or more hex characters), or when
   more than 20 distinct values follow the same prefix. Keys that end up
   with the same pattern form a namespace. A key with no `*` in its pattern
   is listed under its own name.

`SCAN` walks the server's hash table, where a key's position depends on a
hash of its name, so the first 10,000 keys are a fair sample of the
namespaces. A namespace's key count is exact when the cursor returned to 0.
Otherwise it is the namespace's share of the sample scaled to `DBSIZE`. The
summary's comment carries the types seen and says which kind of count it is:
`hash; estimated from 10,000 of 1,200,000 keys`.

Fields come from up to 100 sampled hash keys of the namespace, one `HSCAN`
batch each. Each distinct field is a `TableColumn` with `data_type`
`string`, which is what Redis stores, and `is_nullable` `YES` when a sampled
key lacks it. A namespace of another type lists no fields. That includes
JSON documents, whose type Redis reports as `ReJSON-RL`: `JSON.OBJKEYS` and
`JSON.GET` read one, and inferring paths across a namespace is deferred.

The connector keeps the latest sample for 30 seconds. One `search_objects`
call asks for names, then counts, then fields, and they must describe the
same namespaces.

The response carries a `note` that namespaces and fields are inferred from a
sample, as it does for MongoDB fields.

## Configuration

```toml
[[sources]]
id = "cache"
dsn = "rediss://inspector:${REDIS_PASSWORD}@cache.example.com:6379/0"

[[tools]]
name = "execute_command"
source = "cache"
readonly = true
max_rows = 200

[[tools]]
name = "search_objects"
source = "cache"
```

A source with no `[[tools]]` entries gets `execute_command` and
`search_objects`. `--dsn redis://...` and `DB_TYPE=redis` work as for other
engines.

The DSN is `redis://` or, for TLS, `rediss://`: an optional ACL user and
password, host, port (default 6379) and the logical database as the path
(default 0). Both are ordinary URLs, so [SafeURL](../../src/utils/safe-url.ts)
reads them. `sslmode` is rejected with a pointer to `rediss://`, as it is
rejected for MongoDB. The field form (`type = "redis"`, `host`, `port`,
`database`, `user`, `password`) builds the same DSN; only `host` is
required.

A source is one logical database. An application that uses several gets one
source per database, and tool-name routing tells them apart.

At connect the connector reads the `mode` field of the handshake's `HELLO`
reply and refuses `cluster` and `sentinel`, naming the mode. Without the
check a cluster node would answer `search_objects` with its own share of the
keys and present it as the whole. `INFO` would say the same, but the ACL
user recommended under [Read-only mode](#read-only-mode) may not run it.

The connection is RESP3, which needs Redis 6 or later. An older server
fails at the handshake, and the error says so.

The loader rejects, with a message naming the alternative:

- `execute_sql`, `explain_sql`, `health_check` and custom tools on a Redis
  source.
- Source options that belong to other engines: `query_timeout` (see
  [No timeout in v1](#no-timeout-in-v1)), `init_script`, `search_path`,
  `session`, `timezone`, `charset`, `collation`.
- An SSH tunnel, as for MongoDB and DuckDB. `ConnectorManager` refuses
  `--dsn` with `--ssh-host` the same way.

`connection_timeout` sets the connect timeout. `lazy` works as elsewhere.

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
   input refused in every mode, the classifier, the read list for the error
   message, the trace description and the usage text. The handler and
   `getExecuteCommandMetadata` read the table. No MongoDB behavior changes.
3. **Connector.** `src/connectors/redis/index.ts` on `@redis/client` as an
   optional dependency, registered in the lazy loader table in
   [index.ts](../../src/index.ts) with schemes `redis` and `rediss`. One
   client per source, named [`dbhub/<version>`](../../src/utils/app-identity.ts).
   `executeSQL` throws.
4. **Policy.** `redis-command-policy.ts` as above, with a matrix test: one
   row per read command, per refused command and per way around (mixed
   case, a `BLOCK` argument, a subcommand off the list such as
   `SLOWLOG RESET`, `MEMORY PURGE` or `OBJECT HELP`, a bare `SLOWLOG`, an
   unknown command, an empty list).
5. **Namespaces.** `src/connectors/redis/namespace-sample.ts` holds the
   grouping as a pure function over sampled keys, so it is tested without a
   server. `search_objects` adds the `note` for a Redis source.
6. **Trace.** `/api/requests` records the command name and, for a command on
   the read list, its first argument (a key, a cursor or a subcommand).
   Never the rest: a `SET` carries the value and an `ACL SETUSER` a
   password. A failure is recorded as its error prefix (`WRONGTYPE`,
   `NOPERM`), because the server's message can quote the arguments.
7. **Loader, errors and logs.** `redis` in the type lists of
   [toml-loader.ts](../../src/config/toml-loader.ts) and
   [env.ts](../../src/config/env.ts), with the rejections above.
   `WRONGPASS`, `NOAUTH` and `NOPERM` as `AUTH_FAILED` in
   [error-classifier.ts](../../src/utils/error-classifier.ts), the client's
   connect and socket errors as connection failures, port 6379 in
   [dsn-obfuscate.ts](../../src/utils/dsn-obfuscate.ts).
8. **Workbench.** `redis` in the datasource type and logo list and in the
   source `type` enum of `src/api/openapi.yaml`. Running `execute_command`
   from the workbench stays deferred, as for MongoDB.
9. **Build.** `redis` in the chunk pattern of `scripts/smoke-test-build.mjs`.
   The driver is pure JavaScript with no dependencies, so the MCPB bundle
   carries it.
10. **Docs.** A Redis section in `docs/docs/tools/execute-command.mdx` with
    the read list and value table, a `docs/docs/redis.mdx` page nested under
    Supported Databases, Redis sections in `toml.mdx`, `read-only-mode.mdx`
    and `search-objects.mdx`, `dbhub.toml.example`, the README database list
    and `CLAUDE.md`.

One deliverable. Steps 1 and 2 are a refactor with no behavior change and
can merge first.

### Driver

`@redis/client` 6.4.0: maintained by Redis, MIT, Node 20 or later, no
dependencies, 12 MB installed. The `redis` package wraps it with one package
per module's typed commands, which DBHub does not use since it sends
argument lists. The value table above was confirmed against this client.
`ioredis` 6.2.0 was not tried.

## Verification

- **Policy matrix**, as in step 4, and the live command-table check from
  [Read-only mode](#read-only-mode).
- **Integration**, `src/connectors/__tests__/redis.integration.test.ts` on a
  `redis:8` container, seeded through the client. Cover one read per group
  of the read list, a write in read-write mode, `max_rows` with `truncated`,
  a read-only tool refusing a write and an unknown command, and each command
  refused in every mode.
- **ACL user**: the same reads through a user created with the documented
  rule, and a write the server itself refuses.
- **Values**: `9007199254740993` read back with every digit as an integer
  reply and inside a `JSON.GET` document, a value that is not UTF-8 as hex,
  `MGET` with a missing key as `null` in place, `HGETALL` as an object.
- **Namespaces**: the grouping function on keys with numeric, UUID and named
  segments, a prefix with more than 20 values, and keys without `:`. Against
  a server: a database smaller than the sample reports exact counts, a
  larger one reports estimates within a stated margin of the seeded truth,
  and hash fields include one that only some keys hold.
- **Trace**: a `SET` and a failed command leave no value and no message in
  `/api/requests`.
- **Loader**: each rejection above with its message, a cluster-mode server
  refused at connect, and DSN redaction for `redis://` and `rediss://`.
- `builtin-tool-table.integration.test.ts`, `pnpm test:build` and
  `pnpm run test:mcpb`, which must still report no connector skipped.
- MongoDB's existing tests pass unchanged after step 2.
- By hand: `search_objects`, an `HGETALL` and a refused `DEL` from Claude
  Code against a local container.

## Deferred

Left out of v1 under the [scope rule](#goal).

Redis works without these:

- **Redis Cluster and Sentinel.** Cluster needs a scan per node and keys
  routed to their slots; mcp-redis#215 shows what the cursor has to carry.
- **A client-side deadline** for `query_timeout`: abandon the reply, drop
  the connection, and say the command may still be running.
- **`CLIENT NO-TOUCH ON` at connect** (Redis 7.2). Measured: a plain `GET`
  reset a key's idle time from 4 s to 0, and with it set the idle time
  stayed at 4. Without it, inspecting a cache changes what it evicts next.
- **More `read` commands**: `CLIENT LIST`, `LATENCY`, `MEMORY STATS`, the
  bitmap, HyperLogLog and geo reads, the remaining JSON reads, and the
  time-series reads. The search reads (`FT.SEARCH`, `FT.AGGREGATE`) belong
  to the retrieval use case this design leaves out, and `FT.AGGREGATE` can
  open a cursor on the server. `CONFIG GET` and `ACL LIST` return passwords
  and need redaction first.
- **A `database` argument** on `execute_command`, with a connection per
  logical database, and every non-empty database listed as a schema.
- **More in `search_objects`**: the share of keys with a TTL, field value
  types, JSON document paths (the MongoDB field sampler applies), stream
  entry fields, search indexes as `index`, Redis Functions as `function`.
- **`health_check`**, from `INFO`: memory against `maxmemory`, connected
  clients, evictions and the keyspace hit rate.
- **SSH tunnels.** A standalone Redis is one host and port, so a tunnel
  works in principle. It is untested, and it cannot serve a cluster.
- **Custom CA and client certificate options.** v1 verifies `rediss://`
  against the system trust store.
- **RESP2**, for Redis 5 and older (mcp-redis#149).
- **Binary arguments**, with a wrapper form for bytes that are not UTF-8.
- **Refusing `KEYS` in write mode**, and a guard against reading a very
  large key in one reply.
- **Valkey.** It speaks the same protocol and may work through this
  connector as is. It is not tested or claimed.
- **A bundle and plugin**, and running `execute_command` in the workbench,
  as for MongoDB.

These would serve every engine and are already listed in the
[MongoDB design](2026-12-24-mongodb-support-design.md#deferred): a response
byte cap, redaction in the request trace, and confirmation before
destructive commands.
