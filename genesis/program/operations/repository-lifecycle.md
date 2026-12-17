# Repository verification and release

Coordinates workspace checks, generated documentation and catalogue artifacts,
and the versioned publication of all public JSKIT packages.

## Sources

- Main: `package.json`
- `tooling/jskit-release/src/release.mjs`
- `tooling/jskit-release/src/npm-publication.mjs`
- `scripts/agent-docs-outputs.mjs`
- `scripts/build-agent-docs.mjs`
- `scripts/check-generated-files.mjs`
- `.github/workflows/verify.yml`
- `.github/workflows/publish-packages.yml`

## Public contract

`npm run verify` is the local aggregate check for lint, release contracts,
runtime dependency boundaries, CI declarations, package metadata, generated
artifacts, and workspace tests. Releases run through the published
`@jskit-ai/release` tool (`jskit-release`), which acts on any repository given
as its working directory; JSKIT declares its regeneration step and nested
pattern/example manifests in the root `package.json` `jskitRelease` field.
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
versions. Installed development dependencies and registry
access are required. Metadata, verified published contents and unchanged packs
are reused only within that invocation. Packing runs one package at a time: each pass packs
every package it needs a fresh tarball of in one npm process, and a package with
its own pack command packs alone. Registry lookups and verified downloads run up
to eight at a time.

`npm run npm-publish` (`jskit-release publish`) accepts
only a clean checkout whose HEAD is `origin/main`. On the `main` branch it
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
is up. The catalog goes up under npm's `next` dist-tag with them, and `latest`
moves to it once npm serves every version it pins as latest, so `jskit update`
never installs a catalog whose versions npm does not serve yet; a rerun after a
failed wait uploads nothing and moves it. A retry checks npm again and needs no
release-resume state. `--trusted-publishing` (the publish workflow) uploads
through the job's GitHub Actions OIDC identity with provenance, and before any
upload makes npm's OIDC exchange for every package it would upload, which
uploads nothing; when npm refuses one, the whole run is refused, naming each such
package and its fix (recreate its trusted publisher on npmjs.com). Dry runs
report the same plan without writing, pushing or uploading. Registry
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
