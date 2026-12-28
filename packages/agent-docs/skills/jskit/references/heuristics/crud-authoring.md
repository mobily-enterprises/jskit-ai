<!-- Generated from `packages/agent-docs/heuristics/crud-authoring.md`. -->

# CRUD authoring

Use this file for normal persisted entities, table resources and CRUD contracts, migrations,
JSON API routes, and matching screens.

## Start from product decisions

Establish the entity, fields, relationships, ownership, access surface,
operations, search, sorting, and destructive behavior. Ask when a material
choice is missing. Do not turn these decisions into generator options.

Read these package-owned source patterns:

- `database/table-resource` for the table's fields, ownership and lookups
- `crud/crud-contract` for the HTTP surface on it
- `crud/crud-feature-package` for migration and server composition
- `crud/crud-screen-set` for routed list, view, create, edit, and delete UI

## Normal implementation order

1. Author a source-controlled migration in the package that owns the entity.
2. Define the table resource with `defineTableResource()` and its HTTP surface
   with `defineCrudContract()`.
3. Bind standard server behavior with `defineCrudFeature()`, which owns the
   table and serves its CRUD contract.
4. Add only product-specific service methods, lifecycle, actions, validation,
   policy, queries, messages, and orchestration.
5. Declare the package provider and framework capabilities in `package.json`.
6. Build thin route pages over JSKIT's shared CRUD screen APIs.
7. Install the coherent package graph once.
8. Run focused server, client, and browser verification on the databases
   `jskit test --databases` restores from the migration snapshot, and replay the
   migrations once with `jskit migration-history`.

The migration and resource are both authored contracts. A live schema is useful
for understanding an imported system, but it is never the sole source of truth.

A CRUD contract shows and accepts only the fields its `fields` names, so give
every field the API shows or accepts its operations (a stored `createdAt` and
`updatedAt` are shown without an entry), and write a lookup field as `lookup: "<namespace>"`.
The `crud/crud-contract` and `database/table-resource` patterns list what each expands to.

## Ownership and access

- `public` means every record is intentionally public. It cannot be combined
  with user or workspace ownership.
- `user` requires a real user ownership column and negative cross-user tests.
- `workspace` and `workspace_user` require an explicit workspace route/action
  scope plus named permission policy. The scope is workspaces-core's
  `WORKSPACE_CRUD_SCOPE`; never copy its literal into a feature.
- Domain relationships such as `recipient_user_id` are not ownership merely
  because they point to a user.

Normal CRUD tables use one non-null single-column primary key. Foreign keys are
single-column and target compatible keys. Composite unique indexes may enforce
business rules but do not become framework identities: a table keyed by several
columns, or by its owner's id, gets an integer `id` and keeps that key as a
unique index, read with a filter and written with an upsert
([Layer 1](../data-access.md#layer-1-the-table-resource)).

## Schema evolution

An unapplied migration may be edited normally. Once applied or released, add a
new immutable migration for the next change. Keep resource fields and storage
metadata aligned with the resulting schema. Do not use a field-patching command
or rewrite a historical baseline.

## Read the CRUD flow first

Before changing how a CRUD route, service or repository behaves, read
`@jskit-ai/crud-core`'s `src/server/jsonApiModule/`, `test/defineCrudFeature.test.js`
and `test/crudOnHandles.test.js`, and `@jskit-ai/resource-runtime`'s
`src/server/resourceHandle.js` (under `packages/` in JSKIT's repository, under
`node_modules/@jskit-ai/` in an app). They define the CRUD service's method
names, forwarded options, 404 behavior, tagged JSON:API results and
transaction ownership; the repository is the table's handle.

## Customize without copying CRUD

`defineCrudFeature()` deliberately keeps application extension points:

- `owns` lists the feature's other tables, and the CRUD table's server-only
  extras (`{ resource, rowPolicy, hooks }`).
- `decorateRepository` adds the few persistence operations unique to the
  resource, on the table's handle.
- `decorateService` overrides standard methods or adds domain methods such as
  `confirm`, `publish`, `cancel`, or `sendReminder`.
- `operationLifecycle` wraps a standard operation with `before`, `execute`,
  `after`, and mutation-only `afterCommit` phases. Mutation phases before commit
  receive the same `options` (context and transaction) to pass on, and
  `execute` receives `standard(nextInput)`. A deadlock reruns them, so they
  touch only the database; an email or HTTP call goes in `afterCommit`, which
  runs once.
- `actions` exposes non-CRUD service methods through normal validated,
  permissioned, audited JSKIT actions and optional explicit HTTP routes.

A resource whose records carry a version number names it `lockVersionField`
and patches with the handle's `patch(id, changes, { ...options, lockVersion })`;
see the data access guide's Layer 4: locks.

Keep database reads and writes in repositories. Services and lifecycle hooks
orchestrate repositories; they do not issue raw database queries. Put external
side effects after commit, or write a durable outbox record inside the
transaction when delivery must be reliable.

## When the resource abstraction does not fit

Use a separate explicit Feature for a different domain, aggregate, import job,
or command-oriented workflow that merely happens to mention the resource. A
CRUD resource may have many custom operations; it stops fitting only when CRUD
is no longer its principal public contract.

## Verification

- replay the migrations from empty once, with `jskit migration-history` (the one replay check); tests run on the databases `jskit test --databases` restores from the snapshot
- validate accepted and rejected values at the resource boundary
- test list/view/create/update/delete document shapes
- test positive owner access and negative cross-owner access
- test relationships and deletion behavior
- verify skeletons, stable pending labels, pending buttons that keep keyboard
  focus, toast mutation feedback, and no horizontal overflow in compact,
  medium, and expanded screens
- run current framework and application verification

Avoid generator provenance, scaffold shapes, ownership receipts, workboards,
operation ledgers, hidden file markers, live-table-only schemas, and duplicated
route/request validators.
