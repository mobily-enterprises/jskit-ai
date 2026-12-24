---
id: crud/crud-feature-package
title: CRUD feature package
summary: Build a complete application-owned CRUD server package from a migration, a table resource with its CRUD contract, and one framework module declaration.
keywords: actions, crud, database, defineCrudFeature, json-api, migration, owns, permissions, repository, routes, service, table resource
requires: @jskit-ai/crud-core, @jskit-ai/resource-core, @jskit-ai/resource-crud-core
---

# CRUD feature package

## Use when

Use this pattern when a product entity needs conventional JSON API list, view,
create, patch, and delete behavior. JSKIT owns the repeated repository, service,
action, route, and provider mechanics. The application owns the migration,
table resource, CRUD contract, access surface, ownership policy, and package
composition.

## Do not use when

Do not use this pattern for a command-oriented workflow, aggregate, import job,
multi-resource transaction, or domain with materially different operations.
Use a feature package and explicit services for those cases.

## Product decisions

Decide the entity fields, validation, search, sorting, access surface, ownership,
enabled operations, route name, permissions, and user-facing messages. Author
those decisions in normal migration and resource source. Do not derive them
from a generator questionnaire or treat a live table as the sole contract.

## Invariants

- The migration and the table resource's storage metadata describe the same
  table, and that table has no other table resource.
- The CRUD contract's `apiAccess`, surface access, and the table resource's
  `ownership` agree.
- Public routes use public ownership only.
- Workspace routes receive explicit scope validators and route-to-action input:
  workspaces-core's `WORKSPACE_CRUD_SCOPE`, never a copied scope literal.
- Application source contains one module declaration, not copied generic CRUD
  repository, service, action, route, and provider files.
- Current migration/resource/source state is authoritative; there is no receipt,
  provenance marker, generator identity, or field-patching lane.
- The package exports the type of the capability it provides:
  `src/server/types.js` declares `AppBooks` (for `app.books`) as crud-core's
  `CrudResourceApi`, exported as `./server/types`. A feature that requires
  `app.books` names that type in a JSDoc `@param`; code given only its service
  or repository names crud-core's `CrudService` or `CrudRepository`.
- Code the declaration adds follows [typed features](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/site/guide/framework/typed-features.md):
  `decorateService`, `decorateRepository`, `operationLifecycle` hooks and named
  `actions` call the collaborators they receive directly, with no `typeof`
  probe, optional call, absent default, slot setter or module-level registry.
  Each action's `execute` is one call to one service method with the
  validated input, and its argument is typed as crud-core's
  `CrudCustomActionInvocation`. Keep one copy of each helper per package, files
  under 1,200 lines and functions under 600.

## Framework APIs

Use `defineTableResource()` from `@jskit-ai/resource-core`,
`defineCrudContract()` from `@jskit-ai/resource-crud-core` and
`defineCrudFeature()` from `@jskit-ai/crud-core`. The feature takes the CRUD
contract as `crud` and owns its table resource: its repository is the table's
handle, and it composes the CRUD service, standard CRUD actions with their
record-changed events, route contracts, access policy, and HTTP routes. The
routes' visibility and the rows each call reaches follow the table resource's
`ownership`. More tables the feature owns go in `owns`, and so do the CRUD
table's server-only extras (`{ resource: bookResource, rowPolicy, hooks }`).

## Example files

`example/` contains a complete books package plus a source-controlled migration.
Paths below are relative to this pattern directory:

```text
example/migrations/20260815000000_books.cjs
example/packages/books/package.json
example/packages/books/src/server/BooksFeature.js
example/packages/books/src/server/types.js
example/packages/books/src/shared/bookResource.js
example/packages/books/src/shared/index.js
```

The example's migration belongs to the application root (`example/migrations/`)
and is a `.cjs` file. The books package does not declare a migration directory.
For a package-owned migration instead, declare its actual directory in
`package.json#jskit.migrations.directories`, as described in the database-layer
guide.

`BooksFeature.js` is deliberately tiny: it binds the `bookCrud` contract to the
framework module and exports the resulting provider.
`types.js` declares the type of the `app.books` capability, for features that
require it.

## List search is part of the initial composition

The shared `useCrudListScreen()` enables a query-backed Search box. Its server
mapping belongs in `bookResource.searchSchema.q`, as the example demonstrates.
When narrowing the resource, retain that mapping and update `oneOf` to the
fields that remain; a title-only resource searches `["title"]`. Do this before
the first list test, alongside the fields and validation.

Keep the query layers distinct: the page route and internal CRUD query use
`q`, while JSON:API HTTP requests use `filter[q]`. Shared CRUD clients handle
that transport automatically. A raw API test uses, for example,
`request.get("/api/books", { params: { "filter[q]": "Kindred" } })` with
JSON:API Accept headers and the application's actual API base/scope. Do not use
`/api/books?q=Kindred` to test the JSON:API search contract. Assert a matching
result, a nonmatching query returning no rows, and clearing the UI query;
an unfiltered collection can satisfy a matching-row-only assertion.

## Variation points

Change the package name, resource fields, table, ownership, surface,
relative route, messages, and migration. Supply explicit permissions when the
surface uses named policy. For workspace ownership, pass `scope:
WORKSPACE_CRUD_SCOPE` (`@jskit-ai/workspaces-core/server/support/workspaceCrud`):
the `/w/:workspaceSlug` route base, the workspace route and action validators
and the slug input. A repository method of such a feature passes the call's
`options` on to its handle, which scopes every read and write to the caller's
workspace, and a hand-written workspace route's path is
`resolveWorkspaceRoutePath("relative-path")`
(`@jskit-ai/workspaces-core/server/support/workspaceRoutePaths`). The feature exposes the
operations declared by the CRUD contract. Use `operations` only to narrow that
surface further; do not register unused mutation actions and routes. Use
`routes: false` only for an internal
capability/action surface that deliberately has no HTTP API.

The assistant runs actions on the `automation` channel as the signed-in user,
so an action without an HTTP route would otherwise reach records that no route
shows the user. The actions of an `internal: true` or `routes: false` feature
therefore stay off `automation` (the assistant cannot call them) unless their
permission names a permission (`require: "all"` or `"any"`), as the workspace
scope's default `crud.<namespace>.<operation>` permissions do (the operation is
`list`, `view`, `create`, `update` or `delete`; an HTTP `PATCH` is `update`). Give such a
feature explicit `permissions` when the assistant should read it for the users
who hold them; the default for other surfaces, `require: "authenticated"`,
would admit every signed-in user. An additional action's own `channels`
decide for it.

Create, update, and delete publish `<namespace>.record.changed` to the
`event_scope` realtime audience, which reaches only the room of the action's
user, workspace, or workspace-user scope. Set `realtimeAudience` to another
realtime audience when the product needs one, for example `"all_users"` so
every signed-in user's view of a public resource refreshes. It also accepts a
function of the action execution.

When otherwise-standard CRUD earns product behavior, name the exact
capabilities in `requires` and provide `decorateService({ service, repository,
crud, ...dependencies })`. Retain the standard methods (`list`, `view`,
`create`, `patch`, `delete`), override only the methods whose CRUD behavior
changes, and add resource-related domain methods such as `confirmBooking()` or
`sendReminder()` directly to that service. Those additional methods remain
available through the resource capability. An overridden `create()` returns
the created record, with its id, as a
tagged JSON:API result: a document result (`returnJsonApiDocument`), as the
standard one does, or a data result (`returnJsonApiData(record)`). The create
action's created and `record.changed` events read the record's id from it, and
a create whose service returns an untagged document or record, or a result
without the record's id, fails in every channel. When the
product needs only a few additional queries or locking operations, provide
`decorateRepository({ repository, resources, crud, ...dependencies })`, where
`repository` is the CRUD table's handle and `resources` holds the handle of
every table the feature owns; return the handle's methods plus only those
unique persistence operations, each taking the call's `options` last and
passing them on untouched.

Use `operationLifecycle` for behavior surrounding a standard operation. Its
per-operation `before`, `execute`, and `after` phases share one repository
transaction for create, update, and delete: each receives `options`, the call
options carrying the action context and that transaction, to pass on to every
repository or service call it makes. An `execute` hook receives
`standard(nextInput)` so it can retain the framework write while adjusting its
input or coordinating other repository work, and returns what `standard()`
returns: the operation's tagged JSON:API result (for delete, the deleted
record's id, or null when it was already gone, which reports nothing deleted
and announces no record-changed event). A create's
`execute` returns the created record with its id, as the document result
`standard()` returns or as `returnJsonApiData(record)`, because the create's
events read its id; a create that returns anything else fails inside its
transaction. `after` and `afterCommit` receive that `result`, so a record id is
`result.value.data.id` for a document result. `afterCommit` runs only after the
mutation transaction succeeds. A hook's argument is `CrudLifecycleContext` from
`@jskit-ai/crud-core/server/types`; type a lifecycle declared apart from its
feature with `CrudOperationLifecycle`, whose type arguments are the decorated
service and repository its hooks call. Put durable external delivery behind an
outbox written inside the transaction; do not make an email or webhook the
arbiter of whether an already-committed request appears successful.

Declare resource-related non-CRUD commands in `actions`. Each key is the
action's name: lower case, starting with a letter, with only letters, digits,
`_`, `.` and `-` (`cancel-day`, never `cancelDay`); its id is
`crud.<namespace>.<name>`. Each named action has
a normal JSKIT input, permission, audit, events, and `execute({ input, context,
service, repository, ...dependencies })` contract. Type that argument with
`CrudCustomActionInvocation` from `@jskit-ai/crud-core/server/types`. Its first
type argument is the service the action calls, when `decorateService` adds the
method; its second holds the types of required capabilities the action uses,
by local name; its third is the repository the action calls, when
`decorateRepository` adds the method. Its optional `route`
declares an HTTP method, path below the resource base, explicit route contract,
status code, and optional request-to-action input mapper. This is the normal
home for `confirm`, `publish`, `cancel`, `reorder`, or `send-reminder`. Move to a
separate explicit feature only when the operation belongs to another domain or
the resource is no longer principally CRUD.

If a product-specific list filter needs additional transport validation and
JSON API search mapping, pass its validator as `listFilterQueryValidator` and
put its storage mapping in the table resource's `searchSchema` (or, when it is
server-only, in the CRUD table's `owns` entry); keep that contract next to the
feature.
Use `operationInputs.create` or `operationInputs.update` when a standard CRUD
operation intentionally accepts a small virtual product field that is handled
by the service decorator rather than stored on the resource row.

A decorator lives in a module of its own and returns its result frozen, with
each added method a named function. Spreading belongs here only, over the CRUD
service or repository, whose members are the contract's. `types.js` names the
decorated types once:

```js
// bookingsService.js
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

/**
 * The bookings service: the CRUD service plus booking confirmation and the
 * checks and history its updates need.
 * @param {object} dependencies
 * @param {import("@jskit-ai/crud-core/server/types").CrudService} dependencies.service
 * @param {import("./types.js").BookingsRepository} dependencies.repository
 */
function decorateBookingsService({ service, repository }) {
  async function confirmBooking(recordId, options) {
    return repository.confirmBooking(recordId, options);
  }

  async function assertUpdateAllowed(recordId, options) {
    if (await repository.isBookingLocked(recordId, options)) {
      throw new AppError(409, "This booking is locked.", { code: "bookings.locked" });
    }
  }

  async function recordUpdateCompleted(recordId, options) {
    return repository.addBookingHistoryEntry(recordId, "updated", options);
  }

  return Object.freeze({ ...service, confirmBooking, assertUpdateAllowed, recordUpdateCompleted });
}

// types.js
/** @typedef {ReturnType<typeof import("./bookingsRepository.js").decorateBookingsRepository>} BookingsRepository */
/** @typedef {ReturnType<typeof import("./bookingsService.js").decorateBookingsService>} BookingsService */
```

```js
const BookingsFeature = defineCrudFeature({
  crud: bookingCrud,
  surface: "app",
  decorateRepository: decorateBookingsRepository,
  decorateService: decorateBookingsService,
  operationLifecycle: {
    update: {
      async before({ input, service, options }) {
        await service.assertUpdateAllowed(input.recordId, options);
      },
      async afterCommit({ result, service, context }) {
        await service.recordUpdateCompleted(result.value.data.id, { context });
      }
    }
  },
  actions: {
    confirm: {
      input: confirmBookingInput,
      permission: { require: "all", permissions: ["bookings.confirm"] },
      /** @param {import("@jskit-ai/crud-core/server/types").CrudCustomActionInvocation<import("./types.js").BookingsService>} action */
      execute: ({ input, context, service }) => service.confirmBooking(input.recordId, { context }),
      route: {
        method: "POST",
        path: "/:recordId/confirm",
        contract: confirmBookingRouteContract,
        statusCode: 200
      }
    }
  }
});
```

An action's `input` is one schema definition, `{ schema, mode }`, for
everything it validates; its route contract names each part of the request it
reads, `params`, `query` or `body`, each a schema definition, and the route
hands the action their fields merged. A workspace scope adds `workspaceSlug` to
both itself.

```js
import { createSchema } from "json-rest-schema";
import { composeSchemaDefinitions, recordIdParamsValidator } from "@jskit-ai/kernel/shared/validators";

const confirmBookingBody = { schema: createSchema({ note: { type: "string", maxLength: 500 } }), mode: "patch" };
const confirmBookingInput = composeSchemaDefinitions([recordIdParamsValidator, confirmBookingBody], { mode: "patch" });
const confirmBookingRouteContract = { params: recordIdParamsValidator, body: confirmBookingBody };
```

## Verification

- Rebuild the table from migrations in disposable MySQL and PostgreSQL databases
  when both drivers are supported by the application.
- Validate representative accepted and rejected resource values.
- Exercise every enabled route and JSON API document shape.
- Direct HTTP tests send `Content-Type` and `Accept` as
  `application/vnd.api+json`, with `data.type` and `data.attributes`; raw
  response fields remain in `data.attributes`. Use the configured API route,
  transport type and existing identity/CSRF fixture. The generic CRUD guide's
  **Direct API tests use JSON:API documents** section has a complete example.
- Prove positive owner access and negative cross-owner access.
- Verify public routes require neither identity nor CSRF only when explicitly
  declared public.
- Run the package tests and application verifier.

## Avoid

- copied generic repository/service/action/route/provider boilerplate
- generator subcommands for adding fields
- editing an applied baseline migration instead of adding a new migration
- public access combined with user or workspace ownership
- implicit workspace route parameters or permissions
- receipt, replay, provenance, ownership-marker, or scaffold-shape files
- probing a collaborator, defaulting one to `null`, `{}` or a no-op, setters
  that fill a slot after construction, and module-level registries in
  decorators, lifecycle hooks or actions
