# Coordinated npm releases

Prepares, publishes and pins versioned releases of every public package in a
repository through the published `@jskit-ai/release` tool.

## Sources

- Main: `tooling/jskit-release/src/release.mjs`
- `tooling/jskit-release/src/npm-publication.mjs`
- `tooling/jskit-release/src/trusted-publishing.mjs`
- `package.json`
- `.github/workflows/publish-packages.yml`

## Public contract

Releases run through the published `@jskit-ai/release` tool (`jskit-release`),
which acts on any repository given as its working directory; JSKIT declares its
regeneration step and nested pattern/example manifests in the root
`package.json` `jskitRelease` field.
Release preparation compares actual npm package
contents against each current exact published version. Matching packages retain
their versions; changed published packages receive one patch increment; suitable
unpublished versions are retained. All four local dependency fields and packaged
pattern/example manifests follow the final version map. Necessary consumer and
generated catalog/docs changes expand the release set until stable. The catalog's
self-version and complete release map are regenerated rather than normalized away.
Registry failures, newer stable published versions and occupied next versions
stop preparation before applying files. Preparation and publication refuse,
before any npm call, a publishable manifest whose dependency names a local path
(`file:`, `link:`, `portal:` or a bare path) that is absolute or leaves the
repository, since npm would publish it as written; the error names each
package, dependency and path. Relative paths inside the repository stay allowed.

Both preparation modes use an isolated source copy. Dry runs compute the same
selection without modifying checkout files or Git; real preparation refreshes
the lockfile on that copy through the package-lock-only command, only when its
entries need refreshing and before packing, then applies the changed files. A
failed lockfile refresh applies nothing, and a stale lockfile under prepared
versions is refreshed without another version bump. Matching source and
lockfile are a no-op, and repeated preparation does not bump already unpublished
versions. Preparation closes the `## Unreleased` section of each published
package's `CHANGELOG.md` that holds entries as `## <version> - <date>` (the
released version, today's UTC date) under a new empty `## Unreleased`; an empty
section, a package without one, and a package the release does not publish are
left as they are. Installed development dependencies and registry
access are required. Metadata, verified published contents and unchanged packs
are reused only within that invocation. Packing never runs in parallel: each
pass packs, in one npm process, every package it needs a fresh tarball of; a
package with its own pack command packs in a process of its own. A package
whose only change since a pack that matched npm is a file the release rewrote
(a dependency pin, or a file the prepare command regenerated) is bumped without
packing it again, and a preparation that carries no tarballs to a publish does
not pack the versions npm lacks. Registry lookups and verified downloads run up
to eight at a time.

`npm run npm-publish` (`jskit-release publish`) accepts
only a clean checkout whose HEAD is `origin/main`, and a maintainer's publish
refuses HEAD until every GitHub Actions run on push for that commit has passed
(a repository with no workflows, or not on GitHub, has no CI to wait for), and
takes CI as not green when GitHub has more runs on push for it than one request
returned. The
refusal names the CI state and the fix: wait for CI, or publish anyway with
`--ci-override "<reason>"`, a reason of at least ten characters that is recorded
as a Git note on HEAD (`refs/notes/release-overrides`, pushed to origin).
`--ci-override` is refused with `--trusted-publishing`, because the publish
workflow does not wait for CI. On the `main` branch a maintainer's publish
prepares it, commits the prepared files as the release commit (its title names
every released `package@version`; its body lists them, then the subjects of the
commits since the previous release commit), pushes them (rebasing and retrying
when `main` moved, up to three attempts) and then publishes the tarballs
preparation packed, rechecking for newer stable registry releases. On any other
branch or a detached HEAD it commits and pushes nothing: it prepares again in
isolation, uploads the versions HEAD already holds that npm lacks when that
preparation would change no file, and otherwise refuses, naming the fix
(`jskit-release prepare`, bring the changes onto `main`, update the checkout,
publish again). `release:prepare` writes the release into the working tree on
any branch and prints its release commit message, so an editor session prepares,
saves the release onto `main`, updates, and then publishes. A package's tarball is used only when every file under its
directory in the pushed release commit is what preparation staged and packed it
from; one whose committed files differ is packed again from the checkout. It
checks every exact version
against npm before uploading any package, skips matching releases, rejects
different contents under an existing version, and fails on registry errors.
Hashes are compared first; a different hash triggers comparison of verified
archive files, links and permissions while ignoring tar timestamps and
compression. Absent versions upload those same candidate tarballs in dependency
order, up to eight at a time, each once every package it requires in the release
is up. A maintainer's publish puts the catalog up under npm's `next` dist-tag with them, and `latest`
moves to it once npm serves every version it pins as latest, so `jskit update`
never installs a catalog whose versions npm does not serve yet; a rerun after a
failed wait uploads nothing and moves it. A retry checks npm again and needs no
release-resume state. `--trusted-publishing` (the publish workflow) takes the
held-release path on every branch, `main` included: it never prepares, commits
or pushes, and refuses a HEAD that preparation would change, naming the fix
(`jskit-release prepare` on main, push the release commit, run the workflow
again). It moves no dist-tag, so the catalog goes up directly under `latest`
after the same wait until npm serves every version it pins, and a catalog a
token publish left under `next` is refused, naming
`npm dist-tag add <catalog>@<version> latest` to run from a maintainer's
machine. It uploads
through the job's GitHub Actions OIDC identity with provenance, and before any
upload makes npm's OIDC exchange for every package it would upload, which
uploads nothing; when npm refuses one, the whole run is refused, naming each such
package and its fix (recreate its trusted publisher on npmjs.com). Dry runs
report the same plan without writing, pushing or uploading.
`publish --line <major>.<minor>` publishes only `@jskit-ai/jskit-catalog`, a
version of that older line, from a clean checkout at origin's `release/<line>`,
under the `line-<line>` dist-tag, never `latest` and with no dist-tag move; it
prepares nothing, and before the upload refuses a newer catalog on the same
line and each version the catalog pins that npm lacks, skips an identical
published version and refuses different contents under it, without checking the
branch's other packages. The publish workflow's `line` input runs it, on
`release/<line>` only. Registry
verification is a separate network-dependent operation. `release` verifies and
then runs `npm-publish`. `jskit-release pin --from <repoDir>...` lets consuming
repositories follow released versions, install (retrying through a throwaway
npm cache while npm does not serve them yet), write the installed catalog's
JSKIT block in `AGENTS.md` when the repository declares
`@jskit-ai/jskit-catalog` (`jskit agents`), commit and push. `--branch
<name>` pins a checkout of that named branch (current with origin's) and pushes
to it; `--no-commit` leaves the installed edits uncommitted and `--no-push`
commits without pushing, for a caller that proves the commit before moving the
branch to it.
