<!-- Generated from `packages/agent-docs/heuristics/data-access.md`. -->

# Data access

Use when code reads or writes a database table: a repository, a batch, a lock,
a total or report, a transaction, a background job, or another feature's table.

Pick the layer ([Data access](../data-access.md)):

- One record, or one page of records: the owner's handle (`get`, `query`, `create`, `patch`, `delete`).
- Screens over HTTP: a CRUD contract on the same table resource.
- Many rows from one action: `createMany`, `patchMany`, `patchWhere`, `deleteWhere`; never a loop of single writes.
- Two people could save the same record (a form, a name, settings): usually a plain `patch`, and the last save wins, with no lock and no concurrency test, since one edit replacing another is acceptable there. Where people would mind, `lockVersionField` and `patch` with `lockVersion` refuse a stale save ("changed, reload").
- A change only while a row still holds a value (open to booked, once): `patch` with `onlyIf`, or `patchWhere` with that value in its filters (a compare-and-set on every database, with no lock: of two concurrent writers one wins); a filter on a related table is refused on MySQL and MariaDB (`selection_cross_table`), so filter on the row's own columns, after locking the related rows with `lockMany`, or use `claim`.
- A value that must be unique: a unique index, and `retryLostInsertRace` around a transaction whose insert can lose that race.
- A race that would silently leave wrong data that matters (stock or quantities, money or balances, sequential document numbers, a capacity limit, a check-then-act on a shared resource): `lock`, `lockMany`, `lockWhere` or `lockPages` inside `withTransaction`, before its first plain read, in one order on every path (parents before children). A lock makes other writers wait and can deadlock, so it usually pays only here.
- A whole set the work decides on (a register's entries): the row that governs it locked first by every writer, and by the work before its first plain read; inside a transaction it joined, which may have read plainly already (MySQL and MariaDB then keep that snapshot), `lockPages` after that lock, never a plain `queryAll`.
- A table counted but never read back (anonymous participation): a `crypto.randomUUID()` id, a unique index on the identifying columns, and an owner API of insert (`createMany` with `onConflict` ignore) and count only.
- Work inside `withTransaction`: `txOptions` is only `{ context, trx }`, so a key the work needs, the app's own included, comes from the method's `options`, and a write on the method's own table gets `{ ...options, ...txOptions }` so the caller's `returning`, `missing` or `format` reaches it.
- Only some of the rows, one row, whether one exists: in the read (a searchSchema filter, `take: 1` or a page of size 1), never `.filter()`, `.find()`, `.some()`, `.slice()` or `.length` over the rows it answered ([Narrow in the query](../data-access.md#narrow-in-the-query)).
- A read that takes a `limit` or a `page`, or answers `nextCursor`, `more` or `page.hasMore`, is one page, never the complete set: read on to the end (`queryPages`, or the next page while there is one) when the work needs every row, or tell the caller there is more; never treat its first page as all of them.
- Counts, sums, buckets: `aggregate`; newest per group: a window include; anything else: one `scopedQuery()` method under `// Knex: <kind> - <reason>`.
- Every workspace or user at once: a job with `systemScope`, finding its units with an `aggregate` grouped by the ownership field and looping over them, never rows; every workspace itself, a page at a time: `workspaces.listForSystem({ afterId, limit }, { context: systemContext(reason) })`, never the workspaces table.
- Work done as one member (an action with their permissions, code that reads `context.actor`): `workspaces.memberContext({ workspaceId, userId }, { context: systemContext(reason) })` (`workspaces.core`), which resolves and refuses as their request does; never a hand-built `{ actor, workspace, membership, permissions }`.
- A table another feature owns: its service or owner API, never its table. A report that joins it joins the `{ query, column }` its owner API answers from `scopedQuery({ alias })`, as a subquery: one statement, both scopes kept.
- Every path: a scope test and `expectFlatQueries`; a data test fails without `TEST_DB_NAME`.
