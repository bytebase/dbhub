# Use Omni ASTs for MySQL and MariaDB read-only checks

**Implemented locally, 2026-12-27.** Keep TypeScript and the existing `npx`
command. Replace MySQL and MariaDB keyword classification with one
synchronous branch beside PostgreSQL in [`classifyStatement`](../../src/utils/sql-access-policy.ts).
[Omni](https://github.com/bytebase/omni/tree/e314db6509f1eccaaabdc46b532b69b5cc405a99)
parses SQL in WebAssembly (WASM). DBHub applies the policy. An AST
distinguishes a `WITH` query from a write and `REPLACE()` from `REPLACE INTO`.
Remove the old classification path in the same change. Never compare
classifiers or fall back to keywords.

All ten connectors keep their drivers, parameter binding, pooling,
credentials, transaction protections, session handling, attribution and
row limits. Omni owns no connections and rewrites no SQL.

## What changes for users

- **Read-only SQL.** An ambiguous, malformed or unsupported statement
  denies the whole batch. For actual timings, use `EXPLAIN ANALYZE SELECT`
  on MySQL or [`ANALYZE SELECT` on MariaDB](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/analyze-and-explain-statements/explain-analyze)
  through `execute_sql` or a custom tool. The target must itself be an
  allowed read. The separate [`explain_sql` tool](../../src/tools/explain-sql.ts)
  continues to produce plans without executing the target.
- **Limits.** SQL entering Omni has a 100 KiB UTF-8 limit across the batch.
  This is new for stdio. HTTP already limits the entire JSON request to
  100 KiB. The parser allows 128 active nesting entries. Simple examples
  fit 125 nested `ABS` calls, `CASE` expressions or pairs of parentheses,
  or 62 nested scalar subqueries or derived tables. [MySQL 8.0.46](https://github.com/mysql/mysql-server/blob/mysql-8.0.46/sql/sql_lex.cc#L554-L561)
  accepted 63 of those subquery and derived-table levels and rejected 64.
  Flat filters with hundreds of terms can still pass.
- **Selective installs.** All distributions include the parser, even with
  `--omit=optional`. This costs about 2.5 MB of download for every install.
  Drivers are still optional. Only MySQL and MariaDB sources load the parser.
- **TiDB and Doris.** Use the MySQL grammar for every MySQL-protocol
  source. Defer dedicated grammars and flavor detection for classification.
  Some vendor-specific reads will be denied. Keep the existing
  [transaction safeguards](../../src/utils/readonly-transaction.ts).
  TiDB relies on classification for DDL and Doris has no transaction guard.
  Document supported alternatives without recommending wider grants.

The prototype ran distinct, server-accepted, valid UTF-8 statements from
the pinned [TiDB](https://github.com/bytebase/omni/blob/e314db6509f1eccaaabdc46b532b69b5cc405a99/tidb/parser/testdata/README.md)
and [Doris](https://github.com/bytebase/omni/blob/e314db6509f1eccaaabdc46b532b69b5cc405a99/doris/parser/testdata/README.md)
corpora through the MySQL parser. The native grammar identified single
queries without output targets, `SHOW` and plain plans or descriptions.
These are grammar rejection rates on fixtures. Production impact is unknown.

| MySQL grammar rejected | Queries | SHOW | Plans and descriptions | Total |
| --- | ---: | ---: | ---: | ---: |
| TiDB | 144/9,253 (1.6%) | 142/500 (28.4%) | 2,686/3,437 (78.1%) | 2,972/13,190 (22.5%) |
| Doris | 434/1,564 (27.7%) | 242/334 (72.5%) | 33/49 (67.3%) | 709/1,947 (36.4%) |

## Integration

1. **Load once.** Follow [`libpg-query`](../../src/utils/postgres-sql.ts).
   In [`prepareSources`](../../src/config/prepare.ts), check for Omni
   beside `assertPostgresParserLoaded()`. Load synchronously on the first
   MySQL or MariaDB source, including on reload. Missing or incompatible
   assets fail startup or the candidate reload. Advise reinstalling DBHub
   for a broken distribution or running `pnpm build:omni` in a checkout.
   Other sources alone never load Omni.
2. **Classify on demand.** Keep [tool definition](../../src/tools/index.ts)
   hints and the [dynamic](../../src/tools/execute-sql.ts) and
   [custom](../../src/tools/custom-tool-handler.ts) execution gates.
   Reclassify the unbound template on each read-only call after connection
   and grant checks. No stored classes or flavor-specific state. In
   `sqlVerdict`, bypass Omni for unrestricted MySQL-family execution.
   Hints convey no permission.
3. **Check the batch before parsing.** Measure UTF-8 bytes before splitting.
   Above 102,400 bytes, return `INVALID_INPUT` for read-only calls and
   mark template hints conservatively without invoking WASM. Keep the
   [scanner](../../src/utils/sql-parser.ts) checks for executable comments,
   including existing safe modifier exceptions. Reject `DELIMITER` and
   ambiguous readings under `ANSI_QUOTES` or `NO_BACKSLASH_ESCAPES` that
   could change boundaries or hide an effect. Check these before dropping
   comment-only pieces. An empty batch cannot establish a read.
4. **Require one root per piece.** In `classifySQL`, reuse the
   [connector's](../../src/connectors/mysql-family-connector.ts) consistent
   split and comment handling. Both drivers send the batch together.
   Deny inconsistent splits on read-only calls. Parse each original
   executable piece once with `parser.Parse` and require exactly one root.
   Combine classes with `stricterClass` before dispatch. Never run a
   permitted prefix. No statement spans cross the bridge.
5. **Handle failures.** Parse errors, including excessive nesting, yield
   `unknown` and a sanitized `READONLY_VIOLATION` explaining that DBHub
   could not establish a read. No private error matcher or second parse.
   Any failed template analysis produces a conservative hint and leaves
   configuration preparation usable. After a successful initial load, do
   not reassert runtime health on reload. A retired instance must never
   prevent [grant revocation](../../src/config/reload.ts).

## Read-only allowlist

This table defines the allowed forms. Check `ValuesSource` and MySQL's
`TableSource` on the leading query, following the left branch of set
operations and going into parentheses (`ParenSource`). A `SelectStmt` alone
is insufficient. Apply the existing
[function restrictions](../../src/utils/read-only-rules.ts) everywhere,
including qualified and quoted names, CTEs, subqueries, plan targets and
both arms of set operations. Reject unknown nodes or incomplete facts.

| Form | Rule |
| --- | --- |
| `SELECT` and `WITH … SELECT` | Allow only reviewed query forms without `INTO`. Reject file output and variable targets. Allow one that opens with a parenthesis by the query inside it (changed 2026-12-28; the first version denied it). Keep top-level `TABLE` and `VALUES` denied, in parentheses too, even when represented by `SelectStmt`. |
| `SHOW` | Allow reviewed forms subject to the same expression checks. |
| Non-executing `DESCRIBE`, `DESC` and `EXPLAIN` | Allow a supported plan, including a plain plan of a write, subject to the function restrictions. |
| Executing plan | Apply the target's full classification, including `INTO` and restricted calls. Only a `read` target passes. A missing or unsupported target is `unknown`. |

The [read-only matrix](../../src/utils/__tests__/read-only-matrix.test.ts) covers these cases.

| SQL | Expected result |
| --- | --- |
| MySQL `EXPLAIN ANALYZE SELECT 1` | Allow as `read`. |
| MariaDB `ANALYZE SELECT 1` | Allow as `read`. This adds MariaDB's native timing syntax. Both the pinned parser and MariaDB 10.11.19 reject `EXPLAIN ANALYZE SELECT 1`. Do not rewrite it. |
| MariaDB `ANALYZE FORMAT=JSON SELECT 1` | Allow as `read`. The output format leaves the target's class unchanged. |
| MariaDB `ANALYZE (SELECT 1)` | Allow as `read`, as its target is on its own. |
| MariaDB `ANALYZE VALUES (1)` | Deny. The target has `ValuesSource` and is denied on its own. |
| MySQL `EXPLAIN ANALYZE UPDATE t SET a = 1` or MariaDB `ANALYZE UPDATE t SET a = 1` | Deny as `dml`. Plain `EXPLAIN UPDATE t SET a = 1` remains allowed. |
| MySQL `EXPLAIN ANALYZE SELECT 1 INTO @a` or MariaDB `ANALYZE SELECT GET_LOCK('x', 1)` | Deny just as for the underlying query. |
| `ANALYZE TABLE t` | Deny table maintenance on both dialects. |
| `(SELECT 1) UNION (SELECT 2)` and `WITH c AS (SELECT 1) (SELECT * FROM c)` | Allow as `read` on both dialects. |
| `(SELECT 1) INTO OUTFILE '/tmp/x'`, `(TABLE t)` and `(SELECT 1) UNION (SELECT LOAD_FILE('x'))` | Deny on both dialects, as without the parentheses. |

Preserve [tested classes](../../src/utils/__tests__/sql-access-policy.test.ts)
for known DML, DDL and admin operations, including restricted calls.
Everything unrecognized is `unknown`. Only `read` passes. Keep the
[existing behavior](../../src/connectors/__tests__/shared/mysql-family-suite.ts)
for expression assignments, `LAST_INSERT_ID(5)` and locking reads.
The [shared-session caveats](../docs/config/access-control.mdx#shared-connections)
still apply.

## Parser and runtime

- Go returns the statement form, `INTO` presence and normalized function
  names. For a plan, include `ExplainStmt.Analyze` and the target form
  from `ExplainStmt.Stmt`. Classify that subtree in TypeScript from the
  same facts as a standalone statement. Keep the AST in Go. Use a worklist and
  `ast.Inspect` for immediate children only. Bound the reply and reject
  incomplete traversal. No recursive walk or independent tree-depth cap.
- Bind the private `maxNestingDepth` variable in each pinned parser with
  [`//go:linkname`](https://pkg.go.dev/cmd/compile).
  Check both defaults are 10,000, set both to 128 once before registering
  the callback and verify behavior in the artifact tests. This depends on
  private symbols and their exact Go types. If a pin breaks the binding,
  hold the previous artifact. No vendoring or upstream patch.
- Construct the Go glue, typed arrays and WASM instance in one private
  Node context. Pass strings. Discard runtime output through a private
  `fs.writeSync` and silent console to protect MCP stdout. Wrap timer
  callbacks, cancel pending timers on failure and observe Go exit.
- Recover ordinary Go panics inside the callback. Discard partial results
  and fail that call with `EXECUTION_ERROR`. Any exception escaping the
  WASM call (including a host-stack `RangeError`), malformed reply, failed
  timer resume or unexpected exit sets one permanent failure flag.
  Log the failure once on stderr without SQL or exception details. Tell
  callers an operator must restart DBHub, including on subsequent calls
  requiring Omni. Never rebuild on demand. Existing hints can outlive the instance. Newly built hints
  default to `readOnlyHint: false` on failure.

## Distribution and checks

Build the [Go adapter](../../omni/README.md) from pinned sources during
the backend build. CI reads the Go version from `omni/go.mod`. The Docker
builder uses the same version. The generated WASM, matching Go runtime
glue and third-party notices stay out of Git. [tsup](../../tsup.config.ts)
copies them to `dist/omni/`. npm, Docker and the MCP Bundle ship these
assets alongside the server. There is no separate parser npm package.

Test commands prepare `omni/build/` automatically. Reuse cached assets
when the Go sources, module files and build script match. On a cache miss
without Go, unit tests can fetch the CI archive from the public
`omni-assets` prerelease. Verify the source fingerprint and the archive
checksum against [the checked-in pin](../../omni/prebuilt.json) before
extraction. CI builds from source and verifies the pin before upload.
Unpublished edits require local Go or Docker BuildKit. A checksum mismatch
or failed build stops the test run. Never skip the read-only matrix.
Published installations require neither Go nor a parser download.

| When | Required checks |
| --- | --- |
| Parser artifact or build inputs change | Pin Go and Omni with module checksums. Verify the Go AST manifest of nesting references and variable types, plus the field manifest for accepted AST nodes. Review recursion changes in the source diff. Replay both grammar corpora and the depth fixtures. Record hashes, versions and licenses. |
| DBHub CI | Run the [read-only matrix](../../src/utils/__tests__/read-only-matrix.test.ts) through the compiled adapter, including mixed batches, ambiguous modes, deeply nested restricted calls, conservative hints and revocation after failure. Check 102,399 / 102,400 / 102,401 UTF-8 bytes and flag package growth against the measured baseline. |
| Before merging the migration | Measure cold and cached startup, RSS, event-loop delay and concurrent latency in the packed server, including large batches, reloads and a SQLite-only control. Revisit synchronous parsing if stalls are unacceptable. |
| DBHub release | Smoke-test loading and parsing from packed npm, [Docker](../../Dockerfile) and the [MCP Bundle](../../scripts/build-mcpb.mjs). Verify the bundled parser with `--omit=optional` and an explicitly installed driver. |

Run bounded fuzzing periodically. Keep regression cases for any panic,
hang or incomplete result. Resolve known failures before shipping the
affected artifact. Repeat instrumented timer tests when the glue or bridge
changes.

## Implementation checks

The bundled DBHub npm tarball measured 3.10 MB compressed and 12.08 MB
unpacked. The parser accounts for about 2.50 MB compressed and 9.89 MB
on disk, including a 9,870,452-byte WASM module. The [adapter](../../omni/README.md)
passed the 468 fresh-process checks below. The packed server parsed both
dialects on Node 22.5 with `--omit=optional`, both drivers installed
explicitly and no Go on the path. Docker and MCP Bundle checks also passed.

Before bundling, the packed HTTP server on macOS arm64 with Node 24.1 used one lazy source
and one custom tool. Startup ran from process launch to the first successful
`/healthz`. Each reload replaced the tool's SQL while a separate process
polled `/healthz` on loopback. This measures classification during tool
preparation without any database execution.

| Measurement | SQLite control | MySQL | MariaDB |
| --- | ---: | ---: | ---: |
| First launch after install | 511 ms | 457 ms | 393 ms |
| Median of three subsequent launches | 450 ms | 370 ms | 414 ms |
| Median startup RSS on subsequent launches | 173 MiB | 213 MiB | 213 MiB |
| Peak health request latency during a 256-statement reload | 4 ms | 26 ms | 39 ms |
| Peak health request latency during a 100 KiB sum reload | 38 ms | 130 ms | 96 ms |
| Peak event-loop delay during that sum | 40 ms | 134 ms | 97 ms |
| RSS after both large reloads | 197 MiB | 284 MiB | 263 MiB |

Startup varied substantially across runs. Each reload figure is one
observation. A large expression can stall unrelated requests for over
100 ms. Keep synchronous parsing for simplicity and revisit isolation if
workloads routinely approach the limit.

## Prototype evidence

Go 1.27.5 linked both parsers at `e314db6509f1` natively and
under WASM with default linker checks. The 39 fixtures (18 MySQL, 21
MariaDB) cover 19 nesting checkpoints. Across macOS arm64 Node 22.5.0
and 24.1 and Alpine arm64 Node 22.24, the proposed build parsed depths
127 and 128 and returned parse errors at 129. A test build parsed 256.
All 468 fresh processes handled the next query on the same instance.
The measured depths apply to these fixtures. Stack use varies by production.

The figures below measure the standalone prototype bridge, excluding
DBHub policy, transport and database execution.

| Measurement | macOS Node 24.1 | Alpine Node 22.24 |
| --- | ---: | ---: |
| Load through first reply | 35 ms | 67 ms |
| Mean warm parse and walk | 92 µs | 236 µs |
| RSS increase after warm-up and 1,000 calls | 138 MiB | 43 MiB |
| First 100 KiB sum after warm-up | 126 ms | 156 ms |

The first three rows use medians of five processes per host. The sum uses six.
A main-thread parse blocks other requests until it returns.
