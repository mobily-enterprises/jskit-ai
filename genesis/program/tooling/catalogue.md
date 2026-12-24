# Package catalogue and development tooling

Provides the published JSKIT package catalogue, package-graph validation, the
`jskit` command line with its test runner and published test exports, and
shared ESLint presets.

## Sources

- Main: `tooling/jskit-catalog/scripts/jskit.mjs`
- `tooling/jskit-catalog/scripts/project-packages.mjs`
- `tooling/jskit-catalog/scripts/verify-packages.mjs`
- `tooling/jskit-catalog/scripts/testing/command.mjs`
- `tooling/jskit-catalog/scripts/testing/run-files.mjs`
- `tooling/jskit-catalog/scripts/browser-tests.mjs`
- `tooling/config-eslint/src/index.js`

## Public contract

The `jskit` executable checks or updates an application's coordinated JSKIT
package graph using published catalogue metadata. Repository validation checks
package metadata and dependency rules. Shared lint and test exports give JSKIT
packages and consumers consistent development conventions without generating
application source.

The `jskit` commands (the usage text of `scripts/jskit.mjs`):

- `update`: set the catalogue and every `@jskit-ai/*` entry to this
  catalogue's exact versions, run npm install and write the AGENTS.md block.
- `add <package> ...`: add named JSKIT packages at this catalogue's version,
  then align, install and check as `update` does.
- `check`: fail on stale, mixed or private singleton JSKIT stacks, and on the
  navigation, Material 3, component, test, data-access, manifest, package.nix,
  AGENTS.md, server and Capacitor rules; `check m3` applies only the Material 3
  guide.
- `agents`: write this catalogue's JSKIT block in AGENTS.md.
- `i18n export <locale>` and `i18n check <locale>`: write or check
  `src/locales/<locale>/jskit.json` against the installed packages' English.
- `package nix`: write `package.nix`, an offline Nix build of the app.
- `build --mobile`: the phone app build described below.
- `mobile-bundle`: the live bundle commands described below.
- `store-purchases reconcile`: send a store's financial report to the app's
  server and print the differences from its purchase ledger.
- `test`: the test runner described below.
- `test-bounds record --browser`: record measured exceptions for slow browser
  tests in `test-time-bounds.json`.
- `migration-history`: replay every migration from empty into
  `TEST_DB_NAME` and compare the result with the test snapshot.
- `verify`: run the JSKIT check, then the npm scripts `jskitVerify.parts`
  names, recording a passing run once per exact tree; `--list` prints the files
  a run would take.
- `verify-pass`: a CI run's first step, naming the pass for the exact tree and
  asking GitHub whether it is already recorded.
- `browser-test-server`: serve the production build, one server and database
  per worker, for a host's browser test run.

`jskit test` is every package's `test` script. It runs node's test runner with
its files in parallel within the machine's test budget (`V64_TEST_CONCURRENCY`,
else half the CPUs), the longest first, and a file marked
`// jskit-test: alone - <reason>` after the others. Test files and the
processes they start reach only loopback, unix sockets and the database host;
any other connection fails with `JSKIT_TEST_NETWORK_REFUSED` unless the file is
marked `// jskit-test: network - <reason>`. `--databases` gives each running
file its own copy of `TEST_DB_NAME`, `--list` prints the files a run would
take, and each test's timeout is the command's `--test-timeout`, else
`test-time-bounds.json`'s `testMs`.

The published test exports of `@jskit-ai/jskit-catalog` are `./test-budget`
(`testConcurrency()`), `./network-guard` (the guard and its environment),
`./browser-tests` (`browserTestConfig()` and `browserTestWorkers()` for
Playwright), `./browser-test-times` (the Playwright time reporter) and
`./test-time-bounds` (`boundOf()` and `readTestTimeBounds()`);
`./project-packages` exports the programmatic package-graph checks. `tooling/testUtils` and
`tooling/test-support` are repository-internal test helpers: neither is a
published package, so consumers cannot install them.

Hosts may supply additional manifests for separately composed packages without
changing npm workspace membership. Updates preserve host-owned npm scripts.
The CLI checks installed packages against root lockfiles; shared tooling also
checks the actual composed runtime graph through Node's real-path resolution,
including equal-version duplicate singleton runtimes. Catalog selection belongs
to the caller; checks never fetch a newer catalog.

For phone apps, `jskit build --mobile` builds the screens for Capacitor and,
when the app names `jskit.mobile.minNativeVersion`, a signed live bundle; it
fails when native plugins changed without raising that version. `jskit
mobile-bundle keygen` makes the bundle key, and `publish`, `withdraw`, `pin`,
`unpin`, `pause`, `resume` and `status` manage and show the live bundles on the
app's server (a service key in `JSKIT_SERVICE_KEY`, acting as `--as`). The
client lint preset refuses the browser's own network objects, server paths
handed to the browser or bound in templates outside `serverUrl()`, a service
worker outside push-web and a device plugin imported outside JSKIT, and `jskit
check` applies the same rules to HTML pages and Markdown sources.

The programmatic checks accept an explicit `sourcePackages` name-to-directory
map for development composition. Source preflight skips published declaration,
lock and installed-version comparisons only for these replaced names. The
composed graph validates every selected source manifest, follows required edges,
requires resolution to its exact real path and retains singleton checks even at
equal versions. Hosts must supply the materialized map to the composed check and
retain their external dependency and export validation. No CLI or updater flag
weakens published checks, and these checks never modify manifests or locks.
