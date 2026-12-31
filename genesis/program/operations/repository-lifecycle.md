# Repository verification

Coordinates workspace checks, generated documentation and catalogue artifacts,
and the continuous-integration workflows of the JSKIT repository.

## Sources

- Main: `package.json`
- `scripts/agent-docs-outputs.mjs`
- `scripts/build-agent-docs.mjs`
- `scripts/check-generated-files.mjs`
- `scripts/check-ci-contract.mjs`
- `scripts/test-postgres.mjs`
- `.github/workflows/verify.yml`
- `.github/workflows/publish-packages.yml`

## Public contract

`npm run verify` is the local aggregate check for lint, release contracts,
runtime dependency boundaries, CI declarations, package metadata, generated
artifacts, and workspace tests. `npm run agent-docs:build` and
`npm run catalog:build` write the generated documentation and catalogue paths,
and `npm run generated:check` fails on a stale one, and on a package or tooling
directory whose `package.json` version is newer than its newest `CHANGELOG.md`
version heading while `## Unreleased` holds entries (entries a release left
open). `npm run check:ci` also fails on a test-shaped file under `packages/`,
`tooling/` or `scripts/` that neither `test:packages`, `test:sqlite`,
`test:postgres` nor `test:browser` selects, unless the check's list of files left
unselected on purpose names it with a reason. `npm run test:packages` runs every
package's test files as one pool; given files, it runs only those, `--list`
prints the files it would run, and node's `--test-reporter` and
`--test-reporter-destination` pairs hand every file's tests to those reporters,
with the run's counts once (a check reads which tests ran from its JUnit
report). `npm run test:postgres` runs the `*.postgres.test.js` files and the
data tests that take the run's Knex on PostgreSQL; given files, named as paths
from the repository, it runs only those, and it refuses a named file it does
not take. Releases run through the
published `@jskit-ai/release` tool, explained in `release.md`; the root
`package.json` `jskitRelease` field declares JSKIT's regeneration step and
nested pattern/example manifests for it.
