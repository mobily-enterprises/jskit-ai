---
title: Upgrade JSKIT
description: Keep root and workspace package declarations on one published JSKIT release cohort and enforce it in CI.
---

# Upgrade JSKIT

JSKIT packages are released as one coordinated catalog. Upgrade the whole
declared graph together; do not update an assistant, shell, web runtime, or
workspace package in isolation.

## Add the supported project commands

Current application foundations already contain these entries. For an older
application, add the scripts at the project root; the updater adds the exact
coordinated catalog dependency itself:

```json
{
  "scripts": {
    "jskit:update": "npx --yes @jskit-ai/jskit-catalog@latest update",
    "jskit:check": "jskit check"
  }
}
```

If a legacy application still declares the retired authoring CLI, remove it
first:

```bash
npm pkg delete 'devDependencies.@jskit-ai/jskit-cli'
```

For app-local packages installed by the root npm installation, use npm workspaces. Declare the workspace paths at the root and depend on each local
package by its exact manifest version. Do not retain legacy `file:` links; the
updater does not infer or rewrite an application's local package topology.
Separately composed packages can instead supply explicit additional manifests
as described below; they do not need to become npm workspaces.

The shell and authentication packages use Pinia 4. Before upgrading an app
that still declares Pinia 3, update its manifest without installing the old
JSKIT graph:

```bash
npm pkg set 'dependencies.pinia=^4.0.3' 'dependencies.@vue/devtools-api=^8.2.1' 'dependencies.vue-router=^5.3.1' 'dependencies.vue=^3.5.44'
```

Update any workspace Pinia declarations too. Pinia 4 requires ESM and the
separate `@vue/devtools-api` peer; the current application foundations include
both, with Vue Router 5.3.1 and Vue 3.5.44. Vue Router 5.0.6 still requires
Pinia 3. The JSKIT updater changes only JSKIT dependencies, so it does not make
this application-owned dependency change for you. Do not bypass peer conflicts
with `--force` or `--legacy-peer-deps`.

Then let the published updater select and install its exact coordinated
catalog:

```bash
npm run jskit:update
```

Told to update, upgrade or bump JSKIT, or anything like it, run
`npm run jskit:update` and move no JSKIT version by hand: never edit an
`@jskit-ai/*` version in a `package.json` or run
`npm install @jskit-ai/<package>@<version>`. A version moved by hand leaves the
graph off its catalog, which `jskit check` refuses. A new JSKIT package goes in
with `npx jskit add` ([Add a JSKIT package](#add-a-jskit-package)). Where this project's own
rules say who moves its JSKIT versions, such as a repository whose maintainers
move it to a release with `jskit-release pin`, follow them instead, still
editing no version or pin by hand. The app's `AGENTS.md` block says the same
([Agent instructions](/guide/framework/typed-features#agent-instructions)).

The updater rejects unknown JSKIT packages and private JSKIT overrides during
preflight, before changing any manifest. It removes a package a release retired
(`@jskit-ai/json-rest-api-core`, replaced by `@jskit-ai/resource-runtime`) and
says what replaced it; while the application's code still imports a retired
package, it refuses and names the import to use instead.

`jskit:update` reads the latest published catalog, discovers the root manifest
and npm workspaces, and preflights every declared `@jskit-ai/*` package. It then
updates all matching dependency, development-dependency, peer-dependency, and
optional-dependency declarations as one validated manifest set. Non-JSKIT
dependencies are unchanged, except a direct `json-rest-api` pin, which moves to
the version JSKIT's packages require ([One json-rest-api](#one-json-rest-api)).
It installs once from the root and checks the new `package-lock.json` before
succeeding.

### Release lines

A release that breaks applications starts a new line: a version's line is its
major, or for a `0.x` version its major and minor (`0.2.245` is on line `0.2`,
`1.4.2` on line `1`). An application stays on the line of the
`@jskit-ai/jskit-catalog` version its root declares until it is asked to move.
When the latest catalog is on a later line, `npm run jskit:update` changes
nothing itself: it asks npm for the latest published catalog of the
application's line (`npm view @jskit-ai/jskit-catalog@0.2 version`) and runs
that exact version's `update` with the same arguments, then prints one line
saying it stayed on `0.2` and that `--next-line` moves the application to the
next line. `npx jskit add` does the same.

Move to the next line deliberately:

```bash
npm run jskit:update -- --next-line
```

The update then moves every pin to the latest catalog. After the install it
prints each declared JSKIT package that changed line, the catalog included,
with its old and new version and the `**Breaking.**` entries of its installed
`node_modules/<package>/CHANGELOG.md` for the versions after the old one, up to
the new one. With `--no-install` it prints none. Fix what they name, then run
`npm run jskit:check`.

The updater refuses a catalog on an earlier line than the application's, with
`--next-line` too, and changes nothing. An application whose root declares no
catalog, or declares it as something other than a version (a `file:` link),
updates as before.

### One JSKIT version

An application's JSKIT version is one value: the exact `@jskit-ai/jskit-catalog`
version in its root `package.json`. That catalog lists each JSKIT package's
exact version for its release (`catalog/packages.json`, `release.packages`); a
release publishes only the packages that changed, so the catalog lists the
others at their earlier versions. Every other `@jskit-ai/*` entry, in the root
and in each of the application's modules, stays an exact version in its
ordinary `dependencies`, `devDependencies` or `optionalDependencies`, and is
that catalog's version of the package: a copy nobody edits by hand.

An application's modules are the folders its root's `workspaces` name, the
folders its root's `jskitRelease.manifests` names (a module the application
composes itself, into another application say, rather than installing it as an
npm workspace) and the folders its `file:` dependencies name inside it,
followed from module to module. A pattern never matches a folder inside
`build`, `coverage`, `dist`, `tmp`, `node_modules` or a dot folder, and an
entry that names the root (`.`) is refused: the root is always read as the
root. Each entry
of `jskitRelease.manifests` is a folder or a `*` pattern:

```json
{
  "workspaces": ["packages/shared"],
  "jskitRelease": { "manifests": ["packages/composed-*"] }
}
```

One writer keeps them so. `npm run jskit:update` sets the root's catalog to the
catalog's exact version, then every other `@jskit-ai/*` entry in the root and
in every module to that catalog's version, whatever range it had.
`jskit-release pin`, which moves a dependent repository to a JSKIT release,
runs the same writer, the released catalog's own (`planProjectUpdate` below),
on a repository whose root declares the catalog. `jskit check` checks every
module ([Enforce the graph in CI](#enforce-the-graph-in-ci)); a module named
only by `jskitRelease.manifests` has no entry in the root's `package-lock.json`,
which the check does not expect, as for an additional manifest
([Separately composed packages](#separately-composed-packages)). Such a module,
like one only a `file:` dependency names, loads only through the application,
so the check reads only its JSKIT entries: the check's other rules (its test runs, its packages'
capabilities) read the root, its workspaces and the files `--manifest` names,
as the composing application's own check passes them. The update and
the pin name the `jskitRelease.manifests` entries the root's `workspaces`
already cover, which are redundant: remove them. They refuse an entry whose
folder holds no `package.json`, before changing any file, and so does the
check. `jskitRelease.afterPin` is unchanged.

During installation, the updater preserves non-JSKIT lockfile pins, removes the
old JSKIT installation records from the candidate lock, and keeps the previous
`node_modules` tree aside until the new graph passes `jskit check`. If writing,
installation, or validation fails, it restores the previous manifests,
lockfile, and installed tree before reporting the failure. Resolve the reported
registry or real peer problem and rerun `npm run jskit:update`.

The updater then writes the catalog's JSKIT block in `AGENTS.md`, as
`npx jskit agents` does ([Agent instructions](/guide/framework/typed-features#agent-instructions)):
commit it with the manifests. Delete any JSKIT guidance the app copied into
`AGENTS.md` from a foundation or starter, which the block now carries.

When the install brings package migrations the application has not had, the
updater lists each one (`<package>: <file>`) and says to run
`npm run db:migrate`. Run it, on every database the application uses, before
the new version serves requests: a package's new version reads what its
migration creates, so until then those reads fail, such as every local sign-in
with an unknown `email_verified_at` column. Read each package's CHANGELOG
**Upgrading** section too, for the changes the application itself must make,
such as a feature to register.

The updater compares each package's migration files with the ones its previous
version installed in `node_modules`. In a checkout that was never installed,
such as a fresh worktree, it compares through the previous `package-lock.json`
instead: a package at the same version adds none, and a package the lock lacked
adds all of its own. A package whose version moved has no earlier files there
to compare, so the updater names it (`<package> <previous> -> <new>`) rather
than counting its migrations as new, and says to run `npm run db:migrate`.

### Imports the installed release exports

A release can stop exporting a name, or a whole subpath, that the application
imports. Node then refuses to load the importing module ("The requested module
'...' does not provide an export named '...'", or
`ERR_PACKAGE_PATH_NOT_EXPORTED`), which neither the graph nor lint sees.
`jskit check` reads every static `import` and `export ... from` of an
`@jskit-ai/*` specifier in the application's own source, the files its
data-access part reads (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts` and the
`<script>` blocks of `.vue` files; not tests, dependencies, build output, or
what the application's ESLint config ignores outside server source). It
resolves each specifier through the installed package's `package.json`
`exports`, with Node's conditions, and reads the exports of the module it
reaches, following `export * from` across files and packages. It parses those
modules and never runs them. A name behind an `export * from` a CommonJS module,
or from a module it cannot resolve, is not judged, and a type-only import is
left out, as TypeScript erases it.

| Rule | Reports | Section |
| --- | --- | --- |
| `imports/missing-export` | a name the application imports, or re-exports, from an `@jskit-ai/*` module that the installed release does not export | [Imports the installed release exports](#imports-the-installed-release-exports) |
| `imports/missing-subpath` | an `@jskit-ai/*` specifier whose subpath the installed package's `exports` does not have, or maps to a file the installed package lacks | [Imports the installed release exports](#imports-the-installed-release-exports) |

Each finding names the import's file and line, the name, the specifier and the
installed package's version. The package's `CHANGELOG.md` names what replaced
it: import that instead, or stay on the earlier release line, which exports it.
`npm run jskit:update` and `jskit add` run the same check after their install,
and when it fails they refuse and restore the previous manifests, lockfile and
installed tree, listing each finding.

## Add a JSKIT package

Add a JSKIT package to an application with `jskit add`, never by writing its
version yourself:

```bash
npx jskit add @jskit-ai/push-core @jskit-ai/push-web
```

It puts each named package that the root `package.json` declares in no
dependency field in its `dependencies`, at the version the application's
installed catalog lists, then installs and checks exactly as `jskit update`
does: one install from the root, the same check of the new `package-lock.json`,
everything put back if the install or the check fails, and the package
migrations it installed named, to run with `npm run db:migrate`. A package the
root already declares is left as it is. A package the catalog does not list, a
package a release retired (it names what replaced it) and a package outside
`@jskit-ai` are refused before any manifest changes; install a package outside
JSKIT with `npm install` as usual. Run the application's own `jskit`
(`npx jskit add`), so that the versions are its installed catalog's.

An application on a JSKIT release from before `jskit add` answers
`npx jskit add` with jskit's usage: run `npm run jskit:update` first.

## Separately composed packages

Pass each additional manifest explicitly to both commands:

```bash
jskit update --manifest private/feature/package.json
jskit check --manifest private/feature/package.json
```

Repeat `--manifest` for more packages; paths are relative to `--root` (or the
current directory). Missing files fail. Additional manifests join declaration
preflight, updates and rollback, but their dependencies are not expected in the
root lockfile. The host must check them in the actual composed installation.
Existing `jskit:update` and `jskit:check` scripts are preserved, so a host wrapper
can supply its own canonical composition list on every invocation. Absent scripts
receive the standard defaults.

A host coordinating multiple repositories resolves the desired catalog tag once,
then invokes that exact published catalog version for each repository. It must
record all resulting manifests and lockfiles. Normal checks and startup use the
installed, recorded catalog and do not query the registry.

The package exports `@jskit-ai/jskit-catalog/project-packages` for hosts:

- `updateProject({ projectRoot, catalog, additionalManifests, install })` uses the
  same updater as the CLI. Each root update retains its own rollback transaction.
- `planProjectUpdate({ projectRoot, catalog, additionalManifests })` is that
  updater's writer of the manifests ([One JSKIT version](#one-jskit-version)),
  which `jskit-release pin` runs too. It changes no file: it refuses what the
  update refuses and returns each changed manifest's new contents and changes.
- `checkProject({ projectRoot, catalog, additionalManifests, checkInstalled: true })`
  also compares lock declarations and installed versions with the root lockfile.
- `checkInstalledGraph({ catalog, manifestPaths })` follows runtime dependencies
  and peers from the composed consumer manifests through real filesystem paths.
  It detects missing required dependencies, conflicting JSKIT releases, and
  separate copies of catalog-declared singleton runtimes, even at equal versions.
- `resolveInstalledPackage(consumerDirectory, packageId)` returns the resolved
  real manifest path, or `null`, without requiring a package.json export. Hosts
  use it for their additional non-JSKIT requirement validation.

Do not aggregate separate tool installations as one runtime graph: pass the
composed application manifest and let resolution identify its actual consumers.
The installed-graph check does not replace application-owned non-JSKIT version
validation or the original root lockfile checks.

### Explicit development sources

Hosts composing selected source checkouts can pass `sourcePackages`, an explicit
package-name-to-directory map, to both `checkProject` and `checkInstalledGraph`.
The former exempts only these replaced names from published declaration and
root lock/installed-version comparisons. Pass the corresponding **materialized**
directories to the latter: it validates package identity and required dependencies,
rejects resolution outside each selected real path, and still rejects duplicate
singleton runtimes, including identical-version copies. Selected source versions
and their consumer ranges need not match the published catalog.

Always run both stages. Source preflight alone does not prove a usable graph.
The host still validates external dependency compatibility and prepared exports.
Unselected packages retain ordinary checks. This programmatic development option
does not modify manifests or locks, change release pins, or relax CLI/update/CI
defaults. A missing selected checkout must fail; it is not permission to choose a
published package instead.

## Enforce the graph in CI

Run this after `npm ci`, and include it in the application's normal verifier:

```bash
npm run jskit:check
```

For example, with `jskit verify`, which runs every part even after one fails
and names each failed one:

```json
{
  "scripts": {
    "verify": "jskit verify"
  },
  "jskitVerify": {
    "parts": ["lint", "test", "test:client", "test:e2e"]
  }
}
```

A hand-written chain of `&&` stops at its first failure and leaves every later
part's failures unreported, so a `verify` that is not `jskit verify` must run every
part itself and exit non-zero naming each failed one.

An application whose `npm run verify` is `jskit verify` has it already:
`jskit verify` runs the JSKIT check first, before its `jskitVerify.parts`, and
a failing check fails the run with its findings and their fixes before any
part runs ([A check runs once per tree](/guide/framework/typed-features#a-check-runs-once-per-tree)).
It reads the `--manifest` files the application's `jskit:check` script passes.
A part whose script is `jskit check` (with only `--manifest` files) is not run
again, so such an application may drop it from its parts.

The check fails when:

- the root declares no `@jskit-ai/jskit-catalog`, the application's one JSKIT
  version ([One JSKIT version](#one-jskit-version)), while it or a module
  declares a JSKIT package (a project that declares none has no JSKIT version
  to keep);
- a root or module JSKIT declaration differs from the installed coordinated
  catalog, or names a JSKIT package the catalog does not list;
- resolved JSKIT packages use stale, unknown, or multiple release versions;
- a shared singleton client package has a private nested installation;
- a JSKIT override tries to force a private graph;
- a root/workspace declaration has no lockfile installation, or the lockfile is missing;
- installed package versions or root/workspace declarations disagree with the lockfile.
- the app pins `json-rest-api` itself at another version than JSKIT's packages
  require, or the lockfile installs more than one copy of it
  ([One json-rest-api](#one-json-rest-api)).
- a package script runs tests outside the machine's test budget (`test/*`, see
  [Test files run in parallel](/guide/framework/typed-features#test-files-run-in-parallel)).
- an application package's manifest (`jskit.capabilities`) misses a capability
  its features provide or require, or provides one none of them does
  (`manifest/capabilities`, see
  [Package manifest](/guide/framework/typed-features#package-manifest)).
- an app whose JSKIT packages need Capacitor is not on that Capacitor major in
  its packages, its native projects, its Capacitor config or
  `config.mobile.android` (`capacitor/*`, see [Capacitor 9](#capacitor-9)).

Each refusal names its fix. A root without the catalog, a JSKIT pin that is
not the installed catalog's or names a package it does not list (each with its
file), a JSKIT entry the lockfile records otherwise (a module's entry changed
by hand, say), and an installed JSKIT copy newer than the lockfile at the version
the catalog names (a JSKIT source under development in place of the published
copy), name `npm run jskit:update`: it moves every JSKIT pin to one catalog
together. Any other installed copy that disagrees with the lockfile names
`npm ci`, and any other entry the lockfile records otherwise names
`npm install`. Never move
a JSKIT package with `npm install` or `npm update`, and never make the check
pass with `npm install --no-save`: that puts the published copy back, so the
check then passes for code the application does not run.

Shared client owners such as the kernel, HTTP runtime, shell, auth web runtime,
realtime runtime, and assistant runtime use exact peer dependencies where they
must share application state. A partial upgrade can therefore fail during npm
installation instead of silently nesting a second client stack.

## One json-rest-api

`@jskit-ai/resource-runtime` and `@jskit-ai/crud-core` require `json-rest-api`
at one exact version, and json-rest-api knows its transactions by identity. An
app that also depends on `json-rest-api` at another version installs a second
copy, and every write its own `api.transaction` reaches inside JSKIT fails with
`RestApiWriteError: transaction must be an active transaction from
api.transaction; raw transactions and savepoints cannot own library writes`.
After an upgrade, or any change to the app's own `json-rest-api` declaration,
check that one copy is installed: `npm ls json-rest-api` shows one version, the
others marked deduped. `jskit check` refuses a direct pin at another version
and a second copy in the lockfile, naming the version to pin;
`npm run jskit:update` moves a direct pin with the catalog.

## Capacitor 9

`@jskit-ai/mobile-capacitor` runs on Capacitor 9 (`@capacitor/core` ^9.0.0).
An app that uses it is on Capacitor 9 throughout: its `@capacitor/*` packages,
one installed `@capacitor/core`, and the native projects Capacitor wrote for it.
`android/` and `ios/` are app-owned source that `npx cap add` wrote once from
the Capacitor of that day, so no package install moves them. Plain
`jskit check` names each part below Capacitor 9, from Capacitor 7 or 8, with its
file and line, and `npm run jskit:update` refuses such an app before changing
anything:

- a Capacitor package (`@capacitor/core`, `cli`, `android`, `ios` and the
  plugins `npx cap migrate` moves with the major, such as `app` and `browser`)
  declared at another major, a second `@capacitor/core` in
  `package-lock.json`, and, in an app with a native project, no
  `@capacitor/browser` of its own: the package opens sign-in with it, and
  `npx cap sync` builds only the plugins the app's `package.json` lists
  (`capacitor/packages`);
- in `android/`: `variables.gradle` below Capacitor 9's template
  (`minSdkVersion` 26, `compileSdkVersion` and `targetSdkVersion` 37, its
  AndroidX versions, and the plugin versions where the app has them), the
  Gradle wrapper below 9.8.2, the Android Gradle Plugin below 9.4.1,
  `google-services` below 4.5.0, Kotlin applied by hand (AGP 9 bundles it: the
  Kotlin Gradle Plugin's classpath, the `kotlin-android` plugin,
  `kotlin-stdlib`), `jcenter()`, `capacitor-cordova-android-plugins` named in
  `settings.gradle` or `app/build.gradle`, `proguard-android.txt`, a
  `gradle.properties` flag of the AGP Upgrade Assistant that AGP 9 removed, an
  `android:configChanges` without `density`, and an activity extending
  `BridgeActivity` that does not enable edge to edge (`capacitor/android`);
- in `ios/`: `IPHONEOS_DEPLOYMENT_TARGET` or the Podfile's `platform :ios`
  below 16.0, an app whose entry point is still `AppDelegate.swift` rather
  than the SwiftUI `App.swift`, and `CAPACITOR_DEBUG` in `Info.plist` or
  `debug.xcconfig` (`capacitor/ios`);
- `android.adjustMarginsForEdgeToEdge` in the Capacitor config, which Capacitor
  8 removed, and `config.mobile.android`'s `minSdk` below 26 or `targetSdk`
  below 37 in `config/public.js` (`capacitor/config`).

`npm run jskit:update` waits only for what Capacitor 9's upgrade guide
requires: the Capacitor packages' major, `variables.gradle`'s "new minimums",
Gradle and the Android Gradle Plugin, what it says breaks the build (Kotlin
applied by hand, `jcenter()`, the hand-named Cordova plugins module,
`proguard-android.txt`, `android.builtInKotlin=false` and
`android.sdk.defaultTargetSdkToCompileSdkIfUnset=false`), edge to edge, which
System Bars' insets rely on, the iOS deployment target and the SwiftUI entry
point every app needs. `jskit check` names the rest without stopping the
update: what the guide only updates or calls deprecated or unused
(`google-services`, the plugins' variables, the other `gradle.properties`
flags, `CAPACITOR_DEBUG`), `density`, which the 8.0 guide added, and JSKIT's
own (`@capacitor/browser`, a second `@capacitor/core`, the Capacitor config and
`config.mobile.android`). A second `@capacitor/core` inside a JSKIT package is
that package's own dependency, which the update replaces.

Target 37 is above Google Play's floor: since 31 August 2026 it takes new apps
and updates only at `targetSdkVersion` 36 or higher. Move the app with
Capacitor's own migration
([Capacitor's 9.0 upgrade guide](https://capacitorjs.com/docs/updating/9-0)),
with Node.js 24 or newer, JDK 21 as `JAVA_HOME` and the Android SDK Platform 37
installed, then update JSKIT. From Capacitor 8:

```bash
npm install --save-dev @capacitor/cli@^9.0.0
npx cap migrate
npm install @capacitor/browser@^9.0.2
npx cap sync
npm run jskit:update
npm run jskit:check
```

Capacitor 9's `npx cap migrate` takes only a Capacitor 8 app ("Migrate can
only be used on Capacitor 8"), so a Capacitor 7 app migrates with Capacitor 8's
CLI first:

```bash
npm install --save-dev @capacitor/cli@^8.0.0
npx cap migrate
npm install --save-dev @capacitor/cli@^9.0.0
npx cap migrate
npm install @capacitor/browser@^9.0.2
npx cap sync
npm run jskit:update
npm run jskit:check
```

`@capacitor/browser` goes in after the migration: it peers on
`@capacitor/core` 9, which the app has only then. `jskit check` lists these
steps itself, starting from the lowest Capacitor major the app declares.

Capacitor 9's `npx cap migrate` moves every Capacitor package to ^9.0.0 and installs them,
raises `variables.gradle`, the Android Gradle Plugin, `google-services` and the
Gradle wrapper (it runs `./gradlew wrapper`, which needs the JDK), removes the
hand-named Cordova plugins module, `jcenter()`, `proguard-android.txt` and the
AGP Upgrade Assistant's `gradle.properties` flags, adds `density` to
`android:configChanges`, enables edge to edge in `MainActivity`, sets the iOS
deployment target to 16.0, writes the SwiftUI entry point and removes a Swift
Package Manager project's `debug.xcconfig`. It prints each step it could not do; do
those by hand, as the guide lists them. It does not remove Kotlin applied by
hand, nor touch the Capacitor config: remove `android.adjustMarginsForEdgeToEdge`
yourself (edge-to-edge layout comes from the System Bars core plugin and CSS
`env(safe-area-inset-*)`), and set `config.mobile.android` in
`config/public.js` to `minSdk: 26` and `targetSdk: 37` or higher. Capacitor 9
also changes System Bars' default to `insetsHandling: 'native'`, which no
longer sets the `--safe-area-inset-*` CSS variables (JSKIT's screens read
`env(safe-area-inset-*)`), the Splash Screen's `launchFadeOutDuration` default
to 0, turns on R8 for release builds (`minifyEnabled true`), replaces
`npx cap run`'s live-reload flags with `--url`, and needs Xcode 27 and Android
Studio 2026.1.4 or newer; read the guide for an app that customises its native
projects. `npm run jskit:check` then passes its Capacitor part, and the app
builds (`cd android && ./gradlew assembleDebug`).

## Run tests within the test budget

Plain `jskit check` fails a test run that ignores the machine's test budget
([Test files run in parallel](/guide/framework/typed-features#test-files-run-in-parallel)).
An application adopts it once, at the upgrade that brings `jskit test`:

1. Its test scripts run `jskit test` with their own files or globs, for
   example `"test": "jskit test"`, never `node --test` or
   `--test-concurrency`.
2. `playwright.config.*` is `browserTestConfig()`, or sets
   `workers: browserTestWorkers()` with
   `import { browserTestWorkers } from "@jskit-ai/jskit-catalog/browser-tests";`
   (half the budget: each worker drives a browser), and the Vitest config sets
   `maxWorkers: testConcurrency()`, with
   `import { testConcurrency } from "@jskit-ai/jskit-catalog/test-budget";`,
   and no script passes `--workers`, `-j` or `--maxWorkers`.
3. Files that collide when run together get their own port, temporary
   directory, database or schema, and Vite `cacheDir`; a file that truly
   must run alone says why on its first line, `// jskit-test: alone - <reason>`.
4. The whole suite passes with the budget, and its time before and after is
   recorded.

## Move browser and database tests onto the JSKIT harness

The release that brings `browserTestConfig()` and `jskit test --databases`
makes JSKIT own the fast test harness. Plain `jskit check` fails a Playwright
webServer on the development server (`test/playwright-dev-server`), one
webServer every worker shares (`test/playwright-isolation`), and a config
without a `globalTimeout` (`test/playwright-global-timeout`). At that repin, an
application:

1. Deletes its own copies of the harness: a local test-budget helper
   (`testConcurrency()` in its own scripts), a launcher that starts a server
   per worker, a cached production-build step, worker port and database-name
   helpers, a Node test runner wrapper that hands each file a database, and
   its schema-snapshot code. It imports `testConcurrency()` from
   `@jskit-ai/jskit-catalog/test-budget` wherever it still needs the number.
2. Replaces `playwright.config.*` with
   `defineConfig(browserTestConfig({ testDir: "./tests/e2e", prepare: "tests/e2e/databases.js" }))`
   from `@jskit-ai/jskit-catalog/browser-tests`, with `server`, `build`, `env`
   or `port` only where its own differ from `node ./bin/server.js`,
   `npm run build` and free ports (`port` only for a port its host must
   use), `globalTimeout` only for a suite measured to need more than its
   default (80 worker-minutes, never under 20 minutes), and `actionTimeout` or `navigationTimeout` only
   for an action or page measured to need more than 15 or 30 seconds (a stale
   locator should fail in seconds, not minutes). Settings a config adds (projects, a globalSetup
   that proves the server's identity, `timezoneId`) spread over the result:
   `defineConfig({ ...base, projects, use: { ...base.use, timezoneId } })`. A
   second local Playwright config and any `npm run develop` or `vite`
   webServer go.
3. Copies its database pattern's `example/tests/e2e/databases.js` and moves
   its browser fixture seed into its `seed`; each worker's server then gets a
   seeded copy of `BROWSER_TEST_DB_NAME`. Server settings for tests only (a
   simulated email or payment driver) go in `browserTestConfig({ env })`.
4. Runs Node tests with `"test": "jskit test --databases"`, with
   `TEST_DB_NAME` distinct from `DB_NAME`, `BROWSER_TEST_DB_NAME`,
   `STAGING_DB_NAME` and `PRODUCTION_DB_NAME`, and a database user that may
   create its numbered copies
   (`CREATEDB` on PostgreSQL). Test files read `DB_NAME`/`TEST_DB_NAME` as
   given rather than naming the test database themselves, and no longer
   create, migrate or drop it: the run hands each file a restored copy.
5. Proves it with a timed full run: `npm test` and the whole Playwright suite,
   every test passing, the time of each before and after recorded, and the
   slowest tests the run lists read. Where the host provides a managed browser
   runner, such as Vibe64's, every Playwright suite runs through it from the
   first run, on a declared test target: give the runner the package script (on
   Vibe64, `vibe64-helper playwright --target test-app npm-run test:e2e`), and
   never start `npx playwright test`, `playwright test` or `npm run test:e2e`
   yourself. Specs that write run only on a test target with its own database,
   never on the person's development target or database.
   [Browser verification](/guide/framework/ui-operations#browser-verification)
   shows the target. Elsewhere the suite is `npm run test:e2e`.

## Cache built assets for good

An application sends its web build through the kernel's
`createWebBuildResponses({ distRoot })` from `@jskit-ai/kernel/server/http`,
as its foundation's `example/server.js` does: its `sendFile(reply, path)` in
place of each `reply.sendFile()` call, and its `sendDocument(reply, document)`
for the page, replacing any `HASHED_ASSET` and `HASHED_ASSET_CACHE` copied from
an earlier foundation. Content-hashed files under `dist/assets/` are then kept
for good and sent compressed, and the page is revalidated on every load.
[Serving the build](/guide/framework/speed-pass#serving-the-build) says what
each sends, and the two checks that hold an app to it: a local browser run
stops, naming the fix, when the app's server sends its build any other way, and
plain `jskit check` fails on a `reply.sendFile()` call in `server.js`
(`server/web-build-cache`). Both warned for one JSKIT release and now fail, so
an app still sending its build with `reply.sendFile()` fails both until it
switches to `createWebBuildResponses()`.

## Sign each browser worker in once

A suite whose tests sign in one by one, such as a helper that calls
`loginAsExistingUser()` at the start of each test, signs each worker's server
in once instead, with `browserTestConfig({ signIn: "tests/e2e/sign-in.js" })`:

```js
// tests/e2e/sign-in.js: `env` is the worker server's environment.
import { loginRequestAsExistingUser } from "@jskit-ai/auth-web/test/playwright";

export default ({ request, env }) =>
  loginRequestAsExistingUser(request, { email: "owner@example.com", secret: env.AUTH_DEV_BYPASS_SECRET });
```

The servers' launcher runs it once per server, after the servers start. Each
test of that worker then starts from the signed-in storage state, which the
worker's process also finds in `PLAYWRIGHT_STORAGE_STATE`, as on a managed
target, so a helper that skips signing in under `PLAYWRIGHT_STORAGE_STATE`
skips it locally too. A test that must start signed out uses
`test.use({ storageState: { cookies: [], origins: [] } })`; a test that signs
out or ends other sessions signs in on its own first, so the worker's shared
session lives on. A login state the host supplies is used as it is.

## Application migration

The updater changes package manifests and the lockfile only. It does not
regenerate routes, resources, pages, migrations, or application-owned source.
Review the diff, run the normal database migration command if the selected
release contains database migrations, then run the full application verifier.

For the native assistant action and responsive layout fixes, updating the
packages and lockfile is sufficient. No application regeneration or database
migration is required. Remove temporary app-local action discovery/execution
bridges, JSON:API result transformers, `patch-package` patches, and deep
`.assistant-*` layout overrides that duplicated those framework owners. Keep
the public assistant surface id and normal page composition unchanged.

The release that makes the JSKIT web packages exact Material 3 also changes
app source: the theme, icons, type classes, page titles and parents, and page
actions. [Move an app to the Material 3 defaults](./material-3-migration.md)
lists each change, most of which delete app CSS and overrides.

A release can add message keys (each package's changelog names its new ones,
such as `jskit.auth.local.register.closed`). JSKIT keeps no separate list: in
an app with other locales, run `npx jskit i18n export <locale>` for each one
after updating, which adds every new key in English beside the existing
translations, translate them, and let `npx jskit i18n check <locale>` confirm
none is missing (see [Translation](../framework/translation.md#add-a-language)).
Missing keys fall back to English, so nothing breaks before then, but an app
whose CI runs the check fails until they are added.

Commit `package.json`, every changed workspace manifest, and
`package-lock.json` together. Do not hand-edit one JSKIT version after the
updater succeeds; select a different published cohort only through a catalog
that advertises it.

## Host-only production cookies

In staging and production (`APP_ENV`, served over HTTPS) the session cookies of
the local, Supabase and OIDC auth providers and the CSRF secret cookie use the
`__Host-` prefix, for example `__Host-jskit_local_access_token` and
`__Host-_csrf`. Browsers accept these only with `Secure`, `Path=/` and no
`Domain`, so a sibling subdomain cannot plant or overwrite them. The first
production deploy after updating signs everyone out once. Development and tests
keep the unprefixed names.
Setting `AUTH_CSRF_COOKIE_SECURE=false` keeps the unprefixed CSRF cookie for an
application deliberately served over plain HTTP. CSRF protection is still the
token check on every unsafe request; the prefix only hardens the cookie.

## Read cancellation and deadlines

The standard endpoint, list, view, form-read, and CRUD read composables pass
TanStack Query cancellation to the HTTP client. Superseding or cancelling a
query therefore aborts its obsolete download. Custom query functions must
forward their `signal`, and custom HTTP clients must honor it.

Ordinary `createHttpClient()` and `http-web` `GET`/`HEAD` requests also have a
30-second deadline covering fetch queueing, headers, and JSON body consumption.
This applies even without a caller signal. Set `readTimeoutMs` when configuring
the client, or `timeoutMs` on an individual request, for a different positive
finite integer duration in milliseconds. CSRF session reads use `readTimeoutMs`.
Cancellation and deadline errors are not retried by the transient HTTP client;
the deadline applies per HTTP attempt, not to an entire query/retry lifecycle.
A transient failure of a `GET`/`HEAD` that the client already retried is not
retried again by `shouldRetryTransientQueryFailure`, so the app QueryClient
defaults need no change and an unreachable read makes three requests, not nine.

Writes and `requestStream()` have no default overall deadline. They accept an
explicit `timeoutMs`; long-lived streams still need lifecycle cancellation.
These safeguards do not limit request volume or govern raw `fetch` calls.

## Say where the application runs: APP_ENV

`APP_ENV` (`development`, `test`, `staging` or `production`) replaces
`SIDE_EFFECTS` and every decision `NODE_ENV` used to make; `NODE_ENV` now only
picks optimised builds ([Environments](/guide/framework/environments)). A server
without a known `APP_ENV` refuses to start, naming the fix.

- Development: add `APP_ENV=development` to `.env` and to `.env.example`. The
  foundations' `bin/develop.js` sets it, and their `dev` scripts run
  `APP_ENV=development vite`; an older application adds the same.
- Staging: set `APP_ENV=staging` and `NODE_ENV=production`, plus
  `STAGING_EMAIL_TO` and `STAGING_SMS_TO` for the testers' inbox and phone
  (unset, email and SMS are logged). Staging needs secrets of its own, as
  production does.
- Production: set `APP_ENV=production` and `NODE_ENV=production`, and remove
  `SIDE_EFFECTS`.
- Tests: `jskit test` and the browser test servers set `APP_ENV=test`. A test
  that passes its own environment object to a runtime, a provider or a gate adds
  `APP_ENV`, since nothing guesses it; one that proves a real sender passes
  `APP_ENV: "production"` instead of `SIDE_EFFECTS: "live"`.
- Code: `createConnectionService` and `createPaymentCheckoutService` take
  `appEnv: appEnvironment(env)` in place of `sideEffects`, and require it. The
  live-payment refusal's code is `payment_sandbox_only`, not
  `payment_test_copy`. `@jskit-ai/kernel/shared/support/sideEffects`,
  `@jskit-ai/kernel/server/runtime/sideEffects` and
  `@jskit-ai/kernel/server/runtime/runtimeMode` are gone: read
  `@jskit-ai/kernel/shared/support/appEnvironment` (`appEnvironment`,
  `isStagingOrProduction`) and `@jskit-ai/kernel/server/runtime/appEnvironment`
  (`deliverMessage`, `markStagingEmail`, `logSideEffect`,
  `assertDevelopmentOnlySettings`). The page's meta tag is
  `jskit-app-environment` and the banner's test id
  `jskit-app-environment-banner`.
- An installed `auth.local.confirmation-sender` or `auth.local.recovery-sender`
  receives `originalEmail` in staging; show it in the email
  (`markStagingEmail`).

## Name staging and production apart

JSKIT's names say staging or production where they mean both, and nothing
reads the old ones. A server refuses to start while an old variable is set,
naming the new one, and so does a preparation of test databases
([Environments](/guide/framework/environments#starting-refuses-what-is-not-clear)).

- Code: `isDeployed(env)` from `@jskit-ai/kernel/shared/support/appEnvironment`
  is `isStagingOrProduction(env)`, with the same answer: true in staging and
  production. An import of the old name fails as the module loads.
- Configuration fields: the dev auth policy (`resolveDevAuthPolicy`,
  `resolveDevAuthPolicyFromEnv`), local auth's, OIDC sign-in's, Supabase's and
  the accounts hub's resolved configuration name it `isStagingOrProduction`, in
  place of `isDeployed`. A read of the old field is `undefined`, which reads as
  development, so rename every read.
- `PROD_DB_NAME` is gone. Name the database a server shares with your test
  databases in `STAGING_DB_NAME` (your Staging database) or
  `PRODUCTION_DB_NAME` (your Production database); a test database, or one of
  its copies, named like either is refused.
- `AUTH_LOCAL_FILE_PRODUCTION_ACK` is `AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK`:
  the local file auth backend needs it set to `true` in staging and in
  production.

## New tables in the collation of the existing ones

A MySQL or MariaDB database whose default collation differs from its tables',
such as a dump restored onto a server with another default, made JSKIT's
migrations up to the 0.2.93 catalog create each new table in that default.
`auth_local_db_users_second_factors` then failed (errno 150, "Foreign key
constraint is incorrectly formed") and left the database half-migrated: the
migrations before it recorded, `auth_local_used_passes` among them in the
database's default, and an empty, unrecorded `auth_local_second_factors`.

Update to the catalog after 0.2.93 and run `npm run db:migrate`; no repair by
hand. Each released migration that creates a table has a new companion,
`<name>-collation.cjs`, which runs first and creates its tables in the
collation of the existing tables, and repairs that state: the empty, unrecorded
`auth_local_second_factors` is created again with its key, a table recorded in
the database's default (`auth_local_used_passes`) is converted, keeping its
rows, and a second factors table that a second try recorded without its key
gets it. A database whose tables already match its default records the
companions and changes nothing. A table holding rows that a conversion could
not keep whole stops the migration and changes nothing, naming the table
([Database layer](./database-layer.md#a-new-table-takes-the-collation-of-the-tables-already-there)).
Do not change the database's default to get past the failure.

## The Stripe adapter takes APP_ENV

`createStripePaymentAdapter` (`@jskit-ai/payments-core/server/stripe`) now
requires `appEnv: appEnvironment(env)`, as `createPaymentCheckoutService`
does, and throws a TypeError naming it when it is missing. With it, a live
Stripe key (`sk_live_`, `rk_live_`) is refused unless `APP_ENV` is
`production`, with `payment_live_key_refused`; test keys work in every
environment. Pass the same `appEnv` to both. The payment package's new
migration, `payments_core_top_ups.cjs`, adds the `payment_top_ups` table its
prepaid top-ups keep; run `npm run db:migrate` after updating, whether or not
the application sells top-ups.
