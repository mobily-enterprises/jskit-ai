---
name: jskit
description: Build, extend, troubleshoot, review, deslop, and verify JSKIT apps using its public framework APIs, package-owned source patterns, runtime capabilities, surfaces, placements, CRUDs, verification conventions, and Vue/Vuetify Material 3 UI contract, including UI passes over a task's changes, a section, or the whole app, and the JSKIT half of identity, quality, data, security, UX, speed and test passes. Use for every JSKIT UI creation, modification, review, cleanup, or pass task.
---

# JSKIT

Use JSKIT's framework APIs, package-owned patterns, packages, and app-local
contracts. The request and app files define the product. Adapted pattern source
belongs to the application immediately.

## Pattern-first implementation

Search [the bundled source pattern index](references/pattern-index.md) for the
requested outcome before reading broad operational guidance or inventing a
local structure. It contains every indexed `PATTERN.md` and complete example
tree; do not install a runtime package merely to read them. Read the selected
pattern completely, then use its example directly, adapt it, compose compatible
patterns, or treat it as evidence for a different implementation through the
same public APIs. If its owner runtime package is already installed at a
different version, prefer that package's version-matched pattern.

**Implement from the documented contract, then verify.** Once the relevant
guide and example answer the task, stop reading and build the smallest working
slice. Do not trace framework or dependency internals to confirm documented
options, routing, package discovery, transport, or lifecycle behaviour before
trying the documented API. Inspect implementation source only for a concrete
failure or an API question the guide and example cannot answer. Name that
failure or question first, inspect only its relevant owner, then return to
implementation and verification.

Do not write or consult receipts, provenance, completion ledgers, or other
durable bookkeeping for pattern or authoring-tool runs. Current source,
manifests, migrations, tests, and runtime behaviour are the evidence.

## Establish context

1. Read the request and nearest `AGENTS.md`.
2. Inspect `package.json`, `package-lock.json`, installed package metadata, the
   existing tree, and the current diff when reviewing changes.
3. Read the project's product documentation and current source; JSKIT owns no
   second project brain or agent orchestrator.
4. Load only relevant references:
   - [port guide](references/existing-application-migration.md) for existing apps.
   - [heuristics index](references/heuristics/INDEX.md) for recurring traps.
   - Before code that reads or writes a database table, read
     [data access](references/data-access.md) completely; for connections,
     migrations and test databases, [database layer](references/database-layer.md).
   - Before writing server code, read [typed features](references/typed-features.md) and its heuristic; client code, [client features](references/client-features.md). `npm run lint` checks both.
   - [multi-homing](references/multi-homing.md) for workspaces or invitations.
   - [translation](references/translation.md) for languages, translated texts
     or error codes.
   - [environments](references/environments.md) before code that sends email, messages or payments, or that
     depends on where the app runs (APP_ENV).
   - [Nix packaging](references/package-with-nix.md) to package an app for a host
     that runs apps only as Nix packages, built with no network access.
   - For creation, foundation patterns, or package selection, read
     [application operations](references/app-operations.md).
   - Before schema, CRUD or screen work on a table, also read
     [CRUD operations](references/crud-operations.md) completely; for custom
     form actions, also [form actions](references/crud-form-actions.md).
   - For routes, placements, user-facing UI, or browser verification, read
     [UI operations](references/ui-operations.md).
   - For every Vue/Vuetify UI creation, modification, review, or deslop task,
     also read [Material 3](references/material-3.md) completely before acting.
   - For a UI pass (the changes, a section, or the whole app), also read
     [UI pass](references/ui-pass.md) completely.
   - For another pass, read its reference completely:
     [visual identity](references/visual-identity.md),
     [quality pass](references/quality-pass.md),
     [data pass](references/data-pass.md),
     [security pass](references/security-pass.md),
     [user experience pass](references/ux-pass.md),
     [speed pass](references/speed-pass.md),
     [test pass](references/test-pass.md).
   - Before writing a list, save, batch or test, a refactor, or calling work
     done, read [sanity checks](references/sanity-checks.md).

These are complete operational references required by this skill. Do not load
irrelevant references or other docs.

Do not invent missing tenancy, authentication, database, surface, ownership,
or permission decisions when they would materially change the application.

## Discovery fallback

Use the pattern index, package metadata, and public API reference for a missing
fact. Prefer existing framework APIs, patterns, placements, and high-level
composables. JSKIT has no general authoring CLI: inspect current source and
installed packages directly, edit app-owned files deliberately, and use npm
for dependency installation.

Finish a dependency installation before inspecting the installed package or
changing the same manifest/lockfile; do not overlap npm operations on one app.

**Discover the file, then read it. Do not infer its location from a convention.**
Use paths identified in the current tree, installed metadata, or the relevant
example. Before inspecting an unfamiliar package, use `rg --files` on its
observed directory and select the relevant files from that inventory; do not
try guessed source directories. Import subpaths are `exports` aliases, not
physical paths: resolve them through installed `package.json#exports` or
`import.meta.resolve()` when following an import.

## Update JSKIT

Told to update, upgrade or bump JSKIT, or anything like it, run
`npm run jskit:update` and move no JSKIT version by hand: never edit an
`@jskit-ai/*` version in a `package.json` or run
`npm install @jskit-ai/<package>@<version>`. Where this project's own rules say
who moves its JSKIT versions (a repository whose maintainers move it to a
release with `jskit-release pin`, say), follow them instead, still editing no
version or pin by hand. The updater moves every `@jskit-ai/*` entry to the
latest published catalog, installs it, checks the result and rewrites the
JSKIT block in `AGENTS.md`; run `npm run db:migrate` when it says to.

## Implement a change

Read the matching pattern and reference, then implement the smallest complete
slice at documented seams. Install one planned dependency closure and migrate
only when required. Use only a fresh disposable development database for
schema work—never valuable data. For UI, respect surface/placements, compact
layout, all operational states, permissions/ownership, and browser
verification.
Navigation is a MUST that plain `jskit check` enforces (Material 3,
Navigation and Up): the shell owns the Up arrow and the trail; every inner page
declares its parent as route meta `jskit.parent`; every inner link goes through
JSKIT navigation; never write back logic, a "Back to X" control,
`router.back()`, `history.back()` or `window.location` navigation.

## Caller-owned verification

When a caller owns tests, migrations, server lifecycle, browser checks, or
sign-off, honor that division and its limits. Do not start a dev server,
browser, Playwright, broad verifier, migration rebuild, or exploratory review
unless requested in the current task.

## Review or deslop

For review-only work, report without editing. Check dead or duplicated code,
accidental abstraction, incomplete states, missed high-level JSKIT seams,
invalid ownership or migration choices, UI quality, and verification. Server
code follows typed features, client code client features; `npm run lint` is
clean. Run the Material 3 audit for affected UI, navigation first, plain
`jskit check`, and `jskit check m3` on the affected files. Findings first by
severity and file.

## Verify

Run focused tests for a slice and the application's `npm run verify` for a
whole changeset. Use the current-state owners in application operations and
Playwright for affected UI. Where the host provides a managed browser runner,
such as Vibe64's, every Playwright suite runs through it from the first run, on
a declared test target: give the runner the package script (on Vibe64,
`vibe64-helper playwright --target test-app npm-run test:e2e`), and never start
`npx playwright test`, `playwright test` or `npm run test:e2e` yourself. Specs
that write run only on a test target with its own database, never on the
person's development target or database. There is no current JSKIT Doctor command; ignore
old CLI authoring-history diagnoses. Never expose environment values.

Watch a long run's log (a test run, build, migration or CI job) as it runs. A
process quiet far longer than its work needs has stalled: stop it by the
process id you started, never by name, find out why and report what its log
showed; never wait on it.

Tests and requests take the time their work needs, no more: count a list's or
save's queries at a few rows and at a realistic number and
judge whether they grow with the rows, and read the suite's time and its
slowest files. Find why a check is slow; never raise its time limit. Typed
features' repository and Tests rules say how.

Test files run in parallel by default, bounded by the machine: a script runs
`jskit test` (`--databases`: a `TEST_DB_NAME` copy per file), never
`node --test` or a fixed `--test-concurrency`; Playwright's config is
`browserTestConfig()` from `@jskit-ai/jskit-catalog/browser-tests` and Vitest's
`maxWorkers` is `testConcurrency()` from `@jskit-ai/jskit-catalog/test-budget`.
Plain `jskit check` fails anything else. Files that collide when run together
get isolated (their own port, temporary directory and database), never
serialised. A file that truly must run alone says why on its first line,
`// jskit-test: alone - <reason>`.
