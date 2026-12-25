# MongoDB support

**v1 implemented, 2026-12-24** (steps 1 to 9; see [As built](#as-built) for
where the code departs from this text). Responds to
[bytebase/dbhub#603](https://github.com/bytebase/dbhub/issues/603). This adds
DBHub's first non-SQL connector and one built-in tool. Existing sources and
configurations keep their current behavior.

## Goal

Let an agent explore and query MongoDB through the same server, TOML file
and HTTP deployment it already uses for SQL databases, with the same
two-tools-per-source footprint.

**Scope of v1 (2026-12-24).** v1 holds only what MongoDB support cannot do
without: remove the item and MongoDB either does not work through DBHub or
gives wrong answers. Two kinds of thing are left out and listed under
[Deferred](#deferred): what MongoDB works without, and what would improve
every engine and so should not arrive as a MongoDB feature.

MongoDB ships [its own MCP server](https://github.com/mongodb-js/mongodb-mcp-server).
It is the better choice for Atlas administration (clusters, users, access
lists, stream processing) and DBHub does not try to match that. DBHub's case
is the mixed fleet: one process and one policy for PostgreSQL and MongoDB side
by side, tool-name routing across sources, and a tool list that stays small.
The vendor server registers 25 database tools (16 in read-only mode) before
any Atlas tools; DBHub registers two per source.

## What the vendor server does, and what we take from it

Studied at `packages/tools-mongodb` of the local checkout.

| Vendor server | DBHub |
| --- | --- |
| One tool per operation (`find`, `aggregate`, `count`, `insert-many`, `create-index`, ...), each with a typed argument schema | One tool that takes a database command document. See [Query surface](#query-surface) |
| Arguments parsed as Extended JSON (`zEJSON`), results serialized back to it (`bsonToJson`) | Adopt the format. Without it an agent cannot filter on an `ObjectId` or a date. Input is decoded by DBHub's own walk, see [Results](#results) |
| Read-only mode unregisters write tools, then scans pipelines for `$out` / `$merge` (`mqlGuards.ts`) | Adopt the scan. The gate itself is a command allowlist, since there is one tool |
| Rejects `$where`, `$function`, `$accumulator` by default and `$_internal*` always | Adopt both |
| `maxTimeMS` on every operation, default 120 s | Adopt, driven by `query_timeout`, with no default |
| Document cap (`$limit` appended) plus a byte cap read off the cursor (`collectCursorUntilMaxBytes.ts`) | Row cap by reading the cursor. Byte cap deferred |
| A second query counts the full result so the reply can say "N of M" | Skip. `truncated` already says the cap was hit, at no extra query |
| `collection-schema`: `$sample` 50 documents, merge with the `$jsonSchema` validator | Adopt the sample, behind `search_objects`. Validator merge deferred |
| `connect` / `disconnect` / `list-connections` tools and a `connectionId` argument | Skip. Sources come from configuration and route by tool name |
| `export` to files on the server host, elicitation prompts, index-check mode, telemetry, Atlas and knowledge-base tools | Skip |
| Wraps the driver in `@mongosh/service-provider-node-driver` | Use the `mongodb` driver directly |

The vendor code is Apache-2.0. This design reuses ideas, not source.

## Query surface

A MongoDB source gets `execute_command` in place of `execute_sql`. It takes
the document MongoDB's own `runCommand` takes.

```json
{ "command": { "find": "orders", "filter": { "status": "open" }, "sort": { "created": -1 }, "limit": 20 } }
```

```json
{ "command": { "aggregate": "orders", "pipeline": [{ "$group": { "_id": "$status", "n": { "$sum": 1 } } }] }, "database": "shop" }
```

`database` is optional and defaults to the one named in the DSN. When the DSN
names none, the argument is required. Server-wide commands such as
`listDatabases` take `"database": "admin"`. Multi-source configurations name
the tool `execute_command_{source_id}`, as today.

One call runs one command. `execute_sql` accepts several statements because a
SQL string can hold them; a command document cannot, and an array of commands
would need its own rules for partial failure.

Decided 2026-12-24: the command document, over the alternatives.

- **Per-operation tools** (the vendor design) multiply by the number of
  sources and re-implement a schema for each operation. DBHub would be
  maintaining a second copy of the vendor server.
- **A mongosh string** (`db.orders.find({...}).sort(...)`) reads naturally but
  needs a JavaScript parser and evaluator, and brings back the problem
  [read-only-rules.ts](../../src/utils/read-only-rules.ts) exists to contain:
  deciding what a string will do before running it.
- **The command document** is already JSON, so nothing is parsed. The command
  name is its first key, which is what the server dispatches on, so the
  read-only decision reads the same value the server will. It covers every
  operation the server has without DBHub listing them, and the shapes for
  `find` and `aggregate` are the argument names agents already use.

The less familiar shapes are the write commands (`updates: [{ q, u, multi }]`),
so the tool description carries one line per common command: `find`,
`aggregate`, `count`, `distinct`, `insert`, `update`, `delete`, `explain`.

The connector fills in one field a caller should not have to remember:
`cursor: {}` on an `aggregate` that lacks it, which the server otherwise
rejects. The connection's `appName` is
[`dbhub/<version>`](../../src/utils/app-identity.ts).

### Timeouts

`query_timeout` becomes `maxTimeMS` on the command document, so the server
stops the work. The connector sets it whenever the source has a
`query_timeout`, and keeps the caller's own value only when that is a
positive number no larger than the limit. A missing value, a larger one and
`0` are all replaced. `0` asks for no limit, so leaving it alone would let
any caller switch the timeout off. For a cursor the server counts the limit
cumulatively across batches, so later batches are covered.

The driver adds nothing to this. In 7.10.1 `timeoutMS` is declared on both
`command` and `runCursorCommand` and marked "has no effect"
([run_command.ts](https://github.com/mongodb/node-mongodb-native/blob/v7.10.1/src/operations/run_command.ts),
[run_command_cursor.ts](https://github.com/mongodb/node-mongodb-native/blob/v7.10.1/src/cursor/run_command_cursor.ts)).

v1 has no client-side deadline behind `maxTimeMS`. PostgreSQL, MySQL,
MariaDB and ClickHouse have one
([query-timeout.ts](../../src/utils/query-timeout.ts)); SQL Server, Oracle,
SQLite and DuckDB do not. The pooled connectors need it mostly because their
server-side limit is a session setting a statement can change, and
`maxTimeMS` is set per command by the connector. What is left uncovered is a
network that stalls before the server's answer arrives. See
[Deferred](#deferred).

A source without `query_timeout` sets no `maxTimeMS`, as with SQL sources.

### No explain tool

`{"explain": {"find": ...}, "verbosity": "queryPlanner"}` is itself a command,
so `explain_sql` has no MongoDB counterpart. Configuring `explain_sql` on a
MongoDB source fails at load with that pointer.

### Results

A cursor command (`find`, `aggregate`, `listCollections`, `listIndexes`) runs
through the driver's `runCursorCommand`. The handler reads up to
`max_rows + 1` documents and closes the cursor, so `truncated` is exact and
the command is not rewritten, as with DuckDB and ClickHouse. Any other command
returns its reply as a single row, without `ok`, `$clusterTime` and
`operationTime`.

The payload is flat, as `explain_sql`'s is, because there is one command and
so one result:

```json
{ "rows": [{ "_id": { "$oid": "65f0c0ffee0000000000abcd" }, "status": "open" }], "count": 1, "truncated": true, "source_id": "orders" }
```

`truncated` appears only when the cap cut the result off.

`max_rows` is the only cap, as it is on `execute_sql`. It bounds the number
of documents and not their size, and a document can be large: up to 16 MB,
or a few kilobytes of numbers in an embedding field. A SQL row with a wide
column has the same exposure today, so v1 does not add a byte cap for one
engine. See [Deferred](#deferred). The tool description tells agents to
project the fields they need.

A write command can reply `ok: 1` and still have failed. `insert`, `update`
and `delete` report it in `writeErrors` or `writeConcernError`, and the
connector raises either as a tool error. The `bulkWrite` command (MongoDB 8.0)
reports it differently, as an `nErrors` count beside a cursor of
per-operation results, and needs handling of its own. It is refused in v1 as
`INVALID_INPUT`, with a pointer to the three commands above.

Values are relaxed [Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/),
on input and output, so what an agent reads it can send back in a filter:

| BSON type | Returned as |
| --- | --- |
| ObjectId | `{"$oid": "65f0c0ffee0000000000abcd"}` |
| Date, 1970 through 9999 | `{"$date": "2024-03-01T12:34:56.123Z"}` |
| Date outside that range | `{"$date": {"$numberLong": "-86400000"}}`, milliseconds since the epoch |
| Int32, Double, Int64 within ±2<sup>53</sup> | A JSON number |
| Int64 beyond ±2<sup>53</sup> | `{"$numberLong": "9007199254740993"}` |
| Decimal128 | `{"$numberDecimal": "12.50"}` |
| Binary, UUID | `{"$binary": {"base64": "...", "subType": "04"}}` |

This departs from the [Value Formats](../docs/tools/execute-sql.mdx) contract
on purpose. Flattening an `ObjectId` to a bare string would make the next
`{"_id": "..."}` filter match nothing. The table goes in the tool's own docs
page, and `createValueFormatTests` does not apply to this connector.

`bson`'s relaxed serializer covers every row but one. It turns any Int64, and
any `bigint`, into a JavaScript number with no range check
([long.ts](https://github.com/mongodb/js-bson/blob/main/src/long.ts),
[extended_json.ts](https://github.com/mongodb/js-bson/blob/main/src/extended_json.ts)).
So the connector reads with the driver's `useBigInt64` and, before
serializing, replaces each `bigint` with a number when it is within ±2<sup>53</sup>
and with a `$numberLong` object when it is not. The date rows are the
serializer's own behavior.

Input is decoded by a walk of DBHub's own, not by `EJSON.deserialize` over
the whole command. The deserializer treats any object that holds a wrapper
key as that wrapper and drops its other keys. Reproduced on `bson` 7.3.4:

| Sent | Decoded as |
| --- | --- |
| `{"$regex": "^acme", "$nin": ["Acme"]}` | The regular expression `^acme`. The `$nin` is gone |
| `{"$oid": "65f0...", "$exists": true}` | The ObjectId. The `$exists` is gone |

`$regex` is a query operator as well as a legacy wrapper, so the first row is
a valid filter that silently matches more than it says. In a `delete` or an
`update` that means the wrong documents.

The walk decodes an object only when it has exactly one key and that key is
one of `$oid`, `$date`, `$numberLong`, `$numberInt`, `$numberDouble`,
`$numberDecimal`, `$binary`, `$uuid`, `$timestamp`, `$regularExpression`,
`$minKey` or `$maxKey`. Everything else passes through as written. That
includes `$regex`, which reaches the server as the operator it is; a regular
expression value is written `$regularExpression`, the form results come back
in. A wrapper that does not parse, such as a malformed `$oid`, fails as
`INVALID_INPUT` with its path.

Each recognized wrapper goes to `bson`'s own codec with `useBigInt64: true`.
Relaxed decoding otherwise turns `{"$numberLong": "9007199254740993"}` into
the JavaScript number `9007199254740992`
([long.ts at v7.3.4](https://github.com/mongodb/js-bson/blob/v7.3.4/src/long.ts));
the option yields a `bigint` the driver writes as an Int64. With both halves
in place, every value in the table above can be read and sent back unchanged.

Not decoded: the deprecated `$code`, `$symbol`, `$undefined` and
`$dbPointer`. A DBRef needs no decoding, since it is an ordinary document
with `$ref` and `$id` fields.

A bare JSON number is a JavaScript number by the time the handler sees it: it
is stored as an Int32 or a Double, and beyond ±2<sup>53</sup> it has already
been rounded. To write an Int64 the caller uses `$numberLong`. The docs page
says so; v1 does not detect it.

## Read-only mode

`[[tools]] readonly = true` on `execute_command` compiles to the same
[access policy](../../src/utils/sql-access-policy.ts) `execute_sql` uses. Only
the classifier differs. A new `src/utils/mongodb-command-policy.ts` maps a
command to a `StatementClass`:

| Class | Commands |
| --- | --- |
| `read` | `find`, `aggregate`, `count`, `distinct`, `listCollections`, `listIndexes`, `listDatabases`, `explain` |
| `dml` | `insert`, `update`, `delete`, `findAndModify` |
| `ddl` | `create`, `drop`, `dropDatabase`, `createIndexes`, `dropIndexes`, `collMod`, `renameCollection` |
| `unknown` | Everything else |

Read-only allows `read` and nothing more, so a command DBHub has never heard
of is denied rather than guessed at. The `read` list is the eight commands
querying needs. Statistics and server-information commands (`collStats`,
`dbStats`, `serverStatus` and the like) are safe to add, one line each, when
someone asks for one.

Three refinements apply to a `read` command before it is allowed. All three
come from one walk over the document:

- A `$out` or `$merge` key anywhere in it raises the command to `ddl`. The
  server only accepts those as the last top-level stage, but scanning every
  depth costs nothing and cannot be argued around.
- `$where`, `$function` or `$accumulator` anywhere raises it to `admin`, a
  class the policy already has. They run caller-supplied JavaScript on the
  server.
- `explain` takes the class of the command it wraps.

A few inputs are refused in every mode as `INVALID_INPUT`:

- `$changeStream`, `tailable` and `awaitData`. Their cursors never end, so
  reading one would hold the tool call open.
- `bulkWrite`. See [Results](#results).
- Any `$_internal*` key, which the vendor server also rejects outright.

Everything else a tool call cannot usefully send (`getMore` for a cursor it
does not hold, session and transaction fields) is left to the server's own
error.

MongoDB has no session-level read-only switch, so unlike PostgreSQL or DuckDB
there is no engine backstop behind the classifier. The docs tell operators to
pair a read-only tool with a user holding only the `read` role.

## Schema exploration

`search_objects` works unchanged, because the connector implements the
existing introspection methods. No new object types.

| `search_objects` | MongoDB | Source |
| --- | --- | --- |
| `schema` | Database | `listDatabases` with `nameOnly` and `authorizedDatabases`. Default is the DSN's database |
| `table` | Collection, time-series collection | `listCollections` |
| `view` | View | `listCollections`, type `view` |
| `column` | Field path | Sampled, see below |
| `index` | Index | `listIndexes`. Key pattern, `unique`, `_id_` as primary |
| `procedure`, `function` | None | Empty result |
| Row count | | `estimatedDocumentCount`, from collection metadata |

Fields come from a `$sample` of 100 documents. Each distinct path, dotted
and to four levels, becomes a `TableColumn`: `data_type` is the BSON types
seen (`string`, `objectId | null`, `array<object>`), and `is_nullable` is
`YES` when a sampled document lacks the path or holds null. An array
contributes its element types and the paths inside its elements, never one
path per index. The response says the columns are inferred and from how many
documents.

Each sample carries its own `maxTimeMS` of 5 seconds, or the source's
`query_timeout` when that is shorter (decided 2026-12-24). It is a constant
in the connector, not a setting. A collection or view that exceeds it is
skipped, which is what `search_objects` already does with a table it cannot
read.

The limit exists for views. Measured on MongoDB 8.3, a sample of a
collection takes a few milliseconds at any size (4 ms at a million
documents), but a sample of a view runs the view: 4.7 s for one that sorts
and 6.6 s for one that groups over the same million documents, growing with
the data. A field search with no `table` filter samples every collection and
view in the database, since it stops only at `limit` matches, so one such
view would otherwise hold the whole call for as long as `query_timeout`
allows, and without bound when none is set. SQL sources have no equivalent:
reading a view's columns does not run it.

A skipped view shows no fields, and the response does not say why. That is
how `search_objects` reports any table it cannot read today.

The number of collections sampled per call is not limited. That cost is one
round trip per collection, the same as the catalog query per table that SQL
sources already pay in this loop. See [Deferred](#deferred).

## Configuration

```toml
[[sources]]
id = "orders"
dsn = "mongodb+srv://reader:${MONGO_PASSWORD}@cluster0.example.mongodb.net/shop"
query_timeout = 30

[[tools]]
name = "execute_command"
source = "orders"
readonly = true
max_rows = 200

[[tools]]
name = "search_objects"
source = "orders"
```

A source with no `[[tools]]` entries gets `execute_command` and
`search_objects`. `--dsn mongodb://...` and `DB_TYPE=mongodb` work as for
other engines.

The DSN is a MongoDB connection string, passed to the driver as written:
`mongodb://` and `mongodb+srv://`, seed lists, `replicaSet`, `authSource`,
`tls` and the rest. DBHub's `sslmode` is not a MongoDB option and is rejected
for a MongoDB source, in a DSN or as a field, with a pointer to `tls`, as it
is for SQLite and DuckDB. The field form (`type = "mongodb"`, `host`, `port`,
`database`, `user`, `password`) builds a single-host DSN through the existing
builder.

Seed lists are not WHATWG URLs, so [SafeURL](../../src/utils/safe-url.ts)
cannot read them. A `src/utils/mongodb-dsn.ts` beside `sqlite-dsn.ts` and
`duckdb-dsn.ts` recognizes the scheme, extracts the database and redacts
credentials for logs, the startup table and `/api/sources`. It must not import
the driver, which is an optional dependency loaded with the connector.

The loader rejects, with a message naming the alternative:

- `execute_sql`, `explain_sql` and custom tools on a MongoDB source, and
  `execute_command` on a SQL source. (`health_check` was on this list in v1;
  see [Deferred](#deferred).)
- Source options that belong to other engines: `init_script`, `search_path`,
  `session`, `timezone`, `charset`, `collation`. The loader already checks
  most of these against a per-engine allowlist.
- An SSH tunnel on a MongoDB source, as it does for DuckDB. See
  [Deferred](#deferred).

The SQL bundle and plugin ship a fixed TOML with `execute_sql`, so a MongoDB
connection string given to one of them stops at the first rejection. That
message is what the user sees, so it says where to go:

```
Source "default" is MongoDB, which has no execute_sql tool. Use execute_command.
The DBHub bundle and plugin are configured for SQL databases. To use MongoDB, run DBHub with your own configuration: https://dbhub.ai/docs/supported-databases#mongodb
```

`connection_timeout` sets `serverSelectionTimeoutMS` and `connectTimeoutMS`.
`lazy` works as elsewhere.

There is no alias between the two execute tools (decided 2026-12-24). A tool
name in TOML is the name the server registers and the name
[per-principal tool access](2026-12-22-per-principal-tool-access-design.md) grants
by, with no translation in between.

Authentication beyond a username and password (X.509, `MONGODB-AWS`,
workload-identity OIDC) is whatever the connection string asks the driver
for. DBHub adds nothing to it and does not expand `~/` in paths inside a
connection string.

## Implementation

1. **Types.** In [interface.ts](../../src/connectors/interface.ts), split
   `ConnectorType` into `SqlConnectorType` (the current eight) and
   `"mongodb"`. Retype the SQL-only tables on `SqlConnectorType`:
   `readOnlyRules`, `dialectScanners`, the parameter mapper and the identifier
   quoter. Tables that apply to every engine (`AUTH_CODES`, default ports)
   stay on `ConnectorType` and gain a `mongodb` entry, so a missing one still
   fails `pnpm run typecheck`. Add `DocumentConnector extends Connector` with
   `executeCommand(command, options)` and a type guard. `executeSQL` on the
   MongoDB connector throws.
2. **Connector.** `src/connectors/mongodb/index.ts`, on the `mongodb` package
   as an optional dependency, registered in the lazy loader table in
   [index.ts](../../src/index.ts). One `MongoClient` per source. Cursors are
   closed in `finally`. Pin `mongodb@^7` (7.10.1 today, Node 20.19 or later).
   See [Driver version](#driver-version).
3. **Policy.** `mongodb-command-policy.ts` as above, with a matrix test in
   the style of `read-only-matrix.test.ts`: one row per command and per way
   around (nested `$out`, `explain` around a write, key-order tricks, an
   unknown command).
4. **Tool.** `execute_command` gets an entry in `BUILTIN_TOOL_METADATA`,
   `BUILTIN_TOOL_HANDLERS` and `builtin-tools.ts`. The registry picks a
   source's default tools by its type. The handler runs inside
   `runToolRequest`. The loader accepts `readonly` and `max_rows` on it, as
   on `execute_sql`. The request trace, which `/api/requests` serves, records
   the command name, the database and the collection when the command names
   one (`find shop.orders`), never the command document. A `createUser`
   carries a password and an `insert` carries the documents, and v1 should
   not add either to the trace. The cost is a request view that shows less
   than it does for SQL.
5. **`search_objects`.** Use `getTableRowCount` only, never the `COUNT(*)`
   fallback, on a document source. Its description says "collection" and
   "field" for a MongoDB source.
6. **Errors and logs.** MongoDB codes 13, 18 and 8000 in
   [error-classifier.ts](../../src/utils/error-classifier.ts), server-selection
   and network errors as connection failures, port 27017 in
   [dsn-obfuscate.ts](../../src/utils/dsn-obfuscate.ts).
7. **Workbench.** `mongodb` in the datasource type and logo list, and in the
   source `type` enum of `src/api/openapi.yaml`, so a MongoDB source and its
   tools are listed. Running `execute_command` from the workbench is
   deferred.
8. **Build.** Add `mongodb` to the chunk pattern in
   `scripts/smoke-test-build.mjs`. The driver is pure JavaScript, so the
   MCPB bundle carries it like the other drivers, and the bundle smoke test's
   "no connector skipped" check covers it. Its native add-ons (Kerberos,
   compression, client-side encryption) are optional peers and stay out.
9. **Docs.** `docs/docs/tools/execute-command.mdx` with the command shapes
   and value table, a MongoDB section in `docs/docs/supported-databases.mdx`
   that the loader's message links to, MongoDB sections in `toml.mdx`, `read-only-mode.mdx`
   and `search-objects.mdx`, `dbhub.toml.example`, the README database list
   and `CLAUDE.md`.

One deliverable. Steps 1 to 6 and 8 can merge first; 7 and 9 follow before a
release announces MongoDB support.

### Driver version

Pin `mongodb@^7` (decided 2026-12-24). The current major, 8.0.0, came out on 2026-12-21 and needs
Node 22.24.0, itself released on 2026-12-07 and the newest 22.x. DBHub's floor
is 22.5.0, set by `node:sqlite`.

Raising the floor to match would turn away every Node 22 install not updated
this month, for SQL users as well as MongoDB ones, and it would raise
`compatibility.runtimes.node` in the MCPB manifests, where the runtime
belongs to the client and not the user. In return DBHub would get nothing it
uses. The [8.0.0 release](https://github.com/mongodb/node-mongodb-native/releases/tag/v8.0.0)
lists breaking changes only, and gives keeping up with the runtime as the
reason for the new minimum. Several of those changes touch what this
connector leans on (`Long`, `Binary` and Extended JSON serialization), so the
value-format tests are what a later move to 8 has to pass.

The cost of staying on 7 is that its support window is not stated. Move to 8
when DBHub raises its Node floor for its own reasons.

## Verification

- **Policy matrix**, as in step 3. Type it so a command added to a class
  without a test row fails `typecheck`.
- **Integration**, `src/connectors/__tests__/mongodb.integration.test.ts` on
  `@testcontainers/mongodb` as a single-node replica set. The shared
  `integration-test-base` builds its fixtures in SQL, so this file seeds
  through the driver and reuses only the `search_objects` expectations. Cover
  each cursor and non-cursor command, `max_rows` with `truncated`, a
  `writeErrors` reply, field sampling on documents of differing shape, and a
  read-only tool refusing each `dml` and `ddl` command and an unknown one.
- **Timeouts**: `maxTimeMS` expiry on the server, and a caller's
  `maxTimeMS: 0` and an oversized value both replaced. A field search over a
  database holding a view that outlasts the sample limit returns the other
  collections' fields, with and without `query_timeout` set.
- **Values**: round trip of an `ObjectId`, a date inside and outside
  1970 to 9999, and `{"$numberLong": "9007199254740993"}` written and read
  back with every digit.
- **Decoding**: `{"$regex": "^acme", "$nin": ["Acme"]}` as a `find` and as a
  `delete` filter, matching and removing exactly what the server's own shell
  would; a wrapper key beside another key left undecoded; each recognized
  wrapper decoded at depth and inside arrays; a malformed `$oid` refused.
- **Trace**: a `find` with a filter and a `createUser` leave only the command
  name and target in `/api/requests`.
- **Refused input**: `$changeStream`, `tailable`, `bulkWrite` and an
  `$_internal` stage, in read-only and read-write mode.
- **Loader**: each rejection above, including `execute_sql` on a MongoDB
  source and `execute_command` on a SQL one with the message text shown, an
  SSH tunnel on a MongoDB source, and DSN redaction for seed lists and `+srv`.
- `builtin-tool-table.integration.test.ts`, `pnpm test:build`, and
  `pnpm run test:mcpb`, which must still report no connector skipped.
- By hand: a `find`, an `aggregate` and a refused `delete` from Claude Code
  against a local container, and the SQL bundle started with a MongoDB
  connection string to read the rejection as a user would.

## As built

What the implementation found that this document did not say. The sections
above are otherwise as built.

- **The driver does not apply the client's BSON options to raw commands.**
  `useBigInt64` on the `MongoClient` reaches `find()` and the other helpers,
  but `db.command` and `runCursorCommand` hand back a `Long`. The option is
  passed with each command, and the serializer converts a `Long` as well as a
  `bigint`, so an Int64 stays exact whichever arrives.
- **Wrapper values are checked before `bson` decodes them.**
  `EJSON.deserialize` turns `{"$numberInt": "x"}` into `0` and
  `{"$date": "nope"}` into an invalid date without complaint. Each recognized
  wrapper has a check of its own, and decoding is canonical
  (`relaxed: false`), so `$numberInt` and `$numberDouble` keep their types.
- **More places where a value could change or a failure go unseen**, found
  in review of the first implementation and fixed:
  - `bson` wraps a `$numberLong` outside the signed 64-bit range (2<sup>63</sup>
    becomes -2<sup>63</sup>), so the range is checked first.
  - A `Timestamp` extends `Long` in the driver. The Int64 conversion tests
    the type tag, or a timestamp comes back as an integer.
  - A stored regular expression is read with `bsonRegExp: true`. As a
    JavaScript `RegExp` it loses the `x` option, and one with `s` fails the
    read.
  - `writeConcern: { w: 0 }` is refused as `INVALID_INPUT`. The server sends
    no result and no error for it, so a failed write read as a success.
  - The write-error message labels its count by command (inserted, deleted,
    matched and modified), names each failed operation's index, and says
    when an ordered command skipped the rest.
  - The request trace records a failure as its code and code name. The
    server's message can quote the document (a duplicate key's value), so it
    goes to the caller only.
  - Redaction fails closed on an unencoded `?` in a password, which
    otherwise hides the `@` and echoes the whole string.
  - The trace's sanitized error applies on every failure path
    (`ToolRequest.traceError`), including a classified `AUTH_FAILED`: the
    server's error 13 quotes the whole rejected command.
  - More wrapper values `bson` changes without complaint are refused: a
    `$date` outside the JavaScript Date range (stored as the epoch), a
    `$date` time with no zone (read in the host's timezone), base64 that is
    not base64 (empty binary), a hexadecimal `$numberDouble` (0), and a
    calendar day that does not exist (`2025-02-29`, rolled forward to March
    1). `$date` is built directly from the checked value. Base64 is checked
    by a scan: a regular expression with a repeated group overflows the
    stack on a 4 MiB value.
  - An update's partial-failure count separates upserts from matches.
- **A replica set adds `electionId` and `opTime` to every write reply.** They
  are dropped with `ok`, `$clusterTime` and `operationTime`.
- **The server does not interrupt server-side JavaScript at `maxTimeMS`.** A
  view that sleeps in `$function` ran for 24 s under a 1 s limit; a view slow
  through real work (a self-join) stopped at 1.0 s and at 5.0 s. The sample
  limit therefore holds for the case it was added for, and not for a view
  that blocks in JavaScript. The timeout tests use the self-join.
- **Field types are read unpromoted.** The sample is fetched with
  `promoteValues: false`, so an Int32 and a Double are told apart
  (`int | double`). Types use the names of the `$type` operator.
- **"Fields are inferred" is said twice**: in the tool description, and in a
  `note` on any `search_objects` response that lists fields. The note says
  "up to 100 documents"; the number actually sampled per collection is not
  carried through `TableColumn`.
- **The field form needs only `host`.** `user`, `password` and `database`
  are optional for `type = "mongodb"`, as they are in a connection string.
  `DB_TYPE=mongodb` keeps the five variables the other engines require.
- **Error code 13 (`Unauthorized`) is classified `AUTH_FAILED`**, as step 6
  says. A user who lacks the privilege for one command is therefore told to
  check the source's credentials and access.
- **The workbench shows `execute_command` with the placeholder
  `search_objects` has**, not the SQL form, which would send the command as a
  string.
- **SSH tunnels are refused twice**: by the loader for a TOML source, and by
  `ConnectorManager` for `--dsn` with `--ssh-host`.

## Deferred

Left out of v1 under the [scope rule](#goal). The first list is MongoDB's
own; the second is work that belongs to every engine.

MongoDB works without these:

- **Sampling budgets** beyond the per-sample time limit: field paths per
  collection and bytes read per collection. A collection with a 4096-float
  embedding field returned 5.3 MB for one sample.
- **A MongoDB bundle and plugin.** Designed in
  [After v1: bundle and plugin](#after-v1-bundle-and-plugin). Until then
  MongoDB is reached through `npx`, Docker, `--dsn` or a TOML file.
- **Running `execute_command` in the workbench.** The parameter form has no
  input for an `object` parameter, `frontend/src/api/tools.ts` reads
  `statements` where this tool returns a flat payload, and columns would have
  to be the union of keys across rows, since documents in one collection
  differ.
- **SSH tunnels.** One host works with `directConnection=true`. A tunnel
  forwards one port, so `mongodb+srv://` and seed lists cannot use one: a
  replica-set client dials the members' advertised addresses around it.
- **A client-side deadline** behind `maxTimeMS`, with
  `withClientQueryDeadline`: abort a plain command through the `signal`
  option, close a cursor, bound the cleanup by `CANCEL_QUERY_TIMEOUT_MS`.
- **Query attribution**, as a `comment` field on the command.
- **A warning at connect time** when every tool on a source is read-only and
  `connectionStatus` shows the user holds write privileges.
- **`$jsonSchema` validators** in `search_objects`, with their types and
  descriptions taking precedence over the sample.
- **More `read` commands**: `collStats`, `dbStats`, `dataSize`,
  `serverStatus`, `connectionStatus`, `ping`, `hello`, `buildInfo`.
- **The `bulkWrite` command**, with its cursor of per-operation results read
  and any failure raised.
- **Custom tools.** A `command` template with named placeholders, in place
  of `statement` and `$1`.
- **Atlas Search and vector indexes** in `search_objects`, through
  `$listSearchIndexes`.
- **Wire-compatible databases.** Amazon DocumentDB, Azure Cosmos DB for
  MongoDB and FerretDB speak the same commands with gaps. They may work
  through this connector as is. None is tested or claimed.
- **Interactive OIDC sign-in.** It needs a browser callback the server has
  no way to present, the same reason the DuckDB connector rejects `md:`.

Done since v1:

- **`health_check`**, from one `serverStatus`
  ([health-check.ts](../../src/connectors/mongodb/health-check.ts)):
  connections and the WiredTiger cache. `serverStatus` itself stays out of
  the `execute_command` read list: its reply is over 100 KB, and the tool
  returns the ten numbers an agent wants from it. Two things the reply does
  not say outright: the server counts every driver's waiting `hello` as an
  active connection, so `awaitingTopologyChanges` is subtracted; and
  operation durations are not in it, so the two `longest_*` fields are
  `null`. Those would need `$currentOp` and the `inprog` privilege.

These would serve every engine, so they should not arrive as part of MongoDB
support:

- **A response byte cap**, as a `max_bytes` tool setting beside `max_rows`.
  Documents vary far more in size than rows do, but a wide SQL column has the
  same problem. Open points for that design: what is counted (the serialized
  rows the client receives), a `truncated_by` field so an agent knows whether
  to narrow the filter or project fewer fields, and a first row that is over
  the cap by itself.
- **A cap on tables examined per `search_objects` call.** A field search
  with no `table` filter looks at every table until `limit` fields match,
  one query each, for SQL and MongoDB alike.
- **Redaction in the request trace.** `/api/requests` keeps the last 100
  requests per source with their full text, so `CREATE USER ... PASSWORD`
  puts a password there today. Once statements can be redacted, the MongoDB
  trace can carry the command document too.
- **A size bound on request-trace text**, in the store.
- **Confirmation before destructive commands.** The `confirm` verdict the
  access policy reserves.

## After v1: bundle and plugin

Not part of v1. MongoDB works without it through `npx`, Docker, `--dsn` or a
TOML file. The decisions below stand for when it is built.

The [MCPB bundle](../../mcpb/dbhub.toml) and the plugin each ship one fixed
TOML: `dsn = "${DBHUB_DSN}"` with a read-only `execute_sql`. Neither can
branch on the connection string, so with a strict loader a MongoDB connection
string fails there. MongoDB gets its own artifact in each channel, built from
the same server.

| Channel | Today | Added |
| --- | --- | --- |
| MCPB | `dbhub-<version>.mcpb` from `mcpb/manifest.json` and `mcpb/dbhub.toml` | `dbhub-mongodb-<version>.mcpb` from `mcpb/mongodb/`, display name "DBHub for MongoDB" |
| Claude Code and Codex | Plugin `dbhub` at `./plugin`, MCP server `dbhub` | Plugin `dbhub-mongodb` at `./plugin-mongodb`, MCP server `dbhub-mongodb`, listed in both marketplace files |

Both new artifacts carry the same policy:

```toml
[[sources]]
id = "default"
dsn = "${DBHUB_MONGODB_DSN}"

[[tools]]
name = "execute_command"
source = "default"
readonly = true
max_rows = 1000

[[tools]]
name = "search_objects"
source = "default"
```

Their manifests differ from the SQL ones in the name, the tool list, the
connection-string examples and the read-only wording, which must not claim an
engine-level backstop MongoDB does not have. The plugin has its own `setup`
and `explore` skills. Exploring documents (sample the fields, then project)
differs enough from exploring tables that one engine-neutral skill would
serve neither well.

The MongoDB artifacts read their connection string from `DBHUB_MONGODB_DSN`,
not `DBHUB_DSN`, so the two plugins can be installed together. Claude Code
and MCPB would not need the second name, since each sets the variable per
server from its own install prompt. Codex does:
[mcp.codex.json](../../plugin/mcp.codex.json) forwards a variable from
Codex's own environment, so two plugins forwarding `DBHUB_DSN` would hand the
same connection string to both servers and one would always fail to start.
One name in every MongoDB artifact also keeps `plugin-mongodb/dbhub.toml`
identical to `mcpb/mongodb/dbhub.toml`. The server names differ as well, so
the tools do not collide.

The loader's rejection, shown when the SQL bundle or plugin is given a
MongoDB connection string, then points at the new artifact instead of the
docs page:

```
Source "default" is MongoDB, which has no execute_sql tool. Use execute_command.
The DBHub bundle and plugin are configured for SQL databases. For MongoDB, install DBHub for MongoDB: https://dbhub.ai/docs/supported-databases#mongodb
```

The MongoDB artifacts reject a SQL connection string the same way.

Build and release changes:

- [build-mcpb.mjs](../../scripts/build-mcpb.mjs) takes a variant and reads
  `mcpb/<variant>/`. `pnpm run build:mcpb` builds both.
- [smoke-test-mcpb.mjs](../../scripts/smoke-test-mcpb.mjs) takes the same
  variant. See [Bundle smoke test](#bundle-smoke-test).
- [mcpb-release.yml](../../.github/workflows/mcpb-release.yml) uploads both
  assets to the release.
- `scripts/sync-version.mjs` and the `version` script's `git add` list cover
  `plugin-mongodb/`'s manifests and MCP configs.
- `plugin-consistency.test.ts` gains the same checks for the second plugin:
  versions match `package.json`, `plugin-mongodb/dbhub.toml` matches
  `mcpb/mongodb/dbhub.toml`, the connection-string prompt matches its MCPB
  manifest, and both marketplaces list both plugins.

It also adds MongoDB sections to `mcpb.mdx`, `claude-code-plugin.mdx` and
`codex-plugin.mdx`.

To verify: `pnpm run test:mcpb` and `pnpm run test:mcpb mongodb`,
`claude plugin validate ./plugin-mongodb`, the Codex throwaway-home install
from `CLAUDE.md` for the second plugin, and both plugins installed in one
Codex home with `DBHUB_DSN` and `DBHUB_MONGODB_DSN` set, both servers
starting.

### Bundle smoke test

Today's smoke test never reaches a database server. It starts the unpacked
bundle with `DBHUB_DSN=sqlite:///:memory:` and makes four checks: the tool
list is exactly `execute_sql` and `search_objects`, a `SELECT` succeeds, a
`CREATE TABLE` is refused as read-only, and no connector logged `Skipping`,
which is how a driver missing from the bundle shows up. PostgreSQL, MySQL and
the rest get only that last check. Their behavior is covered by the
Testcontainers integration suite.

Both bundles carry the same server and `node_modules`, so the existing run
already proves the MongoDB driver loads. What the MongoDB bundle adds is its
own TOML and manifest, and checking those means starting the server with a
MongoDB connection string. The bundled source is not `lazy`, so startup
connects, and there is no in-process MongoDB to stand in for SQLite.

The MongoDB variant starts a container with `@testcontainers/mongodb`,
which the integration suite needs anyway, and makes the same four checks
(decided 2026-12-24):

- the tool list is exactly `execute_command` and `search_objects`
- a `find` succeeds
- an `insert` is refused as read-only
- no connector logged `Skipping`

It runs as `pnpm run test:mcpb mongodb` and needs Docker, as
`pnpm test:integration` does. Plain `pnpm run test:mcpb` stays SQL-only and
Docker-free. `mcpb-release.yml` runs both; its runner has Docker.

Marking the bundled source `lazy` and pointing the test at an unreachable
address would avoid Docker, but it checks no query and changes what ships: a
wrong connection string would surface on the first tool call and not at
startup, unlike the SQL bundle.
