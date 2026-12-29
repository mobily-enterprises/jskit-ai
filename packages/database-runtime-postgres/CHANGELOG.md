# Changelog

## Unreleased

## 0.1.328 - 2026-12-29

- The PostgreSQL application pattern's CI workflow sets `TEST_DB_NAME` (`app_test_test`), so a copied app's `jskit test --databases` gets its test database instead of every data test failing with `TestDatabaseMissingError`. `test/packageMetadata.test.js` checks that the workflow names it and that it differs from `DB_NAME`.
- The PostgreSQL application pattern's `example/.env.example` names `TEST_DB_NAME` and `BROWSER_TEST_DB_NAME`, the separate test databases its `test` script (`jskit test --databases`) and `tests/e2e/databases.js` need, as the MySQL pattern's does.

## 0.1.327 - 2026-12-23

No entries were recorded for the releases up to 0.1.327.
