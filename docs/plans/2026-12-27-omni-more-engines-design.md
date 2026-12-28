# Rely on Omni for statement splitting and more engines

**Stage 1 built 2026-12-27** on `feat/omni-split-mysql`, not merged. Stages
2 and 3 are proposed. This widens the
[Omni design](2026-12-27-omni-wasm-design.md), which limited Omni to
read-only classification on MySQL and MariaDB and said it "rewrites no SQL".

## Goal

Read SQL text with Omni wherever Omni has a grammar, so DBHub stops
maintaining a second scanner and splitter. DBHub keeps the policy: what a
read-only tool may run, the restricted functions, `max_rows`. When Omni
reads text differently from the database, fix Omni. Do not add a
workaround in DBHub.

The database is the reference. Check a disputed text against a server, not
against another parser: see [PostgreSQL](#postgresql-deferred) for why.

## Order

1. **MySQL and MariaDB: split by byte span.** Omni is already loaded for
   them. No new grammar, no new policy.
2. **SQL Server.** The largest gain: Omni finds statement boundaries that
   have no semicolon.
3. **Oracle, then ClickHouse.** Their statement boundaries already agree
   with DBHub's, so the gain is in classification.

[PostgreSQL](#postgresql-deferred) keeps `libpg-query` for now (decided
2026-12-27). SQLite and DuckDB keep today's scanner until Omni has a
grammar for them.

## What changes for users

- **Batches are sent as written.** A batch is cut at statement boundaries
  and each statement is the caller's own bytes, not text rejoined by
  DBHub. The bug in [#699](https://github.com/bytebase/dbhub/pull/699)
  cannot happen.
- **Bodies are one statement.** `CREATE PROCEDURE p() BEGIN SELECT 1;
  SELECT 2; END` and a trigger body are read as one statement. DBHub's
  splitter cuts them at each semicolon, and under `max_rows` the
  connector wrote a `LIMIT` into the body's `SELECT`, which the server
  then stored.
- **`max_rows` covers what a `CALL` returns.** No `LIMIT` reaches a
  procedure's own statements, so each of its results is cut to `max_rows`
  after the server sends it. Before, they came back whole.
- **Install size**, when the later engines are added. See
  [Size](#size).

## Stage 1: MySQL and MariaDB split by span

Omni's `Split` is a scanner. It does not parse, so it cannot reject vendor
syntax, and it returns each statement's byte range in the original text.

- The adapter gains a call that returns ranges. TypeScript slices the
  caller's text.
- Both connectors send the batch whole. When nothing is rewritten, send
  the original text. When `max_rows` or the tag changes a statement,
  replace that range and leave the bytes between statements alone.
- The read-only check and the connector take the split from one call, so
  they cannot disagree.
- `Split` is linear and has no nesting. The 100 KiB cap and the 128-level
  cap stay on parsing only.
- Keep requiring one parsed statement per segment on read-only calls.
  Where `Split` and `Parse` disagree below, that rule refuses the call.

### As built

`omni/split.go` adds `splitSQL(dialect, sql)` to the adapter. It returns
each segment's start and end as UTF-16 offsets, so TypeScript slices the
string it has, and whether the segment holds only whitespace and comments.
`readMySQLBatch` (`src/utils/mysql-batch.ts`) turns that into the batch's
statements. The connector and the read-only check both call it.

- **The scanner still checks the mode.** `Split` reads the default
  `sql_mode` only. DBHub's scanner still reads the batch under every mode
  (`hasConsistentSplit`), and every boundary Omni reports has to be one the
  scanner finds too. Otherwise the batch is sent as written and its rows
  are capped in the connector, as before. So this stage removes no scanner
  code. That needs the modes in Omni's `Split`.
- **`DELIMITER` goes to the server as written.** A `DELIMITER` line is in
  none of Omni's segments, so the text between two segments is not one
  `;` and the batch is not rewritten. Both servers reject the word.
  Read-only calls refuse it before that.
- **Pieces without SQL are left out.** Checked on MySQL 8.0.42 and
  MariaDB 10.11.20: a comment after the last `;` is answered with an OK of
  its own, and a comment or nothing between two `;` is a syntax error.
  The old connector dropped such pieces only when it rebuilt the batch,
  which is nearly always, since the tag is always on. Now it always does.
- **The split is capped at 256 KiB**, not unlimited. `Split` is linear,
  but in WASM a megabyte of bare `;` held the thread for 0.34 s. At
  256 KiB the slowest input found takes about 110 ms, in line with the
  parse limit. A longer batch is sent as written.
- **More results than statements caps every result.** A `CALL` returns
  what its procedure selects, and Omni can miss a boundary
  ([omni#2431](https://github.com/bytebase/omni/issues/2431)). No `LIMIT`
  can be matched to a result then.
- **A parser that cannot be used does not stop a writable call.** The
  batch is sent as written. A read-only call is refused, as before.
- **A `;` that ends a statement's last comment is not its terminator.**
  `SELECT 1 -- a;` followed by `; SELECT 2` failed before with the tag
  on: the comment's `;` was moved behind the tag and the batch then held
  an empty statement. A segment never holds its own terminator, so the
  connector now knows the difference.

Where Omni's `Split` is wrong, found so far:

- **A boundary missed.** A bare `begin` used as a name with more of the
  statement after it (omni#2431), and a scalar `IF()` right after `THEN`
  or `ELSE` in a `CASE` expression
  ([omni#2438](https://github.com/bytebase/omni/issues/2438),
  `SELECT CASE WHEN 1 THEN IF(1,2,3) ELSE 4 END; SELECT 2`), are taken
  for the start of a body, so two statements come back as one segment.
  The parser reads no single statement in it. The read-only check then
  reads the pieces DBHub's scanner cuts the segment into, one parsed
  statement each, which is how every batch was read before this stage.
  The connector adds no `LIMIT` there and caps the rows itself.
- **A body ended early.** A column, alias or variable named `end` closes
  the body ([omni#2437](https://github.com/bytebase/omni/issues/2437)), so
  the rest of it comes back as statements of the batch. Omni's parser
  rejects such a routine too. With
  `max_rows` one of them got a `LIMIT`, and the server stored it in the
  routine. A batch that creates or alters a procedure, function, trigger
  or event (`definesRoutine`) now gets no `LIMIT` on any statement, and
  its rows are capped in the connector. It never got the tag.

Both are held by tests in `mysql-batch.test.ts`,
`mysql-family-statements.test.ts` and the "statements of a batch"
integration cases. Each guard goes when its issue is fixed in Omni and
the pinned commit moves.

The reply to `splitSQL` counts its closing bracket against the 512 KiB
limit. Without that, 39,034 empty pieces after a four-character statement
made a reply one byte too long, the runtime took it for a broken adapter
and gave the parser up until restart.

Still open:

- **SQL mode.** `mysql/parser.ParseInSession` takes `ANSI_QUOTES`.
  `Split` takes no mode, and neither takes `NO_BACKSLASH_ESCAPES`. Add
  the modes to Omni, then drop the scanner's part above.

### What Omni must fix first

Checked on MySQL 8.0.42 and MariaDB 11.1.6 with multi-statement queries.

| Text | Server | Omni | Engine |
| --- | --- | --- | --- |
| `CREATE TEMPORARY TABLE t1 (begin int); SELECT 2` | Two statements | `Split` returns one segment: `begin` as a table, column or alias name opens a block. `Parse` reads two. ([omni#2431](https://github.com/bytebase/omni/issues/2431)) | Both |
| `SELECT 1 /*!99999 /* x */ ; SELECT 2 */` | One statement | `Parse` reads two | MySQL |
| `SELECT 1 /*!999999 ' */; SELECT 2 -- '` | Two statements | `Split` returns one, `Parse` fails: "unterminated comment" | MySQL |
| `SELECT 1 /*!999999 sql_cache /* */; SELECT 2 -- */` | One statement | `Parse` fails: "unterminated comment" | MySQL |

The last three are version comments, and one cause
([omni#2432](https://github.com/bytebase/omni/issues/2432)): the MySQL
grammar runs every `/*!NNNNN` body, and a server below that version reads
it as a comment. Read-only calls refuse every `/*!` and `/*M!` before Omni
sees them, so they matter for writable batches only. The MariaDB grammar
reads all three as the server does.

Omni is right and DBHub's splitter wrong on procedure and trigger bodies,
and on `/*M!` under MySQL, where it is a plain comment.

No statement in the MySQL or MariaDB tests was rejected by Omni's grammar.
The 26 and 27 texts it rejected are malformed on purpose.

## Stage 2: SQL Server

T-SQL needs no semicolon between statements. DBHub's splitter cuts at
semicolons only, and the read-only rules find a second statement by
searching for words. Omni's `Split` and `Parse` both return statements.

Among 1,276 texts Omni's T-SQL grammar parses, its split differs from
DBHub's on 177:

| Difference | Count | Example |
| --- | ---: | --- |
| Omni finds statements DBHub sees as one | 90 | `SELECT 1 a USE master`, `SELECT 1.0e0exec('DROP TABLE t')` |
| Omni keeps a body or a nested comment whole | 13 | `CREATE PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END` |
| Same count, different text | 74 | Text that is not SQL, and comments attached to another piece |

Unlike the MySQL one, this `Split` parses first and takes boundaries from
the statements. It falls back to cutting at semicolons when the parse
fails.

`Split` and `Parse` disagree on one text: `(SELECT * FROM t) ORDER BY 1`
is one statement to `Parse` and to SQL Server 2019, and two segments to
`Split`. When another statement follows, the `ORDER BY` lands in a segment
marked empty ([omni#2433](https://github.com/bytebase/omni/issues/2433)).

Only that bug was checked on a server. Run the comparison's other
differences on one before this stage. The 2019 image started here on an
ARM host under emulation.

Classification needs its own facts and its own review: a procedure called
without `EXEC`, dynamic SQL, `SELECT ... INTO`. Keep
[`runRolledBack`](../../src/connectors/sqlserver/request-helpers.ts) as
the backstop.

## Stage 3: Oracle and ClickHouse

Boundaries agree with DBHub's splitter on every text both read. The
differences are which piece a comment is attached to.

- **Oracle.** `Parse` reads one statement. A script goes through `Split`,
  which knows `/` and PL/SQL blocks.
- **ClickHouse.** `Parse` reads one statement, as the server does per
  request. Omni reads `#x` as a comment. ClickHouse 25.8 reads `# x` and
  `#!x` as comments and rejects `#x`
  ([omni#2434](https://github.com/bytebase/omni/issues/2434)).

## Size

Parse-and-split-only WASM builds with the adapter's flags. The real
adapter is larger.

| Module | Raw | Compressed |
| --- | ---: | ---: |
| MySQL and MariaDB (today) | 8.47 MB | 2.13 MB |
| SQL Server alone | 7.40 MB | 1.81 MB |
| Oracle alone | 9.59 MB | 2.39 MB |
| ClickHouse alone | 3.57 MB | 0.96 MB |
| All five in one module | 21.04 MB | 4.83 MB |

The 2.9.0 npm tarball is 3.12 MB. All five would add about
2.7 MB. One module per engine, loaded when a source needs it, keeps
startup memory down and does not reduce the download. Decide at Stage 2.

## Checks

| When | Required |
| --- | --- |
| In Omni, before each stage | The rows above for that engine fixed, each with a test. DBHub's texts for the engine added to Omni's tests against a server. |
| Stage 1 pull request | [`mysql-family-statements.test.ts`](../../src/connectors/__tests__/mysql-family-statements.test.ts) asserting the bytes sent. Every text where the two splitters differed. Both SQL modes. The read-only matrix unchanged. |
| Each later stage | The read-only matrix for that engine through the compiled adapter. The comparison re-run with every difference checked on a server. Package size against the baseline. |
| Release | Load and parse from packed npm, Docker and the MCP Bundle with `--omit=optional`. |

## How this was measured

Go 1.27.3 built Omni at `e314db6509f1` natively. A program printed Omni's
split and parse for each text. A script compared them with DBHub's
splitter. The corpus is every string literal with a space in DBHub's test
files: 6,461 texts, including the adversarial cases behind earlier
read-only fixes. Disputed texts were then sent to servers started from the
test images.

This is a corpus, not a proof. No WASM timing was taken.

## PostgreSQL: deferred

Kept on `libpg-query` for now. Revisit after the stages above. What was
found, for that day:

`postgres-sql.ts` uses `libpg-query` for six things: read-only
classification, the row limiter's `isPostgresSelect`, the parameter
mapper's count of `?` operators, syntax error text, `explain_sql`
validation, and the load check. All six would move.

On the corpus, Omni's PostgreSQL parser and `libpg-query` 18.2.4 both
accept 1,260 texts and agree on root statements, called functions, `INTO`
and locking for all of them. Both reject 5,198, with the same error
position wherever the message is the same.

Sent to PostgreSQL 14.18, 16.9 and 18.7:

| Text | PostgreSQL | `libpg-query` | Omni |
| --- | --- | --- | --- |
| `SELECT 'a'` newline `-- c` newline `'b'` | `ab`: a `--` comment does not end string continuation | Syntax error | One string |
| `SELECT $1DELETE FROM t` | 16 and 18: "trailing junk after parameter" | Reads it | Same error as the server |
| A byte order mark before `SELECT 1` | Syntax error | Syntax error | Accepted, as psql does |
| `SELECT E''` newline `'\' , '; SELECT 'second'` | Two statements | Two | `Split` returns one segment ([omni#2430](https://github.com/bytebase/omni/issues/2430)). `Parse` reads two. |
| `SELECT $é$; COMMIT; $é$` | One statement | One | `Split` returns three: a dollar-quote tag is read as ASCII only ([omni#2435](https://github.com/bytebase/omni/issues/2435)) |
| `SELECT begin atomic FROM (SELECT 1 AS begin) q; SELECT 2` | Two statements | Two | `Split` returns one: `begin atomic` as names opens a body ([omni#2436](https://github.com/bytebase/omni/issues/2436)). `Parse` reads two. |

So `libpg-query` is not the server either. On the first row it sees two
adjacent string constants where the server sees one. No statement was
found where that reading is a valid read, so today these are refused.
That was not proven for every text.

PostgreSQL would add 2.95 MB to the module (0.60 MB compressed) and remove
`libpg-query`'s 1.72 MB (0.34 MB compressed).

## Deferred

- **Row limiting from the AST**, per engine, after its split.
- **SQLite and DuckDB**, once Omni has their grammars. DuckDB already asks
  its own parser for the statement type.
- **Deleting `sql-parser.ts`**, when no engine uses it.
