---
id: database/postgres-application
title: PostgreSQL application database
summary: Configure a JSKIT application for PostgreSQL with a fixed driver, ordinary environment values, and rebuildable Knex migrations.
keywords: database, knex, migrations, pg, postgres, postgresql
requires: @jskit-ai/database-runtime-postgres
---

# PostgreSQL application database

## Use when

Use this pattern when an application deliberately chooses PostgreSQL. Install
`@jskit-ai/database-runtime` and `@jskit-ai/database-runtime-postgres` without
a package-setup wizard: the runtime brings Knex and the driver brings `pg`. The
driver takes the runtime as a peer, so the application holds its one copy.

## Do not use when

Do not use this pattern for MySQL, a database-neutral library, or a service that
does not own its database connection. Do not install both JSKIT drivers unless
the application genuinely selects between them at runtime.

## Product decisions

Decide the database name, credentials, host, deployment secret source, backup
policy, and application migrations. Those are application and environment
decisions, not framework questions.

## Invariants

- The application depends directly on the selected JSKIT driver.
- Credentials stay outside Git.
- `knexfile.js` fixes `pg`; a single-driver application does not require
  `DB_CLIENT`.
- Schema changes are ordinary immutable migrations.
- The current package graph, environment, and migrations are authoritative.

## Framework APIs

Use `createKnexMigrationConfigFromApp()` from
`@jskit-ai/database-runtime/server/knexMigrationConfig`, and
`prepareDatabaseFromApp()` from `@jskit-ai/database-runtime/server/databaseSetup`.
Both take the dialect and the application's environment
(`environment: process.env`), which they never read on their own. The running JSKIT
application automatically selects the sole installed database driver, while
Knex discovers package-owned migrations from the installed dependency graph.

## Example files

`example/package.json` contains the runtime dependency and database scripts.
`example/knexfile.js` loads an optional local `.env` and fixes the PostgreSQL
dialect. `example/scripts/prepare-database.js` is the portable
migrate-then-seed entrypoint for managed sessions and deployments. It loads
the optional `.env` as the knexfile does, and migrates the database `DB_NAME`
names without creating it: the hosting environment or a database
administrator creates it first. `example/.env.example` names the five
connection values and the separate test databases (`TEST_DB_NAME`,
`BROWSER_TEST_DB_NAME`) without a secret.

Tests get their own databases from
`@jskit-ai/database-runtime/server/testDatabases`. The `test` script runs
`jskit test --databases`: each Node test file running at once gets a copy of
`TEST_DB_NAME`, created from `<TEST_DB_NAME>_snapshot`, a database the
migrations are replayed into once and again only when a migration changes.
`example/tests/e2e/databases.js` is the browser run's `prepare` module for
`browserTestConfig({ prepare: "tests/e2e/databases.js" })` from
`@jskit-ai/jskit-catalog/browser-tests`: each Playwright worker's server gets
its own seeded copy of `BROWSER_TEST_DB_NAME`, and the launcher drops the
numbered copies when the run stops, after its servers stop; `BROWSER_TEST_DB_NAME`
and its `<name>_snapshot` database stay. The database user needs
`CREATEDB`; without it, Node test files run one at a time on the connected
database.

`example/.github/workflows/verify.yml` is a normal app-owned CI workflow with
exactly one database service: `postgres` (`postgres:17`, `POSTGRES_*`
variables, port `5432`, a `pg_isready` health check). Its job sets
`TEST_DB_NAME` (`app_test_test`, not `DB_NAME`); `POSTGRES_USER` is the
image's superuser, so the `app_test` account may create `TEST_DB_NAME` and its
copies. Copy it whole from this pattern and adapt it as source rather than
generating it from package metadata.
Do not combine it with the MySQL pattern's workflow: a PostgreSQL application's
workflow has no `mariadb` service, `MARIADB_*` variables, port `3306`, or
`healthcheck.sh` option.

## Variation points

Change scripts, migration location, connection values, and secret injection to
fit the application. Supply `DATABASE_URL` instead of individual values when
the environment owns a URL. Add `DB_CLIENT=pg` only when a shared external tool
explicitly needs a dialect selector. When the product needs initial data,
import one idempotent app-owned seed function in `prepare-database.js` and pass
it as `seed` to `prepareDatabaseFromApp()`.

## Verification

- Install dependencies once with `npm install`.
- Run `npm run db:prepare` against a fresh disposable database.
- Run `npm run db:migrate:status` and the application verification command.
- Exercise one transaction and one negative connection case.
- When a seed exists, run `db:prepare` twice and require the second run to be safe.
- Confirm `.github/workflows/verify.yml` parses as YAML and declares only the
  `postgres` service. GitHub reports an unparseable workflow only as a failed
  run with "no jobs were run".
- After the first green CI runs, set the `verify` job's `timeout-minutes` to
  about twice its measured time, so a hang fails instead of running to
  GitHub's 360-minute default. The workflow ships without one, because no
  value fits every application.

## Avoid

- framework questionnaires for credentials
- generated `.env` secrets
- depending on a live schema as the source contract
- a second driver installed “just in case”
- any file, service, port, or variable copied from the MySQL pattern
- migration receipts, provenance, replay logs, or generator ownership
