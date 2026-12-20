# Data and resource operations

Provides reusable database, resource, CRUD, JSON API, upload, and transactional
payment or reward mechanics while leaving schemas and product workflows with
their owning package or application.

## Sources

- Main: `packages/database-runtime/src/server/databaseSetup.js`
- `packages/database-runtime/src/shared/repositoryOptions.js`
- `packages/database-runtime/src/shared/databaseConnection.js`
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

A transaction the database aborts as a deadlock victim is rolled back in full
and runs again, up to three more times, when JSKIT opens it as the outermost
transaction. That covers a table resource handle's `withTransaction()` and the
writes that own their transaction, the transaction manager's `inTransaction()`,
and the seed transaction. A call joining an existing transaction fails at once and
leaves the retry to that transaction's owner. Retried callbacks must have no
external effects. Assistant conversation storage opts out because it never
replays a caller. `isDeadlockError()` and `retryDeadlocks()` give application
code the same behavior.
