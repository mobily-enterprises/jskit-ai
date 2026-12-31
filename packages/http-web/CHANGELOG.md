# Changelog

## Unreleased

- **Change.** `useCommand` takes `handlesError(error)`: for a refusal it answers `true` to, such as one a dialog shows itself, the command's feedback stays empty and the shell's error snackbar reports nothing, before sending (a permission refusal) or after. For a server refusal, `run()` still rejects with it and `onRunError` still runs; one refused before sending answers `null`, as before. Every other failure reports as before, also one whose `handlesError` throws, which counts as not handled. Before, every failed `run()` reported through the shell, so a refusal a dialog showed also showed in the snackbar, over the dialog's buttons.

- **Change.** `useList().reload({ firstPageOnly: true })` (and `usePagedCollection`'s) reads only the list's first page again, so a poll is one request however many pages are shown. The later pages are dropped and `loadMore()` reads them again, since they follow cursors a changed first page would leave with records missing or repeated. `reload()` without it reads every page shown, as before; before, there was no way to read only the first.

- **Fix.** A refusal whose every field error shows on one of a form's fields is no longer repeated in the shell's error snackbar. `useUiFeedback` takes the form's `fieldBag` and reports the fields holding an error as `fieldsShown`; `useAddEdit` and `useCommand` pass theirs. A field bag names its fields with an error through `shownFields()`: with `fieldErrorKeys`, those keys holding one; without them it names none, since it does not know which fields the screen draws, so such a form's refusals still show in the snackbar (`useUiFeedback.test.js`). `useCrudAddEdit` names none of its route-bound fields (those with a `routeParamKey`, filled from the route and not drawn by the screen's fields) as shown, through `useAddEdit`'s new `shownFieldErrorKeys`, so a refusal of one, such as a 422 on `contactId` for `/contacts/:contactId/notes/new`, still shows in the snackbar (`fieldRefusalShownOnFields.test.js`).

## 0.2.134 - 2026-12-31

- Released for its dependencies' updates; no changes of its own.

## 0.2.133 - 2026-12-29

- `CrudListScreen` takes a `#record-avatar` slot (slot props `record`, `records`, `index` and `row`, as `table-row`'s): what it renders leads the record's title on its card and fills a leading cell of its table row, under an empty header cell, so cards and table show the same avatar from one slot. The table cell right after it, the record's name, wraps instead of ending in an ellipsis, as the card's title already does. A list without the slot renders as before. Before, an avatar could go only in an app's own `table-row` cells and had no place on the cards.
- An integer form field sends a typed fraction unchanged (`2.9` stays `2.9`), so the operation's input schema refuses it with a field error. `buildCrudFormPayload` truncated it (`2.9` saved as `2`) with no message.
- A save whose record was written but whose `onSaveSuccess` failed (a cache refresh or navigation after it) now says "Saved, but what follows the save did not finish. Reload to see the latest." as a warning (`jskit.http.feedback.savedFollowUpFailed`). It showed "Unable to save.", so on a create form the person saved again and made a second record. A refused save still shows the save error.
- A form lookup whose relation names no `valueKey` keys its options by `id`, as list labels, parent titles and filter lookups already did. It had no options at all.
- A form lookup's selected value that is not on the first page of options and has no hydrated label is read by id (one `id` list read, keyed by id like a list filter lookup's), so the field shows its label, and `resolveLookupLoading` is true while that read runs. It showed "Unavailable option", the words of a deleted or forbidden record. Only an id the server does not return stays unlisted. A relation keyed by a field other than `id` has no such read.
- `useCrudDeleteAction` takes `deletePermissions` (any one of them lets the person delete, as `useCommand`'s `runPermissions`): without one, `canDelete` is false and `request()` opens nothing. Delete showed to everyone and the server's 403 came only after the confirmation.
- The default load, not-found and delete failure texts of `useList`, `useView`, `useAddEdit`, `useListCore`, `usePagedCollection`, `useCrudListScreen`, `useCrudViewScreen`, `useCrudListParentTitle` and `useCrudDeleteAction` are message keys rendered when shown, so they follow a language switch made after setup. They were rendered once at setup and stayed in that language. `useViewCore` renders a `notFoundMessage` key the same way.
- A bulk action with `confirmLabel` runs only after the person confirms it: `useCrudListBulkActions().execute()` holds it in `pendingConfirmation` until `confirmPending()` (or `cancelPending()`), and `CrudListBulkActionSurface` shows a Material 3 dialog with the action's label, "This applies to the {count} selected records." (`jskit.http.crud.bulk.confirmDescription`), Cancel and a button labelled `confirmLabel`. `confirmLabel` was declared but ignored, so one click ran the action over every selected record.
- `CrudViewScreen` offers Edit only for a record it read: not after a 403 or a failed load, where the edit page's read fails the same way. It hid Edit only for a record not found.

## 0.2.132 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.132. Those releases did not date their entries, so they are not split by version.

- `useAccess` also awaits placement permissions (`awaitingPlacementPermissions` true, `permissions` empty, `permissionsUnavailableError` set) while the placement context says `permissionsPending: true`: the permissions it holds are another page's. workspaces-web says so on a workspace page whose bootstrap has not answered while the context holds an account page's or another workspace's permissions, which `useAccess` read as that workspace's (#517).
- `signedUrls(paths, { ttl })` signs many server paths in one request per 100 (`POST /api/session/links`) and answers a `Map` of each path's link.
- `useUnsavedEdits` registers its form with `@jskit-ai/kernel/client`'s `registerUnsavedEdits` while its scope lives, so `pageHasUnsavedEdits()` is true while any form on the page holds unsaved edits.
- The CRUD delete dialog's text sits 16dp under its headline, as a Material 3 dialog's does: it sat 48px under, the card text's own top padding and the paragraph's top margin (the browser's 1em, which Vuetify 4 does not reset) added to the headline's 16dp. The delete dialog's baselines (`tooling/material-baselines/http-web/crud-delete-dialog-*`) are accepted again for the shorter card, and `crudScreensMaterialBaselines.browser.test.js` measures the gap (#504).
- A form's runtime says when the person has changed it and not saved it: `useAddEdit()` (and so the `addEdit` of `useCrudAddEdit()` and `useCrudAddEditScreen()`) answers `hasUnsavedEdits`, true while a field differs from what the form last took from the server (a read, or a save's answer), and `discardEdits()`, which gives the form those values back and ends its conflicts; `useUnsavedEdits` answers them as `hasUnsavedEdits` and `discard()`. A form's Save can wait for a change with it, and leaving the form can ask first: users-web's account settings do both. `test/addEditKeepsEdits.test.js` proves both on a real TanStack query (#504).
- The `crud/crud-screen-set` pattern runs its journeys at desktop, and at phone where their steps differ, and checks the layout of the finished pages at compact, medium and expanded widths, instead of exercising every width.
- `CrudAddEditScreen`'s Cancel, a bar action where the bar has no Up arrow to turn into its close (a form beside its list, or opened directly), is marked `close` (`@jskit-ai/shell-web`'s `ShellPageAction`), so it stays in the bar at every width beside Save, as the page's way out, and the bar's other actions and its own items make room for it.
- A form whose record is read again (a realtime event, the window regaining focus, Retry, a save's write to its cache) keeps what the person changed and has not saved, and takes every other field. `useAddEdit()`, and so `useCrudAddEdit()` and `useCrudAddEditScreen()`, wrote each read through `mapLoadedToModel` straight into the form, so a live update replaced what the person was typing without a word. Every write of fetched data into a form, each read, a save's answer and the new `applyLoaded(payload)`, now goes through `useUnsavedEdits` (new, `@jskit-ai/http-web/client/composables/useUnsavedEdits`): it runs the mapper into a copy of the form and gives the form each field the person has not changed since it last took the server's values. A field whose server value changed under the person's change keeps their value and is listed in the runtime's new `conflicts` (`{ key, value }`, the server's value) until they take it (`acceptServerValue(key)`), keep theirs (`keepOwnValue(key)`, until the server's value changes again), save it or type the server's value. `CrudAddEditScreen` shows each after its fields with the new `EditConflictNotice` ("Title changed to “Dune Messiah” while you were editing.", with Use the new Title and Keep your Title; message keys `jskit.http.form.conflict.*`). A save's answer replaces the fields it sent and keeps one the person changed while it ran. A read of another record (another query key) still starts from the form's initial values. **Behaviour change:** `isFieldLocked` no longer includes the read again (`isRefetching`): the fields stay editable while it runs, where they turned read-only and dropped what the person typed meanwhile. Save still waits for it (`isSubmitDisabled`, `isSubmitPending`). A `mapLoadedToModel` or `mapPayloadToModel` that writes anywhere but the record it is given (its first argument) bypasses all this: write into that record. `test/addEditKeepsEdits.test.js` proves it on a real TanStack query, and `test/crudEditKeepsEdits.browser.test.js` (a Playwright spec tagged `@http-web-kept-edits-browser`) through the CRUD edit screen with the window regaining focus.
- **Breaking:** `useList()`, `useView()` and `useAddEdit()` (and so `useCrudList()`, `useCrudView()`, `useCrudAddEdit()` and the three CRUD screens) leave shell-web's request recovery banner out of their read unless the caller passes `requestRecovery`: the default was on, and is now off (`meta.jskit.requestRecovery` is `false`). Fix: a read whose screen shows no `loadError` (a lookup feeding a select, a section that hides its read) passes `requestRecovery: true` (or a label, or an options object) to keep the banner; a screen that shows the read's `loadError` needs no change. Why: these reads show their failure where it happened, as `loadError` with Retry, and report it once as `resource-load`, while the banner reported the same network failure again with its own Retry, so the page showed it twice. Where the old shape shows, the read is refused: a `requestRecoveryLabel` given without `requestRecovery: true`, which named the banner before, is a `TypeError` at setup naming both fixes (pass `requestRecovery: true`, or drop the label where the screen shows `loadError`), and the CRUD screens no longer default a label of their own (the catalog's `jskit.http.crud.records`, which only that default used, is gone; no dependent project uses it). The rule lives in one helper, `resolveScreenReadRequestRecovery`. JSKIT's own reads that show no load error ask for the banner: the CRUD lookup fields' and list filters' options and `useCrudListParentTitle()`'s parent read; the crud-screen-set pattern's Book screens no longer pass a label. `useEndpointResource()` and `useListCore()` keep request recovery on by default, as before.
- `toUiErrorMessage` and `toQueryErrorMessage` no longer show the browser's "signal timed out" for a request past its deadline as if the server had said it: the caller's fallback copy shows, and without one "The server took too long to answer. Try again." (`jskit.http.feedback.timedOut`). Before, a read that took longer than 30 seconds showed "signal timed out" on the page.
- The CRUD screens' command buttons keep keyboard focus while they run, through shell-web's `pending` and `v-pending`: the form's Save while it saves or the record reloads after it (`addEdit.isSubmitPending`, new on `useAddEdit()` and the runtimes built on it, alongside `isSubmitDisabled`, which still includes it), the list's Refresh and "Load more", the Retry of a list, record or form that failed to load, and the delete dialog's Delete. Each reads as unavailable and ignores a second press meanwhile, where it was `disabled` and dropped focus to the page body (the dialog's Delete kept focus but never read as unavailable). A save the server refuses with a field error moves focus to that field. When the last page of "Load more" takes the button away, focus moves to the first record that page added.
- A `useCommand()` run refused because the person lacks its `runPermissions` (`canRun` false) is no longer silent: it shows, through the command's feedback (its `message` and `messageType`, and the shell's action feedback), the notice the server's 403 for the same request shows (`ACTION_PERMISSION_DENIED`, "Forbidden." in the person's language). It still sends nothing and resolves `null`, so callers are unchanged, and `onRunError` does not run, as nothing was sent. Before, `run()` answered null with no request and no notice, so a tap did nothing visible. A run while the command is already running still answers null without a notice.
- A list's, a record's or a form's load notice offers Retry only when trying again can help: after a network failure (no status), a timeout (408), a rate limit (429) or a server error (5xx). Before, it offered Retry on every failed load, also when the server had refused it (401, 403, 404, 422 and the other 4xx), where Retry only failed again; such a notice now has no action. One helper decides it for `useView()`, `useList()` and `useAddEdit()` (whose notice still offers nothing while `readEnabled` is false, and whose `canRetryLoad` and `refresh()` are unchanged).
- `CrudListScreen`, `CrudViewScreen` and `CrudAddEditScreen` show their own Retry button under the same rule, so a refused load shows no Retry anywhere on the screen, and the three say the same thing about a refusal: the server's own message when the error carries one, otherwise a neutral text for its kind ("Sign in again to see this." for a 401, "You don't have access to this." for a 403, "This wasn't found." for a 404, "This couldn't be loaded." for another 4xx). Before, the button showed after every failed load, also next to a notice that offered none; the list screen said "Check the connection and try again." after a refusal too, and the record and form screens said "Unable to load resource." when the server sent no message. A failure trying again can help keeps its text: the list screen's `loadErrorBody` (by default "Check the connection and try again."), now shown only then, and the record and form screens' `loadError`. A runtime without `errorStatus`, such as one a page builds itself, keeps its Retry button and text as before; the list screen shows the `loadError` of a refusal from a runtime without `loadRefusalMessage`.
- `useList()`, and so `useCrudList()`, and `useAddEdit()` expose the failed load's HTTP status as `errorStatus`, 0 when it has none (a network failure), as `useView()` already did, so a screen can tell a refusal from a network failure. The three runtimes also expose `loadRefusalMessage`, the text above for a refused load and empty when trying again can help, which the CRUD screens show. `loadError` and the load notice's text are unchanged.
- `useUiFeedback()` has `warning(message)`, for an action that did its work with a catch the person should act on, such as an invitation created but not emailed: the shell shows it as a warning, where `success()` showed it as a success. It goes to the new `warningChannel` option's channel, by default the one the shell's policy picks. `success()` and `error()` are unchanged.
- A `useCommand()` DELETE sends its parsed input as the request body when the command declares an `input` schema or a `buildRawPayload`, so a DELETE that needs a reason or a confirmation reaches the server with it. Before, the client parsed the input and then dropped it for every DELETE, and a route that required a body answered 500. A DELETE that declares neither still sends no body, and `buildCommandPayload` still decides the body when given.
- The CRUD list screen, form lookups and list-filter lookups no longer pass `search: { mode: "query" }`: a list's search runs on the server only, so they leave the mode out, as the guide says to. They search on the server as before.
- **Breaking.** `useList`'s search runs on the server only: `search: { mode: "local" }`, which filtered the page the list had loaded in the browser and so missed every row past it, throws naming the server search, and so does `search.fields`, which only that mode read: the resource's `searchSchema.q` names the fields a search reads. Upgrading: drop the mode and give the resource `searchSchema.q`, which the list's search sends as `q`.
- `CrudListFilterControls` applies a typed record id or number-range bound when the person pauses (400 ms), presses Enter or leaves the field, instead of on every key, so typing `1500` asks for one list rather than four; clearing a field applies at once.
- A list filter's lookup (`useCrudListFilterLookups`) no longer shows one 20-row page as if it were the complete list: while more rows remain its options keep the server's order and it exposes `hasMore`, `isLoadingMore` and `loadMore()`; the options are sorted by label only once every row is loaded. A selected value past the loaded page is read by id, every such value in one request, so its chip shows its label instead of its raw id. A lookup's options load once something reads them or searches, not with every list page. `createCrudLookupFieldRuntime` takes `requestQueryParams` per field key (an object, a ref or a function of the request context), so a form lookup narrows its options on the server by another field, for example a room by the building the form names, and follows it.
- `SelectField` imports `VSelect` and `VAutocomplete` from their own paths, `vuetify/components/VSelect` and `vuetify/components/VAutocomplete`, instead of the `vuetify/components` barrel, so a test that mocks Vuetify's per-component paths renders it too. The crud-screen-set pattern names the lint rule `jskit/selection-field` (`@jskit-ai/config-eslint`), which reports a raw `v-select`, `v-autocomplete` or `v-combobox` whose items are not fixed and a `SelectField` over loaded items without `loading`.
- `jskit.metadata.ui.removedProps` lists `CrudViewScreen`'s `resourcePluralTitle`, removed in this release, so `jskit check` fails an app that still passes it (`ui/removed-prop`) instead of Vue passing it on as an attribute.
- `CrudAddEditScreen`'s field rows are 16px apart, below each field's supporting-text line, which fields keep now that `@jskit-ai/material-web` no longer sets `hideDetails: "auto"`: a server's field error appears in that line instead of pushing the rest of the form down. Two text fields are 38px apart (16px plus the line), where they were 24px; a field without the line (`hide-details`, a switch or checkbox, a section heading) has 16px below it. Columns side by side stay 24px apart. Upgrading: a form that set its own margins between fields drops them.

- A record's form keeps its null values: editing a record whose `type: "id"` link is null and saving it sends null back. `applyCrudPayloadToForm` put "" in the form for every null field except booleans and lookups, and `buildCrudFormPayload` sent that "" back, which the id cast refused with a raw "Value could not be cast…"; a nullable string or select also came back as "" instead of null. A nullable field now keeps null in the form, and an `id` field is saved like a lookup: trimmed, null when a nullable one is cleared, and not sent when a required one is empty, so the server names it as missing. Numbers, dates, times and booleans already round-tripped their nulls and are unchanged.
- A list record's overflow menu (`CrudListRecordActionMenu`, on cards and table rows) is exposed as a menu: its list has `role="menu"`, named after its button ("Actions for {title}"), and Open, Edit and each row action are `role="menuitem"`, with `aria-disabled="true"` on an unavailable action, as Material 3 menus and shell-web's page-actions menu are. Before, it was Vuetify's default list of links and list items, so assistive technology heard no menu and a browser test looking for its menu items found none. Nothing changes visually.
- CRUD screens take a CRUD contract from `@jskit-ai/resource-crud-core`'s `defineCrudContract`; the crud-screen-set pattern's pages use the books example's `bookCrud`.
- The list's create FAB takes layout room (`<v-fab app layout>`), so shell-web's snackbar shows above it instead of over it, and the list's last card scrolls clear of it.
- The CRUD screens are exact Material 3. The list is a search bar and one row of filter chips (the Filters chip opens every control in a bottom sheet on compact windows and a dialog on wider ones), then cards or, when the list is at least 720px wide, a table; cards and rows open their record when tapped and keep their other actions in a trailing overflow menu (a table row's Open is a trailing chevron, its Edit a pencil); cards no longer show the record's id; the create action is an extended FAB on compact and medium windows and the app bar's primary action on wider ones; empty and error states have an icon. The view is a header and value-first details, its Edit and Delete in the app bar; new and edit pages have Cancel and Save in the app bar.
- Save, Cancel and delete replace the form's history entry through shell-web's `useShellNavigation().finish()`, so Back no longer reopens a finished form; `useCrudDeleteAction()` no longer takes `router`. A view whose record is not found, or whose load is refused with 403, tells the shell (`pageUnavailable()`), so Up returning to it goes on to its parent. `useView()` (and `useViewCore()`) expose the failed load's HTTP status as `errorStatus`.
- `CrudViewScreen` no longer takes `resourcePluralTitle` and its "Back to" button is gone; `CrudListRecordActionMenu` takes the record's `title` instead of `buttonLabel`, `buttonVariant` and `buttonSize`. Message keys: `jskit.http.actions.actions` and `jskit.http.crud.view.backTo` are removed, `jskit.http.crud.list.recordActions` ("Actions for {title}") is new. `@mdi/js` is gone; icons are `$aliases`.
- The crud-screen-set pattern's pages declare their titles and parents in `definePage()`.
- Upgrading: see the guide's [Move an app to the Material 3 defaults](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/material-3-migration).
- CRUD list filters show the presence choices and the default filter chips through the app's translator, from resource-crud-core's new catalog (registered with http-web's own). The English is unchanged.
- The CRUD list's create action is shell-web's `ShellPrimaryAction`, which looks and behaves as before; the list's on/off filter chips are plain `aria-pressed` chips that material-web draws as Material 3 filter chips, with no variant, colour or check icon of their own.
- New and edit pages lay out as Material 3's full-screen forms: the top app bar's Up arrow is the form's close (X), which cancels, so Cancel no longer sits beside it; where the bar has no Up arrow (a form opened directly, or beside its list) Cancel stays a bar action before Save.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".
- HTTP, network and validation errors render through the server code when its English matches JSKIT's, otherwise as sent.
- `useAddEdit`, `useCommand` and `useEndpointResource` message defaults are message keys rendered when shown; plain-text messages passed in still show as written.

### New message keys (80)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.http.access.permissionsUnavailable`
- `jskit.http.access.routeParamsRequired`
- `jskit.http.actions.actions`
- `jskit.http.actions.apply`
- `jskit.http.actions.cancel`
- `jskit.http.actions.clear`
- `jskit.http.actions.clearAll`
- `jskit.http.actions.close`
- `jskit.http.actions.delete`
- `jskit.http.actions.deleting`
- `jskit.http.actions.edit`
- `jskit.http.actions.loadMore`
- `jskit.http.actions.loadingMore`
- `jskit.http.actions.more`
- `jskit.http.actions.open`
- `jskit.http.actions.refresh`
- `jskit.http.actions.refreshing`
- `jskit.http.actions.retry`
- `jskit.http.actions.retrying`
- `jskit.http.actions.running`
- `jskit.http.actions.save`
- `jskit.http.actions.saving`
- `jskit.http.crud.bulk.actions`
- `jskit.http.crud.bulk.selected`
- `jskit.http.crud.bulk.selection`
- `jskit.http.crud.delete.button`
- `jskit.http.crud.delete.description`
- `jskit.http.crud.delete.failed`
- `jskit.http.crud.delete.listRouteUnavailable`
- `jskit.http.crud.delete.title`
- `jskit.http.crud.filters.calendar`
- `jskit.http.crud.filters.chipDate`
- `jskit.http.crud.filters.chipFrom`
- `jskit.http.crud.filters.chipRange`
- `jskit.http.crud.filters.chipTo`
- `jskit.http.crud.filters.dateRange`
- `jskit.http.crud.filters.enterId`
- `jskit.http.crud.filters.enterIds`
- `jskit.http.crud.filters.option`
- `jskit.http.crud.filters.optionValue`
- `jskit.http.crud.filters.optionsLoadFailed`
- `jskit.http.crud.filters.rangeFrom`
- `jskit.http.crud.filters.rangeMax`
- `jskit.http.crud.filters.rangeMin`
- `jskit.http.crud.filters.rangeTo`
- `jskit.http.crud.filters.selectDate`
- `jskit.http.crud.filters.selectEndDate`
- `jskit.http.crud.filters.selectStartDate`
- `jskit.http.crud.filters.title`
- `jskit.http.crud.list.emptyBody`
- `jskit.http.crud.list.loadErrorBody`
- `jskit.http.crud.list.loadFailed`
- `jskit.http.crud.list.newRecord`
- `jskit.http.crud.list.selectRecord`
- `jskit.http.crud.list.selectVisibleRows`
- `jskit.http.crud.lookup.optionsLoadFailed`
- `jskit.http.crud.no`
- `jskit.http.crud.parent.loadFailed`
- `jskit.http.crud.parent.notFound`
- `jskit.http.crud.parent.recordWithId`
- `jskit.http.crud.record`
- `jskit.http.crud.recordNotFound`
- `jskit.http.crud.records`
- `jskit.http.crud.view.backTo`
- `jskit.http.crud.view.loadFailed`
- `jskit.http.crud.view.notFound`
- `jskit.http.crud.yes`
- `jskit.http.feedback.actionFailed`
- `jskit.http.feedback.completed`
- `jskit.http.feedback.fixInvalidValues`
- `jskit.http.feedback.requestFailed`
- `jskit.http.feedback.saveFailed`
- `jskit.http.feedback.saved`
- `jskit.http.feedback.validationFailed`
- `jskit.http.list.label`
- `jskit.http.list.loadFailed`
- `jskit.http.list.search`
- `jskit.http.resource.label`
- `jskit.http.resource.loadFailed`
- `jskit.http.resource.saveFailed`

</details>
