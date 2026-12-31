# Data and resource operations

Provides reusable database, resource, CRUD, JSON API, upload, and transactional
payment or reward mechanics while leaving schemas and product workflows with
their owning package or application.

## Sources

- Main: `packages/database-runtime/src/server/databaseSetup.js`
- `packages/database-runtime/src/shared/repositoryOptions.js`
- `packages/database-runtime/src/shared/databaseConnection.js`
- `packages/database-runtime/src/server/rateLimits.js`
- `packages/crud-core/src/server/defineCrudFeature.js`
- `packages/resource-runtime/src/server/resourceHost.js`
- `packages/uploads-runtime/src/server/providers/UploadsProvider.js`
- `packages/payments-core/src/server/service.js`
- `packages/rewarded-core/src/server/rewardedActions.js`

## Public contract

Consumers select a supported database driver, discover package-owned immutable
migrations, and use explicit repositories and transactions. Resource operations
provide validated read and mutation contracts, predictable missing-record and
failure behavior, and application-supplied authorization context. Upload,
payment, and reward facilities require application-owned configuration and
storage; selecting a package does not provision an external service.

The runtime, its migrations and its test databases connect with the settings
`DATABASE_URL` or the `DB_*` values give, each `DB_*` value winning over the
same part of the URL. The connection's TLS comes from the URL's `sslmode` and
`sslrootcert` (MySQL and MariaDB also read `ssl-mode` and `ssl-ca`) or from
`DB_SSLMODE` and `DB_SSLROOTCERT`, with libpq's meanings; `verify-full` checks
the certificate names the host reached. A setting JSKIT does not read or can't
follow (another URL parameter, a fragment, an unknown mode, settings that
disagree, a CA file without a certificate, a `PGSSLMODE` node-postgres would
take for no TLS, or `verify-full` to a MySQL server reached by IP address)
stops the start, named, and is never dropped.

A data test without `TEST_DB_NAME` fails (`TestDatabaseMissingError`); it never
skips. `skipUnlessDialect("pg" | "mysql2", environment)`, from
`@jskit-ai/database-runtime/server/testDatabases`, is the one `skip` for a data
test written for a single database: the test file passes its environment
(`process.env`), and the test is skipped only on a run whose `DB_CLIENT` names
another database; on its own database's run, or a run that names none, it fails
without `TEST_DB_NAME`. `jskit check`'s `test/data-test-skip` rule names a data
test whose `skip` reads the environment itself. On PostgreSQL a copy claimed
with `claimTestDatabaseCopy()` is not dropped when its test ends: the teardown
closes its connections and gives up the claim, the run's end drops it, and a
claim takes a copy that does not exist before one a teardown left.

A transaction the database aborts as a deadlock victim is rolled back in full
and runs again, up to three more times, when JSKIT opens it as the outermost
transaction. That covers a table resource handle's `withTransaction()` and the
writes that own their transaction, the transaction manager's `inTransaction()`,
and the seed transaction. A call joining an existing transaction fails at once and
leaves the retry to that transaction's owner. Retried callbacks must have no
external effects. Assistant conversation storage opts out because it never
replays a caller. `isDeadlockError()` and `retryDeadlocks()` give application
code the same behavior. Besides deadlocks (`ER_LOCK_DEADLOCK`, errno 1213, and
PostgreSQL's `40P01`), they treat as retryable a busy SQLite database
(`SQLITE_BUSY`) and MariaDB's snapshot read conflict (`ER_CHECKREAD`, errno
1020); an error whose transaction reports itself committed never is one, and a
lock wait that timed out is never run again.

The database runtime's `runtime.http.rate-limits` capability keeps routes'
rate-limit counts in the application's database, in the package-owned
`http_rate_limits` table, so every server of the application counts in the same
rows. Each
hit is one atomic upsert of its bucket's row (the bucket's SHA-256), which
starts a window at one, starts a new window when the last one ended, or adds
one; each server deletes ended windows every five minutes, and windows are
measured by each server's clock.

## Implementation map

- Table resource handles: `packages/resource-runtime/src/server/resourceHandle.js`;
  their many-row writes (`createMany`, `patchMany`, `patchWhere`,
  `deleteWhere`), chunking and the rows each reports to flat-query tests:
  `handleManyRowWrites.js` in the same directory.
