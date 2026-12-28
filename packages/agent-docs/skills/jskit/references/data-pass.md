<!-- Generated from `packages/agent-docs/site/guide/framework/data-pass.md`. -->

# Data pass

A data pass makes an app's data hold up at real sizes. Genesis's data pass
skill (`genesis-data-pass`) holds the method: map the data, measure each path
at a few rows and at a realistic size, then make counts follow the rows read,
narrow reads in the query, enforce and try every constraint, migrate safely,
index the real filters, and leave tests at realistic sizes. This page says
which JSKIT pieces each step uses. The rules themselves are in
[Data access](data-access.md) and the [sanity checks](sanity-checks.md);
read the sections each step names.

## Map the data

- Each table has one owner: the feature whose table resource (`own()`)
  declares it ([The resource is the only door](data-access.md#the-resource-is-the-only-door)).
  Other features read it through that owner
  ([Tables you don't own](data-access.md#tables-you-don-t-own)).
  `expectEveryTableOwned()` fails on a table nobody owns.
- A table's constraints and indexes are in the migrations of the package that
  owns it, and the foreign keys between packages in a `constraints/`
  subdirectory ([Directory order comes before filenames](database-layer.md#directory-order-comes-before-filenames)).
- The paths to measure are the CRUD lists and records, the feature's actions
  and services, the [many-row writes](data-access.md#layer-3-many-rows-at-once),
  the [reports](data-access.md#layer-5-reports-the-resource-cannot-express)
  and the [background work](data-access.md#background-work).

## Measure

Count each path's statements on `TEST_DB_NAME`, never `DB_NAME`, with
`expectFlatQueries()` from `@jskit-ai/resource-runtime/test`, or
`countQueries(knex, work)` from
`@jskit-ai/database-runtime/server/testDatabases` when you want the counts and
statements themselves ([Tests](data-access.md#tests),
[Query counts and batches](sanity-checks.md#query-counts-and-batches)).
Record each count at a few rows and at the realistic size before changing
anything; the report compares them.

## Fix the paths

- **Counts follow the rows read.** A handle's `get()` or `query()`, or a
  service call, inside a loop becomes one id-list read through `queryAll()` or
  `include`, grouped with `Map.groupBy()`
  ([Reads shaped for the screen](data-access.md#reads-shaped-for-the-screen)).
  A write that does not use its result passes `returning: "id"` or `"none"`; a
  batch uses `createMany()` and `patchMany()`.
- **The query narrows.** Filters, sorts, limits, existence checks and counts go
  in the read: the searchSchema's filters, `q` for typed text, `take: 1` for
  one row, `aggregate()` for a count
  ([Narrow in the query](data-access.md#narrow-in-the-query)).
  The lint rules `jskit/narrow-in-query` and `jskit/search-on-server`, and
  `jskit check`'s `data/search-q`, report what they can see.
- A fix that needs an API the owner does not have is asked of that owner, or
  of JSKIT for its packages, never written around it
  ([Exceptions](data-access.md#exceptions)).

## Constraints

- Required fields, enumerations and ranges are in the resource's schema, and
  required, unique and foreign keys in the table's migration. A rule the
  schema cannot express, such as a uniqueness within an owner or a check that
  reads another row, belongs to the owner's service, inside its
  [transaction](data-access.md#transactions).
- Try each one: a server test sends one value that breaks it and asserts the
  refusal's status and code, and that the message tells the person what to do
  ([Every refusal explained](quality-pass.md#every-refusal-explained)).
  A unique or foreign key the database enforces needs that test too, so its
  error reaches the person as a sentence, not a 500.
- `addMissingForeignKey(knex, key)` from
  `@jskit-ai/database-runtime/server/foreignKeyMigrations` adds a key on fresh
  and already-migrated databases alike; it fails, naming the rows with no
  parent, and deletes nothing. Before adding any constraint, count the rows
  that break it; ask the person what they should say rather than rewrite them.

## Migrations

- Each change is a new `.cjs` Knex migration in the package that owns the
  table; one that has run anywhere is never edited
  ([Authoring schema changes](database-layer.md#authoring-schema-changes),
  [Migration ownership](crud-operations.md#migration-ownership)).
- Backfill large tables in bounded chunks with the many-row writes, from a job
  or a script, not inside one migration statement that holds a lock for its
  whole run. Seed data is not a migration
  ([Seed data is not a migration](database-layer.md#seed-data-is-not-a-migration)).
- Prove a migration on the selected engine as the database layer's
  [Verification](database-layer.md#verification) describes: fresh
  preparation, an upgrade that keeps rows, and a second preparation with
  nothing pending. Changing a migration or seed source changes the test
  databases' snapshot digest, so the next test run rebuilds them
  ([Integration test databases](database-layer.md#integration-test-databases)).

## Indexes

- Take the filters, sorts and joins from the statements `countQueries()`
  captured, and give each an index in a new migration, its columns in the order
  the query uses them; the owner columns of a scoped table usually come first.
- A filter on another table's field needs that field declared `indexed: true`
  on its own table resource, with a database index on its column; `own()`
  refuses it at startup otherwise ([Layer 1: the table resource](data-access.md#layer-1-the-table-resource)).
- `lockWhere` needs an index that starts with the ownership columns, and with
  `sort` or `limit` one that reads rows in the lock's order; without it the
  lock refuses and names the index ([Layer 4: locks](data-access.md#layer-4-locks)).
- Read the plan on the test database at the realistic size (below, per engine)
  and see each index used.

## Tests at realistic sizes

- Each list, batch and write path keeps a one-line `expectFlatQueries()` test
  whose `sizes` end at the realistic count and whose `seed(size)` builds that
  many rows, so each size differs; each scoped path keeps an
  `expectScoped()` test proving another owner's rows stay unseen and unchanged
  ([Tests](data-access.md#tests)).
- A capped read keeps a test that seeds past its cap and finds the row it
  needs.
- Run the focused tests of the changed paths. `npm run verify`, the whole run,
  which runs the JSKIT check first and lint as one of its parts, runs once, at
  the end, only with the person's OK.

## PostgreSQL

- `CREATE INDEX CONCURRENTLY` builds an index without blocking writes, but
  cannot run in a transaction: give that migration `exports.config = {
  transaction: false }` and nothing else, and use `DROP INDEX CONCURRENTLY` in
  its `down()`. A failed concurrent build leaves an invalid index behind; drop
  it before retrying.
- On a large table, add a foreign key or check `NOT VALID`, which takes only a
  brief lock and enforces it for new rows, then `VALIDATE CONSTRAINT` in a
  later migration, which reads the old rows without blocking writes.
- Adding a column with a constant default is instant; changing a column's type
  rewrites the table and locks it for the whole rewrite.
- PostgreSQL does not index a foreign key's column for you: index it when the
  app filters or joins by it, or deletes parent rows.
- A partial index (`WHERE archived_at IS NULL`) serves a filter the app always
  applies, at a fraction of the size.
- Read plans with `EXPLAIN (ANALYZE, BUFFERS)`, after `ANALYZE` on freshly
  seeded tables, so the planner sees the realistic size.
- Counts and sums come back as strings; compare them with `Number()` in tests.

## MySQL

- DDL commits as it goes, so a migration with several schema statements can
  stop half-applied: one schema change per migration, written for its partial
  states ([MySQL and MariaDB failures can leave partial schema](database-layer.md#mysql-and-mariadb-failures-can-leave-partial-schema)).
- Ask for an online change explicitly, `ALGORITHM=INPLACE, LOCK=NONE` (or
  `ALGORITHM=INSTANT` to add a column), so a change that would lock the table
  fails instead of locking it.
- InnoDB indexes each foreign key's column itself; an index whose leading
  columns match makes it a duplicate.
- MySQL has no partial indexes; an index on the filtered column plus the owner
  columns serves the same filter.
- With the `utf8mb4_0900_ai_ci` collation a unique key ignores case and accents
  (`Soup` and `soup` collide); try a value that differs only in case when such a
  key is a constraint.
- Read plans with `EXPLAIN ANALYZE` (MySQL 8.0.18 and later; `EXPLAIN` on
  MariaDB).
- `information_schema` reads are slow and lock metadata: keep them in
  migrations and checks, never on a request path.
