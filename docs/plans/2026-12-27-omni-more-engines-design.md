# Rely on Omni for statement splitting and more engines

**Resumed 2026-12-28.** The [goal](#goal) stands, and what is missing in
Omni is fixed in Omni. The plan, its order and the open gaps are tracked in
[#707](https://github.com/bytebase/dbhub/issues/707). This document records
what was built and measured.

| Engine | Today | Next |
| --- | --- | --- |
| MySQL, MariaDB | Omni, with DBHub's scanner as a guard (Stage 1, merged 2026-12-27 in [#702](https://github.com/bytebase/dbhub/pull/702)) | Fix what Omni rejects, then drop the guards |
| PostgreSQL | `libpg-query`, and the scanner for splitting | Move to Omni: see [PostgreSQL](#postgresql) |
| Oracle | Scanner | Move once Omni reads its [missing syntax](#stage-3-with-omni-as-it-is) |
| SQL Server | Scanner | Move once Omni's [split and nesting limit](#with-omni-as-it-is) are fixed |
| ClickHouse | Scanner | Move once Omni reads its [missing syntax](#stage-3-with-omni-as-it-is) |
| SQLite, DuckDB | Scanner | [Their own engines' parsers](#sqlite-and-duckdb), not Omni |

This widens the [Omni design](2026-12-27-omni-wasm-design.md), which limited
Omni to read-only classification on MySQL and MariaDB and said it "rewrites
no SQL".

## Goal

Read SQL text with Omni wherever Omni has a grammar, so DBHub stops
maintaining a second scanner and splitter. DBHub keeps the policy: what a
read-only tool may run, the restricted functions, `max_rows`.

**Gaps are fixed in Omni** (decided 2026-12-28). A read that Omni cannot
parse is refused on a read-only tool, so an engine moves only after Omni
reads the valid queries we know it rejects. For one day, from 2026-12-27,
the rule was to take Omni as it is and guard against its faults in DBHub.
The stages below that were skipped were judged under that rule.

The guards Stage 1 added for
[omni#2431](https://github.com/bytebase/omni/issues/2431),
[omni#2437](https://github.com/bytebase/omni/issues/2437) and
[omni#2438](https://github.com/bytebase/omni/issues/2438) stay until each
issue is fixed and the pinned commit moves.

**The read-only rules stay in DBHub.** Omni's own `ValidateQuery` checks the
kind of statement, not the functions it calls. It allows some attacks of the
read-only matrix: 19 of 54 on Oracle, 13 of 39 on ClickHouse, 12 of 61 on
MySQL, 10 of 51 on MariaDB and 5 of 74 on SQL Server. DBHub applies its
rules to facts read from Omni's AST, as it does for MySQL.

The database is the reference. Check a disputed text against a server, not
against another parser: see [PostgreSQL](#postgresql) for why.

## Order

1. **MySQL and MariaDB.** Splitting is [built](#stage-1-mysql-and-mariadb-split-by-span).
   Next is `SELECT SCHEMA()`, which Omni's MySQL parser rejects, so a
   read-only tool refuses it in 2.9.0.
2. **PostgreSQL.** Omni's parser has no known gap that blocks it.
3. **Oracle.**
4. **SQL Server.**
5. **ClickHouse.**
6. **Row limits**, for the engines above.

DuckDB, then SQLite, move to their own parsers separately.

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
- **Install size** has not changed yet. See [Size](#size) for what each
  engine adds.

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

### Where Omni differs from the servers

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

Among 1,306 texts Omni's T-SQL grammar parses, its split differs from
DBHub's on 181:

| Difference | Count | Example |
| --- | ---: | --- |
| Omni finds statements DBHub sees as one | 90 | `SELECT 1 a USE master`, `SELECT 1.0e0exec('DROP TABLE t')` |
| Omni keeps a body or a nested comment whole | 13 | `CREATE PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END` |
| Same count, different text | 78 | Text that is not SQL, and comments attached to another piece |

Unlike the MySQL one, this `Split` parses first and takes boundaries from
the statements. It falls back to cutting at semicolons when the parse
fails.

`Split` and `Parse` disagree on one text: `(SELECT * FROM t) ORDER BY 1`
is one statement to `Parse` and to SQL Server 2019, and two segments to
`Split`. When another statement follows, the `ORDER BY` lands in a segment
marked empty ([omni#2433](https://github.com/bytebase/omni/issues/2433)).

**Checked on a server, 2026-12-27.** SQL Server 2019 (15.0.4430.1) was
asked which statements it reads in each of the 1,306 texts, with
`SET SHOWPLAN_XML ON`: it returns one `Stmt` element per statement and
runs nothing. Where a statement starts was compared with Omni's segments.
Tables, procedures and databases a text names were created empty, since
the server plans nothing it cannot resolve.

| Result | Texts |
| --- | ---: |
| The server planned the text and Omni's split agrees | 1,104 |
| Differs: omni#2433 | 1 |
| Differs only in how the plan lists statements | 6 |
| The server could not plan the text | 195 |

Of the 181 differences from DBHub's splitter, the server sides with Omni
on 165, among them 80 of the 90 where Omni finds more statements.
`EXPLAIN SELECT 1` is two statements to the server, a call of a procedure
named `EXPLAIN` and a `SELECT` that runs. Thirteen of the 181 could not be
planned as written. Three were checked by hand in a form that could
(`SELECT 1[a]DELETE FROM t`, `WRITETEXT`, `UPDATETEXT`) and agree with
Omni. The other ten are not settled: four more `EXPLAIN` forms, a `#`
comment of another engine, two `CREATE VIEW` batches the server rejects,
and three that name a table function or column it cannot resolve.

The six listing differences are the plan's, not Omni's: it shows the
statements of a `BEGIN ... END` block one by one, shows none for
`CREATE SCHEMA`, and hides the text of `OPEN SYMMETRIC KEY`.

The 195 the server could not plan: 160 name something the placeholders do
not cover (a table function of another engine, an undeclared `@p1`, a
linked server), and 35 are rejected as syntax or by a batch rule though
Omni parses them. Those are harmless to the split, since the server runs
none of the batch, and they matter for classification: `CREATE TABLE t AS
SELECT 1`, `IS DISTINCT FROM` (SQL Server 2022 syntax), a byte order mark
inside the text, and `CREATE VIEW v AS SELECT 1; SELECT 2`, where the
server takes the rest of the batch for the view.

On these texts the split has one fault, omni#2433. A second one was found
later: see [Wider comparison](#wider-comparison). The 2019 image runs on an
ARM host under emulation.

### With Omni as it is

**Decided 2026-12-27: not built with Omni as it was.** The one gain below
does not pay for a patched build of Omni, a megabyte more to download and a
new way to stop the parser. Until Omni changes, SQL Server keeps today's splitting and read-only rules.

Two things in the pinned Omni have to be fixed, or guarded, before its T-SQL
parser can run in DBHub.

**The nesting limit is a constant.** Each grammar stops at 10,000 nested
constructs, and the adapter lowers that to 128, because Go's calls use the
host's stack in WASM. It can do so for MySQL, MariaDB, Oracle and
ClickHouse, where `maxNestingDepth` is a variable. In `mssql/parser` it is
a `const`. Measured with a T-SQL-only build on Node 22, each case in a
fresh process:

| Nested | 1,000 | 2,000 | 5,000 | 9,000 |
| --- | --- | --- | --- | --- |
| `SELECT (SELECT (...))` | parsed | `RangeError` | `RangeError` | `RangeError` |
| `(((1)))`, `CASE WHEN ... THEN CASE ...`, derived tables | parsed | parsed | `RangeError` | `RangeError` |
| `BEGIN BEGIN ... END END` | parsed | parsed | parsed | `RangeError` |
| `- - 1`, `~~1`, `NOT NOT`, `IF ... IF ...` | parsed | parsed | parsed | parsed |

A `RangeError` retires the runtime until DBHub restarts, so an 18 KB query
would end SQL analysis for every MySQL, MariaDB and SQL Server source. The
guard is to build with the constant lowered, from a patched copy of the
pinned module (a `replace` in `go.mod`). `go build -overlay` cannot do it:
Go 1.27.5 refuses to replace a file in its module cache. A scan that counts
nesting before the parse is the alternative, and has to know every
construct that nests.

A limit of 128 is too low for T-SQL. A parenthesis counts about twice and a
scalar subquery three times, so what SQL Server accepts (1,015, 504 `BEGIN`
blocks, 168 subqueries) needs 2,034. At 2,500 all of it parses, and 9,000
nested subqueries, parentheses, derived tables or `BEGIN` blocks get an
error instead of overflowing on Node 24. Filed as
[omni#2439](https://github.com/bytebase/omni/issues/2439).

**omni#2433.** A segment is used only when it parses alone as exactly one
statement, and a segment marked empty only when it holds no SQL. That
catches both forms of the fault: `(SELECT * FROM t)` followed by an
`ORDER BY 1` that parses as nothing, or that is marked empty. A batch that
fails the check is split and limited as today.

**What the stage then gives.** `max_rows` reaches every statement of a
batch that has no semicolons. Today only the first gets a `TOP`:
`SELECT * FROM big1 SELECT * FROM big2` is sent as `SELECT TOP 101 * FROM
big1 SELECT * FROM big2`, and the second result is cut after the driver
has read all of it. Statements are replaced in place, so the batch is sent
as written. The read-only check does not change: it finds a second
statement by its first word, the words that matter are reserved in T-SQL,
and a parse-based check is the separate piece described below.

**What it costs.** One module with all three grammars is 14.40 MB, 3.45 MB
compressed, against 9.88 MB and 2.48 MB today. A T-SQL module of its own
is 7.40 MB, 1.81 MB compressed, and keeps a failure there away from MySQL
and MariaDB. The scanner and today's splitting stay as the fallback, so no
code is removed.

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

### Stage 3 with Omni as it is

Measured 2026-12-27. Both grammars keep their nesting limit in a variable,
so the adapter can lower it, and neither has the problem that stopped
Stage 2. What stops this stage is coverage.

The read-only check can rest on a parser only if the parser reads what the
engine reads: a statement it rejects is refused, as on MySQL. Read
statements written to span each engine's syntax, one feature or two per
statement, were given to Omni, to today's check and to a server (Oracle
Free 23.26, ClickHouse 25.8). They are not a sample of what callers send.

| | Statements | Omni rejects, server accepts | Today's check refuses |
| --- | ---: | ---: | ---: |
| Oracle | 70 | 5 | 2, and `seq.NEXTVAL` on purpose |
| ClickHouse | 81 | 6 | 1, and 4 on purpose |

What Omni rejects and the servers run, narrowed down on 2026-12-28:

- **Oracle** ([omni#2440](https://github.com/bytebase/omni/issues/2440)):
  `LISTAGG(... ON OVERFLOW ...)`, `IGNORE NULLS` and `RESPECT NULLS`
  anywhere, `CAST(MULTISET(...) AS type)`, `AS` inside `XMLATTRIBUTES`,
  `XMLFOREST` and `XMLCOLATTVAL`, and `DEFAULT ... ON CONVERSION ERROR` with
  `VALIDATE_CONVERSION`.
- **ClickHouse** ([omni#2441](https://github.com/bytebase/omni/issues/2441)):
  `left`, `array`, `format` or `window` after a comma in the select list
  (`SELECT id, left(name, 3) FROM t`), `FILTER (WHERE ...)`, `DIV` and
  `MOD`, `PASTE JOIN`, `APPLY`, `EXCEPT` or `REPLACE` after `COLUMNS(...)`,
  and a lambda in parentheses. A bare lambda as a select item, one of the
  six, is read by the server and then fails (`BAD_ARGUMENTS`).

So Omni cannot be the check until it reads these. As it is, it could only
be asked first, with today's keyword rules deciding whatever it does not
read, and then it removes no code and adds a module: 9.59 MB for Oracle, 2.39 MB compressed, larger
than everything shipped today, and 3.57 MB for ClickHouse. Statement
boundaries already agree on both engines. Behind the check, Oracle runs
read-only calls in a `READ ONLY` transaction and ClickHouse under
`readonly = 1`.

What the code got wrong, found by the same statements, needed no
parser. Both were fixed on 2026-12-28:

- A query that starts with a parenthesis was refused on both engines:
  `(SELECT 1 FROM dual) UNION (SELECT 2 FROM dual)`. The check took the
  first word and found none. It now reads the word inside the
  parentheses, which must be `SELECT` or `WITH`, and applies every other
  rule to the whole text. The check is shared, so SQL Server, SQLite and
  DuckDB accept such a query too. MySQL and MariaDB, which the first Omni
  design had refuse one, followed the same day: the adapter reads the query
  inside the parentheses.
- Oracle's `WITH FUNCTION f ... BEGIN ... END; SELECT f FROM dual` was cut
  at each semicolon. The splitter now keeps it whole, as the server does.
  A read-only tool refuses it all the same: on Oracle 23.26 a function
  declared this way with `PRAGMA AUTONOMOUS_TRANSACTION` deleted rows and
  committed inside a `READ ONLY` transaction, and created a table through
  `EXECUTE IMMEDIATE`. Oracle also refuses such a query inside an inline
  view (ORA-32034), so its rows are capped as they are fetched.

Still as it was:

- `DBMS_LOB.SUBSTR` and `DBMS_LOB.GETLENGTH` are refused with the rest of
  `DBMS_LOB`. That is deliberate (they read a `BFILE`), and common in
  queries on `CLOB` columns.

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
startup memory down and does not reduce the download. None is added yet.

PostgreSQL adds 2.95 MB to the shared module (0.60 MB compressed), and
`libpg-query`'s 1.72 MB (0.34 MB compressed) goes.

## Checks

| When | Required |
| --- | --- |
| Before each stage | Every known difference between Omni and the engine fixed in Omni, or guarded in DBHub with a test that names the Omni issue. The nesting limit lowered and checked by `verify.sh` for the engine's grammar. |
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

### Wider comparison

Run 2026-12-28 on SQL that ships with each engine, at the same Omni commit.
The servers judged what Omni rejected, except Oracle's views, which are
valid by definition.

| Engine | Texts | What Omni gets wrong |
| --- | ---: | --- |
| Oracle 23, queries of its own views | 8,487 | Rejects 169, of which 156 use `CAST(MULTISET(...))`. Two causes are new: `FROM (VALUES ...)` and `XMLEXISTS(... PASSING BY REF ...)`. The view-only `WITH READ ONLY` is not counted. |
| SQL Server 2019, its system modules | 2,095 | The server parses 82 of the 681 it rejects. Most of the 82 call internal functions. The rest include `FROM ((SELECT ...) UNION ALL (SELECT ...)) d`, `FROM ::fn()` and cursor options in another order. |
| MySQL 8.0, examples in its help tables | 1,046 | `SCHEMA()`, and `INTO` after a parenthesized query |
| MariaDB 11.1, the same | 2,429 | `CYCLE ... RESTRICT`, and two DDL forms |
| ClickHouse 25.8, examples of its functions | 991 | `INSERT INTO t (*)` |

SQL Server also showed a second split fault. A procedure or trigger body
without `BEGIN ... END` runs to the end of the batch, and Omni reads only its
first statement as the body: `CREATE PROCEDURE p AS SELECT 1; SELECT 2` comes
back as two statements.

## PostgreSQL

Next to move. `libpg-query` is built from PostgreSQL's own parser, and Omni
matches it on what DBHub asks.

Compared 2026-12-28 on 59,073 statements: PostgreSQL 18.7's regression
scripts and Omni's grammar cases. DBHub's policy was applied to both trees.

- They accept the same texts except four: an empty one, and three with a
  malformed parameter such as `$1a`, which Omni rejects.
- Of the texts both accept, they never disagree on whether one is a read,
  whether it returns rows, or how many `?` operators it has.
- About 20 of the 12,000 syntax errors are worded differently.

The three `Split` faults in the table below need not hold it up, since
`Parse` gives the boundaries and reads the texts right. Both take the lines
after `COPY ... FROM stdin;` for data, as psql does, where the server reads
more statements. A read-only tool refuses `COPY`, so this matters for
writable batches only, and the move has to handle it.

`postgres-sql.ts` uses `libpg-query` for six things: read-only
classification, the row limiter's `isPostgresSelect`, the parameter
mapper's count of `?` operators, syntax error text, `explain_sql`
validation, and the load check. All six would move.

On DBHub's own test texts, Omni's PostgreSQL parser and `libpg-query` 18.2.4
both accept 1,260 texts and agree on root statements, called functions, `INTO`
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

## Row limits

Omni can rewrite a query to add a limit. On MySQL 8.0, MariaDB 11.1 and
Oracle 23, no rewrite tried caused an error the original query did not have
(758, 1,142 and 1,343 queries). The rewriters are in Omni's `analysis`
packages, and importing one adds 7 to 19 MB of WebAssembly per engine, so
they need a package of their own first. On SQL Server, `TOP ... PERCENT` and
`TOP ... WITH TIES` can return extra rows
([omni#2429](https://github.com/bytebase/omni/issues/2429)). On PostgreSQL,
`FETCH FIRST n ROWS WITH TIES` is left as it is.

## SQLite and DuckDB

They need no grammar in Omni. DBHub ships both engines, and each can report
how it reads a statement. Checked 2026-12-28 with SQLite 3.53.1 on Node 24.18
and DuckDB 2.0.1.

- **DuckDB.** `extractStatements` splits, and `json_serialize_sql` returns the
  parse tree with the files and functions a query uses. It does not serialize
  `EXPLAIN` or `PIVOT`.
- **SQLite.** Preparing a text compiles its first statement, and `sourceSQL`
  shows where that ends. Reading rows with `iterate` and stopping replaces the
  added `LIMIT` (Node 22.13). `setAuthorizer` reports each action and function
  before anything runs (Node 24.10). It reports nothing for `VACUUM`, so
  today's read-only settings stay.

`sql-parser.ts` can go when no engine uses it, and when placing the
attribution comment, checking custom tool parameters and the `sql_mode` check
have a replacement.
