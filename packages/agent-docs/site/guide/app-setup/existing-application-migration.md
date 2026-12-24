---
title: Migrate an existing application
description: Port a working application to AI-first JSKIT without regenerating it or flattening its product behavior.
---

# Migrate an existing application

An existing application is a product with history, not input to a scaffold.
Port it by preserving observable behavior while replacing obsolete framework
mechanics with current JSKIT packages, patterns, capabilities, and public APIs.
The application remains usable throughout the migration, and its source,
migrations, tests, and runtime behavior remain the evidence of completion.

This procedure is guidance for a deliberate port. It does not create a
migration command, workboard, machine receipt, generated ownership state, or
second source of truth.

## 1. Inventory behavior before changing structure

Read the request, product documentation, nearest `AGENTS.md`, package manifests,
lockfile, current source, current diff, migration ledger, and existing tests.
Do not reset a dirty tree or assume an unfamiliar change is obsolete.

Build a working inventory of:

- user journeys, routes, screens, background work, integrations, and failure
  behavior;
- authentication, application-user, workspace-membership, authorization, and
  preview identities;
- packages, runtime providers, public capabilities, actions, events, and
  long-lived processes;
- resources, tables, foreign keys, migration filenames, seed behavior, and the
  current database migration ledger;
- client surfaces, placements, shared screen APIs, responsive behavior, warm
  navigation state, and managed browser coverage;
- domain services, custom repositories, transactional boundaries, outbox or
  delivery behavior, and intentional compatibility boundaries.

Run the smallest useful original tests and representative user journeys before
the port. Add characterization tests only where a high-value behavior has no
other executable description. Record uncertainty in the ordinary project
documentation or test name; do not silently turn an implementation accident
into a new product decision.

Preserve real workflow domains. Scheduling, money, communications, safety,
inventory, or other product-specific orchestration must not be flattened into
generic CRUD merely to make the structure look uniform.

## 2. Plan one coordinated dependency and capability graph

Use the [JSKIT source pattern library](/patterns/) and installed package
metadata to select the smallest complete package set. Do not install an
unrelated runtime package only to read its pattern. Plan the top-level
dependencies and their ordinary npm closure before changing the lockfile, then
install that planned closure once. Review `package.json` and the lockfile as
source changes. Adopt the supported package-graph scripts and run `npm run
jskit:update` before changing application source; see the **Upgrade JSKIT**
guide in the agent docs.
The updater aligns root and workspace declarations to one published release
cohort, installs once at the project root, and verifies the resulting lockfile.
It does not regenerate or synchronize application source.

Model product domains through `defineFeature()` when they own a real capability
or operation boundary. A Feature declares stable named `requires`, optional
inputs, and `provides`; `setup()` receives those values directly and returns
only the promised outputs. Named actions capture the exact feature APIs they
need. Write Features and providers as [typed features](/guide/framework/typed-features):
each collaborator is declared, typed where it is received, and never probed.
Register structural catalogue entries during `setup()` and reserve
`boot()` for long-lived work that starts after composition. `shutdown()` stops
that work. The runtime shuts Features down in reverse order and keeps going
after one fails; it then rejects with an `AggregateError` holding one error per
failed Feature, each naming its `providerId`. While shutdown runs,
`diagnostics().providerShutdowns` lists every shutdown with its status
(`stopping`, `stopped` or `failed`) and duration, so a host can log which one is
slow.

Capability ids, action ids, routes, events, resources, and placements are
stable identities. They are not permission to fetch arbitrary dependencies by
string, symbol, class, token, `app.make()`, or another service-locator helper.
Remove locator-based wiring once every consumer has an explicit capability.

Move by coherent seams rather than leaving two framework paths active. The
finished graph has no obsolete framework-authoring CLI calls or configuration,
generator or synchronization scripts, generated-file markers, provenance
comments, operation receipts, compatibility shims that only preserve a retired
framework API, empty extension modules, or parallel dependency containers.
Keep genuine protocol adapters and product compatibility behavior when they
still have callers and tests.

Audit application `AGENTS.md` files, ordinary documentation, npm scripts, CI,
and package metadata as well as executable source. There is no supported
`jskit doctor` command or general JSKIT source-authoring CLI. The supported
`jskit update`, `jskit add` and `jskit check` commands write only the installed
package graph and the JSKIT block of `AGENTS.md`
([Agent instructions](/guide/framework/typed-features#agent-instructions));
`jskit check` also checks application source against the guide's rules
([Test-run rules](/guide/framework/typed-features#test-run-rules) among
them). None of them authors, regenerates or certifies application source. Replace stale
doctor or authoring instructions with current-state checks owned by runtime
startup, the client build, migration status and disposable rebuilds, the
application's normal verification script, and Playwright.

## 3. Choose the narrowest server seam that owns each behavior

Conventional resources use `defineTableResource()`, `defineCrudContract()`
and `defineCrudFeature()` so JSKIT owns the repeated repository,
service, permission, action, JSON API, and route mechanics. Extend that contract instead
of copying it.

| Product need | Normal owner |
| --- | --- |
| Behavior before, around, or after one standard CRUD operation | `operationLifecycle` |
| A resource-specific domain method or override | `decorateService` |
| A resource-specific query, lock, or many-row write | `decorateRepository`, on the table's handle |
| A named non-CRUD command on the resource | a named CRUD `action` backed by the service |
| A separate aggregate, workflow, or capability domain | `defineFeature()` with named actions |
| A report the handle cannot express | one `scopedQuery()` repository method, under `// Knex: <kind> - <reason>` ([data access](/guide/framework/data-access#layer-5-reports-the-resource-cannot-express)) |

For mutations, lifecycle phases before commit share one repository
transaction. An `execute` hook that only normalizes input calls
`standard(nextInput)` rather than reimplementing the write. The feature that
owns a table reads and writes it through the handles its `owns` entry gives
its repository; services, hooks and other features call that repository or
the owner's API, never the table. External work
runs after commit, or a durable outbox record is written inside the transaction
and delivered separately.

Give commands product names such as `confirm`, `publish`, or `cancel`, with
explicit input, permissions, routes where needed, audit behavior, events, and
tests. Do not hide unrelated workflows behind a generic `execute(anything)`
action, and do not write Knex merely because SQL is familiar.

### Reuse response serializers

The foundation servers reuse compiled response serializers for identical JSON
schemas through `createCachedResponseSerializerFactory` from
`@jskit-ai/kernel/server/http`. This reduces duplicate startup compilation and
retained memory in applications with many routes. Each Fastify compiler context
keeps its own cache; request data and response payloads are not cached. A
serializer is compiled when a response first uses it, in every environment, so
startup compiles none. Startup still checks every response schema as
fast-json-stringify would before building it: an invalid schema or a `$ref`
that does not resolve stops the server. A problem fast-json-stringify only
finds while generating a serializer fails the first response that uses it, so
keep a test that calls each route.

Existing applications adopt the same setup in their own `server.js` after
upgrading JSKIT and declaring the directly used
`@fastify/fast-json-stringify-compiler` dependency:

```js
import Fastify from "fastify";
import SerializerSelector from "@fastify/fast-json-stringify-compiler";
import { createCachedResponseSerializerFactory, resolveTrustedProxies } from "@jskit-ai/kernel/server/http";

const app = Fastify({
  // TRUSTED_PROXIES: the proxies whose X-Forwarded-For is believed (without it, loopback and MOBILYNET_EDGE_ADDRESSES).
  trustProxy: resolveTrustedProxies(runtimeEnv),
  schemaController: {
    compilersFactory: {
      buildSerializer: createCachedResponseSerializerFactory(SerializerSelector())
    }
  }
});
```

Keep the application's other Fastify options, including serializer options and
validator configuration, but replace an application's own `trustProxy` setting
with `resolveTrustedProxies(runtimeEnv)` (`runtimeEnv` is the environment the
server starts with, `process.env` if it has no other), and its environment
variable with `TRUSTED_PROXIES` (on mobilynet none is needed: the server reads
the `MOBILYNET_EDGE_ADDRESSES` mobilynet sets); see
[sign-in protection](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/authentication#sign-in-protection)
for the setting. This setup wraps the native default serializer builder;
retain any deliberately chosen custom compiler instead of replacing or wrapping
it. Native route-level compiler overrides continue to apply. Update the lockfile
through the application's normal installation flow and restart the backend to
activate the new setup. Updating packages or starter examples alone does not
change an existing application's startup source.

### Data access on table resources (json-rest-api 3)

Applications using `@jskit-ai/resource-runtime` require Node.js 24 or newer.
JSKIT's repository and application default is Node.js 26. Upgrade dependencies,
resource calls and hooks together; rebuild native database dependencies after
changing Node.

Every table has one table resource and one owner feature, and every read and
write goes through that table's handle
([data access](/guide/framework/data-access)). Rename as you go:

| Before | Now |
| --- | --- |
| `defineCrudResource()` | `defineTableResource()` plus `defineCrudContract()` |
| `defineCrudJsonApiFeature()`, `createCrudResourceRuntime()` | `defineCrudFeature({ crud })` |
| the CRUD runtime's `listByIds()`, `listByForeignIds()` | `queryAll({ filters: { [key]: ids } })` on a filter declared `{ type: "array", filterOperator: "in" }`; a page's children with `createHooksToCollectChildren()` |
| the CRUD runtime's lookup hydration | `include` on the CRUD list or view |
| the CRUD runtime's `virtualFields` | `queryFields` in the `owns` entry, or `decorateService` for a value SQL cannot compute |
| the CRUD runtime's `createdAt`/`updatedAt` stamping | every handle write stamps them; only a system context sets its own |
| the CRUD runtime's output validation | the table resource's schema, whose types json-rest-api reads each field as |
| `defineCrudFeature`'s `ownershipFilter`, `searchSchema` | `visibility`; an `owns` entry |
| a lifecycle hook's `trx`; a decorator's or CRUD capability's `resource` | `options`; `crud` |
| `decorateRepository`'s `database`, `http`, `jsonRestApi` | its `repository` and `resources`, each owned table's handle |
| `@jskit-ai/crud-core/server/fieldAccess`, `/server/lookups` | removed (nothing called them); restrict fields in the CRUD contract and its `decorateService` |
| `runtime.json-rest-api`, `addResourceIfMissing()`, `createJsonRestResourceScopeOptions()` | `defineFeature({ owns })`; a row policy, search schema or query fields go in the `owns` entry |
| `queryDocuments()`, `getDocumentById()` | `query({ page: { size } })`, `get(id)` |
| `queryAllJsonRestCollectionRows()`, `queryEveryDocument()` | `queryAll(params)` |
| `createDocument()`, `createDocuments()` | `create()`, `createMany()` |
| `patchDocumentById()`, `patchDocumentIfLockVersion()` | `patch(id, changes, options)`, `patch(id, changes, { ...options, lockVersion })` |
| `deleteDocumentById()` | `delete(id)` |
| `getDocumentById(…, { forUpdate: true })`, `applyForUpdate()`, `lockScopedRecordId()` | `lock(id)` inside `withTransaction` |
| `runInTransaction()`, `createWithTransaction()`, `joinOrOpenTransaction()`, `resolveTransaction()`, `resolveQueryOptions()`, `resolveRepoClient()` | `withTransaction(options, (txOptions) => …)` |
| `returning: "full" \| "minimal"` | `returning: "record" \| "id"` (`"none"` is unchanged) |
| a hand-built `visibilityContext` or scope values, `applyVisibility()`, `applyVisibilityOwners()` | the caller's context, or `systemContext(reason).forWorkspace(id)` |
| a field's `default:` | `defaultTo:` (`default` is refused, since json-rest-api never read it) |
| a `createdAt` or `updatedAt` default of now | nothing: drop it, since every handle write stamps them |
| a CRUD contract that showed every column | a contract shows only its `fields`, so list every field the API showed |
| reading every row | `queryAll`, which refuses above 10,000 rows in a request; a job over more reads `queryPages()` a page at a time |
| an app's own wrappers around old calls | the handle method they wrapped, then delete the wrapper |

Handles answer records, `{ id, ...fields }`, with a belongs-to field as the
related id; the CRUD service alone answers JSON:API documents. Every call takes
`options` last: the caller's context, and inside a transaction the `txOptions`
`withTransaction` handed its work. A call without a context throws on a table
that is not public.

json-rest-api 3 changes what a failed write means: any failed write inside a
managed transaction fails the whole transaction. "Insert, catch the duplicate,
then read" inside a transaction no longer works; use
`createMany(rows, { ...options, onConflict: { keys, action: "ignore" } })` and then read,
or read first. A `get`, `patch`, `delete` or `lock` of a missing or hidden
record throws json-rest-api's not-found error (a 404); with `missing: "skip"`
it answers `null`, without failing the caller's transaction. Upsert rows carry no
`id`, never repeat their conflict keys, and name the ownership field among
those keys; only a table with no owners and no row policy may key the upsert on
the id alone, `onConflict: { keys: ["id"] }`, with an id on every row. `patchWhere` and `deleteWhere` need filters, or `all: true`.

Preserve `error.transactionOutcome` and its cause when translating failures:
`none` means no transaction was acquired or accepted, `pending` leaves
completion to the owner, `rolledBack` confirms rollback, `committed` confirms
commit, and `unknown` means the outcome is unresolved. These describe database
transaction evidence, not external effects. A failed `afterCommit` hook raises
`RestApiWriteError` with outcome `committed` and does not undo the write. Do
not turn pending, committed, or unknown write failures into successful
missing-record results, or automatically replay a committed or unresolved
write.

### Moving hand-written SQL behind resources

An application with Knex in its repositories moves it behind table resources
one table at a time:

1. **Inventory.** List every statement that reads or writes a table: the
   repository methods, raw queries, migrations' seed data, jobs and scripts.
   `jskit check` and the data-access lint rules (`jskit/no-direct-knex`,
   `jskit/no-hand-scope`) find most of them.
2. **One owner per table.** Pick the feature that owns each table and give the
   table one table resource with its `ownership`. Two features writing one
   table means one of them asks the other.
3. **Owner APIs.** Code outside the owner calls the owner's service or
   repository capability. JSKIT's own tables already work this way: users
   (`users.profiles`, `users.settings`), workspaces, local sign-in and console
   settings.
4. **Map each statement to a layer**
   ([data access](/guide/framework/data-access)): one record or page →
   Layer 1; screens over HTTP → Layer 2; a loop of writes → a many-row write;
   a `forUpdate` read → a lock; totals and reports → `aggregate`, a window
   include, or one `scopedQuery()` method; work over every workspace → a job
   with `systemScope`.
5. **Two tests per path.** `expectScoped` proves the path never reads or
   changes a second owner's rows; `expectFlatQueries` proves its statements do
   not grow with its rows. Both come from `@jskit-ai/resource-runtime/test`.

Keep each move behaviour-preserving
([refactors](/guide/framework/sanity-checks#refactors)).

A table keyed by several columns, or by its owner's id, gets an integer `id`
first ([Layer 1](/guide/framework/data-access#layer-1-the-table-resource)).
One new migration does it on MySQL, MariaDB and PostgreSQL: the key becomes a
unique index before the primary key goes, so a foreign key on its first column
keeps an index, and adding the `id` numbers the existing rows. `down` undoes it
in reverse.

```js
const KEY = ["workspace_id", "day"];

export async function up(knex) {
  await knex.schema.alterTable("day_slots", (table) => table.unique(KEY, { indexName: "day_slots_key" }));
  await knex.schema.alterTable("day_slots", (table) => table.dropPrimary());
  await knex.schema.alterTable("day_slots", (table) => table.increments("id"));
}

export async function down(knex) {
  await knex.schema.alterTable("day_slots", (table) => table.dropColumn("id"));
  await knex.schema.alterTable("day_slots", (table) => table.primary(KEY));
  await knex.schema.alterTable("day_slots", (table) => table.dropUnique(KEY, "day_slots_key"));
}
```

MySQL and MariaDB commit each statement on its own, so a run that fails
part-way resumes as the [partial-failure
rules](./database-layer.md#mysql-and-mariadb-failures-can-leave-partial-schema)
say. Code that wrote by the old key now upserts on it, with the ownership
column among the keys.

### Workspace invitation transaction compatibility (workspaces-core 0.1.198)

Invitation creation, acceptance and refusal now own their managed transactions:

- Replace `members.createInvite(..., { trx })` with
  `members.prepareInvite(..., { trx })`, save the application association/receipt,
  commit, then call `members.sendInvite(...)` without `trx`.
- Move related acceptance writes into a function provided as the
  `workspaces.invite-acceptance-participant` capability.
  Acceptance/refusal reject borrowed transactions; revocation can still join one.
- Terminal repository transitions reject accepted/revoked invitations. Mailer
  exceptions return a fixed message to keep tokens out of provider diagnostics.

Participant writes roll back together. Preserve transaction outcomes when handling
errors: completion-hook failures cannot undo a commit, and expiry revocation
commits before returning 409. See the
[workspace invitation contract and example](./multi-homing.md#transactional-invitation-participation).
Action IDs, response shapes and schema are unchanged.

The first coordinated release includes
`@jskit-ai/workspaces-core@0.1.198`, `@jskit-ai/jskit-catalog@0.1.245` and
`@jskit-ai/agent-docs@0.1.192`. Run `npm run jskit:update`, restart the backend,
and check the installed versions and methods on `workspaces.core`. Application
integration and real email activation remain separate work.

## 4. Adopt migrations without breaking either database history

Every immutable migration belongs to the package that owns its tables. Declare
the package directory in `package.json#jskit.migrations.directories`; do not
copy it into a central projection. Preserve the basename of every applied
historical migration when moving it so the existing Knex ledger continues to
recognize it. Basenames must be unique across the effective graph.

Keep cross-package foreign keys and other dependency-sensitive constraints in
a constraints phase of `createKnexMigrationConfigFromApp()`: the referencing
package's own `constraints/` subdirectory, which runs after root `migrations/`,
or application `migrations/constraints/`, which runs last. It uses
`sortDirsSeparately: true`: the sorted package directories run before root
`migrations/`, and filenames only order work within their own directory. A later
timestamp in a package does not defer its foreign key until another package has
created the parent table.
Follow the [database ordering and partial-failure recovery rules](./database-layer.md#directory-order-comes-before-filenames),
including independent checks for columns and constraints after MySQL or MariaDB
DDL fails. Seeds are not migrations: run one explicit application-owned,
idempotent seed after the complete graph has migrated.

Prove both histories:

1. Inspect an existing ledger without mutating valuable data. It must recognize
   every moved historical basename and report only genuinely new work pending.
2. Create a fresh disposable database and run the complete migration graph.
   Compare its tables, keys, constraints, ownership rules, and invariant data
   with the intended schema.
3. Run the normal migrate-then-seed entry point twice. The second run must have
   no pending migration and the seed must be safe and stable.
4. In disposable fixtures, prove upgrade from the previous schema preserves
   rows, and multi-step MySQL or MariaDB DDL resumes from partial completion
   with the intended foreign keys enforced. Read-only ledger inspection alone
   does not prove an upgrade or recovery.

A managed editor allocates one isolated mutable development database per
session. It owns creation, credentials, lifetime, and environment injection;
the session's setup, app server, preview, and interactive checks must agree on
that identity. Disposable verification databases may be created and destroyed
inside the session, but they are never shared between sessions. Imported and
production databases remain read-only unless the user separately authorizes an
upgrade.

## 5. Keep filesystem and application identities distinct

The host's managed-source permission contract is established when a workspace,
directory, temporary file, or atomic replacement is created. The creating
process must already have the correct user, shared group, inherited default
ACL, and restrictive umask. Setup must fail if it cannot establish that
contract. Do not make package installation, Git, agents, or preview startup run
recursive ownership or mode repair afterward.

Do not conflate these identities:

- The filesystem identity controls who may create and replace source files.
- The auth provider identity verifies credentials and owns the session.
- The application user/profile is an existing product record associated with
  that auth identity.
- A workspace identity is an existing membership and role that scopes routes,
  permissions, queries, and writes.
- A managed preview identity selects an existing auth-backend user whose
  application profile and required workspace membership already exist. It does
  not synthesize any of them as a side effect.

An application with accounts has the standard managed-preview login: retain
the app-owned `tools/preview-identity` executable, or add it from
`auth/auth-surface` when it is missing, pass it the preview host's protocol id
and hostnames, and declare it to the host as that pattern shows. JSKIT owns
the executable/library pattern; the host owns the declaration's grammar, its
protocol id and its runtime behavior. The executable calls the
`@jskit-ai/auth-web` server-side managed-preview library; it does not need a
framework CLI. Never expose the exchange secret in browser code, a URL, client
environment, logs, or source.

Managed Playwright uses the host-provided
`PLAYWRIGHT_STORAGE_STATE`, relative URLs, and the existing managed
server. Direct-local tests may instead use `loginAsExistingUser()` from
`@jskit-ai/auth-web/test/playwright` with a server-only development secret.
Do not mix those two authentication modes or start a duplicate server against
the wrong session database.

## 6. Treat client patterns as examples, not regeneration input

Read a selected package's complete `PATTERN.md` and inspect its example. Copy
only useful files or adapt the existing application through the same public
APIs. Resolve every destination collision deliberately. Once copied, template
source belongs to the application and may diverge with the product.

Do not erase established screens and regenerate them from a schema. Do not
sync template updates into application source or retain template hashes,
generated-file headers, or ownership markers. Prefer current shared screens,
placements, high-level composables, Vuetify components, and Material 3 states
where they fit, while retaining application vocabulary, routes, workflows, and
tests.

Verify affected UI at compact, medium, and expanded widths. Preserve loading,
empty, error, retry, permission, keyboard, focus, and warm-navigation behavior;
do not accept a visually similar screen as behavioral equivalence.

## 7. Reconcile, then Deslop as a distinct pass

When the project keeps authoritative project documentation, run an explicit
reconciliation after the port is functionally green. Compare the implemented
source with its current product description, selected stack, subsystem notes,
resources, managed skills, and effective workspace and output recipes. Update
stale citations and declarations to describe what now
exists. Do not duplicate an inherited setup recipe merely to make the project
look self-contained.

After reconciliation, start a separate behavior-preserving Deslop pass using
the selected JSKIT guidance and, for every affected Vue/Vuetify screen, the
Material 3 audit. Remove dead adapters, obsolete names and selectors, duplicate
request or state layers, empty extension files, retired framework shims,
provenance residue, and accidental abstractions. Replace them at the narrowest
established owner. Keep every intentional domain workflow and rerun focused
tests after each meaningful cleanup.

Reconciliation answers whether project intent and managed configuration match
the implementation. Deslop answers whether the implementation is the cleanest
behavior-preserving use of the selected stack. Combining them hides both kinds
of mistake.

## Five finish gates

A migrated application is complete only when all five gates have current
evidence in ordinary source, configuration, command output, and tests:

1. **Behavior:** focused tests and the full managed browser suite are green
   against an isolated disposable database. Use the managed host and server
   when supplied.
2. **Reconciliation:** a dedicated reconciliation confirms the project's
   authoritative product and host documentation (product description, selected
   stack, subsystem notes, resources, managed skills, and effective setup and
   output recipes) matches the implementation.
3. **Deslop:** a distinct JSKIT Deslop pass, including the selected Material 3
   audit where UI is affected, removes obsolete framework residue without
   changing legitimate behavior.
4. **Broad verification:** after reconciliation and Deslop, rerun lint, server
   tests, client tests, production build, existing-ledger status, fresh database
   rebuild, idempotent seed proof, and representative managed Playwright.
5. **Structure:** audit CRUD lifecycles, decorated services and repositories,
   named Features and actions, capability edges, package-owned migrations, and
   constraints-last ordering. Explain every custom seam in product language;
   do not delete it merely to reduce the count.

Do not satisfy a gate by adding a completion ledger or generated conformance
state. If a command cannot run, report the missing evidence rather than marking
the port complete.

## Downstream proof: a production port

A production application validated this procedure on a substantial existing product rather
than a sample. The port redistributed 66 historical migrations among 43 owning
packages while retaining globally unique basenames and putting cross-package
constraints last. Its imported database ledger remained read-only and
recognized every moved migration; a fresh disposable MariaDB reached the full
117-migration schema and a second prepare-and-seed run was idempotent.

The resulting server used 43 standard CRUD Features plus narrow lifecycle,
service, repository, named-action, and domain-Feature extensions for grooming,
daycare, booking, scheduling, communications, commerce, inventory, uploads,
and safety behavior. Obsolete framework generators, provenance markers,
service-location wiring, and empty extension modules were removed without
flattening those workflows.

After a separate reconciliation and JSKIT/Material Deslop, its focused
checks, 339 server tests, client tests, production build, database proofs, and
all 105 managed Playwright cases passed. These numbers are downstream evidence
that the method scales; they are not template targets or state that another
application should copy.
