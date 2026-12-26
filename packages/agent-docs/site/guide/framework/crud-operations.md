---
title: CRUD operations
description: Implement JSKIT database resources, repositories, services, actions, and CRUD screens through public framework seams.
---

# CRUD operations

## Establish the product contract

Take database, surface, access, ownership, operations, and fields from product
intent and current source. Ask when a material choice is missing. Do not
translate the work into generator options.

Read the package-owned pattern in the [source pattern
library](/patterns/): `database/table-resource` for the table,
`crud/crud-contract` for its HTTP surface,
`crud/crud-feature-package` for the server, and `crud/crud-screen-set`
for routed UI; the [row
policies](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/heuristics/row-policies.md)
and [child
CRUDs](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/heuristics/child-cruds.md)
heuristics cover those variations.

Normal CRUD tables use one non-null integer primary key. Foreign keys are
single-column; composite unique indexes are business constraints, not
identities. Only direct `workspace_id` and `user_id` columns imply ownership.
Match visibility to real ownership and test allowed plus cross-owner cases.

## Author the resource normally

1. Write an immutable app-owned migration.
2. Define the table resource with `defineTableResource()` and its HTTP surface
   with `defineCrudContract()`, which names its `namespace`: the routes',
   messages' and events' public name, never taken from the resource.
3. Use `defineCrudFeature()` for standard table ownership, service, action,
   permission, and route mechanics.
4. Customize through `decorateRepository`, `decorateService`,
   `operationLifecycle`, and named `actions`; do not copy the standard CRUD
   repository/action/route stack.
5. Build routed screens from the matching `http-web`/CRUD UI pattern.

The table resource is canonical for fields, columns, ownership and search; the
CRUD contract for operations, validation, transport, messages and route
parameters. A contract shows and accepts only the fields its `fields` names (stored
`createdAt` and `updatedAt` show without an entry; `createdAt: { output:
false }` hides one), so a column added later stays out of every API until a
contract names it. A CRUD feature's answers follow the same rule: an unnamed
relationship is left out, and an included record shows only its id, its
relation's `labelKey` and the fields the including contract lists in that
field's `output.includeFields`, never another contract's output. The list
names a link by its relationship, as deep as listed: `{ breed: ["name"] }`
shows the breed's name, `{ location: [] }` its id; a field name such as
`"locationId"` is refused at boot.
A contract's record ids are positive integers in its record routes, its
actions' input and its outputs. A table whose owner keeps other ids with its
`owns` entry's `normalizeId` (a legacy row 0) says what they look like with the
contract's `recordId`, text rules merged over that default, such as
`recordId: { pattern: "^(0|[1-9][0-9]*)$" }`; without it the record routes
refuse such an id and the assistant's output check refuses the list it is in.
A contract does not read its table's primary key type, so a table keyed by a
`uuid` or `string` key sets `recordId` the same way, with its key's pattern,
such as `recordId: { pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }`
for a lowercase uuid.
A package with a CRUD feature lists `crud.contracts` in its descriptor's
`capabilities.requires`. Do not duplicate their schema or serializers.
Prefer `useCrudListScreen()`, `useCrudViewScreen()`, and
`useCrudAddEditScreen()`; use `useCommand()` or `useEndpointResource()` for
non-standard operations.

Add resource service methods with `decorateService`; expose commands such as
`confirm` or `cancel` through named `actions`. With `operationLifecycle`, mutation `before`,
`execute`, and `after` share one transaction, rerun on deadlock, so they touch
only the database; `execute` receives `standard(nextInput)`. Outside effects go
in `afterCommit`, run once after commit, or an outbox when durable.
Repositories persist; services and hooks orchestrate.

## Choose ownership, API access and client access independently

These controls answer different questions:

| Control | Purpose | Public records | Owner-scoped records |
| --- | --- | --- | --- |
| Table resource `ownership` | Which rows belong to the request scope | `"public"`; no ownership column | `"user"`; real non-null `userId` column |
| CRUD contract `apiAccess` | Who may call the API | `"public"` | `"authenticated"` |
| Feature route visibility | Server route/action scope: the table's `ownership` unless the feature names `visibility` | `"public"` | `"user"` |
| Client `access` | Whether to require bootstrap permissions | Default `"auto"` with no permission requirements | Default `"auto"`; declare permissions when required |

`access` accepts `auto`, `always`, or `never`, not `public`. `auto` requires a
permissions bootstrap only for a screen with permission requirements; `always`
always does. Do not add authentication or workspace machinery to
make up for an unneeded `always` override. Server access and ownership
remain authoritative.

A `user` or `workspace_user` table's rows reach only the signed-in user, on
every route, never a `userId` the request sends. Keep such a table's default
route visibility: a `workspace` route over a `workspace_user` table reaches the
member's own rows too, but announces their changes to the whole workspace.

The Books source patterns show user ownership. For a public create/list
resource, use them with this table resource and CRUD contract:

```js
const bookResource = defineTableResource({
  name: "books",
  tableName: "books",
  ownership: "public",
  schema: {
    title: {
      type: "string",
      required: true,
      minLength: 1,
      maxLength: 255
    }
  },
  searchSchema: {
    q: {
      type: "string",
      oneOf: ["title"],
      filterOperator: "like",
      splitBy: " ",
      matchAll: true
    }
  }
});

const bookCrud = defineCrudContract(bookResource, {
  namespace: "books",
  apiAccess: "public",
  operations: ["list", "view", "create"],
  fields: { title: { output: "required", create: "required" } }
});
```

A `filterOperator: "like"` search filter finds the rows that contain its value
whatever their case, on MySQL, MariaDB, SQLite and PostgreSQL alike: the
resource runtime runs it as PostgreSQL's `ILIKE` and elsewhere as `LIKE`
between `lower()` of both sides. `%`, `_` and `\` in the value match only
themselves. This holds for a filter on the table's own stored fields
(`oneOf`, `actualField` or a field's `search` record); a `like` filter on
another table's field (`"authors.name"`), a belongsTo or polymorphic reference
field, or a query field keeps json-rest-api's plain `LIKE`, which is
case-sensitive on PostgreSQL. Accent folding still follows each database's
collation, so it can differ between them.

Import `defineTableResource` from `@jskit-ai/resource-core/shared/tableResource`
and `defineCrudContract` from `@jskit-ai/resource-crud-core/shared/crudContract`.
Its migration creates `books` with an integer `id` and non-null `title`; omit
`userId` and its foreign key.
A CRUD contract may offer `list` without `view`, and the list screen links a
record only when it is given a `viewUrlTemplate`; offer `view` when something
reads one record, such as a detail page. A create response uses the CRUD contract's output. Keep operation names
such as `list`, `view` and `create`; do not invent output-operation aliases.

Bind `defineCrudFeature()` with `crud: bookCrud`, `relativePath: "/books"`
and the application's configured public surface; the table's `"public"`
ownership makes its routes public. Keep the existing package/provider and migration registration from
`crud/crud-feature-package`.

For the list, keep `BookListPage.vue` thin: use `resourceNamespace: "books"`
in `useCrudListScreen()` on the configured public surface, remove unsupported
edit/delete actions and optional author/notes filters, and point **New** to
the create route. For the new page, use the title field only and set:

```js
addEditOptions: {
  apiSuffix: "/books",
  ownershipFilter: "public",
  queryKeyFactory: (surfaceId = "") => ["crud", "books", surfaceId, "new"],
  readEnabled: false,
  writeMethod: "POST",
  listUrlTemplate: "/books"
},
saveSuccess: {
  invalidateQueryKey: ["crud", "books"],
  navigateToView: false,
  listUrlTemplate: "/books"
}
```

List/view screen wrappers derive request scope from the configured surface;
they do not expose an `ownershipFilter` option. Use a surface without workspace
route parameters for this public example. Form options and lower-level request
composables accept `ownershipFilter` explicitly.

New/Edit form runtimes require `queryKeyFactory` even with reads disabled.
For editing, include the reactive record id; for workspace-scoped resources,
include the route scope too. List/view screen wrappers derive standard keys
from `resourceNamespace`. Leave `access` at its default when no permissions
are declared. Verify create, list, blank-name rejection and reload persistence
without signing in for this public variant; owner-scoped variants additionally
need cross-owner denial tests.

## Save navigation

`useCrudAddEditScreen()` accepts `saveSuccess` at the top level. After saving,
the default behaviour invalidates `saveSuccess.invalidateQueryKey`, navigates
to a configured record-view URL when one resolves, and otherwise falls back to
the list URL. For a create-and-list app, use `navigateToView: false` and
`saveSuccess.listUrlTemplate`, the only list URL save navigation reads, as in the
public example above.

To keep the saved form open, set both `saveSuccess.navigateToView` and
`saveSuccess.navigateToList` to `false`. `addEditOptions.onSaveSuccess` replaces
the default success handling, including query invalidation and navigation;
reserve it for custom success behaviour. Returning to the list needs only the
`saveSuccess` options, not a router callback.

## Browser routes and responsive lists

`newUrlTemplate`, `viewUrlTemplate`, `editUrlTemplate`, `listUrlTemplate`, and
`cancelTo` describe browser routes, not surface-relative API suffixes. Include
the configured surface prefix: if a public library lives at `/library`, its new
page is `/library/new` and its list is `/library`, not `/new` and `/`. For links
without record placeholders, `paths.page()` can resolve the configured surface;
for record placeholders use the current CRUD runtime's `resolveParams()`.
Request-scope inference does not add missing prefixes to browser links.

`CrudListScreen` uses `createLabel` for its toolbar, empty-state and compact
create actions. Its card and table layouts coexist in the DOM, with CSS choosing
the visible layout. Browser assertions on record text must select the visible
match, for example `page.getByText(title, { exact: true }).filter({ visible: true })`.
When the same create action appears in more than one visible location, choose
one visible action deliberately; do not relax the expected label to accept an
unrelated fallback.

A record's avatar (a picture, or initials or an icon when there is none) comes
from one `#record-avatar` slot on `CrudListScreen`, with the same slot props as
`table-row` (`record`, `records`, `index`, `row`). The screen places it before
the title on each card and in a cell of its own that leads each table row, so
both layouts show the same avatar from one place. The table cell after the
avatar is taken to be the record's name, so put the name column first in
`table-header` and `table-row`; that cell wraps a long name, where the table's
other cells end in an ellipsis. A 40px `v-avatar` in a container colour fits
both, for example
`<v-avatar color="primary-container" :image="record.photoUrl || undefined" :text="record.initials" />`.
Without the slot, the list renders as before.

## Browser tests verify validation and persistence

Exercise rejected and accepted input through the same form. Check the rendered
validation message and that rejection keeps the form open; then save an accepted
value and prove it appears in the list after reloading. Use the resource's
configured messages, the screen's `saveLabel`, and its actual browser routes.
Do not infer an `aria-invalid` attribute from the fact that validation exists:
the chosen field must actually implement that attribute contract before a test
can assert it.

For the public title-only Books variant above, using the pattern's
`saveLabel: "Save book"`, default minimum-length message, and a root public
surface:

```ts
await page.goto("/books");
await page.getByRole("link", { name: "Add book", exact: true }).filter({ visible: true }).first().click();
await expect(page).toHaveURL(/\/books\/new$/);
await page.reload();
const title = page.getByRole("textbox", { name: "Title", exact: true });
const save = page.getByRole("button", { name: "Save book", exact: true });
await title.fill("");
await save.click();
await expect(page.getByText("Use at least 1 character.", { exact: true })).toBeVisible();
await expect(page).toHaveURL(/\/books\/new$/);

await title.fill("A saved book");
await save.click();
await expect(page).toHaveURL(/\/books$/);
await expect(page.getByText("A saved book", { exact: true }).filter({ visible: true })).toBeVisible();
await page.reload();
await expect(page.getByText("A saved book", { exact: true }).filter({ visible: true })).toBeVisible();
```

For client-side routing, a click finishing does not prove the route has changed.
Before reloading after a navigation control, wait for the destination with
`await expect(page).toHaveURL(...)`, as above. Otherwise reload can reopen the
origin page and a later form or Back locator waits on the wrong screen. Use the
actual destination URL, including required context; do not add fixed sleeps or
increase timeouts to hide this race. For a contextual Back check, wait for the
form route, reload, click Back, and assert the original list URL. Test direct
entry separately against the configured fallback.

Keep the application's existing browser configuration and isolated fixtures.
Adapt the route, labels and configured error message to that application's
contract, and retain compact, medium and expanded layout coverage. Direct API
checks additionally prove rejected input is not persisted.

## Wire list search with the initial resource

`useCrudListScreen()` enables query search and the shared list renders a Search
box. When using that screen, configure `resource.searchSchema.q` with the
searchable fields from the start, as in the title-only Books resource above.
Showing a Search box alone does not implement storage filtering. Keep the
mapping in the resource; do not add page-local filtering or duplicate request
code. The full Books source example maps `q` to title, author and notes; narrow
it when adapting the example to fewer fields.

Every CRUD list also takes `id`, one record id or a list of them
(`filter[id]` on the JSON:API transport), and answers only those of its rows,
in the caller's scope. A picker whose selected values are not on the page it
loaded reads them this way, all in one request, instead of showing their raw
ids or reading pages until it finds them; `useCrudListFilterLookups()` does it
for a lookup filter's chips and options.

The browser page's route query and internal CRUD query use plain `q`. The
JSON:API HTTP transport uses `filter[q]`. Shared CRUD clients encode and decode
this automatically. Raw HTTP/API tests must send the transport key themselves:

```ts
const headers = { Accept: "application/vnd.api+json" };
const matches = await request.get("/api/books", {
  headers, params: { "filter[q]": "A saved book" }
});
expect(matches.status()).toBe(200);
expect((await matches.json()).data.some(book => book.attributes.title === "A saved book")).toBe(true);

const noMatches = await request.get("/api/books", {
  headers, params: { "filter[q]": "no-matching-fixture-title" }
});
expect(noMatches.status()).toBe(200);
expect((await noMatches.json()).data).toEqual([]);
```

Use controlled fixtures with a known matching and nonmatching value. A matching
row alone does not prove search works: an unfiltered response also includes it.
In the browser, fill Search, assert the expected visible rows and excluded rows,
then clear it and assert the list returns. Verify route/reload behaviour when
the screen synchronizes search to the route. Add these checks to the initial
create/list flow rather than discovering an unwired control at final review.

## Direct API tests use JSON:API documents

JSKIT's CRUD screens and HTTP client apply the resource's JSON:API transport
automatically. Direct Playwright `request` calls and other raw HTTP clients must
supply that transport themselves. An ordinary JSON body such as `{ title }`
with `Content-Type: application/json` does not test field validation on a
JSON:API route; it is rejected as an unsupported media type (HTTP 415).

Use the application's actual API base and scope, not its page URL. For the
public Books resource above, with API base `/api` and transport type `books`:

```js
const headers = {
  "Content-Type": "application/vnd.api+json",
  Accept: "application/vnd.api+json"
};
const response = await request.post("/api/books", {
  headers,
  data: {
    data: {
      type: "books",
      attributes: { title: "Kindred" }
    }
  }
});
expect(response.status()).toBe(201);
const document = await response.json();
expect(document.data.attributes.title).toBe("Kindred");
```

Keep the same headers and `data.type/attributes` envelope when testing invalid
field values; for this contract, an empty `title` or one over 255 characters
should return HTTP 400. Raw responses contain fields under `data.attributes`,
while the shared client simplifies resource responses. A collection response
has an array in `data`. Match `data.type` to the configured resource transport;
retain the application's existing identity and CSRF fixture for protected APIs.
Prefer the shared resource client for application requests rather than copying
this raw test encoding into page code.

## Record deletion

Deletion requires an explicit shared `DELETE` operation and confirmation
decision. Use `CrudDeleteAction` and `useCrudDeleteAction()` through the view
actions slot; do not rebuild their confirmation, request, invalidation, and
navigation flow. After a delete it returns to the list before invalidating the
resource's queries, so the deleted record never refetches as "Record not found."

The delete action resolves its HTTP client from the resource's `apiAccess`, just
like the list, view and form helpers. For `apiAccess: "public"`, DELETE requests
skip session CSRF discovery; no `/api/session` endpoint or page-local client
wiring is required. Authenticated resources retain the configured client's CSRF
behavior. An explicit `client` override receives the same request options.
Server authorization is unchanged.

For custom form actions, see
[record form actions](./crud-form-actions.md).

## Strict temporal values

With `json-rest-schema` 1.0.17, temporal resource values are strings:

- `date`: `YYYY-MM-DD`
- `time`: offset-free `HH:MM[:SS[.fraction]]`
- `dateTime`: RFC 3339 with seconds and `Z` or a numeric offset

Convert JavaScript `Date` objects at the boundary, normally with
`toISOString()`. Numeric epochs use `epochMilliseconds` or `epochSeconds`.
Honor `temporalPrecision`; repositories return strict strings.

## Migration ownership

Migrations are immutable application source owned with their resource. Never
make a live table or a generator the sole source of truth. Inspect schemas for
adoption and diagnosis; inspection is optional.

Read [ordering and recovery](../app-setup/database-layer.md#directory-order-comes-before-filenames)
before schema work; check Knex configuration and ledger. Package table
migrations run first, then root `migrations/`, then the constraints phases.
Timestamps order only within directories. Root migrations may reference package
tables; keep tables/columns with their package and put foreign keys between
packages in a constraints phase.

MySQL/MariaDB can leave committed DDL without a ledger entry. Check columns and
keys separately; `hasColumn()` is insufficient. Validate existing definitions,
complete missing work, and plan recovery for blocked steps. Preserve applied
bodies and relocated basenames. Never disable foreign-key checks or skip parents.

On the selected engine, prove fresh preparation, upgrades preserving rows,
partial-DDL retries, and a second preparation with no pending migrations.
Inspect constraints and test rejected references and delete behavior.

Do not create a workboard entry, ownership receipt, generation record, or
historical proof that tooling ran.
