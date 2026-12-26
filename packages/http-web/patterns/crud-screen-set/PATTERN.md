---
id: crud/crud-screen-set
title: CRUD list, view, create, and edit screens
summary: Build a routed CRUD user interface as thin application pages over JSKIT's shared screen components and composables.
keywords: actions, add, crud, delete, edit, filters, list, material, routes, view, vue
requires: @jskit-ai/http-web, @jskit-ai/resource-crud-core, @jskit-ai/resource-core
---

# CRUD list, view, create, and edit screens

## Use when

Use this pattern when a shared CRUD resource should have normal list, detail,
create, edit, and delete routes. The shared JSKIT screens own responsive chrome,
loading skeletons, load-error states (Retry where trying again can help), mutation feedback, route-aware data
operations, and common extensions. Application pages supply product copy,
fields, routes, and optional actions.

## Do not use when

Do not use this pattern for a one-off command, an embedded read-only value, or a
domain whose operations are not CRUD. Do not replace the shared screens simply
to add filters, row actions, bulk actions, permission gating, includes, or
supporting detail content; those are public extension seams.

## Product decisions

Decide which operations exist, the route hierarchy, record title, visible
fields, create/edit participation, destructive confirmation language, access
surface, filters, and domain actions. The CRUD contract and product intent
are authoritative. Do not derive these decisions from a live table or a field
questionnaire.

## Invariants

- Route pages stay thin and use `useCrudListScreen()`, `useCrudViewScreen()`,
  or `useCrudAddEditScreen()`.
- Each route page declares its app bar title and its parent with
  `definePage({ meta: { jskit: { title, parent } } })`. The list is a main
  menu destination with a title only; the view and new pages name the list as
  their parent, and the edit page names the view. The shell's Up arrow follows
  the parent, so screens and pages add no Back links.
- Route pages do not add a page header or standalone heading by default.
- The shared screens put their actions in the top app bar: Refresh on the list,
  Edit and the `actions` slot (such as `CrudDeleteAction`) on the view, and
  Cancel and Save on a form. The list's create action is an extended FAB on
  compact and medium windows and the app bar's primary button on wider ones.
- Save, Cancel and a completed delete replace the form's or the deleted record's
  history entry, so neither Up nor Back reopens it.
- View fields are two-line list items with the value first:
  `<v-list-item :title="record.author" subtitle="Author" />`.
- Transport and validators come from the shared CRUD contract.
- Initial visible loading uses structure-matching skeletons; a running command's
  button is marked pending (`pending` on `ShellPageAction`, `v-pending` on
  other buttons) with a stable pending label such as "Saving…", never a
  spinner. A selection field's `loading` (below) is its own thin progress line,
  not a spinner
  ([Components, state, and feedback](https://mobily-enterprises.github.io/jskit-ai/guide/framework/material-3#components-state-and-feedback)).
- Resource-load errors stay inside the screen. Retry shows when trying again
  can help (a network failure, a timeout, a rate limit or a server error); a
  refused load (401, 403, 404 or another 4xx) shows its refusal text without
  Retry. Command success and failure use JSKIT's shared toast/snackbar feedback
  path.
- URLs are route templates or route objects resolved through the screen runtime.
- Browser URL templates include the configured surface prefix; unlike API
  suffixes, `/new` and `/` are absolute browser paths. Use the complete route or
  `paths.page()` for a link without record placeholders, and the owning CRUD
  runtime's `resolveParams()` for record placeholders.
- `CrudListScreen` applies `createLabel` to all create actions. Its responsive
  card and table layouts both remain in the DOM; Playwright text assertions
  should filter to visible matches rather than match a hidden layout too.
- Product field components are ordinary application source.
- Query keys and placement sources describe the resource, not an authoring tool.
- No generated-file markers, overwrite contracts, receipts, or provenance remain.

## Framework APIs

Use `CrudListScreen`, `CrudViewScreen`, `CrudAddEditScreen`, and
`CrudDeleteAction` with their matching composables from `@jskit-ai/http-web`.
Use `defineCrudListFilters()`, `defineCrudListRowActions()`, and
`defineCrudListBulkActions()` for optional list extensions. Screens take the
CRUD contract from `defineCrudContract()` in `@jskit-ai/resource-crud-core`,
built on the table resource from `defineTableResource()` in
`@jskit-ai/resource-core`.

## Example files

`example/books/` contains concrete list, view, new, and edit pages for the
owner-scoped `bookResource` table resource and its `bookCrud` contract.
`BookFormFields.vue` and `formFields.js` show the small product-owned form
seam. `listExtensions.js` makes optional filters and actions explicit without
adding empty screen machinery elsewhere.

## Variation points

`useCrudAddEditScreen()` requires `addEditOptions.queryKeyFactory` even when
`readEnabled` is false. Include the resource, surface, route scope and record
id (or a distinct new-record marker) so form cache entries stay separate.
The New/Edit examples supply it; list/view screen wrappers derive their
standard keys from `resourceNamespace`.

Each form fact has one input. `resource`, `input`, `buildPayload`,
`mapPayloadToModel` and `createModel` are top-level `useCrudAddEditScreen()`
options; `addEditOptions` carries only request and route options for
`useAddEdit()` (such as `apiSuffix`, `queryKeyFactory`, `readEnabled`,
`writeMethod`, URL templates, permissions, `client`, `transport` and
`onSaveSuccess`) and rejects anything else. The save-error message is
`addEditOptions.fallbackSaveError` when given, otherwise the resource's
`messages.saveError`; the request error and its toast use the same string.

`mapPayloadToModel(model, payload)` writes into the `model` it is given, never
into the page's form state: the form runtime passes a copy, so a record read
again (a realtime event, the window regaining focus) keeps what the person
changed and has not saved, and `CrudAddEditScreen` names each field whose
server value changed under them. The Record form actions guide lists the
runtime's `conflicts`.

Save navigation is configured in the top-level `saveSuccess` object. The default
prefers a configured record-view URL, then the list. A create-and-list variation
sets `navigateToView: false` and `saveSuccess.listUrlTemplate` to its list
route; `addEditOptions.listUrlTemplate` does not drive save navigation. Set both
`navigateToView` and `navigateToList` to `false` to stay on the form. A custom
`addEditOptions.onSaveSuccess` replaces default invalidation and navigation;
it is unnecessary for ordinary list navigation. The generic CRUD guide explains
this contract under **Save navigation**.

Ownership and permission-bootstrap mode are different options. For a public
resource on a public surface, use `ownershipFilter: "public"` in form options
or lower-level request composables. List/view screen wrappers derive request
scope from the configured surface and do not expose this option. Keep the
default `access: "auto"` when there are no permission
requirements. `access` accepts only `auto`, `always`, or `never`; `public` is
not an access mode. `always` requires bootstrap permissions even when there
are no permission requirements. Do not add accounts to satisfy that override.

Change routes, labels, visible fields, field components, filters, query params,
realtime events, delete availability, and action definitions. Use the screen
slots for domain-specific content. Use a lower-level request composable only
when the wire contract genuinely is not CRUD.

### Lookup and selection fields

A form field whose `relation` is a `lookup` takes its options from
`createCrudLookupFieldRuntime({ formFields })` in
`@jskit-ai/http-web/client/composables/crudLookupFieldRuntime`.
`resolveLookupItems(fieldKey, { selectedValue, selectedRecord })` returns
`{ value, label, record }` options. When the loaded record carries a hydrated
lookup label for a selected value missing from the current options, that option
is listed first; a selected value without a label is not listed.

A lookup whose options depend on another field of the form (the rooms of the
chosen building, only bookable ones) narrows them on the server: pass
`requestQueryParams` keyed by the field, `createCrudLookupFieldRuntime({
formFields, requestQueryParams: { roomId: () => ({ buildingId:
formState.buildingId, bookable: true }) } })`. The function runs again when what
it reads changes, so the options follow the building. Each value is a filter the lookup's list accepts
(its `searchSchema` and list filter validator), never a page of every row
narrowed in the browser.

Render selection fields whose options load from the server, or whose value is a
record id, with `SelectField` from
`@jskit-ai/http-web/client/components/SelectField`, not a raw `v-select`,
`v-autocomplete` or `v-combobox`. Vuetify titles a value missing from `items`
with the value itself, so a stored id such as `53` shows until the options
arrive. `SelectField` hides an unresolved value while `loading` is true, shows
"Unavailable option" once the options settle, and remembers titles it has seen
so a narrowing search does not blank a chosen value. Display never changes the
stored value. `searchable` renders an autocomplete; other props and slots pass
through to Vuetify. The lint rule `jskit/selection-field` reports a raw
selection whose items are not fixed, and a `SelectField` over loaded items
without `loading`. Vuetify draws that `loading` as the field's own 2px
progress line along its underline: Material 3's built-in loading state, kept
by the no-spinner rule, never counted as a spinner.

```vue
<CrudAddEditScreen :screen="screen" v-bind="lookups">
  <template #fields="{ formState, addEdit, resolveLookupItems, resolveLookupLoading, resolveLookupSearch, setLookupSearch }">
    <v-col cols="12" md="6">
      <SelectField
        v-model="formState.serviceId"
        searchable
        no-filter
        label="Service"
        item-title="label"
        item-value="value"
        :items="resolveLookupItems('serviceId', { selectedValue: formState.serviceId, selectedRecord: addEdit.resource.data.value })"
        :loading="resolveLookupLoading('serviceId')"
        :search="resolveLookupSearch('serviceId')"
        @update:search="setLookupSearch('serviceId', $event)"
      />
    </v-col>
  </template>
</CrudAddEditScreen>
```

Here `lookups` is the page's `createCrudLookupFieldRuntime()` result for the
same form fields.

### Linked records in a list

A list that shows a field of a linked record asks for it by relationship name
in `useCrudListScreen({ ..., requestQueryParams: { include: "service" } })`,
and each row reads it from its `lookups`: `record.lookups.service.name`. The
contract decides which of the linked record's fields arrive: its id, its
relation's `labelKey`, and what `fields.serviceId.output.includeFields` names.

```vue
<template #table-row="{ record }">
  <td>{{ record.title }}</td>
  <td>{{ record.lookups?.service?.name }}</td>
</template>
```

### A record's avatar in a list

A list whose records have a picture, or initials or an icon when they have
none, gives `CrudListScreen` one `#record-avatar` slot. It takes the same slot
props as `table-row` (`record`, `records`, `index`, `row`), and the screen
places what it renders before the record's title on its card and in a cell of
its own that leads the table row, under an empty header cell, so the two
layouts always show the same avatar. The table cell right after the avatar is
the record's name: put the name column first in `table-header` and
`table-row`. That cell wraps a long name instead of ending it in an ellipsis,
as the card's title does. Without the slot, neither the cards nor the table
change.

```vue
<template #record-avatar="{ record }">
  <v-avatar color="primary-container" :image="record.photoUrl || undefined" :text="record.initials" />
</template>
```

## Verification

- Mount each route with a representative resource response.
- Verify skeleton, empty, success, local load-error, and retry states, and that
  a refused load (403 or 404) shows its refusal text and no Retry.
- Verify create, edit, validation failure, delete confirmation, and navigation.
- Verify filters and actions when declared.
- Delay lookup options and confirm a selection field never shows a stored id.
- Run the journeys at desktop, and at phone where their steps differ; check the
  layout of the finished pages at compact, medium, and expanded widths with
  Playwright.
- Confirm keyboard access, 48 CSS-pixel compact targets, no horizontal overflow,
  and toast-based mutation feedback.

## Avoid

- route-local `fetch()` or duplicated request serializers
- copying shared screen chrome into every route
- spinner or circular-progress loading states (a field's or table's own
  `loading` line is not one)
- transient in-page command-error banners that push the layout
- generator-branded CSS classes, cache keys, or placement ids
- comments or metadata reserving fields for a future authoring command
- a second source of truth for resource field validation
