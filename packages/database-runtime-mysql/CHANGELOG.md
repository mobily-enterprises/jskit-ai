# Changelog

## Unreleased

- `mysql2` is `^3.27.0` (was `^3.11.2`): 3.24.6 and earlier build SQL that injects under the server's `NO_BACKSLASH_ESCAPES` mode (GHSA-f763-mv98-7rv9, high).

- The MySQL application pattern grants the application account `TEST_DB_NAME`'s 26 lettered copies, `<name>_a` to `_z`, which a package's own data test claims (`createPackageTestKnex`).
- The MySQL application pattern names `STAGING_DB_NAME` and `PRODUCTION_DB_NAME` among the databases the test runs refuse, in place of `PROD_DB_NAME`, and calls its prepare script the entrypoint for managed sessions and for staging and production servers.
- **Breaking.** `introspectCrudTableSnapshot` is removed from `./shared` and from the MySQL driver capability (`runtime.database.driver`), which now holds only `DIALECT_ID`: nothing used it since CRUD generation was removed. A table's foreign keys come from `listForeignKeys` in `@jskit-ai/database-runtime/server/foreignKeyMigrations`.
