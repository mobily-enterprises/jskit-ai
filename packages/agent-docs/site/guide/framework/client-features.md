---
title: Client features
description: How JSKIT client code is written (composables, components, client factories and providers), rule by rule with a good and a bad example, and the lint rules that check it.
---

# Client features

Read this page before writing or reviewing JSKIT client code: a composable, a
Vue component, a client factory or a client provider. It is the client half of
[typed features](/guide/framework/typed-features): the same rule, the same
`readable-check: allow` vocabulary and the same size limits, applied to Vue.
`clientFeaturesConfig` makes the rules a machine can see errors
([checks](#checks)); the others are checked by reading.

The [client features heuristic](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/heuristics/client-features.md)
maps keywords and lint findings to the section that fixes them.

## The rule

> Every collaborator client code uses arrives through its options, props,
> injection or provider capabilities, typed where it is received and required,
> never probed, so each call has one visible destination.

- A **collaborator** is an object or function with behaviour that code calls:
  an adapter, an API client, a state object with methods, a callback, a router.
  Plain data (a label, a list, a record) is not one.
- A **composable** is a `use<Name>()` function that holds Vue state; a **client
  factory** is a `create<Name>()` that holds none.

## Simplicity

### Simple to reason about

**A reader follows each flow top to bottom: plain functions, direct calls,
names that say what they do.** Satisfying a rule by adding a layer, a
registry, a pass-through wrapper, meta-programming or a one-use abstraction is
wrong, and so is splitting a file into many tiny modules to meet a size limit.

Signs of over-cleverness: a `create*` that only forwards to another; handlers
built in a loop or from strings; `Object.fromEntries(… .map(…))` to build an
API; a `Proxy`; a factory used once; a registry for two entries; a module of
one three-line helper; files named `utils2`, `part1` or `…Helpers`.

Why: the rules exist so code is easy to follow; a contortion that silences one
defeats it.

```js
// good: the contract is required, so the calls are direct
function resend(messageId) {
  return controller.resend(messageId);
}

// bad: a computed layer that hides two probes
const operations = Object.fromEntries(["find", "resend"].map((name) => [name, (...args) => controller.value?.[name]?.(...args)]));
```

When a rule seems to force a contortion, take the direct reading that meets
its intent, and report the case so the rule can be narrowed.

## Types and collaborators

### Client types

**A package's client types live in `src/client/types.js`, exported as
`./client/types` when another package uses them: one `@typedef` per value its
client code hands out or receives across files.** That is a composable's
result (`ReturnType<typeof useX>`), a client factory's result, and each
contract an application implements, written once with its optional members
marked `?`. Kernel capabilities come from `@jskit-ai/kernel/client/types`:
`ClientComponents`, `ClientVueApp`, `ClientRouter`, `ClientPinia`,
`ClientQueryClient`, `ClientEnv`, `ClientSurfaceRuntime`, `ClientSurfaceMode`
and `ClientLogger`.

Why: a parameter that names its type sends a reader to one file.

```js
// good: src/client/types.js
/** @typedef {ReturnType<typeof import("./useAttachmentQueue.js").useAttachmentQueue>} AttachmentQueue */
/**
 * What an application supplies to render a conversation.
 * @typedef {object} ConversationAdapter
 * @property {(text: string) => Promise<void>} send
 * @property {MessageDelivery} [delivery] Present when the application tracks delivery.
 */
export {};

// bad: the shape is whatever the caller passed
function useConversationActions({ adapter }) {
```

### Typed options

**A composable, client factory or helper destructures its options in its
signature and types them with a JSDoc `@param`.** An options object's `= {}`
stays only where a real caller passes nothing and every member has its own
default.

Why: the same one-step reading as server code; `useX(options)` read in the
body hides what it needs.

```js
// good
/** @param {{ uploadAttachment: AttachmentUpload, onUploaded: (attachment: Attachment) => void }} options */
function useAttachments({ uploadAttachment, onUploaded }) {

// bad
function useAttachments(options = {}) {
  const upload = options.uploadAttachment;
```

### Required options

**A collaborator every real caller passes is required: no `= null`, `= {}` or
no-op default, no `typeof x === "function"` probe and no `x?.()` call.** A
default that is the production implementation stays (`now = Date.now`).

Why: a probe gives each call a second outcome that production never takes.

```js
// good
function useAttachments({ uploadAttachment }) {

// bad: every caller passes uploadAttachment, yet it is probed
function useAttachments({ uploadAttachment = null } = {}) {
  if (typeof uploadAttachment !== "function") return;
```

Each `typeof` probe is one of these, decided by reading its callers:

| The probe | What it is | What it becomes |
| --- | --- | --- |
| `typeof socket.on === "function"` on a value with a contract | a member every implementer has | the contract, typed once; the probe goes |
| `if (typeof onEvent !== "function") throw` | an "x is required" guard | a required option; the guard goes |
| `typeof matches === "function" && matches(context)` | an option real callers omit | a [named default](#absent-options), called plainly |
| `typeof deleteAttachment === "function"` | a contract member some real caller lacks | an [optional operation](#absent-options) |
| `typeof guard === "function"` on an option documented as `false`, a function or options | telling the shapes of one option apart | a check of the data, `isRecord(guard)`; the probe goes |
| a shape check on an injected value, to learn whether it is there | an availability test | [one comparison](#injected-accessors) with the named default |
| `typeof window !== "undefined"` | a host object | a [platform probe](#platform-probes) |
| `typeof config.debug === "boolean"` | a check of data, not a collaborator | stays |

A test that only pins a probe (`disconnect(null)` does nothing, `connect: null`
is refused) goes with the probe; a test that reaches production code through a
double keeps its assertions, and the double gains what the code now calls.

### Absent options

**What a real caller leaves out takes one of the server's two forms.** A
per-call callback (`onError`, `onProgress`) defaults to a named no-op and is
called plainly. An optional operation, a contract member some real caller
omits, is typed `?`, received with no default, probed once with an
`optional operation:` allow comment, and branched on that one boolean.

- When the member is read live (an application binding behind a getter), probe
  it where it is called, with one allow comment, through one local reader
  function when several sites call it.
- In a template, call it in the binding, `adapter.actions.reload?.()`, with one
  HTML allow comment directly above the element's opening tag; it covers that
  element's bindings, not its children's. Never `a?.b && a.b()`.
- A maybe-ref input (`MaybeRefOrGetter<T>`) is read with Vue's `toValue()`.
- A function whose one job is normalizing a documented external value of
  several shapes carries one `input validation:` allow comment directly above
  it, which covers the probes in its own body. Nowhere else: never over a
  composable, a `setup()` or a function that does more than normalize.

A test-only omission counts for none of these: complete the double.

Why: one spelling for "may be absent" across server and client, and one probe
instead of one per call.

```js
// good
function ignoreProgress() {}
function useUpload({ onProgress = ignoreProgress }) {
  onProgress(0);
}
/** @param {{ deleteAttachment?: AttachmentDelete }} options */
function useAttachments({ deleteAttachment }) {
  // readable-check: allow method-probe - optional operation: a read-only queue has no deleteAttachment, so removal stays local
  const canDelete = typeof deleteAttachment === "function";
}
const text = toValue(source);

// bad
function useUpload({ onProgress = null }) {
  onProgress?.(0);
}
const text = typeof source === "function" ? source() : source.value;
```

```html
<!-- good -->
<!-- readable-check: allow optional-call - optional operation: a read-only transcript has no reload -->
<v-btn :disabled="loading" @click="adapter.actions.reload?.()" />

<!-- bad -->
<v-btn v-if="adapter.actions?.reload" @click="adapter.actions.reload()" />
```

### Platform probes

**A probe of a host object lives in one helper per package,
`hasWindowFunction(name)`, with one `platform object:` allow comment, and is
imported.**

Why: one treatment per probe kind; copies of a `window` probe drift.

```js
// good: src/client/browser.js
/** Whether the page's window has the named function; outside a browser there is no window. */
function hasWindowFunction(name) {
  // readable-check: allow method-probe - platform object: window and its functions exist only in a browser
  return typeof window !== "undefined" && typeof window[name] === "function";
}

// bad, in five places
if (typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(timer);
```

### Client providers

**A client provider follows the server's token rules: `requires`, `optional`
and `provides` one per line, hooks typed with the kernel's or the owner's
types, registration in `setup()`, a replaceable value as an `optional` token
with a named default, and no module-level registry.**

Why: client providers are capabilities like server features; a slot filled by
a setter or a module map has no visible owner.

```js
// good
const ConversationClientProvider = defineProvider({
  id: "conversation.web.client",
  requires: {
    components: "client.components"
  },
  /** @param {{ components: import("@jskit-ai/kernel/client/types").ClientComponents }} capabilities */
  setup({ components }) {
    components.register("conversation.web.status.widget", ConversationStatusWidget);
  }
});

// bad
const components = new Map();
export function registerComponent(id, component) { components.set(id, component); }
```

### Provider subpaths

**Export each client provider by a subpath of its own. The provider's file
imports only what every page needs, such as a widget the shell always shows; a
screen that only some routes show is imported by those routes.**

Why: every page of every app loads the client providers, and what they import,
before it shows anything. The client bootstrap imports a provider through the
subpath export that names its file, so the screens `./client` re-exports, and
their libraries, load only with the routes that show them. A provider without a
subpath, or a `./client` that declares `routeComponents` or `clientRoutes` or
uses `export *`, brings all of `./client` to every page.

```json
// good: package.json
"exports": {
  "./client": "./src/client/index.js",
  "./client/providers/ConversationClientProvider": "./src/client/providers/ConversationClientProvider.js"
}

// bad: package.json, no subpath for the provider, so every page loads all of ./client
"exports": {
  "./client": "./src/client/index.js"
}
```

```js
// good: the provider's file imports the widget every page shows
import ConversationStatusWidget from "../components/ConversationStatusWidget.vue";

// bad: the provider's file imports a screen that only its route shows
import ConversationSettingsScreen from "../components/ConversationSettingsScreen.vue";
```

### Injected values

**`inject()` takes the owner's exported key, never a literal. A required value
is `inject(KEY)`; one that may be absent is `inject(KEY, NAMED_DEFAULT)` with
the named default exported beside the key. The binding names its type.** A
key another package owns is imported, with its type and disabled default, from
that package; a consumer that cannot depend on it writes the key in place,
typed, with a named `NO_*` default.

Why: injection is the client's capability lookup: one key, one type, one
resolution.

```js
// good
/** @type {import("@jskit-ai/workspaces-web/client/types").WorkspaceScopeSupport} */
const support = inject(WORKSPACE_SCOPE_KEY, NO_WORKSPACE_SCOPE);

// bad
const support = inject("workspaceScope", null);
if (!support || typeof support.readRouteScope !== "function") return FALLBACK;
```

### Injected accessors

**A `use<Name>()` accessor takes no `required` option: the key's owner decides
once, and it resolves one way.** When no real application runs without the
provider, it is `inject(KEY)`. When one does, it is `inject(KEY, NO_X)`, and
`NO_X` has every member of the contract, each doing nothing, so callers call it
plainly.

- A caller that behaves differently when the value is absent compares once with
  the named default, `socket !== NO_REALTIME_SOCKET`, and branches on that.
- A caller that cannot work without the value compares and refuses once, where
  it receives it; a `required` option on the owner's accessor is not the way.
- The accessor keeps no shape check of what was provided: a provider supplies
  the contract, and a test double completes it.

Why: a mode and a shape check give one key several outcomes, and each caller
has to know which it got. A default that lacks members moves the probes to the
callers (`socket.connect?.()`).

```js
// good: src/client/composables/useRealtimeEvent.js
const NO_REALTIME_SOCKET = Object.freeze({
  connected: false,
  connect() {},
  on() {},
  off() {}
});
/** @returns {import("../types.js").RealtimeSocket} */
function useRealtimeSocket() {
  return inject(REALTIME_SOCKET_KEY, NO_REALTIME_SOCKET);
}

// good: a caller that needs one
const socket = useRealtimeSocket();
if (socket === NO_REALTIME_SOCKET) throw new Error("Conversations need the realtime socket.");

// bad
function useRealtimeSocket({ required = false } = {}) {
  const socket = inject(REALTIME_SOCKET_KEY, null);
  if (socket && typeof socket.on === "function") return socket;
  if (required) throw new Error("No socket.");
  return EMPTY_SOCKET;
}
```

## Components

### Collaborator props

**Every prop has a `type` and is required or has a real default. A prop the
component calls is `required: true`, typed with a `PropType` cast to its
typedef, and called without `?.`.** A collaborator prop that real callers
genuinely leave out keeps `default: null`, is typed `PropType<X | null>`,
carries one `optional operation:` allow comment and is branched on once.

Why: a `default: null` collaborator is a probe at every use; a chain of `?.`
calls on one adapter hides which parts are really optional.

```js
// good
const props = defineProps({
  state: { type: /** @type {import("vue").PropType<GoalState>} */ (Object), required: true }
});
const canSet = computed(() => !props.state.loading && props.state.available);

// bad
const props = defineProps({ state: { type: Object, default: null } });
const canSet = computed(() => typeof props.state?.set === "function");
```

### Declared emits

**`defineEmits()` lists every event the component emits, including those a
composable emits through the `emit` it receives.**

Why: the declaration is the component's event contract, and an undeclared
event also falls through as a DOM listener.

```js
// good
const emit = defineEmits(["close", "closed"]);

// bad
const emit = defineEmits(["close"]);
emit("closed");
```

### Selection fields

**A select, autocomplete or combobox whose options load from the server, or
whose value is a record id, is `SelectField` from
`@jskit-ai/http-web/client/components/SelectField`, with `loading` bound while
the options load.** A raw `v-select`, `v-autocomplete` or `v-combobox` takes
fixed options only: a list written out in the template, a top-level `const`
holding one (as written, frozen, or `computed()` over one written out), or an
import from a `shared` module. The model's name decides nothing.

Why: Vuetify titles a value missing from `items` with the value itself, so a
stored id such as `53` shows until the options arrive; `SelectField` hides it
while `loading` is true. That `loading` is no spinner: Vuetify draws it as the
field's own 2px progress line along its underline, the built-in loading state
that the Material 3 rules keep
([Components, state, and feedback](/guide/framework/material-3#components-state-and-feedback)).

```vue
<!-- good -->
<SelectField v-model="form.serviceId" :items="services.items" :loading="services.loading" />
<v-select v-model="form.size" :items="SIZE_OPTIONS" />

<!-- bad: a stored id shows while the services load -->
<v-select v-model="form.serviceId" :items="services.items" />
```

### Presenting scripts

**A component's `<script>` presents: props, emits, element refs, display
`computed`s and handlers that call a composable or emit.** Requests, state
machines, timers, parsing and projections live in a composable or a plain
module, moved verbatim. Split by concern into a few cohesive pieces; a large
style block moves to `<style scoped src="./X.css">`. Never a subcomponent made
only to shrink a file: it changes scoped styles and slots.

Why: logic in a composable is read and tested without mounting a component.

```text
good: Transcript.vue (template and presentation), useTranscriptScroll.js,
      transcriptEntries.js (pure projection), Transcript.css via <style scoped src>
bad:  Transcript.vue, 1,600 lines: rendering, scroll anchoring, delivery state and 500 lines of CSS
```

## Composables

### Fixed result shape

**A composable returns one object literal of named members, the same on every
path: nothing assigned after construction, no spread of another composable's
result, no conditional keys, and never `Object.freeze`.** That includes a
result a callback builds: a wrapper passes what the result needs into the
callback instead of patching what it returned. An extension that needs the
object it extends is listed in the literal (`application: null`) and filled
once right after construction, with a `cycle:` allow comment. A plain
`create*` that holds no Vue state keeps `Object.freeze`.

Why: a fixed shape keeps the type true; and `reactive()` leaves a frozen
object unproxied while `proxyRefs()` (applied to a `setup()` return and to
`defineExpose()`) throws on one, so Vue state is never frozen.

```js
// good
const suggestions = useSuggestions();
return { messages, send, suggestions };
const runtime = app.runWithContext(() => createRuntime(readers, retain));

// bad
return Object.freeze({ messages, send, ...useSuggestions() });
const runtime = app.runWithContext(() => createRuntime(readers));
runtime.retain = retain;
```

### Effect order

**Splitting a composable keeps its `watch()` and `watchEffect()` calls in the
original composable, in their creation order, calling the extracted module's
functions.**

Why: pre-flush watchers in one scope run in trigger order, so moving them into
a helper composable can reorder an application's callbacks.

```js
// good: useConversation.js keeps its watchers in order
watch(messages, (next) => scroll.follow(next));
watch(draft, (text) => drafts.save(text));

// bad: one watcher moved into useDrafts(), now created before the scroll watcher
const drafts = useDrafts(draft);
watch(messages, (next) => scroll.follow(next));
```

### Released listeners

**Everything client code starts, it stops: each `addEventListener`,
`setInterval`, observer and `.on()` is released in `onScopeDispose` or
`onBeforeUnmount`, or registered with `{ once: true }` or an `AbortSignal`
aborted there.** A listener on an object the code creates with `new` and drops
with it (its own socket, closed in `disconnect`) goes with that object.

Why: a listener that outlives its component leaks memory and fires against
unmounted state.

```js
// good
onMounted(() => window.addEventListener("resize", measure));
onBeforeUnmount(() => window.removeEventListener("resize", measure));

// bad
onMounted(() => window.addEventListener("resize", () => measure()));
```

### Module state

**State lives inside the composable or factory that owns it. A module-level
`let`, `ref()` or `reactive()` exists only when every instance on the page
must share it, with a `shared resource:` allow comment.** A private memo
cache nothing fills from outside stays.

Why: module scope is shared by every component instance and every application
on the page, and survives unmounting.

```js
// good: each composer owns its draft
function useComposer() {
  const draft = ref("");
}
// readable-check: allow module-state - shared resource: every attachment queue on the page draws ids from one sequence
let attachmentClientSequence = 0;

// bad: every composer on the page shares one draft
let pendingDraft = "";
```

### Search on the server

**A search over a list's records runs on the server: the list's search
(`useList({ search: { enabled: true } })`) sends what the person types as `q`,
and the table resource defines `searchSchema.q`. An autocomplete over a list's
items or a lookup's options takes `no-filter` and sends the typed text with
`@update:search` (a lookup's `setLookupSearch`).**

Why: a list holds the page it loaded, so a search over its items misses every
row past that page.

```vue
<!-- good: the server searches every record -->
<SelectField v-model="formState.serviceId" searchable no-filter
  :search="resolveLookupSearch('serviceId')"
  @update:search="setLookupSearch('serviceId', $event)"
  :items="resolveLookupItems('serviceId', { selectedValue: formState.serviceId })" />

<!-- bad: Vuetify searches only the options already loaded -->
<v-autocomplete v-model="serviceId" :items="services.items" />
```

```js
// bad: a search over the page the list loaded
const visible = computed(() => list.items.filter((service) => service.name.includes(search.value)));
```

### Screen read failures

**A list's, record's or form's read (`useList`, `useView`, `useAddEdit` and
the CRUD composables built on them) shows its failure on its own screen as
`loadError`, so shell-web's request recovery banner leaves it out. Only a read
whose screen shows no `loadError`, such as a lookup's options, asks for the
banner with `requestRecovery: true`, and only that read names it with
`requestRecoveryLabel`.**

Why: the banner would report the same failure a second time, and a label
without the banner names nothing: the call refuses it with a TypeError when
the screen loads, so lint names it first.

```js
// good: a lookup's options, whose failure no screen shows, ask for the banner
const sites = useList({ resource: sitesResource, requestRecovery: true, requestRecoveryLabel: "Sites" });

// bad: a CRUD screen shows loadError, and its label names nothing
const contacts = useCrudListScreen({ resource: contactsResource, requestRecoveryLabel: "Contacts" });
```

### Refusals a screen shows

**A command (`useCommand`) reports each failed `run()` through the shell's
error snackbar. A screen that shows a refusal itself, such as a dialog that
explains why a delete was refused, passes `handlesError(error)` answering
`true` for that refusal, so the shell leaves it to the screen. Every other
failure still reports.**

For a refusal it handles, the command's `message` stays empty and nothing
reaches the shell, whether the refusal came before sending (the person's
permissions, see `runPermissions`) or from the server. For a server refusal,
`run()` still rejects with the error and `onRunError` still runs, so the screen
shows it from there; one refused before sending answers `null`, as before, and
`onRunError` does not run, since nothing was sent.
A `handlesError` that throws counts as not handled: the refusal reports as any
other failure.

Why: the snackbar showed the refusal a second time, over the dialog's buttons,
and stayed after the person closed the dialog.

```js
// good: the dialog shows "not empty"; any other failure still reaches the snackbar
const deleteFolder = useCommand({
  apiSuffix: "/folders/:folderId/delete",
  handlesError: (error) => error?.code === "folder_not_empty"
  /* ... */
});

// bad: the dialog shows the refusal and the snackbar shows it again
const deleteFolder = useCommand({ apiSuffix: "/folders/:folderId/delete" /* ... */ });
```

### Unsaved edits

**Fetched data reaches a form's fields only through its form runtime, which
keeps what the person changed and has not saved. `useAddEdit` and the CRUD
composables built on it write each read of the record, a save's answer and
`applyLoaded(payload)` through `mapLoadedToModel` into a copy of the form, and
the form takes each field the person has not changed. A form that reads its
record itself does the same with `useUnsavedEdits` from
`@jskit-ai/http-web/client/composables/useUnsavedEdits`. Its fields stay
editable while the record is read again, and it shows its `conflicts`, the
fields whose server value changed under the person's change, with
`EditConflictNotice` after its fields.**

Its `hasUnsavedEdits` (`useAddEdit()`'s too) is true while a field differs from
what the form last took, so Save can wait for a change and leaving can ask
first; `discard()` (`useAddEdit()`'s `discardEdits()`) gives those values back.

Why: a record is read again on a realtime event, when the window regains focus
and on Retry; a write straight into the form replaced what the person had typed
and not saved, without a word, and a field locked during the read dropped what
they typed meanwhile.

```js
// good: the settings read hands each form its fields through the form's runtime
const profile = useAddEdit({ model: profileForm, mapLoadedToModel: writeProfileFields, readEnabled: false /* ... */ });
const settings = useView({ mapLoadedToModel: (_model, payload) => profile.applyLoaded(payload) /* ... */ });

// good: a form that reads its record itself
const edits = useUnsavedEdits({ model: form });
watch(() => query.data.value, (payload) => {
  if (payload) edits.merge((target) => { target.prompt = payload.prompt; }, JSON.stringify(queryKey.value));
  else edits.reset();
});

// bad: every read again overwrites what the person typed
watch(() => query.data.value, (payload) => { form.prompt = payload.prompt; });
```

```vue
<!-- good: the notice after the fields, the fields open while the record is read again -->
<v-text-field v-model="form.prompt" :readonly="!canSave || isSaving" />
<EditConflictNotice :items="conflictItems" @accept="edits.acceptServerValue" @keep="edits.keepOwnValue" />
```

## Helpers and sizes

### Server paths

**Every call and address on the app's own server goes through `http-web`: its
HTTP client for requests, and `serverUrl(path)` for anything else that names a
server path (a link, an image, a download).** On the web `serverUrl` returns the
path as it is; inside a Capacitor app, whose screens load from the app itself,
it joins the path to `config.mobile.apiBaseUrl`. It refuses a relative path and
another site's address.

Why: a bundled app's page is not on the server's site, so a bare `"/api/..."`
reaches nothing there, and only one resolver knows where the server is.

`jskit/no-server-path-string` reports a server path written in the code (a
string or template starting with `/api`) that goes to the browser as it is:
given to `location.assign`, `location.replace` or `window.open`, assigned to
`location`, `href`, `src` or `action`, resolved with `new URL`, set with
`setAttribute` as an address, or joined to an address by hand
(`${origin}/api/...`). A path given to the HTTP client, to `serverUrl()`, or
kept in a constant is fine: http-web resolves it.

```js
// good
import { serverUrl } from "@jskit-ai/http-web/client";
const href = serverUrl(`/api/invoices/${id}/pdf`);
window.location.assign(serverUrl(`/api/exports/${id}`));

// bad: works on the web, reaches nothing inside the app
const href = `/api/invoices/${id}/pdf`;
window.location.assign(`/api/exports/${id}`);
```

### Network calls

**Client code reaches the server through http-web, never through the
browser's own network objects: `fetch`, `EventSource`, `WebSocket`,
`XMLHttpRequest` and `navigator.sendBeacon`.** Requests go through the HTTP
client (`getHttpWebClient().request`), streams through
`openEventStream` and `openWebSocket`.

Why: the browser's objects send the page's cookies on the web only. Inside a
Capacitor app the page is on another site: it sends no cookie and the
browser's objects carry no app token, so the call works in the browser and
fails on the phone. The HTTP client adds the app's token and refreshes it.

`jskit/no-raw-network` reports those globals wherever client code reaches
them, also read from `globalThis`, `window` or `self`, and also as a default
value (`fetchImpl = globalThis.fetch`). JSKIT's own helpers, which wrap them,
carry an exception with the reason. Code that must read a response itself
(its status, its headers) takes `appFetch` from
`@jskit-ai/http-runtime/client`: `fetch` on the web, and inside an app the
same request with the app's headers and token, no cookie, and one retry after
refreshing the tokens on a 401.
A request the page sends with its own `XMLHttpRequest`, such as an upload that
reports its progress, takes its headers from `appRequestHeaders(url)` (none on
the web; inside an app `x-jskit-client: app` and the token), sends no cookie
inside an app (`withCredentials` false), and after a 401 calls
`refreshAppCredentials()`, sending again when it answers `true`; both come from
`@jskit-ai/http-runtime/client`. The token goes only to the app's own server:
a server path, or an address on `config.mobile.apiBaseUrl`'s origin. An HTTP
client's request, `appFetch` and `appRequestHeaders(url)` to any other site
(a storage service's upload address) carry neither the token nor the app's
header.

```js
// good
import { getHttpWebClient, openEventStream } from "@jskit-ai/http-web/client";
const invoice = await getHttpWebClient().request(`/api/invoices/${id}`);
const progress = openEventStream(`/api/imports/${id}/events`);

// bad: signed in on the web, signed out inside the app
const invoice = await (await fetch(`/api/invoices/${id}`)).json();
const progress = new EventSource(`/api/imports/${id}/events`);
```

### Server addresses in templates

**A template's `src`, `href`, `action`, `poster`, `data`, `formaction` or
`srcset` that names a server path goes through `serverUrl()`, or `signedUrl()`
/ `frameUrl()` when the server checks who asks.**

Why: the browser loads those addresses by itself, against the page's site,
which inside an app is the app.

`jskit/server-path-binding` reports such an attribute written with a server
path (`src="/api/..."`), or bound to an expression holding a server path that
none of the three helpers wraps. An address the script already resolved
(`:src="photoAddress"`) is the script's to get right.

```vue
<!-- good -->
<img :src="serverUrl(`/api/photos/${photo.id}`)" />
<iframe :src="reportFrame" /> <!-- reportFrame = await frameUrl("/api/reports/embed") -->

<!-- bad: loads from the app inside the app -->
<img :src="`/api/photos/${photo.id}`" />
<a href="/api/report">Report</a>
```

### Streams, sockets and signed links

**What cannot send the page's credentials signs in another way, through
`http-web`: `openEventStream(path)` and `openWebSocket(path)` for a stream,
`signedUrl(path, { ttl })` for an address, and `frameUrl(path)` for a frame.**
An `EventSource`, a `WebSocket`, an `<img>`, a download and an `<iframe>` send
no `Authorization` header, and inside a Capacitor app no cookie either.

- `openEventStream(path)` and `openWebSocket(path)` ask `POST
  /api/session/ticket` for a ticket (purpose `events` or `socket`: single use,
  30 seconds, carrying the page's credentials, an app's token or the browser's
  cookies), connect to `serverUrl(path)` with it in `jskit_ticket`, and keep
  the connection open: a dropped one reconnects with a fresh ticket after a
  delay that doubles up to 30 seconds, at once when the page comes back (an
  app's resume, a tab shown again, the network back). Each answers `on(event,
  handler)`, whose listeners stay across reconnections and which returns the
  function that stops, `connection` (the open one, or null), and `close()`;
  the socket's `send(data)` answers false while it reconnects. Signed out, a
  stream goes without a ticket, as a public one does. A ticket may be spent on
  any server: tickets are kept in the store every server shares
  (`auth.connection-tickets`), which local sign-in's database backend provides
  (see [Run on More than One Server](/guide/app-setup/more-than-one-server)).
- `openWebSocket(path, { reconnect: false })` is one socket for a protocol that
  recovers itself (assistant voice, with its own handshake): it signs in with a
  ticket the same way, its `close` listeners hear it drop, nothing opens it
  again, and `close(code, reason)` ends it.
- `signedUrl(path, { ttl })` asks `POST /api/session/link` for a link to that
  server path, signed (HMAC) for this session and user: 5 minutes, at most an
  hour (`ttl` in seconds). It opens that path with that query alone (changing
  either breaks it), by GET, and only while the session lives; the server
  checks it before the route's own authorization.
- `signedUrls(paths, { ttl })` signs many paths together, as a screen showing
  many pictures needs them: one `POST /api/session/links` per 100 paths, each
  path signed as `signedUrl` signs its one, answered as a `Map` of each path's
  link. A list or timeline signs what it shows in one request, within the
  links' rate limit (60 requests a minute), where one request per picture ran
  past it.
- `frameUrl(path)` is the signed link for a frame showing one of the server's
  pages: it starts the frame's own session, in cookies a frame inside another
  site's page keeps (`SameSite=None`, `Secure`, `Partitioned`), lasting no
  longer than the session that asked, then goes on to `path` (a path on the
  server's own site: no `//` or `\` after its first `/`). Only a frame starts
  one: a browser that loads the link as a whole page (`Sec-Fetch-Dest:
  document`) is refused (`auth.frame.frameOnly`), so a frame link sent to
  someone cannot sign their browser in as its sender.

Why: a token in an address is in every log that keeps the address; a ticket is
spent the moment it is used, and a signed link opens one path for minutes.

```js
// good
import { openEventStream, signedUrl } from "@jskit-ai/http-web/client";
const stream = openEventStream(`/api/imports/${id}/events`);
const stop = stream.on("message", (event) => progress.push(JSON.parse(event.data)));
const src = await signedUrl(`/api/photos/${id}`);

// bad: signs in on the web only, and its retry never gets a new ticket
const source = new EventSource(`/api/imports/${id}/events`);
```

### Service workers

**An application registers no service worker of its own: push-web registers
the page's one worker, which shows web push notifications.** What a worker
must do goes into push-web's worker.

Why: a page has one worker per scope, so a second registration replaces
push-web's and notifications stop; inside a Capacitor app no worker runs at
all.

`jskit/no-service-worker` reports `serviceWorker.register(...)` anywhere but in
`@jskit-ai/push-web`.

```js
// good: push-web registers its worker when the person turns notifications on,
// from its settings section or usePushClient()
import { usePushClient } from "@jskit-ai/push-web/client";

// bad: replaces the worker that shows notifications
navigator.serviceWorker.register("/offline-worker.js");
```

### Device plugins

**An application reaches the phone through JSKIT's interfaces, registered as
client services (`mobile.secureStore`, `uploads.nativeSource`, `push.device`,
`storePurchases.device`, `mobile.sharedStore` and the rest), never by
importing a Capacitor plugin.** Each interface loads its plugin lazily, maps
its answers to JSKIT's shapes and errors, and answers "unavailable" on the
web.

Why: an imported plugin breaks the page on the web, answers differently from
one plugin version to the next, and stays linked into the app when the
feature that used it goes.

`jskit/no-native-plugin-import` reports an import of `@capacitor/*`,
`@capgo/*`, `@capawesome/*`, `@capacitor-mlkit/*` or `capacitor-widget-bridge`
(static, dynamic or re-exported) outside JSKIT's own packages. A plugin no
JSKIT interface wraps is imported with an exception naming what it is for.

```js
// good: an upload field offers the camera through the uploads.nativeSource service
const [photo] = await nativeSource.pick("camera");

// bad
import { Camera } from "@capacitor/camera";
```

### One helper per package

**A pure helper exists once in a package and is imported; one the kernel owns
(`isRecord`, `normalizeText`) comes from
`@jskit-ai/kernel/shared/support/normalize`; one client and server code both
need lives in the package's `src/shared`.**

Why: copies drift, and the next reader cannot tell which is right.

```js
// good
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

// bad: a copy in src/client/lib/api.js
function isRecord(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
```

### Size limits

**Files stay under 1,200 lines and functions under 600; a `.vue` file counts
whole: template, script and style.** Split by concern
([presenting scripts](#presenting-scripts)), never into tiny modules
([simple to reason about](#simple-to-reason-about)).

Why: a reader holds one concern at a time.

```text
good: Transcript.vue 420 lines, useTranscriptScroll.js 180, transcriptEntries.js 240
bad:  Transcript.vue 1,600 lines; or eight 90-line files named transcriptPart1.js to transcriptPart8.js
```

## Checks

### Running the checks

`clientFeaturesConfig(globs)` makes the client rules errors for the client
code the globs select, Vue components included and tests excluded. A new
application lists all of it; an existing one lists each client tree as it
converts it, and nothing else changes until it does:

```js
import { baseConfig, clientFeaturesConfig, typedFeaturesConfig, vueConfig } from "@jskit-ai/config-eslint/server";

export default [
  ...baseConfig,
  ...typedFeaturesConfig(["packages/*/src/server/**", "packages/*/src/shared/**"]),
  ...vueConfig,
  ...clientFeaturesConfig(["packages/*/src/client/**", "src/**"])
];
```

It runs the typed-features rules that read client code, with `use*`
composables counted as factories and templates read for probes, and the
client-only rules below. The server's action and error rules do not apply.

### Lint rules

| Rule | Reports | Section |
| --- | --- | --- |
| `jskit/typed-inject` | `inject()` with a literal key, an untyped binding, a `null` / `{}` default, or in a function with a `required` option | [Injected values](#injected-values), [Injected accessors](#injected-accessors) |
| `jskit/collaborator-props` | a prop the component calls that is optional with no named default, or typed only `Object` | [Collaborator props](#collaborator-props) |
| `jskit/fixed-result-shape` | behaviour assigned to a `use*` / `create*` result after it is built, also one a wrapper's callback built | [Fixed result shape](#fixed-result-shape) |
| `jskit/no-frozen-vue-state` | `Object.freeze` over refs, computeds or reactive state | [Fixed result shape](#fixed-result-shape) |
| `jskit/released-listeners` | a listener, interval, observer or subscription the file starts and never releases | [Released listeners](#released-listeners) |
| `jskit/no-module-state` | a module-level `let`, `ref()` or `reactive()` | [Module state](#module-state) |
| `jskit/selection-field` | a `v-select`, `v-autocomplete` or `v-combobox` whose items are not fixed, and a `SelectField` whose items are not fixed that binds no `loading` | [Selection fields](#selection-fields) |
| `jskit/search-on-server` | a `computed()` that filters a list composable's items by a search ref; an autocomplete over a list's items or a lookup's options without `no-filter` or an `update:search` handler | [Search on the server](#search-on-the-server) |
| `jskit/request-recovery-label` | `requestRecoveryLabel` given to a screen read (`useList`, `useView`, `useAddEdit`, the CRUD composables) without `requestRecovery: true` | [Screen read failures](#screen-read-failures) |
| `jskit/no-raw-network` | `fetch`, `EventSource`, `WebSocket`, `XMLHttpRequest` or `navigator.sendBeacon` reached from client code | [Network calls](#network-calls) |
| `jskit/no-server-path-string` | a server path (`/api...`) given to the browser as it is: navigated to, assigned as an address, resolved with `new URL`, or joined to an address by hand | [Server paths](#server-paths) |
| `jskit/server-path-binding` | a template `src`, `href`, `action`, `poster`, `data`, `formaction` or `srcset` naming a server path outside `serverUrl()`, `signedUrl()` or `frameUrl()` | [Server addresses in templates](#server-addresses-in-templates) |
| `jskit/no-service-worker` | `serviceWorker.register(...)` outside `@jskit-ai/push-web` | [Service workers](#service-workers) |
| `jskit/no-native-plugin-import` | an import of a device plugin (`@capacitor/*`, `@capgo/*`, `@capawesome/*`, `@capacitor-mlkit/*`, `capacitor-widget-bridge`) outside JSKIT's packages | [Device plugins](#device-plugins) |
| `vue/require-prop-types`, `vue/require-default-prop`, `vue/require-valid-default-prop`, `vue/no-required-prop-with-default` | a prop without a type, optional without a default, or both | [Collaborator props](#collaborator-props) |
| `vue/require-explicit-emits` | an emitted event the component does not declare | [Declared emits](#declared-emits) |

The typed-features rules keep their own sections:
[`typed-dependencies`](/guide/framework/typed-features#typed-collaborators),
[`required-collaborators`](/guide/framework/typed-features#required-collaborators),
[`no-duplicate-helper`](/guide/framework/typed-features#one-helper-per-package),
[`no-factory-spread`](/guide/framework/typed-features#named-members) and the
rest. In client code, `no-slot-setter` reports only a setter named like a slot
(`setProvider`), `frozen-factory-result` leaves Vue state unfrozen, and
`no-duplicate-helper` compares a client helper with the whole package, server
and shared code included.

Simplicity, effect order and presenting scripts are checked by reading.

### Exceptions

Client exceptions use the
[typed features exceptions](/guide/framework/typed-features#exceptions): a
comment on the line before the finding, naming the rule or the finding, with a
reason prefix. Client code adds four placements:

| Placement | The exception |
| --- | --- |
| `// readable-check: allow module-state - shared resource: <what the page shares>` | module state every instance on the page shares on purpose |
| `<!-- readable-check: allow optional-call - optional operation: <what lacks it> -->` above an element | that element's bindings call an optional operation |
| `<!-- readable-check: allow selection-field - data: <where the options come from> -->` above an element | a selection whose options are in memory and whose value is no record id |
| `// readable-check: allow method-probe - input validation: <the shapes>` above a function | the probes of a function whose one job is normalizing an external value of several shapes |
