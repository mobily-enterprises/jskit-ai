# JSKIT

Website: <https://mobily-enterprises.github.io/jskit-ai/>

This repository is the JSKIT monorepo.

## Node.js

Use Node.js 26 for repository development and publishing; `.nvmrc` records that default. Published JSKIT libraries and tooling support Node.js 24 and Node.js 26, the two majors repository CI verifies; `npm run check:ci` refuses a workspace package whose `engines.node` names a major the verify workflow does not run. Newly generated applications require Node.js 26, record that runtime in their own `.nvmrc`, and use Node.js 26 in JSKIT-managed verification workflows.

## Documentation

- Website source: `packages/agent-docs/site/`
- Human guide source: `packages/agent-docs/site/guide/`
- Distributed agent docs package: `packages/agent-docs/`

## Repository layout

- `packages/` contains JSKIT packages
- `tooling/` contains JSKIT tooling packages

## Common commands

```bash
npx jskit help
npm run agent-docs:build
npm run docs:dev
npm run docs:build
npm run verify
```

`npm run verify` runs every package's tests on the run's `DB_CLIENT` (CI's
verify job: MariaDB), where each package data test gets a database of its own
from `createPackageTestKnex()`, and the files of `npm run test:sqlite`: the same
data-test files again with `DB_CLIENT` unset, on SQLite in memory, which no other
run covers, and the repository's own `scripts/*.test.mjs`. `npm run
test:packages` runs them as one pool, as many files at once as the machine's
test budget allows, the longest first, each in its own
package's directory as `npm test` there runs it; a package whose test script is
not `jskit test [files or globs]` fails it, named. The `*.postgres.test.js` files skip on the MariaDB run: `npm run
test:postgres` (CI's PostgreSQL job) runs them and the same data-test files on
PostgreSQL, with `DB_CLIENT=pg` and `TEST_DB_NAME`, which it gives its files as
`DB_NAME` too; `npm run test:postgres -- <file>...` runs only those of its
files, named as paths from the repository, and refuses one it does not take. A whole
run is `npm run verify` on MariaDB, then `npm run test:postgres`. The browser
test files (`<name>.browser.test.js`) are Playwright specs: `npm run test:browser`
(`playwright test`, `playwright.config.mjs`) runs them, each file on the
fixture app it names (`tooling/testUtils/browserTest.mjs`), which a fixture
host per worker serves as an app's servers serve the app (`genesis/stack.md`'s
`test-app` target is the same host), and Playwright owns every browser and the
worker count. Where a host provides a managed
browser runner, such as Vibe64's, give it the script (`test:browser`) instead
of starting Playwright yourself. Each spec's
tag names its group, which `npx playwright test --grep @group` runs alone;
CI's browser job runs every group in one `npm run test:browser`, one pool of
workers. The Material 3 baselines
(`@material-baselines`) run only in `npm run test:material-baselines`
(`JSKIT_MATERIAL_BASELINES=1 playwright test --grep @material-baselines`, its
own CI step), and `npm run material-baselines:accept` rewrites them: every
other run leaves them out (`playwright.config.mjs`). `check:ci` refuses a
browser test file no step selects. On MariaDB, where a
package data test claims one of `TEST_DB_NAME`'s lettered copies,
database-runtime's claim tests make a database user granted only those copies:
the run's database user needs `CREATE USER`, and all privileges with
`GRANT OPTION` on the databases named after `TEST_DB_NAME`
(`` `<TEST_DB_NAME>\_%`.* ``). CI's root has both.

## Publishing

JSKIT releases through its own published release tool, `@jskit-ai/release`
(`tooling/jskit-release`, command `jskit-release`). The same tool releases other
repositories that install it; it works on the current directory (or `--cwd`).

```bash
npm run npm-publish:dry-run   # report the release plan only
npm run npm-publish           # on main: prepare, commit, push and publish
```

`npm run npm-publish` (`jskit-release publish`) requires a clean checkout whose
HEAD matches the actual `main` commit on `origin`, and whose GitHub Actions
runs on push all passed: it refuses while one is running or red. To publish
anyway, `jskit-release publish --ci-override "<reason>"` records the reason as
a Git note on HEAD (`refs/notes/release-overrides`, pushed to `origin`) first. On the `main` branch it then
prepares the release, commits the prepared files as the release commit, pushes
them to `origin/main` (when `main` moved meanwhile, it rebases that commit and
retries the push, up to three attempts), and publishes the tarballs preparation
packed. The release commit's title is `Release ` followed by every package and
version it releases; its body lists each `package@version`, then the subjects of
the commits since the previous release commit, oldest first. Before using a
tarball, it checks that every file under that package's directory in the pushed
release commit is exactly what preparation staged and packed it from; a package
whose committed files differ (a release commit rebased onto other work, say) is
packed again from the checkout.

On any other branch, or a detached HEAD, publish never commits or pushes, so it
publishes only a release that HEAD already holds: `prepare` wrote it and its
commit reached `main` (later commits may follow it while they change no package).
Publish prepares again in isolation and changes nothing in the checkout. When
that preparation would change no file, it uploads the versions HEAD names that
npm does not have yet, packed from exactly the committed files, with the same
checks as on `main`; versions npm already has are skipped. When it would change
a file, publish refuses and says what to do: run `jskit-release prepare`, bring
its changes onto `main`, update the checkout to `origin/main` and publish again,
or publish from `main`. Uncommitted files, and unpushed or stale commits, cannot
publish on any branch. The dry run changes nothing, needs no clean checkout, and
says which of the two the publish would do.

The publishable packages are every non-private package among the repository
root, its workspaces, the package directories listed in the root
`jskitRelease.manifests` (for packages a repository composes itself instead of
declaring as workspaces) and `file:` dependencies inside the repository. Private
ones are not published but `pin` still updates their dependencies. `prepare`,
`publish` and `pin` refuse a `jskitRelease.manifests` entry whose folder holds
no `package.json`, and `pin` names the entries the workspaces already cover,
which are redundant. For JSKIT
these are the `@jskit-ai/*` workspaces. Repository-specific steps are declared
in the root `package.json` `jskitRelease` field: JSKIT declares
`prepare` (`scripts/check-generated-files.mjs --regenerate`, which rebuilds the
catalog and agent documentation) and `nestedManifests` (`patterns`, `examples`).
A repository that `pin` updates may declare `afterPin`: an argv array run without
a shell, in the repo root, with `node_modules/.bin` first on `PATH`, after the
pins install and before the commit, so its files join that commit (a generated
copy that must follow a pinned package, say). A repository whose own
`package.json` declares `@jskit-ai/jskit-catalog` gets the installed catalog's
JSKIT block in its `AGENTS.md` (its `jskit agents`) before `afterPin`, so the
pin commit carries the block that the repository's `jskit check` asks for.
A package can also declare its own `jskitRelease.pack` command, which builds a
custom tarball and prints its path (or JSON `{"tarball": path}`) as its last
output line, and `jskitRelease.versionFiles`, JSON files whose `version` must
follow the package version.

Preparation automatically selects packages using the contents npm would publish.
An unchanged published package keeps its version. A changed published package
receives one patch increment, unless its `CHANGELOG.md` `## Unreleased` section
holds a `- **Breaking.** ...` entry: it then moves to its next line, the first
version a `^` range of its current one excludes (0.y.z becomes 0.(y+1).0, and
x.y.z with x of 1 or more becomes (x+1).0.0). Whenever a package of the release
moves to its next line, `@jskit-ai/jskit-catalog` moves to its own next line
too, with or without a Breaking entry of its own, so the catalog's version says
the release breaks. Preparation refuses a changed published package whose new
contents, compared with its published version, remove an `exports` subpath
from its `package.json` or add a file under a migrations directory it declares
(`jskit.migrations.directories` in its `package.json`, or `migrations`) while
its `## Unreleased` holds no Breaking entry; the refusal names the package, the
subpaths and files, and says to add a Breaking entry naming them. A named export
removed from inside a module is not detected, and neither is a package whose
current version npm does not have yet (nothing to compare it with): their
Breaking entry is the author's to write. An appropriate unpublished current version is
retained, including on repeated preparation. New packages keep their declared
initial version. Source, included README files, package metadata, dependencies,
and generated files count; excluded tests and root-only development files do
not. Archive timestamps, compression and packing location do not count.

Preparation updates internal versions in all existing dependency fields
(`dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`)
and packaged patterns/examples. Exact pins stay exact and `^`/`~` ranges keep
their prefix; `file:` and other protocol specs are left alone. Those manifest
changes can require consumer releases, including transitive consumers. It
rebuilds the catalog and distributed agent documentation with the final
mixed-version graph. Their packaged generated content can require releases too.
For example, the catalog includes its own version and the complete graph;
pattern documentation records its owner's version.
Each package can be bumped at most once as these consequences converge.

The summary names unchanged packages, retained unpublished versions, new versions,
and direct-content, dependency or generated-artifact reasons; a package that moves
to its next line says why after its reason (`; new line: a **Breaking.** entry
under ## Unreleased`, or for the catalog `; new line: the release moves <packages>
to a new line`), in the dry run as in a real preparation. If contents and
lockfile declarations match, preparation is a no-op and publish creates no
commit. Otherwise it refreshes stale `package-lock.json` entries with
`npm install --package-lock-only --ignore-scripts` on the staged source, without
reinstalling dependencies and before packing, so every tarball is packed from
exactly the files the release commits, then applies the prepared files (ignored
build outputs stay in the isolated copy). A failed lockfile refresh applies
nothing; repeat the command. A checkout whose prepared versions have a stale
lockfile gets it refreshed without another version bump.

The normal comparison anchor is each package's current exact version, not the
mutable `latest` tag. If a newer stable version is already on npm, or the chosen
next version is occupied, preparation stops with the package and versions;
update the checkout to the published release before retrying. Prerelease tags
are not part of this repository's stable `x.y.z` patch-release policy. Preparation
does not move dist-tags. Publication rechecks for newer stable releases too.
Registry/network/authentication errors stop preparation
rather than classify a package as unpublished.

To prepare without committing or publishing (for review or verification first):

```bash
npm run release:prepare:dry-run
npm run release:prepare
```

`release:prepare` writes the release into the working tree and prints the
release commit message its commit should carry; it commits and pushes nothing,
and runs on any branch.

Preparation calculates in an isolated source copy using installed development
dependencies and the declared prepare command. Dry runs change no checkout
files, lockfile, generated artifacts or Git state. Normal preparation applies
the plan only after the complete graph has passed registry preflight,
and refuses to overwrite files changed by another writer during planning.
Do not run writers against the same release checkout while preparing it.
Current JSKIT packages have no packing lifecycle hooks; packing runs one
package at a time and any pack hooks run in that isolated source for
preparation. Registry lookups and verified downloads run up to eight at a time.
Dry runs require registry access. Public package comparisons work without
`NPM_TOKEN`; an authenticated registry requires its usual credentials. Offline
operation cannot prove registry state. Temporary artifacts and invocation-local
metadata/download/pack reuse are discarded after the command.

Publication checks every exact package version against npm before any upload,
reading the registry afresh.
It rejects stale internal versions and dependency cycles. Matching published
releases are skipped. Different contents under an existing version stop the
release and name the first differing file; registry errors also stop it. Hash
matches prove identical tarballs. Hash differences trigger comparison of
verified archive files and permissions, ignoring container timestamps and
compression. Only absent versions are uploaded, using the exact checked
tarballs in dependency order: up to eight at a time, each once every package it
requires in the release is up. `npm run verify:registry` contains additional
public registry checks.

The catalog (`@jskit-ai/jskit-catalog`) is what `jskit update` installs as npm's
`latest`, so `latest` names a catalog only once npm serves every version it
pins as that package's latest. Publish uploads the catalog under the `next`
dist-tag with the other packages, waits for npm to serve those versions
(checking every 5 seconds, up to ten minutes; `JSKIT_RELEASE_SERVE_ATTEMPTS`
and `JSKIT_RELEASE_RETRY_DELAY_MS` change that), then moves `latest` to it with
`npm dist-tag add`. A consumer pinning the catalog's exact version finds it
served meanwhile. If the wait fails, the catalog stays under `next`; rerunning
the publish uploads nothing and moves `latest` once npm serves the versions.

`npm run release` verifies and then runs `npm run npm-publish`. Successful
publication can be repeated without creating versions or uploading already
matching releases.

### Publishing from GitHub Actions (npm trusted publishing)

The GitHub publish workflow, `.github/workflows/publish-packages.yml`, publishes
with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): npm
authenticates each upload with the job's GitHub Actions OIDC identity and
records provenance, and no npm token exists in, or is read by, the workflow.
Start it by hand (Actions, Publish Packages, Run workflow) on `main`; its
`dry_run` input reports the plan without uploading. It checks out the exact
commit it was started on and runs `npm run npm-publish -- --trusted-publishing`
in the
`npm-publish` GitHub environment, with `permissions: id-token: write`, and
finally `npm run verify:registry`. It runs no tests of its own and does not
wait for Verify on the commit: the release is published as soon as it is on
`main`.

`jskit-release publish --trusted-publishing`:

- refuses unless it runs in a GitHub Actions job that can ask for its OIDC
  identity (`GITHUB_ACTIONS`, `ACTIONS_ID_TOKEN_REQUEST_URL` and
  `ACTIONS_ID_TOKEN_REQUEST_TOKEN` set), with npm 11.5.1 or later, and with
  neither `NPM_TOKEN` nor `NODE_AUTH_TOKEN` set (npm would fall back to a token);
- does not wait for CI, so it refuses `--ci-override`, which has nothing to
  override there; HEAD must still be origin's `main`;
- uploads only a release HEAD already holds, on `main` too, and commits and
  pushes nothing: a HEAD that still needs preparation is refused, naming the
  fix. Land the release commit first: `npm run release:prepare` on `main` (or in
  a session, then Save), commit with the printed message and push, then start
  the workflow;
- passes `--provenance` to every `npm publish`, writes no npm configuration and
  runs no `npm whoami`;
- refuses, before any upload, a package whose `package.json` `repository.url`
  does not name the workflow's repository (`GITHUB_REPOSITORY`, else origin)
  exactly, since npm rejects its provenance, and a package npm has never had,
  since trusted publishing cannot create a package: publish its first version
  from a maintainer's machine, then add its trusted publisher;
- refuses the whole run, before any upload, when npm would not let this job
  publish one of the packages it uploads: it asks GitHub for the job's OIDC
  token and makes, for each package, the exchange `npm publish` makes for it
  (`POST <registry>/-/npm/v1/oidc/token/exchange/package/<name>`), which
  uploads nothing. Each package npm refuses is named with its fix: recreate its
  trusted publisher on npmjs.com (an expired one makes `npm publish` fail with
  `ENEEDAUTH` after earlier packages were uploaded);
- moves no dist-tag: it uploads the catalog under `latest` once npm serves every
  version the catalog pins as latest, and a rerun uploads it when that wait
  failed. A catalog a token publish left under `next` is refused, naming the
  `npm dist-tag add` command a maintainer runs.

On npmjs.com each published `@jskit-ai/*` package needs a trusted publisher
(Settings, Trusted publishing, GitHub Actions) naming the organization
`mobily-enterprises`, the repository `jskit-ai`, the workflow filename
`publish-packages.yml` and the environment `npm-publish`, with `npm publish`
allowed; once a package's first trusted publish succeeds, its Publishing access
becomes "Require two-factor authentication and disallow tokens". A newly
created trusted publisher must complete a publish within 48 hours or it expires,
so add them for the packages a release will publish (its dry run lists them)
just before starting the workflow; the publish refuses, naming them, any whose
trusted publisher npm no longer accepts.

### Publishing an older line's catalog (`--line`)

`jskit-release publish --line <major>.<minor>` (`--line 0.2`, say) publishes a
catalog on an older line, for applications pinned there, while `latest` keeps
naming the newest line's catalog. It combines with `--trusted-publishing` and
`--dry-run`, and refuses `--ci-override`: a line release waits for no CI.
`prepare` and `pin` refuse `--line`. It:

- requires a clean checkout whose HEAD is origin's `release/<line>` branch (any
  local branch, or a detached HEAD, at that commit);
- publishes only `@jskit-ai/jskit-catalog`, packed from the committed checkout,
  and prepares nothing: the branch holds the catalog prepared by hand. Its
  version must be on the line (`0.2.x` for `--line 0.2`);
- checks, before any upload, the catalog alone against npm: it refuses when
  npm has a newer catalog on the same line (one on another line, such as
  `0.3.2`, is fine), refuses, naming each, a version the catalog's
  `catalog/packages.json` `release.packages` pins that npm does not have, skips
  a catalog version npm already has with the same contents, and refuses
  different contents under it. The other packages of the branch are neither
  compared with npm nor checked for coordinated versions: a line branch holds a
  mix of the lines' published versions;
- uploads with `npm publish <tarball> --access public --tag line-<line>`
  (`--provenance` too under `--trusted-publishing`, after the same repository
  and trusted-publisher checks as a release from `main`), never under `latest`,
  and runs no `npm dist-tag`. An application installs it by its exact version
  or `@jskit-ai/jskit-catalog@line-<line>`;
- with `--dry-run`, says which catalog version it would upload under which
  dist-tag, or that npm already has it, and uploads nothing.

The publish workflow runs it when started on `release/<line>` with its `line`
input set to that line: its job runs only on `main` with an empty `line`, or on
`release/<line>` with that line. The input reaches the script as the `LINE`
environment variable, which must match `^[0-9]+\.[0-9]+$`, and both the publish
and its dry run get `--line "$LINE"`. Its final `npm run verify:registry` runs
as on `main`.

After a JSKIT release, the repositories built on JSKIT move their pins only
through their maintainers' pin-run command, which runs `jskit-release pin` and
its checks for each of them together, never by hand or in an ad hoc session.
That command, and other repositories, pin released packages with
`jskit-release pin --from <repoDir>... [--branch <name>] [--dry-run|--no-commit|--no-push]`:
every dependency range on a package published from those repositories follows
its current version, keeping `^`/`~`. A repository whose root declares
`@jskit-ai/jskit-catalog` has one JSKIT version, that catalog's (the guide's
[One JSKIT version](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/upgrading-jskit#one-jskit-version)):
when the releases publish the catalog, its `@jskit-ai/*` entries move only by
the released catalog's own writer, the one `jskit update` runs
(`scripts/project-packages.mjs`'s `planProjectUpdate` in the `--from`
checkout), which sets the root's catalog and every other `@jskit-ai/*` entry in
the root and its modules (its workspaces and the folders its
`jskitRelease.manifests` names) to that catalog's exact versions and refuses
what the update refuses; a catalog that does not list the releases' versions
(not regenerated) is refused. It then runs `npm install` (retrying every
10 seconds while npm does not yet serve a new version, each retry through a
throwaway npm cache, so a package list cached before the release is not read
again and your own cache stays as it was), commits `Consume released packages` and
pushes with the same retry. A real pin requires the same clean, current `main`
checkout. `--branch <name>` pins that branch instead, for a repository kept on
several branches such as the project starters: the checkout must already be on
`<name>` (the tool never switches or resets branches), clean and at origin's
`<name>` commit, and the commit is pushed to `origin <name>`, rebasing and
retrying when that branch moved. `--no-commit` stops after the install and
leaves the edits uncommitted, for a caller that builds from them and discards
them, such as a deploy rehearsal. It pushes nothing, so its clean checkout may
also be ahead of origin's branch, but never behind or diverged from it.
`--no-push` commits the pin but pushes nothing, for a caller that proves the
commit elsewhere before the branch moves to it (a deploy pushes it to a
candidate branch and fast-forwards the starter branch only after its CI
passes); since that commit must sit directly on origin's branch, the checkout
must match origin's branch exactly. The two cannot be combined.

From a maintainer's machine (not the workflow), log in with `npm login` (an
account that may publish the JSKIT packages, with 2FA) and leave `NPM_TOKEN`
unset: the publish checks the login with `npm whoami`, then npm asks for each
upload's 2FA code itself, which packages whose Publishing access disallows
tokens require. With `NPM_TOKEN` set, it publishes with that token instead, for
packages that still allow tokens; a token npm refuses (`npm whoami` fails with
it) is set aside, with a note, and the publish goes on with your own login.
`--ci-override` works from a fresh clone too: it fetches the override notes
origin holds before adding its own. In a hosted editor, store `NPM_TOKEN` as a secret in the JSKIT project's development
environment; managed shell commands receive the saved value.
Keep credentials out of source and chat. The publisher creates a private
temporary npm configuration and removes it after publishing or failure.

A hosted working session normally uses a session branch, and only the editor's
Save reaches `main`. Publish from it in two steps:

1. `npm run release:prepare` in the session, then Save, with the printed release
   commit message, so the release commit reaches `main`.
2. Once the session is updated onto `main` (its HEAD is `origin/main` and its
   tree is clean), `npm run npm-publish` in the session uploads that release.
   It pushes nothing.

If npm interrupts publication after accepting some packages, fix the cause and
rerun publication from the same committed source. Matching versions are skipped
and absent versions are published. If source contents must change, prepare a
new coordinated patch release. Published npm versions are immutable; npm is the
source of truth and there is no release-resume state in the repository.
