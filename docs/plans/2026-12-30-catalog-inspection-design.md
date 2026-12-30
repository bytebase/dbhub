# Batched column reads for `search_objects`

**Proposed · 2026-12-30**

Add one optional connector method, `getColumns(schema, relations)`, that
reads column details for many tables or views in one call. Connectors with
a catalog query that can do this implement it. The others keep
`getTableSchema`. Start with PostgreSQL.

No new catalog object, no new search rules. The
[MCP contract](../docs/tools/search-objects.mdx), Workbench, driver
dependencies and connection lifecycle stay unchanged.

## What is slow today

The [connector](../../src/connectors/interface.ts) has two column reads.
`getColumnNames(schema, tables)` reads many relations but only names.
`getTableSchema(table, schema)` reads details but only one relation. The
[search tool](../../src/tools/search-objects.ts) is the only caller of both.

So the number of database calls depends on the detail level:

- A column search at `names` reads 100 relations per call.
- A column search at `summary` or `full` reads one relation per call.
- A `full` table or view search reads the columns of each result separately.

Take one PostgreSQL schema with 100 tables of 20 columns each. Calls include
schema validation and relation discovery.

| Search | Calls today | Calls with `getColumns` |
| --- | ---: | ---: |
| Column names, `id`, limit 100 | 3 | 3 |
| Column summary, `id`, limit 100 | 102 | 4 |
| Column summary, `%`, limit 1 | 3 | 3 |
| Full tables, `%`, limit 100 | 302 | 203 |

The first row was measured on `bf3cdf4`. With `getColumnNames` disabled it
took 102 calls, which is what the summary search still pays. The other rows
are counted from the code. Full tables keep two calls per table for stats
and indexes during the pilot.

## The change

```ts
/** Visible columns in ordinal order, keyed by each relation name as requested. A missing key has none. */
getColumns?(schema: string, relations: readonly string[]): Promise<Map<string, TableColumn[]>>
```

The shape matches `getColumnNames` and `getIndexNames`. The values are the
existing [TableColumn](../../src/connectors/interface.ts) records.

The tool uses it in two places.

1. **Column search at `summary` and `full`.** Read the first relation
   alone, then groups of 100. Match in TypeScript and stop at the limit plus
   one probe. The search rules do not move.
2. **Full tables and views.** Pick the page first. Then read the columns of
   every page result in one call per schema. Skip the probe.

Reading the first relation alone is today's single-table query. A search
that fills its page from the first table costs what it costs now. The
`names` path keeps its groups of 100.

The tool looks a relation up in the map by the name it asked for, so the
keys must use that spelling. A catalog can return another one: PostgreSQL
truncates a 64-character filter to the 63-character name, and
case-insensitive engines match a filter in different casing. For one
relation, key the result by the supplied name, as
[groupMemberNames](../../src/connectors/introspection-utils.ts) does when
it is given the requested names. Names in a larger group come from
discovery and already match.

A connector without the method keeps the current `getTableSchema` path, one
relation per call. That is the right read for MongoDB and Redis, where each
relation costs a sample and the tool must be able to stop between them.

Matching stays in TypeScript. A collation-dependent `LIKE` can discard names
the JavaScript matcher accepts, so SQL must not narrow by pattern.

## PostgreSQL pilot

`getColumns` is the current `getTableSchema` query, selecting the relation
name as well and ordered by relation name and attribute number. The
relation filter depends on how many were asked for:

- One relation: `c.relname = $2`, as `getTableSchema` has today.
- Several: `c.relname = ANY($2::name[])`, as `getColumnNames` has today.

Reuse the [existing visibility predicate](../../src/connectors/postgres/index.ts)
unchanged. That keeps column-level grants, dropped-column handling, foreign
tables and materialized views as they are.

`getTableSchema` delegates to `getColumns` with one relation. One query
builder remains for column details.

### Measurements

Local PostgreSQL 17.6, the fixture above, median of 30 warm runs. These are
isolated catalog queries, not end-to-end MCP timings.

| Column query | Median |
| --- | ---: |
| Single-table details today | 2.40 ms |
| One relation through `= ANY` | 4.13 ms |
| One relation through `= $2` | 2.48 ms |
| 100-table names today | 4.90 ms |
| 100-table details | 10.14 ms |

A column search at `summary` for `%`, as the whole query sequence with
schema validation and relation discovery:

| First group | Limit 1 | Limit 100 |
| --- | ---: | ---: |
| Today, one relation per call | 4.88 ms | 24.81 ms |
| 1, then 100 | 5.13 ms | 20.92 ms |
| 10, then 100 | 25.54 ms | 26.05 ms |
| 100 | 16.79 ms | 16.30 ms |

Three decisions follow.

- **One relation keeps the scalar filter.** With `= ANY` the plan repeats
  the inner attribute lookup once per column.
- **The first group is one relation.** It matches today at limit 1 and
  beats today at limit 100.
- **`getColumnNames` stays.** The detailed read costs twice as much, and it
  calls functions the names read does not, so it can fail where names work.

### Small batches are the open risk

Subtracting the 2.5 ms of schema validation and relation discovery from
the table above, the 10-relation read took about 23 ms and the 100-relation
read about 14 ms. PostgreSQL chose a nested loop for 10 relations and a
hash join for 100.
The first group no longer hits this, but two other reads can: the last
group of a schema, and a full table or view page with a small limit.

The pilot must measure `getColumns` at 2, 5, 10, 20 and 50 relations. Find
a query form that plans steadily across those sizes. Failing that, read
sets below the crossover one relation at a time inside the method.

## Failures

Keep today's behavior, with the batch of one as the only fallback.

- If a group fails, read its relations one at a time through the same
  method. One inaccessible relation cannot hide the rest.
- In a column search, skip a relation whose own read fails.
- In a table or view search, keep the result and report the failure as
  today: null summary fields, or the per-result error at `full`.
- A rejected call is a failure. A missing key is a relation with no visible
  columns. The two stay distinguishable without error values in the map.

The search remains best effort under concurrent DDL, with no long-lived
transaction and no shared cache.

## What this leaves out

Each of these was considered and cut. Revisit one only with a measurement
that shows the need.

- **A `Catalog` object with its own options API.** It would have one
  implementation and one caller. The tool already is that implementation.
- **Lazy scans, key-range resume and driver cursors.** For any pattern but
  `%` the matcher runs in TypeScript, so the database cannot stop early.
  Groups of relations already bound a read and use the catalog's own index.
- **A separate read for selected columns.** Reading the whole relation and
  picking the matches in TypeScript is one query either way.
- **Promoting the probe when a column disappears.** Reading names and
  details in one pass leaves no gap for that race.
- **A database `LIMIT` for `%` with a small limit.** In the fixture above,
  a `names` search for `%` with limit 1 reads 2,000 names to return one. It
  is one round trip of about 5 ms.
- **Batching on MongoDB, Redis and SQLite.** Looping inside `getColumns`
  would sample up to 100 collections or namespaces before the tool could
  stop. SQLite pragmas are local and gain nothing from a batch.
- **Moving `beginSearch` or the Redis checks.** They work and are unrelated.
- **Other metadata.** Indexes can follow the same rule later: `getIndexes`
  would replace `getTableIndexes` and `getTableIndexNames`. Tables, views,
  schemas and routines already have a batched summary read.

## Migration and decision to continue

1. Add `getColumns` to the interface and to PostgreSQL. Point
   `getTableSchema` at it.
2. Use it in the tool for column searches at `summary` and `full`, and for
   full tables and views. Extend the
   [search tests](../../src/tools/__tests__/search-objects.test.ts) with a
   connector that has `getColumns`, and the
   [PostgreSQL integration tests](../../src/connectors/__tests__/postgres.integration.test.ts)
   with restricted grants, a materialized view, an inaccessible relation
   and a named table given as a 64-character filter.
3. Measure on PostgreSQL end to end, then decide.
4. If it passes, add `getColumns` to the other SQL connectors that have a
   batched catalog query, one at a time. Each keeps a one-relation read
   that is no slower than its `getTableSchema`.

### What would justify rollout?

Run the fixture above, a schema with thousands of tables and one named
table. Use broad and sparse patterns, no matches, and limits of 1, 100 and
101. Record database calls and warm latency.

Proceed if responses are identical, the call counts match the table, and
neither a named table nor a small schema gets slower. A detailed search
that fills its page from the first table must read only that table. A read
of n relations must never be slower than n single reads.
