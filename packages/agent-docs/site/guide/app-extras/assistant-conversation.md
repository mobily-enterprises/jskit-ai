# Embeddable assistant conversations

Start with the [standard Assistant integration](./assistant.md): one common
runtime, supplied server integration and `AssistantConversationClientElement`.
This reference describes that setup, its configuration and optional lower-level
contracts. Custom storage and native engines use the same supplied binding; they
do not require private conversation routes or a hand-written element adapter.

`@jskit-ai/assistant-core` owns the runtime, storage contract, transcript policy
and base `AssistantConversationElement`. `@jskit-ai/assistant-runtime` supplies
authorized HTTP/realtime integration and the component's client binding. Database
repositories and settings are optional. Neither ordinary file storage nor the
browser binding requires an editor, application database or particular avatar.
Choose one transcript owner for a conversation. The [ordinary API](./assistant.md#the-ordinary-api)
is the starting point; [advanced hosts](#advanced-host-facilities) and
[testing](#testing-entrypoints) are separate reference areas.

The shared transcript renders pipe tables with a valid separator row even when
all header cells are blank. Empty headers do not flatten the body into prose;
code fences and text without a table separator retain their ordinary treatment.

### Prepare an offline development copy

Advanced hosts that copy a stopped conversation store can call
`prepareConversationRuntimeCopy(transaction, { at })` from
`@jskit-ai/assistant-core/server/conversation` inside the destination's ordinary
storage write transaction. `at` is an ISO timestamp. The host must first isolate
the destination, stop its processes and pause native provider goals through their
owners. The helper does not establish those host conditions or invoke providers.

It preserves transcript messages, configuration and native history identity,
clears copied execution handles, interrupts running turn projections and pauses
active goal projections. Pending requests remain available for inspection with a
copy diagnostic; preparation does not replay them. Version 4 state is required
(see [Offline upgrade to version 4](#offline-upgrade-to-version-4)),
and unfinished replacements fail before writes. Upgrade the parent through its
normal state upgrade process rather than using this helper as a migration.

`prepareCopiedConversationAgentRun(run, { at })` supplies the corresponding pure
transform for an application's separately stored legacy run projection. Neither
operation belongs in normal startup or live recovery.

### Native delivery diagnostics

`createConversationRuntime({ onDeliveryTiming(event) {} })` accepts an optional
server-owned diagnostic observer for ordinary native Send and steering. Codex,
Claude and OpenCode use the same milestones: `received`, `preparation-started`,
`provider-started`, `runtime-ready`, `dispatch-started`, `native-acknowledged`,
`receipt-persisted`, `accepted`, `first-response` and `failed` when applicable.
`provider-started` to `runtime-ready` includes the provider's acquisition,
startup or reuse and prompt preparation; it is not an inference timer.
Finer milestones divide those phases when they occur: `authorized`,
`history-read`, `state-read`, `request-saved` and `input-prepared` during
admission; Claude's `duplicate-checked`, `native-history-read`, `process-ready`,
`prompt-rendered`, `metadata-ready`, `receipt-written` and `state-active`; and
`admission-authorized` and `turn-located` before `accepted`. A bound host's
`prepareInput(input, context, { deliveryTiming })` and Claude's
`preparation.message(..., { deliveryTiming })` receive the same observer. A host
that marks stages of its own preparation declares them with
`createConversationRuntime({ hostDeliveryStages: ["my-step"] })`; each name is
lowercase letters and hyphens. Undeclared stage names are ignored.
Native acknowledgement precedes the application's receipt write. Accepted delivery
still waits for the existing durable receipt contract.

Each event contains `engine`, `conversationId`, `messageId`, `stage`,
`previousStage`, `durationMs`, `elapsedMs` and a snapshot of accumulated `timings`.
Durations use a monotonic clock. Milestones occur once per request; they contain
no prompt, response, attachment bytes, credentials or native protocol payload.
The first response can be text, commentary or reasoning. The observer is not
awaited, and its failures cannot change delivery. Applications choose their log
sink and severity; the runtime does not persist diagnostics as conversation data.
Recovered or duplicate receipts need not pass through every live-send milestone.

### Supplied server integration

`@jskit-ai/assistant-runtime/server` exports `AssistantFeature`,
`createAssistantActions`, `registerAssistantRoutes` and
`registerConversationSubscriptions`. The feature accepts an application-supplied
`assistant.conversations` capability containing `createConversationRuntime()`
or an application facade with the same authorized `open({ id, context })` contract.
That runtime may use file storage or any adapter satisfying the storage contract.
Its authorized operations use the existing action catalogue and HTTP router.
Read, send, cancel and delivery inspection use the existing `createAssistantApi`
request client, including its surface header and workspace path. Inspection is
an authenticated POST operation because it may recover and save native receipts;
it never dispatches another model request. Cancelling one message is
`POST …/deliveries/:messageId/cancel` (`cancelConversationDelivery`), which
always answers success for an unsent, unconfirmed or failed message, without
waiting for work queued in that conversation. The runtime records the message
as cancelled, so a send of it that is still queued, or arrives later, is refused
as not sent with `conversation_message_cancelled`. It also stops a submission
that holds the message, and afterwards discards its unconfirmed request or
pending native attempt. A message already accepted stays history. An
application conversation provides this as `cancelDelivery({ messageId })`;
without it the operation answers `conversation_message_cancel_unsupported`. Browser inputs cannot set the actor,
native host or engine context.
`readConversation(id, { beforeTurnId, limit, signal })` optionally requests an
earlier or bounded page through the same authenticated GET. Its query contains
only the supplied `beforeTurnId` and `limit`; omitting both keeps the facade's
existing read default. The response retains current state alongside the page's
`conversationLog` and `pagination`. The existing transcript reader selects the
turns, caps positive limits at 100 and treats zero as unbounded. An application
facade forwards explicit page options to that reader; it must not read all
history and then slice the result.
Goal read/update use that same authorized boundary. Unsupported engines return
no current goal and reject goal commands; the runtime retains current segment,
goal identity and budget checks. Goal attachments are authorized identifiers,
never browser-supplied files or paths. A canonical client needs only `request`;
`requestStream` is required only when using the older `streamChat` method.
When the host supplies `runtime.realtime` and `runtime.events`, subscriptions
share that connection and detach when the feature shuts down. Detaching the
feature does not close the application-owned runtime or stop its active turns.

Applications can expose their existing authorized settings, model selection and
replacement operations through the same facade. Declare
`conversationConfigurationSchema`, `conversationSelectionSchema` or
`conversationReplacementSchema` on `assistant.conversations` using the existing
`createSchema` input format. The feature registers only declared operations under
the same surface path:

| Schema | HTTP operation | Request body | Facade method |
| --- | --- | --- | --- |
| `conversationConfigurationSchema` | `PATCH /conversations/:conversationId/configuration` | `{ configuration: value }` | `configure(value)` |
| `conversationSelectionSchema` | `POST /conversations/:conversationId/selection` | `{ selection: value }` | `select(value)` |
| `conversationReplacementSchema` | `POST /conversations/:conversationId/replacement` | `{ replacement: value }` | `replace(value)` |

Each schema describes the inner application choice. The facade rechecks current
access and resolves that choice through the application's existing policy before
using the common runtime. Schemas validate input; they do not grant access to
models or credentials. Keep engine, host configuration and continuity briefings
server-owned. A replacement choice should retain its original `operationId` and
observed `expectedSegmentId`: the runtime rejects a stale predecessor and can
identify retries of the same operation. The application still decides which
replacement choices are permitted.

Omitting a schema leaves its operation unregistered. Colleague, for example,
exposes its existing catalogue selection action and keeps its system prompt
server-owned. `wake()` remains server-side; this integration registers no browser
wake operation.

Use `createAssistantApi().configureConversation(id, value, { signal })`,
`selectConversation(id, value, { signal })` or
`replaceConversation(id, value, { signal })` from the existing picker or controls.
These preserve the shared surface header and encoded conversation identity.
When registering the lower-level routes/actions directly, pass the same schema
options to both `registerAssistantRoutes` and `createAssistantActions`.

Installed package discovery registers `AssistantFeature` automatically. A host
provider should supply `assistant.conversations`; it must not also register the
same conversation routes, actions or socket subscriptions. One feature owns those
registrations for the application's shared realtime connection.

For a plain Fastify application, `registerFastifyConversations` supplies the same
hosting assembly as configurable shorthand:

```js
import { registerFastifyConversations } from "@jskit-ai/assistant-runtime/server";

await registerFastifyConversations(app, {
  runtime,                       // application-created common runtime and storage
  config: appConfig,             // surfaces and HTTP/realtime configuration
  env: process.env,
  async authenticate(request) { // trusted HTTP or reconstructed socket request
    return authenticateSession(request); // application context, or null to deny
  },
  bootstrap: ({ context }) => ({ application: { subjectId: context.subjectId } })
});
app.addHook("onClose", () => runtime.close());
```

An application with one surface can declare it once for both server and client:

```js
import { defineAssistantSurface } from "@jskit-ai/assistant-runtime/shared";

const appConfig = {
  ...defineAssistantSurface("home"),
  // Other existing HTTP, realtime and application configuration.
};
```

The required ID names that one surface; the defaults are root placement and
global assistant settings. Options such as `pagesRoot`, `requiresWorkspace`,
`accessPolicyId` and `enabled` retain their existing surface meanings. A workspace
surface defaults to workspace settings. The helper expands the existing
`surfaceDefinitions` and `assistantSurfaces` maps; it does not infer extra surfaces
or grant access. Use those maps directly when an application needs multiple
surfaces or a separate settings surface. Authentication and Origin/CSRF policy
still belong to the host.

`runtime`, `config` and `authenticate` are required. `env` defaults to
`process.env`; `bootstrap` is optional and adds application bootstrap data after
authentication. The helper does not create conversations, select a model, choose
storage or infer authorization from browser fields. Authentication may be async;
return a context object or throw an application error. A missing context is denied.
Apply the application's normal session, Origin/CSRF and socket-handshake rules
there. The returned trusted fields extend the action context; the runtime's own
`authorize` still controls each conversation operation and subscription. A
subscriber is authorized again for every event it hears, except a streamed delta
(an in-progress message), which reuses an authorization under a second old: a
reply's hundreds of deltas cost about one check a second, and a revoked subscriber
stops hearing the turn within a second.

The helper assembles `AssistantFeature`, the HTTP/action/bootstrap/event providers
and one realtime provider. It closes that hosting on Fastify `preClose`. The
supplied runtime remains application-owned: close it in `onClose`, as above.
Register once per Fastify app; all its chats share the supplied realtime service.
Transport paths/options remain in `config`, and the caller owns Fastify options
and plugins. Install `@jskit-ai/realtime` when using this helper. It does not add a
database dependency. An existing JSKIT host should use normal feature registration
on its existing services instead. Custom hosts can still use the lower-level
feature, route, action and subscription contracts described below.

Conversation IDs are route parameters. Fastify defaults to a 100-character
parameter limit; if the application's IDs exceed that, set a bounded
`routerOptions.maxParamLength` when creating Fastify, for example
`Fastify({ routerOptions: { maxParamLength: 1024 } })`. The helper accepts an
existing server and does not change its router configuration.

When an existing host uses a different request-access policy, it can supply the
optional server capability `assistant.conversation.access`:

```js
{
  router,             // existing router.register interface with the host's request guard
  wrapAction,         // wraps an existing definition with the host's action-access owner
  subscribeActionId,  // fixed server-owned product action id
  requestPolicy: "host"
}
```

The feature passes only canonical conversation routes through that router and
only canonical conversation definitions through `wrapAction`. It sets the
subscribe definition's ID before wrapping it. The host must preserve the existing
handler, input validation and conversation authorization while applying its
request guard and trusted action context. Settings and legacy database routes
and definitions keep their existing authentication. An incomplete access facility
fails startup.

The default subscription policy is `authenticated`. An explicit `host` policy
requires a distinct fixed subscribe action and uses the shared connection's
`readRequest()`: this reconstructs the original handshake and revalidates any
configured authentication. Required hosted authentication still rejects missing,
revoked or changed identity. Local requests can lack an actor, so the host action
must apply its original local request and WebSocket-origin checks. Socket rooms,
action selection and request policy remain server-owned. Local events omit actor
metadata; hosted events retain the real actor and existing per-event access checks.

Database support is an optional peer dependency. Supplying a conversation runtime
does not import database repositories, create the legacy chat service or read a
host database, even if an unrelated database capability is present. An optional
`assistant.settings` service enables the existing settings routes. Without a
supplied conversation runtime, the existing database integration requires
`runtime.database`; its repositories and migrations remain available. The
database facade uses the same common runtime with its SQL conversation storage;
that optional storage does not change the server-integration contract.

### Supplied client integration

Use `AssistantConversationClientElement` from `@jskit-ai/assistant-runtime/client`
for a conversation initialized by the application-owned common runtime:

```vue
<AssistantConversationClientElement
  ref="conversation"
  :conversation-id="conversationId"
  :attachments="attachments"
  :suggestions="suggestions"
/>
```

Only `conversation-id` is required for the standard card. The optional feature
props above use the same binding. The element uses the current configured
surface/workspace HTTP path and the application's
existing authenticated realtime socket. It does not create another connection.
`surface-id`, `endpoint`, `hostSurfaceId` and `workspaceSlug` can supply an application's
existing placement mapping; the server still resolves and authorizes that scope.
It exposes `focus()` and `runtime`. Its slots receive their existing scoped
fields plus that same retained `runtime`; a `composer-tools` button can pass it
to the voice controller without constructing another binding.

Without application overrides, the binding uses the existing authenticated
placement identity, standard HTTP client and surface path. Applications with a
different bootstrap subject or request policy configure it once before mounting:

```js
import { configureAssistantConversations } from "@jskit-ai/assistant-runtime/client";

configureAssistantConversations(app, {
  actorKey: () => bootstrap.value.subjectId,
  request: http.request, // the application's existing HTTP and Origin/CSRF policy
  clearDraftOn: "accepted"
});
app.mount("#app");
```

These defaults belong to that Vue app. `actorKey` accepts a value, ref or getter;
changing or clearing it retires the previous actor's retained browser state.
The browser subject key never grants server access. Server authentication,
conversation authorization and subscription guards remain unchanged. The voice
starter supplies its existing local request policy here, once for all five cards.

The optional per-card `actor-key` overrides the default. An omitted or undefined
value inherits it; an explicit empty value makes the reader inactive rather than
reusing the previous actor. `api` can supply a static client created with
`createAssistantApi`, either once in the app defaults or as a per-card override.
An omitted or null per-card `api` inherits the app's API or request function.
Otherwise the standard HTTP client is used. No option creates another realtime
connection. `clear-draft-on="accepted"` keeps typed input until acceptance;
`"dispatch"` remains the default when neither the app nor the card changes it.
Use consistent API and draft options for readers of the same retained target.

Custom presentation can call `useAssistantConversation()` with the same
identity/options and render `AssistantConversationElement` with its `adapter`.
The composable exposes the same `runtime` and `error` refs; it is unnecessary for
an application that only adds standard component slots.

The composable's `presentation` option accepts a value, ref or getter. Supply transcript
fields `assistantLabel`, `systemLabel`, `welcomeMessage`, `variant`, `visible`, `retainWhenHidden`,
`userMessageFormat` and `progressPreviewLimit`, and composer fields `ariaLabel`,
`submitAriaLabel`, `submitLabel`, `placeholder` and `rows`. `layout: "compact"`
keeps the existing compact composer. These change presentation through the
supplied adapter; they do not replace its history, actions or delivery state.
An empty `welcomeMessage` hides the welcome text. `previewMessage` supplies the
single live user preview described below while the conversation is available.

Text views and `runtime.retain()` readers share draft, delivery and subscription
state for an exact actor, endpoint, surface, workspace and conversation. Release
a retained handle with `release()`. Final view/reader release detaches browser
observers; it does not stop server work. A lost receipt remains uncertain with
**Retry** until inspection or canonical history proves acceptance.
The transcript attaches an exact-ID delivery notice inside that user's message
bubble, with compact red error text and a small **Retry** action. It does not
render the notice above the message as an unrelated system status. Application
system messages retain their existing presentation.
Once no turn runs (the server reports ready, or unconfirmed), **Send** is
offered and settles each uncertain message from its receipt first: an accepted
one stays delivered and is never sent twice (a draft with its words sends
nothing), a not-sent one is sent once under its own ID, and one still unknown
holds **Send** when the server still holds it unconfirmed or the draft repeats
its words. A different message to a ready server proceeds. A running turn holds
**Send** while a message is uncertain. `runtime.submitBlockedReason` says why
**Send** is held, for a host to show, and is empty otherwise. Unknown
inspection displays its current result without retaining a stale HTTP error.
The same inspection operation may return `{ status: "not-sent", messageId, error }`
when a settled native request has explicit durable no-admission proof. Claude
also proves it when its history lacks the attempted prompt and no send,
process or execution of that conversation remains: an admitted prompt is always
recorded, and nothing is left to record it later. That proof is saved as an
unattempted request (including a native changeover's saved attempt), so a reload
no longer restores the message as unconfirmed and a later send may dispatch it.
The client marks only that exact uncertain message failed, preserving its
payload, the draft and other uncertain messages. Inspection never submits or
accepts it. Missing markers, a live process, incomplete cleanup and API-model
requests remain conservative. An OpenCode conversation bound to its host reports
the proof when the host's prepared-message inspection answers
`admission: "not-admitted"`; a standalone OpenCode conversation and Codex still
report only accepted or unknown. A retired native request cannot be retried against its successor
with the old ID; edit its words into a new authored message instead.

Incoming saved-state updates refresh the history already loaded with **Load older
messages**, using the same authorized page reader. The loaded messages remain
visible until that refresh succeeds; fresh history reflects removed or rewound
saved turns instead of reviving cached rows. Delivered updates received during
that read also update their matching loaded saved row. Live speech/message
overlays use the loaded saved row as their base, retaining its authored question
and progress without becoming saved history. Reconnection starts again with the
latest bounded page; **Load older messages** is available again where older history exists.

Reconnection reads state and does not resend the request. After an initial
subscription failure or timeout, **Reload** retries that exact subscription on
the connected socket with fresh authorization; it does not resend a message.
When a product selection changes the native observer behind the same logical
conversation ID, call the retained runtime’s `reload({ resubscribe: true })` from
that product’s authorized selection invalidation. It reuses the same subscription
ID and existing epoch/release guards to attach the current owner, retaining loaded
history, the draft and delivery receipts. It does not select an assistant or resend
work; ordinary `reload()` still refreshes canonical history.

Applications that create nonvisual tasks after setup can capture
`useAssistantConversationFactory(commonOptions)` once during setup, then call
the returned `acquire(taskOptions)` function as tasks are created or restored.
It returns the same `runtime`, `adapter` and `error` refs plus `release()`.
Each task uses the existing retained conversation registry; another reader of
the same identity shares its draft and delivery state. Release a task's handle
when the application removes that task. Ending the setup scope releases its
remaining handles, and the factory cannot acquire new handles afterward.
Hidden tasks can keep `active: true` while only their presentation is hidden.

When an application must save or create its logical conversation before Send,
use that exact application-selected ID and keep its reader inactive until
creation succeeds. The binding's `submitPrepared(payload, { messageId,
prepare, onAccepted })` uses the standard composer's draft and attachment cleanup
around the retained runtime's existing prepared submission. Supply ordinary
message/display attachments and declared `data`; an already authored canonical
`payload.request` is also accepted. `working` supplies the application's native
turn eligibility when its product state also includes non-native work such as
routing. The binding captures Send or Steer before preparation; retry keeps that
choice and the original message identity, text, settings and files.

Explicit `queueWhileSending: true` also serializes prepared submissions. A
follower is visible immediately but its preparation waits for the previous
receipt. Stop or retirement cancels it through the existing pending-message
owner. A definite `conversation_steer_turn_finished` rejection can become one
ordinary Send with the same identity, without repeating preparation; unknown
delivery never permits replay. Without explicit opt-in, prepared submissions
retain their non-queueing behavior.

`prepare(captured, { signal })` performs only the application's existing save,
creation and authorization prerequisites, then returns its canonical request or
`false` to cancel before dispatch. The optimistic entry exists before those awaits.
Presentation metadata may reflect a newer draft. `onSubmit` runs before preparation
for application pending-state updates; `isCurrent` preserves the application's
additional close/lifetime guard. `clearDraft: false` leaves a user's draft untouched
for an application-generated message. The optional attachment owner has the same
`clearAttachments({ accepted: true, attachmentIds })` contract as the standard
composer; acceptance removes only the submitted files, preserving later uploads.

Pass `retryMessageId` for an existing failed or uncertain message. An application
may supply its authoritative `retry` receipt projection when routing persists it
outside the current local delivery list. Failed delivery reuses the captured
payload; uncertain delivery first inspects the original receipt. Unknown never
runs preparation or sends again. When inspection proves `not-sent`, the message
is failed and the same Retry sends its original payload with the same ID. An
accepted restored receipt applies idempotent composer cleanup. Ordinary `runtime.submitPrepared` remains available to hosts
that already own their composer; it requires an authored `payload.request`.

Both paths use the existing API, abort and receipt owner. It rechecks the actor,
known access denial, disposal and abort after preparation. A preparation exception
returns a failed result with its original message/code; ambiguous failure after
dispatch returns `{ ok: false, status: "uncertain", error, code? }`. The server's
original admission policy still authorizes every request. Prepared submission
does not relax ordinary `send()` readiness or capability checks, create a
placeholder snapshot, or infer a conversation identity.

After creation, an active retained handle can call `runtime.cancel()` even while
its first read or Start response is pending. Inactive, unidentified, retired or
access-denied targets cannot dispatch cancellation. The standard element still
uses the loaded snapshot's Stop availability; product task controls can retain
their original earlier Stop boundary.

`runtime.cancel()` resolves `false` when it sent nothing, the backend's answer
when it stopped, and `{ ok: false, error, code? }` when the backend refused (a
host's own `{ ok: false }` answer gains an `error` sentence). Its caller shows
that refusal: it never becomes the conversation's `error`, which only reads set
and the read Stop starts would clear. That read also decides whether a 403 meant
lost access. The element's `stop()` reports a refusal through the shell's action
feedback (`useUiFeedback`, a snackbar by default), as a refused command does, and
a Stop that goes through dismisses it.

For a voice binding, `projectConversationVoiceState({ turns, status, interimReply })` from
`@jskit-ai/assistant-voice/client` projects those same retained turns into the
voice owner's `messages` and `streamingReply`. It keeps user message IDs and
stable assistant IDs across native partial/final representations. Commentary
and reasoning remain activity rather than spoken answers. A transient assistant
message explicitly marked `origin: "application"` is held until its saved
notification; it does not suppress that completed notification. The projector
stores no history and owns no subscription or playback queue. Application
progress acknowledgements remain an explicit presentation policy.

The voice binding's optional `adapter` getter supplies this same retained core
adapter for its transcript and typed composer. The voice state projection remains
the playback owner's view of accepted outputs; it does not reconstruct the
displayed transcript. A voice-held reader acquired with
`useAssistantConversationFactory()` shares the original runtime, subscription and
draft after the text screen closes. See [Voice conversations](./assistant-voice.md)
for the retained presentation and host body slot.

An application can supply a selected transient `interimReply` through its
authorized conversation read and events. The standard binding displays it only
on its exact `turnId`, without changing saved messages or acknowledging pending
delivery. Supply `null` when the actual answer replaces it or the operation
ends. The voice projection uses that same descriptor. A provider's optional
`outputId` identifies one output across its live and saved representations, so
a spoken acknowledgement and a later answer remain distinct. Older messages
without this field retain their existing identity; neither reads nor projections
backfill history. This field does not replace message IDs or admission receipts.

`useAssistantConversation({ clearDraftOn: "accepted", queueWhileSending: false })`
preserves an application's existing acceptance-based composer. The typed draft
stays visible until its exact delivery is accepted. A canonical receipt or
explicit delivery inspection can clear it before the HTTP response arrives;
a newer draft is kept. After a pre-admission failure, pressing Send again on the
same trimmed draft reuses that submission's message ID and captured data. A
different submission replaces that reference; it never selects an older matching
failure from history. Uncertain delivery still requires **Retry**.
Voice sends keep their own authored capture and do not consume the typed draft.

`conversation_not_steerable` is a definite pre-admission rejection: its original
request remains failed, with the same message ID and captured steering intent.
It does not become uncertain or silently restart as new work. Hosts should use
this code only when the original turn is absent or finished before dispatch.
Transport and provider failures without that proof remain uncertain and require
receipt inspection; an HTTP 409 alone is not proof of rejection.

At an application's known pre-admission boundary, a structured HTTP client error
may carry `details.delivery: { status: "not-sent", messageId }`. The binding accepts
only an exact current message ID and a 4xx HTTP error; it retains the original
error and failed request for manual Retry with the same captured payload. Hosts
must attach this fact before any routing/native dispatch, preserve error
sanitization and never derive it from missing history. Mismatched metadata,
server/transport failures and unknown inspection stay uncertain. This response
fact cannot repair an older saved uncertain request or grant actor access.

When `draftStorage` restores a page, known failed deliveries remain failed and
accepted receipts remain accepted. Saved uncertain, pending or unrecognised
delivery states stay uncertain with the exact original ID, payload and draft;
closing a page during HTTP is not proof of rejection. A draft message that was
never dispatched (one deferred behind a working turn, for example) can no longer
be sent once its conversation is released: its words return to the saved draft,
ahead of anything typed after it, and no delivery is saved for it. A draft
submission that settles undelivered without leaving a delivery record (refused
before one was recorded) gives its words back to the composer, as a steer
already did. Only the transient
inspection flag is reset so **Retry** is reachable again. A matching
canonical row marked `receipt: false` cannot settle delivery. Unknown inspection
never retries; an actual accepted receipt is required to acknowledge the request.
The existing storage shape is unchanged and reads perform no historical repair.

With `queueWhileSending: false`, the composer is disabled during admission and
overlapping typed or retained voice sends return `false` before calling the
supplied API. A runtime that supports sending while working still permits the
next request after admission settles; the host owns its meaning. Queuing is part
of the initial retained conversation composition, so use consistent options for
mirrored readers of the same identity. The default is `clearDraftOn: "dispatch"`
and the existing queuing behavior for a runtime that advertises steering.

Applications may opt into `deferWhileWorking: true` with
`queueWhileSending: true` for a conversation that cannot steer its active turn.
Typed and retained voice submissions become pending in the original serial
queue with their exact message ID, text, attachments and captured data. Each
waits only while the existing subscription reports a working turn that cannot
take steering, and its pending status says so ("Pending: Waiting for the
assistant to finish this step"). When that working turn becomes steerable the
message is sent as steering, keeping the finished-turn fallback to one ordinary
Send; when the subscription reports ready it is sent as an ordinary request.
Normal server permissions still apply at dispatch. Show **Send** and the
pending status, not **Steer**, when the runtime cannot steer.
Native steering and explicit retries keep their captured intent. Stop aborts
these local pre-dispatch followers before stopping the original turn; actor
retirement and lost access cannot dispatch them later. While a follower waits,
the conversation keeps its subscription even when all readers become inactive,
such as a retained view the application hides, so the follower is sent once,
with its own ID, as soon as live state admits it; the subscription is released
when the queue no longer holds one. A refresh error or lost subscription leaves
the snapshot stale, so the follower keeps waiting for the next good state
instead of failing. This option defaults to
false and belongs to the initial retained conversation composition. It adds no
server queue or persisted queue recovery. A predecessor that becomes uncertain
leaves queued followers unsent; a new, different message may proceed once the
server reports ready, preserving the uncertain receipt for inspection.

An application that already owns a queue accepting messages during active work
may instead set `admitWhileWorking: true`. Ordinary nonsteerable typed and retained
voice messages then reach that application's API while the conversation reports
working. The existing serial delivery queue waits for each real admission receipt,
not for a ready snapshot. Message IDs and captured data remain distinct; this
option neither cancels active work nor supplies a server queue or native steering.
Stop, actor retirement, denied access and uncertain-delivery guards still apply.
It defaults to false, belongs to the initial retained composition, and cannot be
combined with `deferWhileWorking: true`. The application must authorize and save
each request before returning acceptance; enabling this option alone is not a
backend queue implementation.

Both `deferWhileWorking` and `admitWhileWorking` also accept a synchronous
predicate receiving the actual conversation snapshot, or `null` before its first
read. Return a boolean for every snapshot, including `null`; promises and other
results are rejected. The two resolved options must never both be true. This
lets one retained binding choose its working policy from the actual backend,
without changing message IDs, captured data or native steering intent. A queued
application-admission follower rechecks the current policy at the serial delivery
tail before dispatch; if admission is no longer enabled, it returns `false`
without calling the API. Deferred requests still wait for ready. The existing
Stop, actor, access and uncertain-delivery guards remain in force.

Set `draftWhileLoading: true` when people should be able to type before the
application resolves its conversation ID or while the first read is unavailable.
This keeps one local input scoped to the real actor, endpoint, surface and
workspace. It creates no conversation, receipt or placeholder identity, and Send
still requires the existing ready, authorized conversation. An explicit submit
before readiness returns `false`; the application can show its existing loading
or offline feedback while the words remain in the composer.

Once the actual ID resolves, the input moves into that conversation's retained
draft. If it already has a different draft, the existing text-submission helper
appends the new text with a newline without sending; identical text stays once.
A known target keeps its own draft when loading or reconnecting, and changing
targets never copies the previous target's draft. Actor or scope changes clear
unresolved input synchronously; authorization denial still clears and disables
the resolved composer. This option does not share unresolved input between
separate views: shared retention begins with the actual conversation ID.
The default is `false`.

Custom presentation can supply `useAssistantConversation({ onEvent(event) {} })`
to receive notifications such as an application's `{ type: "application" }`
invalidation. The existing subscriber checks the event identity/order and applies
its stream snapshot, or schedules its canonical read, before invoking the hook.
Keep transcript rendering on `adapter`/`runtime`; the hook does not replace that
state handling. An application can use its own invalidation to coalesce an
authorized product-state refresh without fetching product state for every text
chunk. Only current, active readers receive callbacks. Releasing a view removes
its callback even when a mirrored view or `runtime.retain()` keeps the shared
subscription alive; retaining a runtime does not retain a released view's hook.
Hooks report their own errors. A throwing or rejected hook cannot interrupt
other readers or shared delivery, and no additional socket connection is created.

An application can supply a `data` object to the standard element, or a value,
ref or getter to `useAssistantConversation({ data })`. A new typed submission
captures it with the message in the existing delivery entry; a retry keeps the
original data even if the current selection has changed. A retained voice reader
can pass its own utterance capture with
`runtime.send({ message: text, data: capturedData }, { messageId })`; this leaves
the typed draft and its data untouched. The server must explicitly declare an
allowed `conversationDataSchema`. Data stays untrusted message input and never
supplies authenticated identity, authorization context or native configuration.
With `AssistantFeature`, expose that `json-rest-schema` schema as
`assistant.conversations.conversationDataSchema`; the feature forwards it to both
existing route and action validators. Explicit library composition passes the
same schema to `registerAssistantRoutes` and `createAssistantActions` through
their `conversationDataSchema` option. Without a declared schema, browser data is
not forwarded. The application still checks access to any resource identified by
those fields before using it.

`attachments` and `suggestions` accept their existing shared composable results
directly, or reactive presentation adapters. Upload and suggestion services remain
application-supplied, as described below. Set `questions` to `true` for the
standard retained answer form, or supply its small configuration described below.
Custom question and model presentation adapters remain available; model controls
do not expose a raw engine or credential-selection endpoint. Native goal controls use the runtime's
declared command and budget capabilities. Unsupported controls stay absent.

### Existing bounded-task commands

An application whose assistant already returns one final result from an
authenticated command can use the same `useAssistantConversation` binding with
an explicit `boundedTask`. This mode retains its browser-local request history
and mounted lifetime. It does not acquire a canonical conversation, realtime
subscription, delivery ledger or server transcript.

```js
const binding = useAssistantConversation({
  boundedTask: {
    command: existingCommand, // the actual useCommand owner: run and isRunning
    endpoint: assistantEndpoint,
    scope: () => selectedSessionId.value,
    input: messages => ({ messages: messages.map(({ content, role, table }) => ({ content, role, table })) }),
    result: response => ({ content: response.answer, role: "assistant", sql: response.sql }),
    onResult(response, { message, scope }) {
      // Optional application presentation, using the captured submitted record.
      presentResult(response, { table: message.table, sessionId: scope });
    }
  },
  active: helperAvailable,
  data: () => ({ table: selectedTable.value }),
  presentation: {
    assistantLabel: "Copilot", variant: "task", visible: true,
    placeholder: "Ask about this table…", submitOnEnter: false,
    submitOnModifierEnter: true
  }
});
```

Pass `binding.adapter.value` to `AssistantConversationElement`, retaining product
slots and actions. The binding owns `runtime.value.draft`, ordered `messages`,
`submit()` and `clearHistory()`. History-only clearing preserves the draft; call
it at the application's existing hydration boundary. The command keeps its
normal authenticated HTTP, running state and error feedback. Required command
and input/result mappings are validated; endpoint and scope are explicit.

Submission captures `data` into the user record, appends it and clears the draft
before invoking the command once. It maps a truthy final response only while the
component remains mounted and the captured application scope is still current,
then calls optional `onResult`. Scope is a local presentation fence, not request
authority. Input mapping and the server's existing action schema determine which
fields are sent. Command errors propagate unchanged; a failed request leaves its
local authored row and does not create a receipt or automatic retry. Successful
submission retains the original undefined return value.

`active` gates new submissions. Changing availability or hiding the panel does
not cancel admitted work. Disposal discards late presentation through the same
owner; native cleanup remains with the existing server task. The bounded mode
defaults to modifier-Enter submission and ordinary Enter for a new line. Its
index-derived message keys are display identities, never proof of admission.

## Ownership

| JSKIT owns | The application supplies |
| --- | --- |
| Bubbles, rich text, reasoning groups, long-message expansion, scroll following, composer, delivery controls, working status, suggestions, model and goal controls, file and question UI | Conversation selection, labels, optional presentation and authorized feature services |
| Supplied client binding: draft, loading/error state, delivery, actions, streaming and reconnect | Real conversation identity and endpoint, authenticated host context and application policy |
| Turn grouping, message deduplication, final-answer replacement and history pagination | Storage adapter, authorized scope, transaction/locking implementation, retention, migrations and attachment bytes |
| Native process/connection coordination, shared-runtime reconnect/recovery, Codex JSON-RPC and notification classification, detached-turn completion and OpenCode HTTP/SSE | Authorized connection/account facilities, existing managed execution/environment, permissions, tools and model policy |
| Display of supplied configuration and optional editing controls | Authoritative configuration, permitted changes and server validation |

`AssistantConversationClientElement` and `useAssistantConversation` construct the
generic adapter and retain its state for the conversation. Applications using
these supplied bindings do not implement unused optional adapter areas. A custom
low-level `AssistantConversationElement` adapter instead supplies its own draft,
loading/errors and action implementations through the contract below.

No global store or router is installed by the element. Multiple assistants can
coexist using the supplied binding or custom adapters. The application mounts it
in a pane with a
definite height and `min-height: 0`. The composer does not shrink under transcript
pressure. Bubbles use the application's Vuetify theme colors.

## Client contract

```js
import { AssistantConversationElement } from "@jskit-ai/assistant-core/client/conversation";

const adapter = reactive({
  conversation: {
    turns, working, visible: true, loading, error, scrollKey: conversationId,
    assistantLabel: "Assistant", hasMoreBefore, loadingMore, loadMoreError
  },
  composer: {
    draft, disabled, canSend, pending, canStop, stopDisabled, stopPending,
    placeholder: "Ask a question…", submitLabel: "Send"
  },
  actions: {
    setDraft, submit, stop, loadMore, reload, resend, cancel, edit, openLink,
    updateConfiguration
  }
});
```

Use reactive values or replace the adapter when state changes. Ordinary nested
objects containing refs must be wrapped in `reactive()` so their fields unwrap.
Only `conversation` is required; omit `composer` for a transcript-only view.
Missing optional actions are ignored. Supply `setDraft` and either `delivery` or a custom `submit` when a
composer is present, and `stop` when `canStop` can become true.

| Action | Arguments and responsibility |
| --- | --- |
| `setDraft(text)` | Update the application draft synchronously. |
| `submit({ configuration, attachments })` | Send or steer through the app's normal admission, attachment and delivery path. Use the delivery controller below for pending messages and failures; retain accepted-draft clearing and application admission. The element checks `canSend` before calling. |
| `stop()` | Request cancellation through the backend owner. Report pending state, errors, and what actually stopped; the element checks stop availability. |
| `loadMore({ complete })` | Prepend older turns, then call `complete({ changed })` synchronously after updating reactive state, before yielding to rendering. Call it on failures too; this releases the scroll anchor. Pending reader movement stays tracked if new replies change the transcript height before completion. |
| `reload()` | Refresh authoritative history. |
| `resend(id)`, `cancel(id)`, `edit(id)` | Optional overrides of the shared delivery actions. Keep the stable message identity when retrying. |
| `openLink({ event, href, text })` | Optionally handle app-owned links and call `event.preventDefault()`. Otherwise a validated ordinary link keeps normal browser behavior. |
| `updateConfiguration(value)` | Accept an edited draft configuration; the server remains authoritative. |

`scrollKey` changes when conversation ownership changes, resetting scroll and
expansion state. `followLatestKey` requests following the newest message.
`retainWhenHidden: true` keeps the original transcript scroll node while `visible`
is false and suspends hidden scroll work. It captures a reader's visible turn
before hiding and restores that turn's offset after reopening layout settles;
readers following the latest message still follow new replies. An older-history
load completed while hidden restores its original anchor after reopening. First
open and a changed `scrollKey` still position the conversation at its latest
message. Retained transcripts lay out their message rows without offscreen height
estimates so later materialization cannot move the restored anchor; this opt-in
uses more layout work for long histories. The default is false and retains the
existing remove-and-follow behavior and offscreen layout optimization.
Scrolling upward within 160 CSS pixels of the transcript's top requests older
history through `loadMore`, including touch, wheel and keyboard scrolling.
New replies are followed while the reader is within 48 CSS pixels of the end.
The reader's own upward touch, wheel or keyboard scrolling (Home, Page Up, Arrow
Up, Shift+Space) stops following from its first frame, even within that
distance. Any other movement of the reader away from the end, such as a
scrollbar drag, stops following once the reader is farther than that distance,
so new replies never pull them back. Scrolling back down to the end resumes it.
Only one request runs at a time, and prepending preserves the reading position.
Initial positioning and conversation selection do not fetch older pages.
`loadMoreError` pauses automatic loading; the older-messages button remains
available for an explicit retry. Clear the error when retrying succeeds.
A transcript `error` appears in a compact, content-sized warning above the loaded
messages. It does not replace history, remount the message body, clear a draft or
reset an older-history reader. A failure to receive updates does not establish
that the assistant stopped. While updates are unavailable, the supplied binding
hides its stale working hint without disabling the existing Stop action; a fresh
update restores the hint. `errorReloadable: true` offers **Reload chat** only
inside that warning when the permanent `reloadable` control is off; it emits the
same `reload` action and respects `reloading`. Enable it only when the current
actor may recover that conversation. The supplied runtime binding derives this
from its existing access-denial state; a 401/403 still clears private history and
drafts and offers no error-only Reload. Restore access or sign in through the
application before reopening. A subscription that is still unanswered after
10 s says **Chat is still loading. Waiting for the server; Reload chat to try now.**
(`assistant_subscription_waiting`) through the same error channel, and keeps
waiting: while the socket stays connected it does not unsubscribe or subscribe
again, so the server's work is not abandoned or repeated. The answer replaces the
notice. Only an answer missing after 120 s counts as a transport failure, which
says **Chat updates could not reconnect. Retrying automatically; Reload chat to try
now.** and retains its original error as `cause`; provider errors keep their own
wording. After a transport failure or a 5xx subscription response, the subscription
retries by itself after 1 s, doubling up to 30 s, while the socket stays connected;
Reload, a reconnect or disposal replaces that pending retry. A disconnect ends the
wait without a notice and the next connect subscribes again. Denials (4xx) never retry.

When `runtime.logger` is supplied, subscriptions emit structured
`assistant.conversation.subscription` records containing `stage`, `previousStage`,
`durationMs`, `elapsedMs`, and the server-generated `subscriptionEpoch`. The
conversation identity is included only after opening and authorization succeed;
raw client subscription IDs and rejected conversation inputs are not logged. Stages cover
authentication, action admission, conversation opening, observer attachment,
snapshot reading and acknowledgement. The acknowledgement stage includes
`snapshotTurns` and `snapshotLimit` when available, without message content.
`acknowledgement-sent` records server dispatch, not client receipt. Diagnose the
measured slow stage before changing the existing ten-second loading notice or the
120-second lost-answer deadline.

`reloadable`, `reloading`, `welcomeMessage`, and `variant: "main" | "task"`
control the corresponding transcript presentation. `userMessageFormat` is
`"formatted"` by default; `"plain"` preserves literal user-authored text.

For live speech that has not been admitted, supply
`adapter.conversation.previewMessage = { messageId, text }` (the original
voice capture's `id` is also accepted). The element displays one pending user
message after merging canonical and delivery turns. A matching admitted canonical or
delivery message ID suppresses that preview, so an admitted utterance appears
once. An exact unadmitted canonical user (`receipt: false`) or known failed local
delivery may retain the same bubble as an editable preview; its real status and
error remain unchanged until the host performs an explicit action. The application owns updating or clearing its current capture. Preview
text never enters saved history, the retained runtime's turns or receipt
reconciliation; it cannot acknowledge a pending or uncertain send. Keep it out
of `adapter.conversation.turns`.

An optional `previewMessage.actions` supplies `discard(messageId)` and
`edit(messageId)` with explicit `canDiscard` and `canEdit` booleans. The element
shows X and pencil actions only on its unsent preview bubble; accepted messages
never receive them. Add `editing`, `update(messageId, text)`, `send(messageId)`,
`canSend` and `sending` to reuse the original review textarea inside that same
bubble and its existing action row for Send. An empty editor remains visible.
The host owns identity, admission and current-target guards; the typed draft need
not change. For a known failed voice delivery, explicit Edit may cancel only that
exact failed local entry through the original delivery owner before authoring a
fresh request. Plain Retry preserves its original text and intent. The preview
row replaces the generic failed-action row without concealing the real error.
`user-message-actions` receives `{ message, turn }` inside the existing user
bubble; the assistant's `message-actions` slot remains separate.

A host with both an existing pending utterance and a newer live capture can
project `adapter.conversation.previewMessages` as a read-only, identity-deduplicated
list of those existing descriptors. The singular `previewMessage` contract stays
available; a supplied list owns the displayed previews. Each row binds only its
matching descriptor, so the retained failed bubble keeps its actual error and
recovery controls while newer words stay visible. This list never queues,
submits or stores transcripts. The host disables the newer capture's Edit while
its existing pending editor is occupied, preserving its independent Discard.
Existing runtime presentation options that forward only `previewMessage` do not
implicitly forward this list; supply it on the host's final adapter conversation.

### Message delivery

Use `createAssistantMessageDelivery` from `/client/conversation` (or the
Vue-component-free `/client/conversation-delivery` entry) once per conversation.
Pass it as `adapter.delivery`. The element then handles submission, merges pending messages into the
transcript, shows sending status, reconciles saved receipts, and supplies
Retry, Cancel and Edit without application-specific delivery handlers.

```js
const delivery = createAssistantMessageDelivery({
  async deliver({ messageId, message, ...payload }) {
    const result = await app.sendMessage({ messageId, message, ...payload });
    turns.value = result.turns;
    return result;
  }
});
const adapter = reactive({
  delivery,
  conversation: { turns, visible: true, scrollKey: conversationId },
  composer: { draft, canSend, canStop },
  actions: {
    setDraft: value => { draft.value = value; },
    stop
  }
});
```

Without a custom `actions.submit`, the element captures the draft, configuration
and attached files, clears the submitted draft immediately, and calls
`delivery.send`. Success clears only the accepted attachment IDs. A newer draft
and newer files stay intact; a failure remains beside its message. Set
`composer.payload` to an object for additional captured request fields, such as
an integration ID. `composer.attachmentMessage` optionally replaces the default
"Please review the attached files." text for attachment-only sends. Supplying
`actions.submit` overrides this whole path for application-specific admission
or generated prompts; it still uses the same delivery controller.

`send(payload, options?)` inserts the message synchronously, before invoking
`deliver`. Payloads must be JSON-compatible and are copied at submission. They
require nonempty `message` or `displayAttachments`; optional `displayMessage` and
`displayAttachments` control the visible bubble. Additional fields travel to
`deliver` unchanged. Include settings and attachment IDs in the payload so a
retry retains the original request even if the composer settings later change. Each send creates a stable `messageId`, or
the application may supply one in options. `false`, `{ ok: false, error }`, or
a thrown error retain a failed entry. Exceptions are rethrown after recording
the visible failure. Undelivered bubbles use a neutral fill, dashed outline and
Pending label. A failed bubble has an error outline, its error and Retry action.
Queued bubbles keep their supplied order while awaiting receipts, even when an
earlier message receives a later native timestamp. Confirmed history retains
its chronological ordering.
Success removes the pending treatment but retains the bubble until authoritative
history contains its `user.messageId`, so it cannot flicker away before history
arrives. Older histories without IDs can match by text and timestamp.

A host that saves an authored row before native admission must project
`user.receipt: false` on that row until it has exact admission evidence. This
transient read/patch qualifier keeps one visible bubble with its pending or
uncertain delivery state; it cannot settle a receipt race or discard a restored
request. Omission preserves the normal accepted authored-row contract. Keep the
qualifier out of persisted history, prompt history and message fingerprints.
An explicit successful delivery or exact receipt inspection can still accept
the request. A failed native read remains unknown; it must never trigger replay.
An error or unsuccessful response with `status: "uncertain"` retains the delivery
for inspection, and `send` continues to refuse that uncertain message ID.

For native-agent steering, set `composer.queueWhileSending: true` to accept more
text messages while delivery is outstanding. Custom composers call
`send(payload, { queue: true })`. Each message appears immediately and keeps its
own captured payload and ID; transports run in submission order. `state.sending`
stays true until all queued deliveries settle. A failed message remains retryable
while later messages continue; `resend(id, { queue: true })` queues that exact retry.
`turns(saved)` keeps a failed message at its own send time among the saved turns,
so newer history and the working indicator follow it; pending and uncertain
messages stay after the saved history.
An in-flight or queued message ID cannot be submitted again. The default still
allows only one pending submission. The shared composer does not queue another
message with attachments while an earlier delivery is pending.

Retry keeps the same payload and message ID; the backend must deduplicate that
ID. Edit moves failed text into the composer while preserving a newer draft;
Cancel never removes a message on the browser's own authority. `cancel(id)`
marks a pending, uncertain or failed entry `cancelling` (shown as
Cancelling…, with Retry and Edit hidden), and a queued entry cancelled while
it waits is never delivered. The caller removes it with `remove(id)` once its
server agrees, or calls `cancelFailed(id, error)` to keep it with Cancel again
(by default "Couldn't reach the server — Cancel again"). The runtime's
`cancelMessage(id)` does all of this: it aborts that message's unsent request
and running delivery check, calls the server's delivery cancel, removes the
message on agreement and reloads. A cancel that could not reach the server is
retried on the next snapshot after reconnecting, including after a page reload
with `draftStorage`. A cancel the server refused keeps its refusal: no snapshot
sends it again, only the person's next Cancel or that page reload. Without an
application `cancel` action, the element removes only a failed message.
Retry leaves the current draft untouched. Attachment bytes and removal on
acceptance remain with the application's attachment owner.

`state.sending`, `state.messages`, `turns(savedTurns)`, `reconcile(savedTurns)`,
`find(id)`, `remove(id)`, `resend(id)`, `edit(id, draft)` and `cancel(id)` are
available for custom composers and application admission policies. `edit`
returns the merged draft or `null` when unavailable. An application may override
`adapter.actions.resend/cancel/edit`; those actions take precedence.
`send` also accepts per-call `deliver` and `isCurrent` for retained application
owners. Call `reset()` when that controller's conversation retires; late results
cannot change a replacement conversation, and queued messages cannot send there.
Rendering alone does not retire state. The queue is in memory; applications own
any persistence needed to retain unsent messages across a browser reload.
Transport promises should settle on admission, not after the full AI answer;
streaming and provider execution remain separately observable application work.

For canonical receipt observation, supply reactive `receiptTurns` and
`uncertainOnError: true`. Unknown transport failures then retain an uncertain
entry for inspection; they expose Retry (the delivery check) and, with
`cancellableDelivery`, Cancel, which stays enabled while the check runs. The
runtime binding sets `cancellableDelivery`, because its server always accepts
a delivery cancel. Explicit
pre-admission rejection can still return `{ ok: false, error }`. Use `accept(id)`
only after the backend confirms admission. `restoreUncertain(request, savedTurns)`
restores the public pending request without sending it again.

The optional `send(..., { onAccepted })` callback acknowledges a captured UI
attachment queue. HTTP acceptance, matching canonical reconciliation and explicit
`accept(id)` notify it once. Retry retains the original callback and payload.
The callback stays private in memory; it is absent from messages, serialized
payloads and persisted receipts. An acknowledgement callback must report its own
UI errors without reversing accepted delivery. A full browser reload still needs
the application's existing saved-draft attachment state.

### Turns and messages

```js
{
  turnId: "stable-app-turn-id",
  user: { messageId: "request-id", role: "user", text: "Hello", at: "2026-01-01T00:00:00Z", attachments: [] },
  assistant: { messageId: "reply-id", role: "assistant", text: "Hello back", at: "2026-01-01T00:00:01Z" },
  messages: [/* ordered user, thinking, commentary and assistant messages */],
  pending: false,
  metadata: { /* application data */ }
}
```

`system` is an optional status message. Without `messages`, the transcript uses
the turn's `thinking`, `commentary`, and `assistant` fields. Keep IDs stable across
updates and pagination. The UI never uses provider-internal turn IDs to decide
application ownership. An optimistic turn can carry
`optimistic: { id, status: "failed", error }`.

Supply `assistantLabel` and optional `assistantDetails` on a turn to retain its
answering identity when the conversation's current assistant changes. A message
can override either field. The transcript displays the supplied details on name
hover; otherwise it uses the conversation label. The application owns saving
and formatting these values.

Reasoning is grouped by adjacency in the displayed message sequence, across
storage rows. A user message, commentary, answer or system message separates
groups. Provider turn and conversation IDs do not define progress groups.
This also groups older saved history without rewriting it.

Supply `conversation.working` from the application's current execution state,
including assistant-only continuation. While working, the trailing reasoning
group previews its latest two summaries (`progressPreviewLimit` changes this).
Set `preview: false` on a thinking message to retain it in expanded progress while
excluding it from the live preview. Later detail messages do not displace the
latest eligible update, and a group containing only details still has an expand control.
The Codex history adapter preserves explicit final phases. For providers that omit
phases, only the trailing assistant response of a settled turn is treated as final;
earlier updates separated by reasoning or tools are excluded from final replies.
Other groups start collapsed. Explicit expansion survives new summaries and
history loading; changing `scrollKey` resets it. When `working` is omitted, the
element uses `composer.canStop` or a turn's `pending` for existing adapters.

For an existing flat history, import `conversationTurnsFromMessages` from
`@jskit-ai/assistant-core/shared/conversation`. It groups ordered messages,
retains application fields, converts `progressUpdates` into reasoning, and
recognizes `starting`, `inProgress`, `interrupted`, and `failed` statuses.
Messages require `text`; applications map names such as `content` explicitly.

### Configuration and slots

```vue
<AssistantConversationElement
  :adapter="adapter"
  :configuration="configuration"
  configuration-mode="hidden"
/>
```

`hidden` hides configuration controls while still passing the supplied object to
`submit`. `readonly` displays disabled controls. `editable` calls
`updateConfiguration`. `configurationFields` supplies optional select fields:
`[{ name, label, items }]`. The `configuration` slot can replace those controls;
it receives `{ configuration, disabled, update }`. Pending sends disable edits.
Hiding or disabling controls does **not** authorize backend configuration. The
server must choose or validate model, tool and permission settings itself.

Other slots:

| Slot | Scope / use |
| --- | --- |
| `welcome` | Application welcome content and suggested requests, shown when `welcomeMessage` is nonempty |
| `attachments` | `{ items, message }`; app-owned downloads/previews and access checks |
| `message-actions` | `{ message, turn }`; integration approvals, SQL actions or other app behavior |
| `system-message` | `{ message }`; status/repair actions |
| `activity` | `{ activity }`; replace the working indicator; accessible status text stays available |
| `hints` | `{ adapter }`; replace the entire support row, including default working status and suggestions |
| `composer` | `{ adapter }`; replace the composer while keeping the shared transcript |
| `input-start`, `composer-tools` | `{ adapter }`; app-owned input adornments and tools |
| `composer-feedback` | `{ adapter }`; action feedback after Send/Stop, wrapping below the controls in a narrow pane |

The element exposes `focus()`, `submit()`, and `stop()`. Focus it only when the
application intentionally opens or activates the conversation, not on each
stream or state update. Closing the element does not cancel work by itself;
the adapter owner must decide whether to cancel, retain, or detach its operation.
For an editor-owned proposal with no cancellation endpoint, omit `canStop`. Keep
`disabled: false` while running and make `canSend` reflect actual availability.

An application may leave `canSend` true for an empty draft when its submit action
needs to show prerequisite guidance beside the button; validation remains owned
by that action. Keep domain validation or proposal controls in the documented
slots, and keep the editor conversation out of unrelated assistant history.
Compact composer density keeps the action targets at least 48px tall even in a
narrow rail on a desktop screen. Give action feedback a wrapping flex basis so
it fits beside the buttons when space permits and below them otherwise.

`AssistantTranscript`, `AssistantPromptInput`, `AssistantComposerActions`, and
`AssistantProgress` are exported separately for compositions with retained
drafts or app-managed uploads. `AssistantPromptInput` accepts `attachmentState`
and an `attachments` slot; it never uploads or deletes files. Its exposed methods
are `focus()`, `preserveHeightForNextModelValue()` and `queueResizeTextarea()`;
`inputElement` exposes the textarea for app-owned editing operations.

### Optional avatar

Supply the `avatar` slot to add artwork fixed at the chat's upper right. It stays
outside the transcript's scroll container; chat text scrolls behind the artwork
and controls. It creates no side gutter or text wrapping. With no
slot, the text-only layout has no avatar region or visibility control and requires no
voice package or speech service. The application supplies artwork and any
animation; the element does not acquire audio or another conversation.

While the transcript has an `error`, the avatar and its controls temporarily
occupy space above the transcript instead of floating over the warning. This
keeps the warning text and **Reload chat** reachable at narrow widths, including
with hidden artwork and retained controls. The warning stacks its text and
recovery button. The loaded message body and draft remain mounted; this layout
temporarily leaves less height for history. Clearing the error restores the
floating layout without changing the requested avatar size.

The error row reserves its full text and recovery-button height. If a short
conversation cannot fit the avatar, warning and composer together, the error
layout scrolls vertically to keep those controls reachable; the retained message
body keeps its separate scroll owner. Normal layout returns when the error clears.

```vue
<AssistantConversationElement :adapter="adapter" v-model:avatar-size="avatarSize">
  <template #avatar><SupportAvatar /></template>
</AssistantConversationElement>
```

`avatarSize` is a controlled preference: `hidden`, `compact`, `standard`, or
`large`, requesting 0, 96, 112, or 176 CSS pixels of artwork. Its default is
`compact`. The anonymous avatar icon at the chat's upper right shows the avatar;
the expanded round minus icon at the end of the avatar controls row hides it
(accessible label **Minimise avatar**). The collapsed **Show avatar** icon remains
at the chat's upper right and remains clickable above the transcript's reload
control. Both controls emit
`update:avatarSize`; keep that
value in the application's existing preference owner if it should be remembered.
Show restores the last visible size, or Compact if none has been selected.
There is no size menu. Hosts can still supply any supported controlled preset.
The overlay is transparent, so transcript text shows behind the supplied artwork
rather than an opaque panel.
Changing visibility does not change the input or composer button layout.

The optional `avatar-tools` slot receives the same `{ size, height }` scope and
places application-supplied controls below the artwork, outside the composer,
immediately before the element's round minimise control in the same compact row.
Its content stays mounted while Hidden conceals the presentation with `v-show`,
so a local controls target can retain its identity. Keep required review,
recovery and active-capture controls visible outside the hidden presentation.
The always-visible `avatar-control` slot receives `{ size, height }` beside
Show/Hide. An application can use it for a collapsed active-mic
indicator or control without placing voice state in the conversation element.
The element supplies no audio session or control actions.
The optional `avatar-thumbnail` slot receives the same scope and replaces the
collapsed **Show avatar** button's anonymous icon with application artwork, such
as a still miniature of the avatar about 28 pixels across. The button's round
32-pixel disc clips it to a circle; its label, title and 44-pixel target stay
the same. Without the slot the button shows the anonymous icon.

The effective artwork height uses the conversation container's actual remaining
space after its composer, feedback, support and other controls, leaving a target
of 120 pixels for the transcript. Artwork shrinks before the input is displaced.
An unusually short container or a large custom composer still needs sufficient
host-provided height for its essential controls. Temporary clamping never emits
a preference change; enlarging the container restores the requested size.
The slot receives `{ size, height }`, where `size` is the requested preset and
`height` is the effective artwork height. Size artwork to fit that region.

`AssistantConversationClientElement` forwards all three avatar slots and
`v-model:avatar-size`. Its slots also receive the existing retained `runtime`.
Changing the preference does not acquire a new runtime, change the transcript,
clear the draft, or deliberately move focus. The transcript retains its normal
scroll-following behavior; application visibility and focus policies remain
separate concerns.

## Optional shared capabilities

All capabilities below are optional. Omit their adapter field to leave them off.
They work in the aggregate element and as separately exported components; a hosted
editor can use the same components with its native transport and project policy.
Configuration UI never grants backend permissions.

### Working status and suggestions

The default support row immediately shows “Assistant is working…” when
`conversation.working` is true (or the fallback above), “Sending to assistant…” during
admission, and “Stopping…” while `stopPending`. Supply
`adapter.activity = { label, animated: true }` to choose the text, or use the
`activity` slot to replace its visual content. An empty label suppresses it.
`AssistantComposerSupport` is the standalone presentation component. It keeps
its status row stable and honors reduced-motion preferences.

```js
import { useAssistantSuggestions } from "@jskit-ai/assistant-core/client/conversation-suggestions";
const suggestions = reactive(useAssistantSuggestions({
  active: () => !busy.value,
  requestKey: () => conversationId.value,
  draft,
  configuration: () => ({ integrationId: "suggestions", style: suggestionStyle.value }),
  generate: ({ draft, configuration, signal }) => app.suggest({ draft, configuration, signal }),
  onSelect: prompt => { draft.value = prompt; },
  debounceMs: 5_000,
  minIntervalMs: 30_000
}));
adapter.suggestions = suggestions;
```

`generate` returns `[{ label, prompt }]`; count is application-defined. It may
use a different agent, model, prompt and tools from chat. Configuration must be
JSON-compatible and contain no secrets. The server authorizes and validates it.
Changing scope, draft, configuration or eligibility aborts and invalidates old
requests. Disposal cancels requests; late results are ignored. `items`, `loading`,
`preview`, `visible`, `error`, and `composerFocused` are reactive. `focus`, `blur`,
`previewSuggestion`, `select`, and `dismiss` drive the shared interaction.
`debounceMs` defaults to 750 and `minIntervalMs` defaults to zero; applications
can set both limits as above. The minimum interval is measured between generation
starts and survives cancellation or eligibility changes within that instance.
Unchanged input does not poll. Focus never clears dismissal or starts a request;
a changed draft or scope can make suggestions eligible again.
Selection edits the draft; submission remains explicit. The standalone example
includes a separate suggestion integration and server prompt.

For the supplied client element, bind that same owner to the exposed canonical
target. `app.suggest` below is the application's authorized suggestion operation,
separate from ordinary conversation send:

```js
const conversation = ref(null);
const target = computed(() => conversation.value?.runtime || null);
const suggestions = useAssistantSuggestions({
  active: () => target.value?.available.value === true &&
    target.value.snapshot.value?.status === "ready",
  requestKey: () => target.value?.identity || null,
  draft: () => target.value?.draft.value || "",
  configuration: () => ({ integrationId: "suggestions" }),
  generate(input) {
    return app.suggest({ ...input, conversationId: target.value.identity.conversationId });
  },
  onSelect(prompt) {
    if (!target.value?.available.value) return false;
    target.value.draft.value = prompt;
    return true;
  }
});
```

Include the host's suggestion policy and visible-reader state in `active`.
The complete identity in `requestKey` invalidates prior actors and targets;
changing a suggestion model in `configuration` affects only that generator.
The host operation derives its authenticated actor and checks the conversation
itself. When a view closes while voice retains its draft, disable that view's
suggestion owner; late results are discarded by the existing composable.

### Models and application configuration

Use `adapter.models` for `AssistantModelControl`:

```js
{
  enabled: true,
  providerRows: [{ id: "application", label: "Application AI" }],
  modelProviderId: "application",
  modelRows: [{ id: "quick", label: "Quick answers" }], modelId: "quick",
  variantRows: [], variantId: "", // optional thinking/effort choices
  selectionSummary: "Quick answers", buttonTitle: "Choose AI",
  changesDisabled: false, saving: false, canSave: true,
  catalogLoading: false, catalogError: "",
  selectProvider(id), selectModel(id), selectVariant(id), apply(), reload()
}
```

Selections edit application draft configuration. `apply()` saves it and closes
the chooser unless it resolves `false`. The app handles errors and sets `saving`
and `changesDisabled`, and includes its admission rules in `canSave`. More than
six model choices get searchable selection.
The canonical element's `models` prop and `useAssistantConversation({ models })`
accept the same owner with plain fields, refs or computed fields. Its controls
are shown only while the canonical target is available. The application keeps
the actor-scoped catalogue, draft selection and authorized apply/reload callbacks;
the binding does not copy those settings or send native configuration.

An application with its own existing model dialog can put its launcher in
`composer-tools` and keep that dialog's selection and save callback. This preserves
the standard composer and delivery controls while retaining application-specific
catalogue and access policy.
The standalone component additionally provides `before-choices`, `model-note`,
`provider-controls`, and `footer` slots for account-specific controls. The
aggregate's `configurationMode` applies to its separate custom configuration
fields; disable or omit `models` independently when supplying fixed agent settings.

### Goals

`adapter.goal` uses this contract:

```js
{
  enabled: true, pending: false, stopPending: false, error: "",
  goal: { objective: "Finish the report", status: "active",
    elapsedSeconds: 120, sampledAt: Date.now() },
  set({ objective, tokenBudget }), pause(), resume()
}
```

`goal` is null before creation. `set` receives an optional positive integer token
budget only when supplied by the user. Callbacks update authoritative state and
surface failures in `error`; return `false` on unsuccessful creation. The shared
`AssistantGoalControl` owns the form and presentation, not a scheduler or goal
storage. Supported statuses are `active`, `paused`, `blocked`, `usageLimited`,
`budgetLimited`, and `complete`. The UI offers creation only without an unfinished
goal and offers Pause/Resume only for their applicable statuses. Its menu closes
after a successful Start or Cancel and stays open after Pause and Resume. `pending`
disables Set and Resume; `stopPending` disables Pause and Cancel, which the
supplied binding never blocks on message sending or unknown delivery.

An active goal flashes red; a paused goal, and one stopped at its AI account's
limit, stays orange. `elapsedSeconds` is the
accumulated **active running time**, and `sampledAt` is its sample time in epoch
**milliseconds**. The UI adds time only while active. Omit elapsed time if the
backend cannot supply it truthfully. Only an active goal's chip shows its clock;
a `paused`, `blocked`, `usageLimited` or `budgetLimited` goal's chip shows its
status label (for example "Goal paused") instead, and its details keep the
elapsed time. Every chip label is a few words; why the goal stopped, until when
and what to do are in its details. A `usageLimited` goal stopped at its AI
account's limit: its chip reads "Goal paused: usage limit", or "Goal paused: no
credit" with `outOfCredit: true`. Its details say what happened and, from an
optional `resetsAt` (epoch **seconds**), when the limit resets ("The AI account
reached its usage limit, which resets at 05:00", with the day when the reset is
not today), that the goal does not continue by itself and what to do (top up or
switch AI account when out of credit), and offer Resume and Cancel, and Pause
when `pauseBlocked` is set. In a narrow conversation pane the clock hides and a
long label ends in an ellipsis; the light stays visible and details retain the
time and full label. Reduced motion uses
a steady red light. Pause follows the command's declared behavior:
`pauseInterruptsTurn: true` means it stops the current turn and keeps the goal;
otherwise it prevents further automatic turns while Stop interrupts current work.
Likewise, `cancelInterruptsTurn` determines whether Cancel stops current work while
clearing the goal. The supplied client binding derives these fields and supported
callbacks from runtime capabilities; applications using it need no custom goal
adapter. For a low-level adapter, omit `goal` or use `enabled: false` when goals
are unsupported. The supplied binding hides unsupported controls automatically.

Claude Pause retains the objective and native identity in the existing conversation
binding before interrupting execution. It sends nothing to Claude, so it works when
the account is out of credit. When another message starts a process, the
native owner clears the restored checker with Claude's local command (no model
request) and requires its exact successful receipt before admitting user input.
Ordinary messages and process restart keep the goal paused. Only that retained
Pause reads `paused`: a Claude goal whose turn ended any other way (an interrupt,
a process restart) keeps its checker armed, so the next turn continues it and it
reads `active`. When Claude's own history ends the goal's turn with its usage-limit
message, the goal reads `usageLimited` with that message's `resetsAt`; its
credit-balance message reads `usageLimited` with `outOfCredit: true`. A later
answer returns it to `active`. Hosts that restart goals must not resume a waiting
goal: Resume after the reset stays the person's choice. Explicit Resume reinstalls the objective;
Cancel removes the retained goal. A failed native clear leaves the new message
unsent and retains Pause for recovery. Hosts supplying their own Claude store must
round-trip the optional `pausedGoal` field with the existing conversation state.

The supplied binding owns goal reads, command state and message receipts. It
refreshes on goal events and reconnect, with a 30-second passive
read deadline and no goal poll. Passive failures remain local to the control.
An explicit `goal: true` option also enables reads when an application's retained
goal may belong to a different target from its visible conversation. Such an
authorized facade can return `{ status, goal, target: { segmentId, capabilities },
routing?, error? }` from its existing goal read. An optional `error` explains a
recoverable host condition while the available goal and its controls remain
usable; a subsequent successful read clears that message when the host clears it. The target and declared goal capabilities
must come from that same native read; the client does not infer an engine or
reconstruct native expectations. Standalone goal reads still return a goal or
null. An object-valued `goal` presentation adapter remains supported.

Custom product presentation can use the retained runtime's `goalView`,
`goalState`, `goalLoadError`, `changeGoal` and `refreshGoal` instead of creating
another remote resource. New commands capture that view's target and goal ID.
A failed message command keeps its original UUID and request for explicit retry;
unknown delivery is inspected, never automatically resent. When inspection confirms
the same goal request was accepted, its stale command error clears without
creating another goal. Unknown delivery keeps its recovery error.

### Files

```js
import { useAssistantAttachments } from "@jskit-ai/assistant-core/client/conversation-attachments";
adapter.attachments = reactive(useAssistantAttachments({
  sessionId: () => uploadScope.value,
  maxBytes: 100_000_000, maxItems: 10, uploadConcurrency: 2,
  uploadAttachment: (scope, file, { signal, onProgress }) => app.upload(scope, file, { signal, onProgress }),
  deleteAttachment: (scope, attachmentId) => app.deleteUpload(scope, attachmentId)
}));
```

`sessionId` is an opaque application upload scope, such as a conversation or
session identifier. It does not require a hosted editor. The application owns routes,
authentication, storage, limits, inspection, retention and provider file access.
An upload returns `{ attachmentId, fileName, size }` with optional `reference` and
application fields. Progress reports use `{ loaded, total }`. The controller
owns queueing, concurrent uploads, cancellation, retries, stale-response cleanup,
drag/drop/paste and scope disposal. `queueItems`, `attachments`, `canSubmit`,
`canAddFiles`, `dragActive`, and `status` feed the aggregate. Uploads block Send
until resolved; typing stays available. The UI defaults to ten files and 100 MB
per file; the server must enforce its own limits. Configured limits that are exact
multiples of 1 MiB display in MiB; other limits display in decimal MB.

After acknowledged delivery, call
`clearAttachments({ accepted: true, attachmentIds })` with that submission's
IDs. It removes only those queue entries and preserves accepted files. To abandon
uploads, use `accepted: false`. Scope changes/disposal abandon unsent uploads;
the app's deletion endpoint must preserve files already accepted by a message,
including when a browser loses the acknowledgement. Never infer acceptance from
an HTTP request merely starting.

The supplied canonical client captures the attachment owner and submitted IDs.
It acknowledges only those IDs when HTTP, canonical history or explicit delivery
inspection confirms acceptance, preserving newer ready and uploading files.
Uncertain delivery retains its selected receipts until confirmation. Only IDs
are sent to the conversation API; attachment-only requests preserve empty
authored text. The runtime's attachment capability and unresolved upload state
gate submission. A disabled Send leaves ordinary textarea editing, including
newlines, available.

Upload scopes must track authenticated user, workspace and conversation changes.
Use the application's saved-draft retention when uploaded files must survive a
view closing or a browser reload. The binding's acknowledgement never calls
delete or abandon; those remain the upload owner's explicit policy.

The shared `AssistantAttachmentQueue`, `AssistantMessageAttachments` and
`AssistantAttachmentPreview` provide queue, sent-file list and preview UI.
Set `adapter.attachments.open(receipt)` for queue preview. Sent-file rendering
is available by default; use the `attachments` slot with
`AssistantMessageAttachments :preview-enabled="true" @preview="openFile"`
to enable your authorized download flow. `AssistantAttachmentPreview` receives
`attachment`, an authorized `downloadUrl`, optional image `previewUrl`, and emits
`close`. It never invents URLs or grants access to a path. A favourite-files
picker, screenshot producer or project file browser remains an application tool.

### Questions

Set `questions` on `AssistantConversationClientElement`, or pass
`questions: true` to `useAssistantConversation`, to enable ordinary chat answer
fields. The retained conversation offers the newest questions the AI asked since
the person's last message: it starts at the latest authorized completed reply,
offers nothing while that reply is in progress, reads back over that reply and
the AI's earlier replies and commentary, at most ten of them, and stops at a
subsequent user message. A short message the AI adds after its questions, such
as "I'll start once you've answered", therefore keeps the form. It owns the
answers, choice, dismissal and submitted-form state; no application selector or
reset watcher is needed.

```vue
<AssistantConversationClientElement :conversation-id="conversationId" questions />
```

The standard form requires all numbered answers, appends optional composer
context and sends one ordinary message through the same delivery entry. Choosing
a suggested-answer chip waits for Send and uses that choice's submitted value.
**Answer normally instead** keeps the draft. Submitted forms hide while delivery
is pending; retries keep the original formatted answer, and uncertain delivery
uses **Retry**.

Mirrored standard elements for the same target share the form. Answers and
dismissal survive a text panel closing while voice retains that conversation.
A different target or authenticated actor has separate state, even when the
question text is identical. Loss of authorized availability clears the form.

An optional `extraChoice` adds a product-specific fallback option to each select;
matching values are not duplicated. No extra option is added by default:

```vue
<AssistantConversationClientElement
  :conversation-id="conversationId"
  :questions="{ extraChoice: { label: 'I am not sure', value: 'I am not sure' } }"
/>
```

Use the same question configuration for mirrored views. The first active
standard reader supplies the shared optional choice policy. Setting `questions`
to `false` or omitting it hides that view's question controls.

For custom presentation, the same prop accepts an explicit question owner or the
existing question adapter. `useAssistantQuestions` from
`/client/conversation-questions` supplies the extracted answer state to a custom
composer. Supply its authorized completed message and optional `extraChoice`;
`latestAssistantQuestionsAwaitingUserReply(conversationLog, { lookback })` from
`/shared/conversation` implements the standard message selection, with
`lookback` (the most AI messages it reads) defaulting to 10. A server that must
know whether the AI is waiting for an answer can read the same message from its
saved turns. `latestAssistantMessageAwaitingUserReply` returns the latest
completed reply itself, questions or not. A custom owner remains responsible for
its message source and scope resets.

`AssistantQuestionInputs` renders numbered question fields and suggested-answer
chips. Pass `questions`, optional `selectItems` keyed by question name, `choices`,
`v-model:answers`, and `v-model:choice`; handle `dismiss`. Questions contain
`{ name, number, label, choices }`; choices use `{ value, label, selectLabel }`.
The aggregate accepts the same fields under `adapter.questions`, with
`setAnswers`, `setChoice`, and `dismiss` callbacks. Existing question parsers and
submission formatters are exported from `/shared/conversation`.

For a custom composer, `capture(draft)` returns `{ message, questionText }` without
changing state. Keep the existing complete-answer and application admission
checks, then call `markSubmitted(questionText)` at local submission and deliver
the captured message through the normal action. `reset()` clears local question
state. Native permission prompts and tool responses retain their separate
authorized owners; these prose fields introduce no answer endpoint.

### Incremental answers

Replace the same message's `text` as chunks arrive, keeping its identity stable
and the turn pending until completion. The shared renderer follows new output
only when the user is already following the latest message; it preserves typing,
selection and a reader's position in older history. Final text replaces the
provisional answer. The ready-made runtime performs this mapping automatically.

## Backend storage contract

```js
import {
  createConversationTranscript, createMemoryConversationStorage
} from "@jskit-ai/assistant-core/server/conversation";

const transcript = createConversationTranscript({ storage: createMemoryConversationStorage() });
await transcript.writeConversationUserMessage(scope, { messageId: requestId, text });
const { conversationLog, pagination } = await transcript.readConversationLogPage(scope, { limit: 20 });
```

The memory adapter is explicitly transient. For a single-process application,
use the supplied file adapter with an application-owned private directory:

```js
import { createFileConversationStorage } from "@jskit-ai/assistant-core/server/conversation";

const storage = createFileConversationStorage({ directory: "/var/lib/my-app/conversations" });
const transcript = createConversationTranscript({ storage });
```

Share one adapter instance across the application's conversations. It serializes
writes per scope, flushes a replacement file before publishing it atomically,
and retains messages across application restarts. Saved files use mode `0600`;
a newly created directory uses `0700`. Existing directory permissions remain
the operator's responsibility. Scopes are hashed into filenames and checked
against each saved document. JSON-compatible message metadata and attachment
descriptors are stored; attachment bytes remain application-owned.

Damaged JSON or an unsupported format causes an explicit error and is never
silently replaced with an empty conversation. Back up this directory with the
application's attachment data. This adapter is for one writer process: use an
application database or another adapter with cross-process transactions when
multiple servers write the same conversations.

Applications may supply SQL, filesystem, document-store, or other storage.
JSKIT does not choose the directory or create database tables. The storage
object implements:

```js
{
  read(scope, async transaction => result),
  write(scope, async transaction => result)
}
```

`scope` is opaque to the transcript service. The **server application** derives
it from the authenticated actor, workspace and conversation. Never pass a
client-supplied scope directly into storage. Apply the same authorization to
history, sends, stops, deletion and attachment reads. The memory reference
adapter requires a nonempty string; other adapters may use structured scopes.

Each callback receives these asynchronous operations. `listTurnIds`, `readTurn`,
`nextTurnId`, `hasMessage`, `appendMessage` and `replaceAssistant` serve the
transcript service. `createConversationRuntime()` also requires the metadata
operations, `readTurnsAfter` and the summary operations. Rows marked Optional are
optional for both:

| Transaction operation | Contract |
| --- | --- |
| `listTurnIds()` | Stable IDs in oldest-to-newest order; include all stored turns. |
| `readTurn(id)` | Detached turn snapshot in the client model above, or null if absent. |
| `listTurnFacts()` | Optional. For every turn `listTurnIds()` lists, in that order, `{ turnId, roles, hasMessages, completedEnvelope }` as `readTurn` would give them, read without copying any turn: `roles` names which of `system`, `user` and `assistant` the turn holds, in that order; `hasMessages` whether it holds any message; `completedEnvelope` whether its `metadata.runtime` has `origin: "application"` and `completedEnvelope: true`. A write's own uncommitted changes are included. With it, a presentation or `pageUnit: "messages"` page reads only the turns it returns; without it, such a page reads every turn. |
| `nextTurnId()` | Allocate an ID after the current tail under the write lock. |
| `hasMessage(messageId)` | Check uniqueness across the whole scoped conversation. |
| `findMessageTurnId(messageId)` | Optional. The turn ID holding that message, or an empty string; lets identity lookups avoid reading every turn. |
| `appendMessage(turnId, message)` | Save `{ role, text, messageId, at }` and any supplied `attachments`, `origin` and `turnMetadata`; user or application messages may start turns. |
| `replaceAssistant(turnId, message)` | Idempotently replace the final answer for that exact turn, preserving its existing timestamp/identity. |
| `readMetadata()` | Detached conversation metadata object; return `{}` for an empty scope. |
| `writeMetadata(value)` | Replace conversation metadata within this transaction, committing atomically with its turn/message changes. |
| `updateTurnMetadata(turnId, patch)` | Shallow-merge a detached patch into an existing turn's metadata; preserve unrelated keys and reject absent turns. |
| `readTurnsAfter(turnId)` | Detached snapshots of the turns after that turn, oldest first, as `readTurn` returns them; `""` reads every turn. Reject an absent turn. |
| `readRevision()` | Optional, with `readChangesAfter`. The conversation's revision: a whole number that each write changing a turn raises by one, a write's own changes included. |
| `readChangesAfter(revision)` | Optional, with `readRevision`. `{ revision, turns }`: the revision now and the turns a write changed after `revision` (`-1` is every turn), in `listTurnIds()` order, with their revision stamps (below). With both, a native engine's send reads only what changed since its last delivery; without them, each send reads the whole transcript. |
| `readSummary()` | The API compaction summary `{ text, throughTurnId }` (the last turn it covers), detached, or null. |
| `writeSummary({ text, throughTurnId })` | Replace that summary within this transaction; reject empty text or an absent turn. Messages are never deleted. |

`write` serializes mutations for the same scope, including duplicate checks and
ID allocation. A successful return means the write is durable for that adapter.
Database adapters should use a transaction; filesystem adapters must publish
the message only after its attachment references and metadata are recoverable.
Errors reject the operation and must remain visible to the caller. Do not
acknowledge a failed save. A failed runtime transaction must leave both transcript
and metadata unchanged; serializing independently durable file writes is insufficient.
Reads must not expose mutable backing objects.
Use storage-level locks or transactions when several processes share storage;
an in-process promise queue alone does not provide that guarantee.

`readConversationLog(scope, { afterTurnId })` reads only the turns after that turn,
through the transaction's `readTurnsAfter`.

`createConversationStorage()` keeps the revisions, so the memory, file and
assistant-runtime SQL storages have both reads. Its stamps live in the saved
record: a message a write adds or changes keeps `transcriptRevision: { added,
changed }`, a turn whose metadata it changes keeps `metadata.transcriptRevision`,
and the replies `replaceAssistant` drops are kept as `transcriptRemovals` on the
reply that stays. An adapter saves them as it saves a message's other fields and a
turn's metadata, and `readTurn` returns none of them. A message written to the
backing store around the storage, such as a row inserted directly, has no stamps:
it counts as written before every delivery, so an engine returning to the
conversation is not told of it.

The service exposes `readConversationLog`, `readConversationLogPage`,
`conversationMessageIdExists`, `writeConversationUserMessage`,
`writeConversationAssistantMessage`, `writeConversationThinkingMessage`,
`writeConversationCommentaryMessage`, `writeConversationSystemMessage`, and
`upsertConversationAssistantMessage`. Blank messages and duplicate nonempty
message IDs return null. A caller must not interpret a duplicate as permission
to execute a provider turn again. Provider delivery can be uncertain even when
storage succeeded; the app owns its durable admission/reconciliation policy.

User and system messages open turns. Assistant/reasoning/commentary messages
attach to the last unanswered user turn when one exists. Activity can specify
`requireOpenTurn: true`. Final-answer replacement targets an explicit `turnId`.
User metadata and attachment descriptors are supplied to storage unchanged;
their schema, bytes, access controls, retention, cleanup, export and deletion
belong to the app. Never put provider credentials in transcript metadata.

Pagination takes `{ beforeTurnId, limit }`. `limit` is capped at 100; zero means
all turns. An unknown cursor reads the newest page. Results contain oldest-first
`conversationLog` and `pagination`, including `hasMoreBefore`,
`nextBeforeTurnId`, `oldestTurnId`, `newestTurnId`, and `totalTurnCount`.

Run the reusable adapter checks against an isolated fixture:

```js
import { verifyConversationStorageContract } from "@jskit-ai/assistant-core/testing/conversation-storage";
await verifyConversationStorageContract(storage, { runtime: true });
```

Those checks cover scoped isolation, concurrent duplicate writes, stable
ordering, pagination, final replacement, attachments and detached reads, and,
for a transaction that offers `listTurnFacts()`, that its facts agree with
`readTurn` for every turn, inside a rolled-back write too when `runtime: true`.
With `runtime: true`, a storage that keeps revisions is checked too: a write
that changes a turn takes the next revision, one that changes nothing or fails
keeps it, inside the write as after it, and `readChangesAfter` returns exactly
the changed turns with the stamps saved. An
adapter selected with `runtime: true` also checks all metadata operations, scope
isolation, patch preservation, combined transcript/metadata rollback, reading the
turns after a turn and the saved, scoped and rolled-back compaction summary. Use a
fresh isolated fixture for each invocation; omit the option only for transcript-only
adapters. An app must additionally test its authentication, crash/reopen behavior,
multi-process writes, failed commits and attachment cleanup.

## Provider contract

### Application conversation operations

`createConversationRuntime()` currently supplies direct API inference and basic
Claude, Codex and OpenCode conversations through the same application operations. The API path uses
the existing AI connection resolver and an application-owned storage choice. It
requires no native CLI or engine lifecycle callbacks:

```js
import { createAiConnectionResolver } from "@jskit-ai/connectors-catalog/server/ai";
import { createConversationRuntime, createFileConversationStorage } from "@jskit-ai/assistant-core/server/conversation";

const connections = createAiConnectionResolver({
  configuration: integrationConfiguration,
  authorize: authorizeModelConnection
});
const runtime = createConversationRuntime({
  engine: "api",
  connections,
  defaultIntegrationId: "assistant",
  storage: createFileConversationStorage({ directory: privateConversationDirectory }),
  authorize: ({ context, conversationId, operation }) => canAccessConversation(context, conversationId, operation)
});
const conversation = await runtime.open({
  id: applicationConversationId,
  context: authenticatedContext,
  configuration: { systemPrompt: "Answer concisely." }
});
const unsubscribe = await conversation.subscribe(event => publishToAuthorizedClient(event));
const receipt = await conversation.send({ messageId: applicationMessageId, text: "Hello" });
const snapshot = await conversation.read();
await conversation.wait(); // optional: wait for current work, without polling
await conversation.configure({ systemPrompt: "Use the updated instructions." });
// await conversation.cancel(); // stop current model work
unsubscribe();
await runtime.close(); // application shutdown
```

Authorization belongs to the application and is checked on each operation and
before subscription output. The existing connection resolver separately checks
model-account access before every request. Secrets stay in its server-side result.
`context` is never written into conversation storage.

`open({ id, context })` resumes saved configuration. Supplying different initial
configuration to an existing conversation is rejected; change it explicitly with
`configure()` while the conversation is idle. Closing the runtime or disposing a
conversation stops its current inference and releases observers, retaining history.

A stopped turn says who or what stopped it, and when, the same whichever engine
ran it and whichever way the Stop reached it: a turn the runtime runs, an
engine's own turn it does not run (a Codex goal turn, a turn an earlier server
left), the native representation, a scoped or detached native conversation, and
a conversation a host prepares through the engine's own owner; each engine's own
record says it too. `cancel()` names the signed-in person of the handle's
`context` by their display name (`resolveActor(context).displayName`), never
their email or id, which everyone who sees the conversation would read: a person
without one is "someone". The name comes from the server's context, never from
`cancel()`'s input. The application's time limit stops a turn with its own stop,
and a turn a failure ends records that failure, never anyone's stop. Codex's own
turn outcome, which a host's checkpoint receives, follows the stop: only a
person's Stop is `user_cancelled`; the application's Stop, its time limit and a
failure are `interrupted`, and its shutdown is `service_restart`. Who and when are fields, never read back from the
sentence: the turn's `metadata.runtime`, the snapshot and the `settled` event
carry `stopped: { by, name?, at }`, with the sentence as `error` and its code:

| `stopped.by` | Sentence | `errorMessageCode` |
| --- | --- | --- |
| `person` | "Stopped by Ava Moretti." | `assistant.conversation.stoppedBy` (`{ name }`) |
| `person`, no display name (no `name`) | "Stopped by someone." | `assistant.conversation.stoppedBySomeone` |
| `application` (a context with no signed-in person) | "Stopped by the application." | `assistant.conversation.stoppedByApplication` |
| `shutdown` (the runtime's `close()`) | "Stopped when the application shut down." | `assistant.conversation.stoppedOnClose` |
| `timeLimit` (`cancel(input, { timeLimit: true })`) | "The conversation request exceeded its time limit." | `assistant.conversation.requestTimedOut` |

`at` is the stop's UTC instant. The sentence names no time, so a path that shows
only the sentence shows no raw instant. `failureText(failure)` from
`@jskit-ai/assistant-core/client/conversation-delivery` adds the time from
`stopped.at` in its viewer's own time zone ("Stopped by Ava Moretti at Dec 3,
2026, 6:41 PM."); assistant-core's and `@jskit-ai/assistant-runtime`'s clients
both show failures through it. `conversationStop(context, { timeLimit })`
from `@jskit-ai/assistant-core/server/conversation` gives the same
`{ message, messageCode, messageParams, stopped }`; a host that calls an engine
owner's stop itself, without a JSKIT handle, passes it as `stop`. A host's own
logical conversation (`conversation.commands`) records the stop itself:
`commands.cancel(input, context, { stop })` hears it, the handle's person or the
time limit's.

`engine` and `host` on the runtime are defaults. `open({ id, context, engine, host,
configuration })` may choose them per conversation. A saved conversation resumes
its saved engine when `engine` is omitted, even when the runtime default differs.
The host is a server-side facility, never browser input: it supplies the worktree,
credential environment and execution owner for that conversation. Different
conversations in one runtime can use different hosts. An open handle rejects a
second, conflicting host; native bindings also validate their saved worktree and
credential scope on reopen. Environment values are not persisted.

Claude's original scoped native history may live in the authorized credential
HOME while its logical conversation belongs to a private host workdir. Such a
server-owned binding retains the physical path in `workdir` and the logical path
in `scopeWorkdir`. Reopening validates both against the current host's real paths,
and retains the same native UUID and account checks. Ordinary bindings without
`scopeWorkdir` keep their existing workdir validation. This does not import legacy
records, change account fingerprints or authorize a browser-supplied native path;
historical conversion belongs to the application's stopped state-upgrade owner.

The existing `server/claude-history` reader accepts `allowIncompleteTail: false`
for stopped maintenance that must reject a partial final JSON frame. Its default
remains true for live observation. `claudeHistoryPath` and the unambiguous inventory
are existing native-history facilities, not browser path authority. The conversation
module exposes the existing `conversationHistoryVersions` cursor mapping so an
application-owned offline conversion can reuse canonical identity/version rules.
These pure/read-only facilities neither grant access nor resume or replay work.

An existing application using the extracted Codex owner can supply
`host.conversation({ id, context })` to bind its original transcript, native
identity, delivery journal and lifecycle facilities. That bound path uses those
existing records; it does not create a second runtime record or backfill history.
This is an advanced host integration, not required for ordinary file/custom
transaction storage.

The original canonical transcript also retains optional user-message `data`
when the admitting application supplies it. Codex keeps that same data with the
authored pending request and publishes it with its actual native receipt,
including receipt recovery after restart. Recovery never obtains data from a
newer request or recreates absent historical associations. The application owns
validation and authorization of these facts; data does not supply tool authority,
actor identity or a delivery receipt. Unconfigured messages retain their existing
record shape.

The existing `conversationRequestText({ text, origin, data })` renderer is exported
from `@jskit-ai/assistant-core/server/conversation`. A bound host that owns native
input preparation can use it to retain the same application-data envelope around
its prepared prompt. Supply only validated current-request data; keep canonical
display words and server-only admission separate. This renderer grants no tool
authority and does not replace the actual accepted message/native identity guards.

A server-owned bound conversation can opt into common application-tool setup
with `applicationTools: { storage, prepareContext }`, alongside the runtime's
existing `actions`/`toolPolicy` or `toolCatalog`. `storage` must be the original
native owner's transcript adapter, implementing `read(scope, callback)` and
`write(scope, callback)` with its original transaction and lock. The runtime
uses the bound conversation ID as scope. Every receipt write reads the accepted
turn and verifies its authored message ID before updating only
`metadata.applicationTools`; native output, status, identity and checkpoints
remain with the original owner. Failed result writes use the existing
`retrySave()` facility without repeating inference or the application effect.

`prepareContext(context, admission)` is an asynchronous or synchronous
server-owned mapper that must freshly check the exact bound write authority and
return the action execution context. The frozen `admission` contains
`conversationId`, canonical `turnId`, authored `messageId`, `nativeTurnId` when
reported by the native owner, and `origin`. These facts come from accepted
admission, never tool arguments or message `data`. The mapper runs before a
receipt replay or reservation and again after reservation before executing the
effect. A call keeps its originating context and admission across steering;
saved-result retry verifies that same original turn/message. Hosts retain their
own exact resource/version fences and action policy. Bound conversations without
this explicit facility keep their existing common-runtime behavior.
A refusal the mapper throws with a 4xx status (an `AppError(403, ...)` when the
person may not act, or no longer may) comes back to the model as that call's
error, `{ ok: false, error: { code, message, status } }`: the call is recorded
`not-executed` with it, nothing runs, and the turn goes on, so the model can say
why or try something else. A replay of a recorded call is refused the same way
and keeps its recorded result. A stale message
(`conversation_application_tool_message_stale`,
`conversation_native_completion_message_stale`), a stopped turn and any other
failure still end the turn. Direct `createConversationTools()` callers choose
this with `contextRefusalsAreResults: true`; without it every mapper error ends
the turn.
The frozen admission also exposes `nativeThreadId`, captured from the native
owner's pre-dispatch identity when that request is accepted. It is not taken
from authored input or application data. Check both `nativeThreadId` and
`nativeTurnId` against the current native owner when an application effect
requires that exact native conversation. Earlier admitted tool calls keep their
original identities when later messages steer the conversation.
The same server-only admission exposes `assertCurrent()`. A host that requires
the latest admitted message calls it after its final awaited authority or native
read and immediately before its effect. It throws after steering retires that
request, after completion, or on cancellation. It does not replace the host's
actor/resource checks or native thread check, and it is not serialized. Hosts
choose this check explicitly; the generic runtime still preserves originating
contexts for already invoked actions and saved-result recovery.

Bound native admissions also expose `assertCompletionCurrent()` for the host's
original final-settlement callback. It requires a finishing native request and
retains cancellation, accepted-message, binding and segment ownership after
live tools finish. A newer accepted request retires that receipt even after the
newer request settles; rejected input does not replace it. The host must still
freshly authorize access and verify its exact current inactive native turn and
original final result immediately before binding that output. This assertion
does not authorize tool effects or replace `assertCurrent()`.

For an opted-in bound Codex conversation, the common driver installs the same
application-tool schemas and executor used by its standalone path. The original
message preparation passes them to `ensureCodexAppServerThread()` before native
start or resume. Its existing `identity` must supply
`readToolSchemaIdentity(workdir)` and persist the supplied `toolSchemaIdentity`
in `identity.write()` with the original native thread identity. The bound
conversation's `identity.readToolSchemaIdentity()` must read that same saved
value. A retained schema mismatch fails explicitly; it does not replace the
thread or replay its history. A host that prepares the native thread before Send
must supply the same `applicationTools.schemas` at that original readiness step.

The account-shared provider registers each exact thread with
`registerThreadRequestHandler(threadId, handler)`. Its returned `isCurrent()` and
`release()` are scoped to that registration; a retired release cannot remove a
replacement. The common driver retains the original admitted-turn notification
gate and originating message's executor across steering. Foreign, stale and
retired calls are refused without interrupting a current turn or peer. An owned
executor or observation failure uses the original thread's interrupt and drain.
Helper authentication refresh and isolated Helper request refusal retain their
original precedence.

For managed providers, the existing preparation's `runInContext(operation)` is
also retained by each registered thread handler. The host supplies an admitted
observation/control context that remains valid after the socket-opening callback
returns; it must not retain a temporary write grant. A directly constructed
`CodexAppServerAgentProvider` can receive the same optional `runInContext` in its
options. Without it, callbacks retain their existing direct execution. This
context re-entry does not authorize effects: the original request's tool
authorization and `prepareContext` still recheck current actor, resource and
native-turn authority. Socket dispatch, account refresh and peer threads retain
their existing owners.

The host still owns exact write authorization, readiness composition and native
identity persistence. This shared prerequisite does not establish a particular
application's integration, installed acceptance or real native acceptance.
An opted-in bound OpenCode conversation uses the same original private tool
bridge and native-use validator as standalone OpenCode. The supplied preparation
receives `applicationTools` containing that bridge's configuration and exact
schemas before native dispatch. Publish it through the existing private native
session binding, and supply the same schemas at early host readiness. The native
plugin definitions alone do not authorize a call. Each call must match the
actual native session, assistant message, call ID, name and arguments, and the
originating authored message's durable admission before the common executor.
Reasoning-only recovery retains that originating message association. The bound
branch preserves the host's original Send/steering, shared server and native
monitor; it neither selects standalone lifecycle nor releases a peer's target.
Foreign, retired or superseded-input native calls refuse without interrupting
healthy work. An already invoked old effect failing after newer input admission
does not abort that newer input. Owned executor failure stops its still-current
native turn; Stop and disposal drain and close
only its private bridge under the original owner. Unconfigured bound and scoped
conversations retain their original behavior. These source tests do not establish
an application's composition or installed/native acceptance.

An opted-in supplied Claude conversation uses its original retained owner/store
and SDK MCP control pipe. The owner exposes `applicationToolsSupported: true`;
that capability does not authorize an application action. Its configured command
is attached before native process configuration. The host must expose the same
application SDK declaration through `process.configure` using the owner's tool
schemas, without selecting standalone execution-release or isolated policy.
Original native ACK, canonical admission/publication and the common accepted
request callback precede tool effects. Each call matches the exact recorded
native tool-use ID, name, arguments and originating accepted message. Optional
supplied-owner checks at the same executor boundary refuse retired input before
execution and report only a still-current owned executor failure through the
original Stop/drain path. Already invoked old work cannot fail a later accepted
input. The common ordered tool-work catch attributes a failure only to its
still-current Claude request; prior action error receipts and once-only execution remain
unchanged. This successor-query exception is specific to Claude. Codex retains
its active-turn failure guard across steering: an unconfirmed application effect
cannot be reported as a successful turn, even if an answer has arrived.
The original retained-turn reader's opt-in current mode requires the exact
live process, account, command and native tuple; its default retained/history
projection is unchanged. Stop and completion join existing tool work; clearing custody leaves the original supplied
process/storage lifecycle intact. Unconfigured supplied conversations keep their
original behavior.

`claudeCodeArguments({ applicationTools: true })` adds the existing SDK MCP config
also for normal Claude execution. It does not change native source tools or
permission defaults; existing tool-free and isolated branches are unchanged.
Applications still supply exact action authorization, native instruction/account
configuration and checkpoints. Source/component proofs do not establish a host's
installed or real CLI/application acceptance.

If an opted-in host starts Claude for a native goal before an authored turn,
`process.configure` must already declare `applicationTools: true` and retain the
same discovery schemas for subsequent turns. The retained owner installs the
existing SDK control handler at that startup. Discovery can be served before a
turn; execution still requires the exact admitted top-level native tool use.
An admitted application action can call the existing native goal Pause owner:
its process cleanup does not wait on the enclosing tool call, and the common
runtime saves the action result before releasing that turn. Applications own
explicit pause authorization and persisted continuation intent.

Such a server integration may open a handle with `representation: "native"` when
its existing command contract requires the original result. The option belongs
to that handle and each invocation, not the cached conversation or saved state.
Send/Cancel preserve the original result and its captured session when supplied;
raw goal controls retain their exact native expectations. Canonical handles still
share the same queue, native owner and receipts, and receive the ordinary canonical
projection. HTTP actions do not accept this option, and canonical events never
include the raw native result. A known native ID alone does not prove successful
admission; the original bound sender must confirm delivery.

### Bounded native structured output

Claude, Codex and OpenCode report `capabilities.structuredOutput: true`. A server
may supply `configuration.outputSchema` when opening a conversation, or change it
with `configure()` while idle. The schema resumes with the existing saved
configuration. It is not a browser-authored message field or a permission grant.

```js
await conversation.configure({
  outputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { answer: { type: "string", maxLength: 1_200 } },
    required: ["answer"]
  }
});
```

The original bounded schema validator rejects unsupported or unbounded schemas
before dispatch. Objects require every declared property and reject additional
properties; strings need a finite `maxLength` or string enum, and arrays need a
finite `maxItems`. Boolean and null values are also supported. Below the root,
`anyOf` may contain up to 64 closed object alternatives. The largest alternative
counts toward the response bound; their sizes are not added together. Alternatives
count toward the existing nesting limit. The other limits remain 64 KiB of schema,
eight nesting levels, and 64 properties or enum values.
The worst-case JSON response, including escaped string characters, must fit the
driver's `limits.maxOutputCharacters` (64,000 by default).

For a generic Codex conversation, server-owned `limits.codexFinalizingGraceMs`
sets the existing owner's grace for missing final text after native completion.
It must be a positive safe integer in milliseconds; the default is 10,000.
The owner rereads the exact native turn during this interval and reports missing
output at expiry without resending the request. A host-supplied `runOwner`
retains its own policy. Advanced native owners can set the same duration through
`createCodexAppServerRunOwner({ finalizingGraceMs })`; this is not a client field
or a whole-request timeout.
Server-owned `limits.codexFinalizingGraceAfterHistoryRead: true` starts that
interval after the first exact native history read returns without a final.
The default is false, preserving the completion-based clock. Advanced native
owners use `finalizingGraceAfterHistoryRead` with `finalizingGraceMs` on the
same run owner. Repeated reads keep the first deadline; a held expiry recovery
is joined rather than starting another interval. The existing timer is cleared
when the exact turn settles, stops or is superseded. Native completion timestamps
and persisted metadata are unchanged. A supplied owner keeps its own policy.

Server-owned `limits.codexFailureDetailGraceMs` optionally retains failed or
interrupted status notifications for a later exact provider error. It is a
nonnegative safe integer in milliseconds; the default is 0 (immediate failure).
Advanced owners use `failureDetailGraceMs` on the same run owner. The status task
returns immediately so the existing notification queue can process a following
nonretrying error; that error supplies its detail and settles without waiting.
Repeated status preserves the first deadline. When a successful-final wait is
already pending, failure detail uses that first deadline, including after a held
history read. Already-failed initial history, user cancellation and control
reconfiguration remain immediate. Exact turn, successor, Stop and cleanup fences
remain in force; no message is resent. A host-supplied owner retains its own
policy. This is a server coordination option, not a client field or recording
limit.

When Codex confirms a provider failure, recovering saved assistant output does
not replace that failure with successful completion. The run owner preserves
the output, publishes the provider detail through the existing outcome notice,
and settles once with the failed outcome. Usage-limit details remain available
even when the same turn already contains an answer. Repeated terminal events
do not duplicate the notice or checkpoint.

Claude uses its native schema flag and restarts the owned process when the schema
changes, retaining the conversation. Codex uses its native turn schema setting.
OpenCode uses the existing schema instruction and removes a single JSON fence
from the completed answer; raw output remains subject to the output bound, and
the schema instruction counts toward `limits.maxInputCharacters`. Applications
still validate the returned result before applying product behavior. Setting
`outputSchema: undefined` restores ordinary output. The API driver reports this
capability as false and rejects the option before resolving an account or sending.

### Engine selection and native conversation replacement

`select()` changes the engine or model while retaining native histories. Supply
the current segment and a stable operation ID, just as for an ordinary accepted
application operation:

```js
await conversation.select({
  operationId: selectionOperationId,
  expectedSegmentId: (await conversation.read()).segmentId,
  engine: "codex",
  configuration: { systemPrompt: instructions, model: "gpt-6.1-sol" }
});
```

Selecting a native engine used earlier restores its latest retained binding.
Changing a model on the current engine retains that native conversation. OpenCode
retains it only within the same `integrationId`: selecting a different integration
reserves a fresh native binding while preserving the application conversation and
history. Returning to OpenCode restores only a binding for that integration; an
unselected account change still fails its identity guard. Selection never submits
a prompt or replays a retained failed or uncertain request. Before
the next request, JSKIT supplies missed messages, corrections and removed message
identities as quoted history. Unchanged messages are not injected again.

Each engine's delivery record is a cursor, `seenThrough`: the storage revision its
last delivery covered, with the versions of its own replies written since. A send
reads only the turns changed after it (`readChangesAfter`) and saves one number,
so what it reads and writes does not grow with the conversation. A record an
earlier release saved, the version of every message delivered, is compared with
the whole transcript once, at that engine's next send (the API engine's when the
conversation opens), and then becomes a cursor. Two cases are delivered once that
the list of versions did not deliver: an edit changed back to its earlier text
before the next delivery is sent as a correction, since the cursor sees that the
message changed, not that it changed back; and the messages of a turn the
application hid (`metadata.runtime.supersededBy`) before a delivery are reported
removed again if that turn changes later. A storage without the revision reads,
and a bound conversation whose transcript does not offer the changeover's
`readChangesAfter`, `readRecentMessages` and `readMessage`, keep the list of
versions and read the whole history at each send, as before.

A runtime-owned conversation (one whose records JSKIT stores itself) keeps these
delivery records, the API engine's included, in its version 4 runtime state as
`metadata.runtime.changeover`: the same record, in the same shape, that
`createConversationChangeover()` reads and writes for a host (below), so the
same record readers answer for both. Every write keeps the whole record, so a
change to another engine's entry is kept too. A conversation saved by an earlier
release, at version 2 or 3, opens only after its
[offline upgrade](#offline-upgrade-to-version-4).

The changeover's history reader over storage that keeps revisions (its
transactions offer `readRevision()`, `readChangesAfter()` and
`findMessageTurnId()`, as `createConversationStorage`'s do) is
`storedConversationHistory(read, shown, options)`, and
`conversationNativeMessages(history, options)` turns a list of saved turns into
the changeover's list of messages. Both are exported from
`@jskit-ai/assistant-core/server/conversation`, so a host that keeps its own
transcript reads it the way JSKIT does instead of copying the reader. `options`
(the `ConversationHistoryOptions` type) says how turns are read, and the defaults
read JSKIT's own turns:

- `engineOf(turn)` names the engine that wrote a turn's replies. The default reads
  `turn.metadata.runtime.engine`.
- `receipts: true` keeps `receipt: false` on a message still waiting for its
  native receipt. The default, `false`, leaves that field out.
- `data: false` leaves each message's `data` out of the message and out of its
  version hash. A host whose saved versions were hashed without `data` reads with
  `data: false`, so the versions it saved still match and nothing is delivered
  again. The default, `true`, gives each message its `data` and hashes it.

Message ids are the same whatever the options, and with the defaults the ids and
versions are exactly those the reader produced before these options existed. All
corrections are included, even outside the recent-history window; if they exceed
`maxContinuityCharacters`, delivery fails with an instruction to renew the context
with a briefing. Nothing is silently dropped. The application remains responsible
for authorizing edits to its transcript.

Fresh native history uses up to 30 recent messages by default, without a
per-message text cap. A consumer with an established shorter seed can set
server-owned `limits.maxInitialNativeHistoryMessages` to a non-negative integer and
`limits.maxInitialNativeHistoryMessageCharacters` to a positive integer. A configured
message window includes the current authored user message at the single-request
boundary: a window of 24 supplies up to 23 prior messages for a user request and
24 for an application wake. A zero effective allowance supplies no prior messages.
The default, unconfigured window still supplies up to 30 prior messages. These
limits apply only to a fresh native context's quoted history. They do not shorten
the current user input, edit stored messages or their delivery fingerprints, or
truncate a returning engine's missed/edited messages. Attachment references and
removed-message identities retain their existing delivery ownership. The direct
API's initial continuity policy is separate and is unchanged by these limits.

The lower-level `createConversationChangeover()` owner's
`remember({ engineId, messages })` (or `{ engineId, history }` with a history
reader) records, after a turn, the replies the conversation's last engine wrote,
so that engine is not sent its own replies again as missed messages. It records
them for the record's `lastEngine` whatever engine key it is given: only the last
engine can have replies it was not sent. A record with no last engine (a
fresh or replaced conversation) is written back unchanged. When the last engine
has no entry in the record yet, `remember` starts one. With no saved record it
starts one for the named engine, holding the current history as already seen.

The record `createConversationChangeover()` reads and writes (the host's
changeover record) has readers exported from
`@jskit-ai/assistant-core/server/conversation`, so a host does not parse its
fields itself. Each takes the parsed record, or `null` or `undefined` when none is
stored, reads records shaped as earlier releases stored them (no `seenThrough`, a
completed `rewind`, no `replacement`) the same way, and throws a `TypeError` for
any other value, an array included:

- `changeoverPending(record, engineId)`: the delivery attempt that engine has not
  yet confirmed, or `null`.
- `changeoverPendingMessages(record)`: every engine's unconfirmed delivery
  attempt, each with its `engineId`.
- `changeoverCaughtUp(record, engineId)`: whether that engine is the record's
  last engine, so it needs no catch-up; `true` when no record is stored.
- `changeoverReplacement(record)`: the native conversation replacement in
  progress or last accepted, or `null`.
- `changeoverBriefingPending(record)`: whether a prepared replacement (status
  `"ready"`) still waits for its briefing to be delivered.
- `changeoverRetiredConversations(record)`: a copy of the list of native
  conversations that replacements retired.

A runtime-owned conversation's `metadata.runtime.changeover` is such a record, so
these readers take it as they take a host's.

That owner additionally accepts `maximumHistoryBytes`, a positive UTF-8 byte
limit on the quoted history JSON. This includes message metadata, escaped text,
attachment references and removed
message IDs. It bounds both initial history and returning missed/corrected
messages, dropping complete oldest messages until the remainder fits. Set
`maximumInitialMessages: Infinity` together with a finite byte budget to select
the entire available history instead of a fixed message window. Saved transcript
text is never changed and no summary is generated. Removed message IDs are
retained; if even that envelope exceeds the budget, delivery fails before a
pending request is written or sent.

The caller must derive this byte allowance from the selected destination's
available normal context, reserving room for its retained history, instructions,
tools, the current request and further work. Byte counts are not token counts;
this option does not select a model or enable an extended context window. A
retained pending prompt keeps its exact original contents on retry even if the
budget or source transcript later changes. The existing delivery cursor records
the source snapshot, including older rows omitted by the bounded transfer, so
subsequent unchanged requests do not repeatedly inject the discarded history.
This lower-level option does not change the runtime's default 30-message seed.

`maximumHistoryBytes` can also be an async server-owned resolver receiving
`{ engineId, returning, input, handover }`. It must return a finite positive
integer. The owner calls it only when preparing new quoted history, after
checking existing delivery evidence. Ordinary input needing no catch-up, exact
pending retries and receipt recovery do not invoke it. This lets the caller
inspect the selected native conversation's current budget without preparing
another runtime during recovery. An unavailable or invalid budget prevents
dispatch; it does not silently substitute an unlimited allowance.

A supplied native conversation can expose the same `maximumHistoryBytes`
resolver on its binding. The common runtime adds the current authorized
`context` and active execution `signal` to its arguments. When no explicit
`maxInitialNativeHistoryMessages` is configured, this opts that binding into
whole-history selection up to the returned byte budget. The host owns the budget
policy and usage source. The common runtime reauthorizes and checks cancellation
before the lookup, then checks cancellation again before retaining the result.
No resolver means the existing initial message limit remains in effect.

The existing Claude conversation owner exposes
`readContextUsage(entry, { signal, ...input })` for an already acquired native
entry. It uses the original account/configuration/process preparation and sends
only `get_context_usage` with `detail: "summary"`; it does not submit an inference
request. The result is `{ model, usedTokens, windowTokens }`. When auto-compaction
is enabled, the window is bounded by its reported threshold. Invalid native
usage fails instead of guessing a limit. Call this with the same prepared tool
configuration as the eventual request; it is not a separate provider lifecycle.

For a prepared Codex runtime, the existing `server/codex-configuration` entry
exports `readCodexModelContextWindow({ runtimeDir, model })`. Supply the exact
runtime directory and selected catalogue model ID. It reads that runtime's
`models.json`, returning `windowTokens` from the normal `context_window` and
`effectiveWindowTokens` after the catalogue's effective-context percentage.
It never substitutes `max_context_window`, changes model settings or launches
a process. Missing, ambiguous or invalid normal limits fail without exposing
catalogue contents. This read establishes the limit only; the caller must still
account for usage belonging to the destination thread and reserve working space.

An application whose established selection policy creates a fresh native
conversation can pass `retireNative: true` to `select()`. This uses the same
selection transaction and allocates a new binding even for a compatible model
or effort change; it does not restore an earlier retained binding. Written
history and predecessor receipts remain, and the next request receives the
retained discussion through the existing history handoff. The operation does
not submit a prompt. Omit this option for the native reuse policy above.

Selection requires idle work and confirmed process cleanup. An uncertain receipt
may remain with another selected engine, but the same message ID cannot be sent
there again. Return to its original engine and use `inspectDelivery()` to resolve
it. Selection never resends the pending request. The API driver has no native
thread to restore and starts a new context with the recorded continuity when
selected from a different engine.

One application conversation can retain its transcript across several native
conversations. To deliberately start a successor, read its current `segmentId`
and supply a stable operation ID:

```js
const before = await conversation.read();
await conversation.replace({
  operationId: applicationOperationId,
  expectedSegmentId: before.segmentId,
  reason: "engine-change", // or model-change, renewal
  engine: "codex",
  configuration: { systemPrompt: "Continue the agreed work.", model: "gpt-6.1-sol" },
  briefing: savedWorkSummary
});
await conversation.send({ messageId: nextMessageId, text: "Continue." });
```

A host-bound native conversation (one whose `transcript`, `state` and native
owners the host supplies; a logical conversation with its own `commands` and a
scoped one keep their own rules) keeps its engine and settings in the host's
hands, so its `replace()` accepts only `reason: "renewal"`, with no `engine` or
`configuration`; any other reason, or either field, is refused with
`conversation_replacement_request_invalid` (HTTP 400, message code
`assistant.conversation.hostReplacementRenewalOnly`). A renewal still needs its
`briefing`. `select()` and `configure()` on such a conversation always refuse
with `conversation_host_selection_required` (HTTP 409); the host changes its
engine or settings through its own authorized operation. The runtime no longer
reads a host `selection` field.

Replacement performs no inference. It saves the operation, confirms predecessor
cleanup, retains the predecessor's native binding and installs the successor.
The first native submission carries the saved briefing and bounded recent written
history; later native turns do not repeat that history. The API driver supplies
the same continuity with its subsequent request history. Visible user messages
remain exactly the submitted text. API carry-over includes up to 30 recent messages,
with each text bounded to 2,000 characters and truncation/omission marked. Native
initial history uses the consumer limits described above. The
combined budget is `limits.maxContinuityCharacters` (128,000 by default); an
oversized supplied briefing fails before changing the binding.

The operation requires idle work and resolved delivery. A failed cleanup or commit
leaves the saved replacement pending, blocking new sends and configuration changes.
Retry exactly the same operation ID and arguments after fixing the problem,
including after application restart. A completed retry returns the prior receipt.
No previous request is replayed. `configure()` still supports compatible settings
changes on the current native history; it does not silently replace that history.

Conversation Undo/rewind is not exposed. Completed historical branch markers
remain readable, and their admission receipts remain reserved. An unfinished
historical Undo blocks opening the conversation and fails offline preflight
without changing its saved state; `replace()` does not check for one again,
since a conversation it can replace is already open. Complete that operation
with the previous release before upgrading; the runtime does not guess a new boundary.
Application checkpoints and file restoration remain separate application actions.

#### Offline upgrade to version 4

A runtime-owned conversation opens only when its saved runtime state
(`metadata.runtime`) is version 4 and holds a `changeover` record. Any other
saved runtime, a version 2 or 3 record from an earlier release included, is
refused at open with `conversation_storage_version` (HTTP 409), whose message
names the offline upgrade, `upgradeConversationRuntimeState`. Nothing saved is
replayed or changed, and normal startup never rewrites the record. A host runs
the upgrade offline, with its service stopped, over every stored runtime record
before it opens a conversation.

`@jskit-ai/assistant-runtime` does this for the conversations its SQL storage
keeps: its migration converts every version 3 record in
`assistant_conversations` when the application runs its migrations, before the
new release starts. It leaves a version 2 record, which needs its transcript,
and a record the upgrade refuses unchanged, and warns once with each refused
conversation's id and reason. A host with its own storage, such as
`createFileConversationStorage`, runs the upgrade itself.

The pure `upgradeConversationRuntimeState({ metadata, conversationLog, retirement })`
transform, exported from `@jskit-ai/assistant-core/server/conversation`, takes a
conversation's metadata and its complete stored transcript (the list of its
turns), and returns `{ metadata, changed, warnings }` without changing its input:

- Metadata without `runtime` is returned unchanged, with `changed: false`.
- A version 4 record is checked and returned unchanged, with `changed: false`.
- A version 3 record is converted to version 4.
- A version 2 record first takes its last-delivered engine from the transcript
  (the engine of the last turn the application did not hide that holds a user
  or system message), as the version 3 upgrade did, and is converted to version 4 in the same call.

The conversion stores as `changeover` exactly the record earlier releases
derived from the version 3 record at each read:

- `lastEngine` is the version 3 record's last-delivered engine.
- `engines[engine]` holds, for each engine, the `seen` and `seenThrough` of its
  latest retained segment, the API engine's included. They are copied as saved,
  never recomputed, so the first send after the upgrade sends the same prompt as
  before it and delivers nothing again.
- A native request already rendered or attempted keeps its delivery fields
  (its frozen prompt, its native identity, its cursor) in its engine's
  `engines[engine].pending`, and `request` keeps only the fields the application
  authored. A version 2 request, saved without its rendered prompt, becomes a
  receipt to inspect (`inspectionOnly`) and adds a warning to `warnings`; it is
  never replayed. An unsent reservation stays on `request`.
- `replacement` holds a `replace` still preparing (`status: "preparing"`; the
  allocation in `metadata.runtime.replacement` stays), or a successor whose
  briefing is not delivered yet (`status: "ready"`).
- `retiredConversations` lists each accepted predecessor, in predecessor order,
  as `{ engineId, conversationId, operationId, successorConversationId, acceptedAt }`.

Everything else in the record stays where it was: the segment, engine,
configuration and binding, the retained predecessors with their restore
snapshots, the continuity handed over by a replacement, and the authored request.

Each refusal has the code `conversation_runtime_upgrade_unavailable` and leaves
the input unchanged:

- `metadata` that is not an object, or a `conversationLog` that is not a list;
  for version 2, a transcript turn without a list of messages or an accepted
  turn whose engine is unknown.
- A runtime version other than 2, 3 or 4.
- An unfinished historical Undo (above).
- A version 3 record that already holds a `changeover` record.
- More than one unfinished replacement: a `replace` still preparing together with
  a successor waiting for its briefing, or more than one successor waiting.
- A version 4 record whose `changeover` is malformed: an `engines` value that is
  not an object, a `replacement` whose `status` is not `preparing`, `ready` or
  `accepted`, or a `retiredConversations` that is not a list.
- A version 3 record with an invalid last-delivered engine.
- An unsupported segment, a native segment without its saved binding, or an
  OpenCode conversation that uses an older private database binding (its
  database is not changed).
- An unsupported pending request: a frozen prompt or native identity that does
  not match its segment, a native request without its exact saved conversation
  identity, an inspection-only request that conflicts with its identity or
  prompt, or a version 2 request holding native delivery fields.
- An unsupported unfinished replacement, or one whose request has no saved binding.
- A version 3 record whose current segment shares its engine's delivery state
  with a later retained segment of that engine (one OpenCode integration, then
  another, then a return to the first): selecting another engine or integration
  before upgrading, or inspecting the saved state, resolves it.

The same transform can accept an explicit Codex metadata retirement. The
server-owned `retirement` object supplies string `operationId` and
`successorSegmentId`, the exact `expectedSegmentId`, `expectedThreadId` and
`expectedToolSchemaIdentity`, and trusted physical `workdir` and `configRoot`
paths matching the saved binding. It works on version 4 records: it retains the
old predecessor and written history, and produces the same inert binding and
seen/last-delivered reset as live fresh selection. Omission preserves the
ordinary upgrade; it never automatically retires an eligible-looking binding.

This is only a metadata transform. It does not stop native work, inspect goals,
verify accounts or filesystem authorization, exclude concurrent writers, or publish
state. The application must establish those facts through its existing owners
before a separately approved stopped-service numbered upgrade. With a
`retirement`, a pending current request or replacement, mismatched identities,
reused IDs, a version 2 record and unsupported formats refuse without changing
input. Verified BEFORE metadata and stable IDs produce
the same output; applying the old tuple to AFTER refuses. Publication backups and
retry remain the application's upgrade-owner responsibility, with no lazy repair.

### Admission and recovery

`send()` returns after admission; generation continues independently of its HTTP
request. The application supplies a stable ID and reuses it for uncertain retries.
Repeated IDs return their saved receipt; reusing an ID with different content is
rejected. An accepted receipt confirms application admission, not model completion.
`read()` returns `conversationLog`, `streaming`, `status`, `phase`, `error`, `configuration`
and `capabilities`. Events include `accepted`, `message` snapshots and `settled`,
plus common `phase` updates and `error` when an owned process cannot be cleaned up.
A `transcript` event carries a saved `upsert-turn` patch from the existing transcript
owner. The supplied binding merges it directly and preserves patches received
while a history read is in flight. A later independent canonical read remains
authoritative; applications do not need their own patch queue or parser.
Every driver uses the same phases: `preparing` before dispatch, `working` after
admission, `compacting` during observed context compaction, and `retrying` during
a native retry. An empty string clears the phase after work settles, including
failure or cancellation. Not every engine reports every intermediate phase.
Native busy/idle flags and status sentences are not application phase values;
the runtime's `status` and `settled` event determine completion.

Treat message IDs as opaque. Some engines retain an ID from streaming through
storage; Claude's temporary stream blocks and saved native snapshots have
different IDs. `message-complete` retires the temporary block. The runtime's
`streaming` state contains live output, while `conversationLog` contains saved
messages. Do not save temporary blocks or assume that every answer in a turn
has the same ID. Native snapshot identities match recovered history.

The transient stream owner can retain host-provided message `metadata`, such as
recorded model attribution. It captures the first supplied metadata for that
message, preserves it across text deltas, and returns independent copies on read.
Only supply safe presentation data already authorized for that conversation;
never put credentials, native custody details or hidden instructions there.
This does not add a persisted field or replace saved transcript metadata.

All engines accept the same configuration fields: required `systemPrompt`, plus
optional `integrationId`, `model` and `effort`. API and OpenCode require an
authorized integration; Claude and Codex can instead use their native login.
With an integration, an explicit `model` must match its exact resolved model.
Omit `effort` for the engine's default. API passes standard effort levels
(`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `provider-default`,
which sends no reasoning setting) through its installed SDK;
Claude validates its CLI levels (`low`, `medium`, `high`, `xhigh`, `max`), and
OpenCode validates the chosen effort against that exact native model's variants.
Codex validates its native levels and the selected external model's allowed
efforts. Unsupported choices fail instead of being silently replaced.

Pass those common fields directly to the runtime. It normalizes new configuration
inputs for the conversation's actual engine. Set an application-selected default
connection once when constructing the runtime:

```js
const runtime = createConversationRuntime({
  engine, connections, storage, authorize,
  defaultIntegrationId: "assistant"
});
await runtime.open({
  id: conversationId, context, engine,
  configuration: {
    systemPrompt: instructions,
    integrationId: selectedIntegrationId,
    model: selectedModel,
    effort: selectedEffort
  }
});
```

The default ID is an explicit application choice. It applies only when API or
OpenCode requires a connection and no ID was supplied. Claude and Codex keep
native login when the ID is absent; an explicit ID is honored by every engine.
New inputs to `open`, `configure`, selection and replacement use the same
normalization; existing saved configuration is not rewritten on resume.
`normalizeConversationConfiguration` remains available from the same
`/server/conversation` entry for applications that need to normalize an object
before passing it on, but ordinary callers do not need a separate helper call.
Normalization omits undefined optional fields so the configuration survives a JSON
round trip, but preserves exact values and invalid input for existing validation.
It does not resolve credentials, select a substitute model or change engine
capabilities. An empty integration catalogue can support an API read-only starter;
missing connections or credentials still fail when Send resolves them. Changing
settings on an existing conversation uses `configure()` or authorized selection,
not a rewritten configuration at startup. No saved data is migrated by normalization.

`wake({ messageId, text })` starts an application-initiated turn, such as an update
from a watched session. It uses the same admission, cancellation and duplicate
receipt rules but authorizes `operation: "wake"` separately before dispatch.
The turn records `origin: "application"` and a `system` transcript message, not a
user message. Native/API input identifies the observation as data within existing
authority; it is never promoted to model system instructions. The application
still owns its watch/assignment policy and action permissions. A public chat
endpoint must not expose wake authority merely because its user can send text.

Both `send()` and `wake()` accept optional `data`, a JSON object containing
application observations or the request's captured UI focus. JSKIT saves it with
the accepted message and includes it as application data in model input, without
changing the stable system prompt or visible user text. Text and serialized data
share the configured input-size limit. A retry must retain the same data as well
as the same message ID and text. Supply trusted authorization separately through
the conversation context; this data never grants permissions.

For an application that validates a complete native response before executing an
action, server-owned `completedEnvelope: true` enables
`prepareCompletedResponse({ messageId, turnId }, { signal, toolSet })` on the existing
conversation handle. This requires a tool catalogue, runtime-owned canonical
storage and a Codex, Claude or OpenCode driver. API, supplied and scoped native
owners are rejected. The application worker's `AbortSignal` is required; the
authenticated context comes from `open()`, never from the response or caller data.

An application worker that continues discovery across several completed responses
may supply the same server-owned `toolSet` resolved by this runtime's catalogue.
Retain it only for that worker's unchanged action-policy and focused-project scope;
resolve a new set when either scope changes or a new worker starts. Omitting it
resolves a fresh set for the prepared operation. This preserves loaded exact action
contracts between responses without sharing their durable call receipts. The
existing executor still rechecks current authorization and action availability;
the set is neither caller input nor permission to execute a revoked action.

Only a newly reserved application `wake()` receives the internal turn marker.
Ordinary user messages, goals, caller data and historical unmarked requests cannot
acquire it through reopening, retry or inspection. Marked responses omit native
application-tool registration; unmarked requests retain their existing tools.
Codex preserves its native thread tool schema: changing between those two tool
shapes on the same thread refuses before dispatch, without replacing the binding.
Marked internal responses use the finite `limits.maxOutputCharacters` wire limit
(64,000 by default) rather than the human `maxFinalReplyCharacters` limit. Set the
wire allowance to fit the configured response schema, including JSON escaping.
Live output and retained native recovery apply the same distinction. Codex also
checks the exact saved marker, segment and native thread/turn before its canonical
writer permits that allowance. Ordinary replies, goals and forged message data
retain the human limit. The completed-envelope parser still enforces its decoded
field bounds; this wire allowance grants neither tool nor publication authority.

Codex's canonical assistant, commentary and thinking writes resolve the existing
native authorship before appending a marked application's response. Its exact
private turn remains the target when the application has already saved newer human
messages. Generated native message and output IDs stay intact; an explicit
correction retains its original target. A verified marked request whose original
row is absent refuses before appending, rather than using a newer human row.
Ordinary unpinned transcript writes keep
their existing latest-open-turn behavior. No new native receipt or history repair
is inferred from a later human message.

Preparation requires the exact saved successful assistant response, current native
binding and saved account fingerprint. Native input inspection verifies that
association; it does not establish completion or rewrite an absent account identity.
Claude structured output can coexist with separate native commentary, so its final
canonical receipt is checked without requiring equal projected native text.

New marked Claude requests also record `nativeToolAttempt` through their original
command owner. Its typed observation carries only the bounded logical tool name
and actual authored-message/thread IDs; arguments and provider frames are neither
published nor added to canonical metadata. The initial authorized catalogue uses
its ordinary direct/discovery policy. Exact catalogue names and the Claude
`mcp__application__` alias count; `StructuredOutput`, unrelated native tools and
nested-agent frames do not. The receipt write is awaited before completion can
be prepared. Callback write failures retain the original native interruption and
error cause, rather than becoming presentation-only errors; an interrupted receipt
cannot prepare an application effect.

Claude preparation returns that verified boolean as `nativeToolAttempt`, which
the shared completed-response loop uses for its existing reply-only correction
rule. An old marked reservation or response without boolean evidence refuses;
reopening and delivery inspection do not infer a historical false value. The
flag is part of the immutable prepared identity. Marked Claude responses cannot
share a native steering turn with another marked response, an ordinary request
or a goal message. This refusal applies before successor reservation, including
a retained marked unconfirmed delivery. Ordinary-to-ordinary steering and other
native owners retain their existing policies. Applications still own the pending
queue needed to supersede completed responses without native steering.

The result contains `{ text, toolCallId, tools }`. Use that exact stable call ID
with `tools.execute()` after validating the response. Execution rechecks authority
and receipt ownership through the same conversation queue, then uses the existing
catalogue and durable `applicationTools` records. Independently prepared handles
reuse the same saved result; changed arguments conflict and unknown effects refuse.
A failed result write retains the actual result for `retrySave()` without repeating
inference or the action. Native completion remains distinct from an application's
unconfirmed effect.

The prepared result also provides `publishReply({ turnId })` for a validated
plain reply. Supply only the existing plain user/system turn ID selected by the
application worker; caller text, credentials and acknowledgement fields are not
accepted. The runtime decodes the exact saved response and rechecks current
authority, native association, account and signal before publication. A tool
envelope, Claude native application-tool misroute or existing action receipt
cannot publish a reply.

The existing reentrant transcript transaction saves the decoded assistant
message, its exact consumed assistant fingerprint and the internal receipt's
`publishedReplyTurnId` together. It does not acknowledge the authored user turn
or change its data. Independent handles and restart may reuse that same target
and unchanged saved final; changed targets, edited/cleared text or unrelated
existing content refuse. A failed write rolls back all three records and may
retry without inference. Publication and application effects are mutually
exclusive for the same receipt. This applies to future marked responses, with
no historical backfill. The application retains queue, target selection and
worker revocation ownership.

The existing transcript readers accept explicit server-side `{ presentation: true }`
to omit newly marked internal application turns. Raw reads remain the default for
receipt inspection and native preservation. Presentation pagination filters before
selecting the page, so its counts and cursors describe the visible product turns.
Caller data or JSON-looking text cannot mark a turn as internal.

For browser history, the server can also select `pageUnit: "messages"` when
calling `readConversationLogPage` or a bound conversation's `read`. The limit
then counts user, assistant and system messages separately; reasoning and
commentary remain visible without consuming it. The default still counts whole
stored turns for internal consumers. Follow the returned `nextBeforeTurnId`
verbatim: it can identify a boundary between a request and answer in one turn.
The supplied browser binding merges those partial turns and keeps the same
boundary through live updates and refreshes. This projection never rewrites
stored messages. The shared browser page-size default is ten; the application
host selects the paging unit and its initial limit.

Native continuity uses those same product rows for history versions and API
briefings while retaining raw canonical envelopes in storage. An application
coordinator can pass trusted top-level `completedEnvelope: true` and
`excludedMessageIds` to the existing changeover `send()`: current-batch IDs are
excluded only from rendered catch-up, after the original initial-history window
is selected. The full product snapshot remains captured in the original pending
record and becomes consumed only on actual native admission. An unknown delivery
retry retains that exact snapshot and prepared input; it does not recapture a new
batch or infer admission from caller data. Applications must still connect this
private facility to their own queue, visible replies and observation adapter.

In the opted runtime, human `read()` and paged reads select this presentation
view on the server. Queries cannot override it. Only marked private pending
input and streams are hidden; status, phase and current errors still use raw
current state, including while browsing old pages. Worker subscriptions retain
raw completed and partial carriers with a trusted `completedEnvelope` scalar
from the exact saved turn, current authored request or captured native stream
association. Input data and incoming event marker fields cannot establish it.
Applications must filter those raw carriers in their browser observation adapter.

`wake(input, { excludedMessageIds })` captures the private batch list outside
message data in the original admission owner. The second argument is restricted
to tracked runtime-owned native application wakes. Exact IDs are copied into the
new pending reservation; changed same-ID retry lists and lists attached to a
different unresolved request refuse. Old unmarked reservations gain no marker or
list. The existing changeover receives this immutable capture; its original
native admission remains the only consumption authority.

The application owns its worker generation and revocation through fresh `tool`
authorization and the supplied signal. Generic `cancel()` drains the existing
queue; it does not independently revoke every still-authorized prepared handle.
Already invoked actions retain their original receipt while Stop drains them.
This operation does not supply product queue policy or the browser observation
adapter. Complete those application owners before enabling it in a consumer;
never manufacture historical markers or completion receipts.

A retained native reservation whose dispatch was never attempted is ready after
reopening, with no pending delivery or interruption banner. Its frozen request
stays stored for an explicit retry; opening or reading does not replay it.
Attempted requests and inspection-only upgrade records still report uncertain
delivery and require receipt inspection before any resend.

Saved turns distinguish complete, failed, cancelled and interrupted work. Error
messages are not assistant replies. After restart, accepted work is marked
interrupted and is never replayed. Opening the conversation finds that work
among the turns changed since the last open looked (`openedThrough`, a storage
revision, when the storage keeps them), so an open reads every turn only the
first time, or always on a storage without revisions. API reservations interrupted before admission
were never dispatched; only another explicit send can start them. Storage failure
retains unsaved output in the current handle and prevents new submissions through
that handle. Repair storage and call `retrySave()` to save the retained result;
this never reruns inference. Disposal and shutdown also retry that pending save
and report failure without discarding it. Do not blindly resend the message.

Ordinary Codex tool-failure cleanup retains both returned Stop failures and
thrown native control errors as unconfirmed cleanup. The existing runtime keeps
that failure unavailable and blocks Send/selection until explicit `cancel()`
confirms the same owner's cleanup. It retains the original error and shared
peer process/thread ownership; neither Stop retry nor selection replays work.

Native acknowledgement can be lost after the engine received a message.
`inspectDelivery({ messageId })` checks its native history and returns an accepted
receipt only when that message is found. It also recovers output for an already
accepted message interrupted by restart. Output remains interrupted unless the
adapter can prove native completion; Codex checks the native turn's saved status.
Completed application turns, cancellation/failure status and saved application-tool
receipts are retained. Repeated inspection does not duplicate messages or execute
tools. An application tool without a verified result keeps the turn interrupted,
even if native history reports completion; inspect that operation's target before
requesting another execution. API connections have no native history to inspect and keep their saved
receipt without claiming recovery.

Recovery commits output and receipts together. If storage fails, restore access
and retry the inspection; native work is not repeated. An unknown result leaves
the submission unresolved. A message in another segment must be inspected after
selecting that segment's engine; recovery never revives a rewound turn. Neither
inspection nor reopening sends the message again. If native process cleanup fails,
the handle reports unavailable and rejects new work; `cancel()` retries that exact
owned cleanup rather than starting another process.
Claude streaming startup can fail after the host admits an execution but before
it returns a stream. The adapter preserves that execution identity and the host's
actual cleanup proof; a rejected startup never supplies a successful stop proof.
Unconfirmed cleanup retains the identity through the existing native binding for
Stop/recovery. If binding publication also fails, the original startup failure and
in-memory custody remain, with the persistence error in `bindingError`; durable
restart recovery is not established until that binding can be saved.
During Claude initialization, the trusted `onStarted(executionId, stop)` callback
shares the process factory's existing private cleanup closure. It may follow the
host's early ID-only publication; the turn owner accepts the cleanup receipt
without saving or publishing the same execution again. The owner keeps
that receipt in memory until initialization transfers the native handle or
confirmed cleanup and binding release finish. Cancel and startup failure join the
same stop promise; the client is not treated as initialized before its handshake.
Unconfirmed cleanup or failed release retains the exact-ID receipt for Stop retry.
Historical missing-handle recovery and local foreign/missing-ID refusal are unchanged;
no receipt is reconstructed from mere process absence or stored in conversation data.

Runtime-owned transcripts persist completed commentary by default. A server can
supply `persistCommentary: false` to `createConversationRuntime()` when its product
requires progress to remain transient. Live streams still publish and complete;
only commentary is excluded from subsequent canonical writes, including native
output recovery. Assistant answers, reasoning, tool receipts and native provider
history are unchanged. The existing Codex output owner retains item/fingerprint
deduplication without writing a commentary row. Existing saved rows are never
removed or repaired. Supplied native owners retain their own transcript policy;
`open()` refuses a supplied conversation with this opt-out rather than silently
persisting commentary or changing the host's owner.
For runtime-owned Codex streams, an exact completed native item can emit the
existing `message` event with `status: "complete"` and its verified canonical
authored turn. Item custody remains private and is retained across steering;
a pending request alone does not invent a canonical row. The completed item text
replaces partial deltas and is carried once through the existing admission owner.
If completion precedes admission publication, its exact request's existing
progress custody holds it until accepted has been published; completion is then
published before the original delivery commit permits native tools. Completion
can resolve a pending captured message only to that same admitted row, not a
successor. Subscriber authorization rechecks the captured native owner and
unsealed request before delivery. Ordinary stream reads, repeated completion and fingerprint cleanup do not replay
it. A canonical patch for the same output keeps the existing saved message
identity rather than publishing a second transient completion. A first-seen
completion without captured authored custody does not gain it from the newest
request. This storage/completion option does not establish native progress/tool
same-response association or a pre-effect progress bound.

An optional `limits.timeoutMs` deadline aborts work and waits for owned cleanup;
a failed cleanup is still reported as unavailable rather than as a successful stop.

The supplied memory and file adapters also provide `readMetadata()`,
`writeMetadata(value)` and `updateTurnMetadata(turnId, patch)` inside the existing
storage transactions. Runtime state occupies `metadata.runtime` at conversation
and turn level. Custom adapters must commit that state with accepted messages in
the same transaction. The file adapter remains one-writer storage.

A conversation's `metadata.runtime` is version 4 (`version: 4`). Beside its
registry (`segmentId`, `engine`, `configuration`, `binding`, the retained
`predecessors` and the continuity a replacement handed over), it holds:

- `request`: the current request, with only the fields the application authored.
- `replacement`: a replacement's allocation, only while one is unfinished.
- `changeover`: the conversation's changeover record, the shape a host's record
  has: `lastEngine`, `engines` (each engine's `seen`, `seenThrough` and the
  delivery attempt it has not confirmed, `pending`, the API engine's under
  `api`), `replacement` (`status` `preparing`, `ready` or `accepted`) and
  `retiredConversations`.

A new conversation starts with
`changeover: { lastEngine, engines: { [engine]: { seen: {} } } }`. When a
replacement is accepted, its predecessor in `predecessors` keeps `acceptedAt` and
`successorConversationId`, the record lists the retired native conversation in
`changeover.retiredConversations`, and `changeover.replacement` stays, with
`status: "accepted"`. Opening refuses any other version
([offline upgrade](#offline-upgrade-to-version-4)).

`createConversationStorage({ readRecord, writeRecord, deleteRecord, recordVersion })` is exported
for custom single-writer record stores. Each record contains `{ turns: Map,
metadata: object }` and, once an API conversation is compacted, `summary: { text,
throughTurnId }`; a missing record uses an empty map and metadata object. Its
copy-on-write transaction methods match the supplied memory/file adapters. Saved
records are shared and never changed in place; a transaction copies only the turn
map and the turns it changes. The optional `recordVersion(id)` returns a cheap
token (the file adapter uses device, inode, size and modification time) that
changes whenever the saved record changes; the parsed record and its message index
are then reused until the token changes. It
calls `writeRecord(id, draft, transaction)` to commit a successful transaction.
Record formats that store the canonical transcript can use `transaction.readTurn()`
while serializing, without copying the transcript's ordering and role logic.
Publish the new in-memory record only after its durable write succeeds. The adapter
serializes writes through one instance, not across processes. A database-backed
application with concurrent writers must implement `read`/`write` using its own
database transaction or hold that transaction across record loading and commit.

The API driver runs each reply on the agent engine, `@jskit-ai/agent`. It supports
application action tools and authorized attachments, and reports steering and native
goals as unsupported. Limits can bound input and output characters, output tokens,
steps and request duration. `limits.maxOutputCharacters` bounds each step's text
and the final reply; reasoning is bounded by output tokens instead.

A long conversation is compacted rather than refused. `limits.contextTokens`
(default 128,000) is the model's window, and the engine's sizes scale to it. Past
the engine's compaction point, everything but the latest turns is folded into a
summary written for the model, and storage keeps that summary with the last turn
it covers (`writeSummary`). Later turns read only the turns after it
(`readTurnsAfter`) and send the summary in the system prompt; messages are never
deleted. Should compacting fail, the engine's last-resort cut drops the oldest
messages and tells the model so. A bound conversation's host owns its transcript,
so it is not compacted, and history an application supplies as `apiHistory` is
used as given. History turns within the newest 20 messages send their files again;
older turns name their files without their content.

`apiTurnNote({ context })`, a server-owned function `createConversationRuntime`
takes beside `apiHistory`, adds the application's note to one API turn: the text
it returns for the turn's context goes before that turn's message, to the model
alone. It is never saved, so no later turn reads it, and `""` adds nothing. The
database-backed assistant uses it for the page the person has open (the
Assistant guide's "The page the person is looking at").

Each reply streams one message per step: `reply-1`, `reply-2` and so on. A step
that also calls actions ends as commentary, complete before the first of its actions
runs, and the reply's last step becomes the answer. The answer leaves out words already shown as commentary, unless they are
all the reply says. Reasoning a model writes inline in `<think>` tags is kept as
reasoning, including tags split across chunks. Provider tool markup and DeepSeek's
own tokens never reach visible text, and a call written out as text never runs: the
markup check below tells the model so. Every structured action call runs through
the same authorized execution and saved receipts; a call to an action the model was
not given is answered as a tool error, and nothing runs or is saved for it. A
failed action reaches the model as its error; an unknown outcome or a broken
receipt ends the reply at once with its error. A completed step is required before
any of its calls runs.
Results of earlier turns past 6,000 characters are cut, and the third, fifth and
eighth identical call in a row tells the model it is not making progress.

A finished reply gets the engine's checks. Each sends it back once to carry on from
its own steps: raw markup (nothing in it ran), a reply that stops at announcing
its next step, and, when neither ran, a claimed action that the reply's own
actions do not support (one short model call compares them). A claim the check
names is judged again, in one more short call, on the passages of the reply's own
action results that best match it, read in full rather than the check's short
excerpt: one the reply passes on from a record it read, such as an email saying
the documents were forwarded to the vessel at 08:35, even in other words, does
not send it back. A claim in the first person singular ("I forwarded it…") is
always the assistant's own, and one that no action result speaks to stands
without that call.
The completion metadata names the check as `check`. A reply that ends with the
engine's own account of where it got to is never sent back as stopping short.
The reply a check sends back has already streamed, so its redo takes its place:
the redo's first message, the progress of a step that calls actions or the
answer itself, is published under the sent-back answer's id, and the runtime
replaces that text where it is. That message, and every later one under the same
id, carries `withdrawn: { text, check }`: the words the person saw and the check
that sent them back. The runtime keeps it on that message in the live stream,
its events and the saved turn (on the answer instead, when the conversation does
not keep progress), never as a message of its own, so nothing counts it as an
answer, and no later turn's model input reads it. The transcript shows it as a
collapsed "Withdrawn draft" line the person can open, above the rewrite, with
why it was rewritten in plain words: raw markup, stopping at announcing what the
assistant would do next, or saying things the assistant had not looked up. A
reply the person never saw, such as one that was only markup, carries none.

The reply leaves the turn's answer the moment it is sent back: the message shown
in its place has no words until the rewrite's arrive, and the transcript says
it was rewritten only once they do. A turn that stops, runs out of time or fails
before a rewrite takes its place saves that failure and no answer, never the
draft; so does one stopped while its claims are being checked. A failed call in
the rewrite ends it with the engine's account, as any reply's does, and a rewrite
with no words to show fails the reply with "The answer a check sent back was
rewritten without any words to show." (`assistant.conversation.rewriteEmpty`).
An answer that replaces another later carries only its own draft.

The checks are on by default. An application's API client turns them off with
`answerChecks: false` on the client its `apiClientFactory.resolveClient`
returns, beside its `effort` (an assistant surface's
`assistantServer.<surface>.answerChecks`): each reply is then shown as the model
wrote it, with no check, no extra model call, no redo and no withdrawn draft. A
value other than `true` or `false` fails the reply before any model call, with
"An API client's answerChecks must be true or false."

A reply counts its application tool calls one by one, since a model may ask for
several in one step (DeepSeek usually asks for two). Its limit is the turn's
(`limits.maxToolCalls`, 32 by default, or the tool set's own `maxToolCalls`, such
as a surface's `assistantServer.<surface>.maxToolCalls`). Once the calls left
cannot cover another step as wide as the widest so far, or none are left, one
final step withholds the tools (`tool_choice: "none"`) and tells the model to
answer from what it has gathered and say what it could not check, and the turn
completes with that answer. A call past the limit never runs: its result tells
the model so. Only a final step that asks for tools again fails the turn, with
"The assistant reached the application tool-call limit for this turn."
(`assistant.conversation.toolCallLimit`). A check's redo has only the calls the
turn has left. A reply runs at most `limits.maxSteps` steps, by default one more
than its call limit, so the call limit, not the number of steps, ends a long
turn. Out of steps (a smaller `limits.maxSteps`), or past the engine's 15-minute
reply deadline, it ends with the model's own short account of what it did and
what is left, and the completion metadata says why as `unfinished`. Failed model calls are tried
again six times with growing waits (or the provider's retry-after), about two
minutes in all. When nothing has been done yet, the call's error fails the turn as
status information; after some steps, the engine's account ends the reply instead.

Admission precedes every model call. The first resolves the authorized connection,
checks access and admits the request; every later call (steps, checks, summaries,
accounts) authorizes the same connection again and stops the reply when access is
gone. A reply reasons at the conversation's `effort`, else the one its connection
declares (an AI integration's `settings.effort`, or the client's `effort`), sent
on every call (steps, checks, summaries, accounts) as the AI SDK's standard
reasoning setting in each provider's own field, and as OpenRouter's own
`reasoning` option, the one its adapter reads. Without one, the reply's steps ask
for reasoning at high effort, whatever the provider is called: adaptive thinking
for Anthropic-format models and `reasoning_effort: "high"` alone for DeepSeek
models in the OpenAI style (`REASONING.on`), and the standard setting for every
other model, which its SDK sends in its own field (`reasoning_effort` for
OpenAI-compatible hosts, Groq, Mistral, Cerebras and Together, `reasoning.effort`
for OpenAI's Responses, xAI and OpenRouter, `thinkingConfig` for Google). An SDK
that knows its models (OpenAI's Responses, Anthropic, Google, xAI, Mistral) leaves
it out for one that cannot reason; the others send it. OpenAI's chat completions
adapter (an assistant's `provider: "openai"`) sends it to any model, and OpenAI
refuses it for one that cannot reason, so its models reason only at an effort
they are given. Perplexity's adapter takes no reasoning setting. The checks,
summaries and accounts do not reason by default. A provider that refuses a call
asking its model to reason (400 or 422) fails the reply, naming the setting that
turns it off: the connection's effort set to `provider-default`. Nothing is sent
again without reasoning. A connection's effort outside the engine's levels is
refused before any model call.
The system prompt is the configured
instructions, then the summary. The engine's state note with the current UTC time
follows the conversation as its last message, so the provider's prompt cache keeps
the whole history from one turn to the next.

An application can set server-owned `limits.maxApiToolProgressCharacters` to a
positive safe integer to bound the decoded text accompanying confirmed API tool
calls. The API driver rejects oversized progress before executing any call from
that response; it does not clip the text or ask the model to repeat the operation.
Omit the limit to retain the original API policy. It does not change final-answer
limits or the step limit. This option
applies only to the direct API carrier; native tool progress needs association
with its exact admitted native use at that engine's execution boundary.

An application can additionally set server-owned `limits.maxFinalReplyCharacters`
to a positive safe integer. This bounds completed, decoded assistant replies in
JavaScript string characters, independently of raw transport and application-tool
argument limits. An oversized reply fails the turn rather than truncating or
saving it as an accepted answer; the accepted user request remains. Omit the
option to retain the driver's existing output policy. The common runtime checks
normalized completed messages; its generic Codex adapter also guards canonical
assistant writes before native output enters application storage. Claude and
OpenCode delivery recovery applies the bound to the joined decoded native reply
while retaining the proven user admission and avoiding another inference. An advanced
host supplying its own native runtime retains that runtime's writer policy.

The state note carries the current time; no action runs before inference. Uncertain application effects stop the turn; nothing
silently retries them. The legacy database service delegates to the same driver through its
transactional adapter over the existing conversation, message and request-claim rows.

### Authorized attachments

Upload storage, file access and retention belong to the application. Pass an
`attachments` resolver to `createConversationRuntime()` and send opaque IDs:

```js
const runtime = createConversationRuntime({
  storage, authorize, connections,
  attachments: {
    async resolve({ attachmentIds, context, conversationId, signal }) {
      // Check access to each ID for this actor and conversation before reading.
      const files = await uploads.readAuthorized({ attachmentIds, context, conversationId, signal });
      return {
        attachments: files.map(file => ({
          attachmentId: file.id, fileName: file.name, size: file.bytes.length
        })),
        content: files.map(file => ({
          type: "image", image: file.bytes, mediaType: file.mediaType
        }))
      };
    }
  }
});
await conversation.send({ messageId, text: "Describe this image", attachmentIds: [uploadId] });
```

The resolver returns receipts in the requested order and AI SDK content parts.
All four engines accept extracted `{ type: "text", text }` and
`{ type: "image", image: Uint8Array, mediaType }` parts. Supported image media
types are PNG, JPEG, WebP and GIF; the selected model must also support image
input. The API driver additionally accepts `{ type: "file", data: Uint8Array,
mediaType, filename? }` when supported by its provider. Native drivers reject
other binary files explicitly; extract their text or supported page images in
the application's resolver. JSKIT does not fetch attachment URLs or open
caller-supplied paths.

The native Codex owner maps already authorized local image descriptors to native
input internally. The host retains upload authorization, leases and storage;
applications do not assemble a separate native image-input mapper. This does not
change the common resolver's byte-content contract.

A send accepts at most ten distinct IDs and may contain an empty `text` when it
has attachments. The resolver must return one receipt per ID with `attachmentId`,
`fileName` and nonnegative integer `size`; an optional `reference` labels it in
the transcript. Extra receipt fields are discarded. Transcript and delivery
receipts never store file bytes. Native engines may retain their own input in
native history. Retain authorized uploads according to the application's policy.

`limits.maxAttachmentBytes` defaults to 8 MiB for all file content used in a
dispatch, including history. API history re-resolves saved files before each
request. Conversation replacement re-resolves attachments included in its
retained briefing; returning to native history supplies files in changed
messages. Unavailable files or denied access fail before dispatch, rather than
silently dropping content. Identical accepted retries return their saved receipt
without rereading or resending files. Attachment capability is enabled only when
the application supplies a resolver.

### Application tools

Pass the application's existing JSKIT action catalogue as `actions` to
`createConversationRuntime()`. The common runtime uses `createServiceToolCatalog`
for authorized discovery, input/output contracts and execution through the
`automation` channel. It does not create another action registry or bypass action
permissions. The conversation's `authorize` callback is checked again with
`operation: "tool"` before executing a requested action. The action receives the
turn's abort `signal` in its trusted execution context.

Applications with narrower rules for particular turns may supply
`toolPolicy({ actionId, kind, context })`, returning a boolean. For example, an
application notification can allow only `kind === "query"`. This policy filters
discovery and is checked again at every execution. It supplements action permissions; it cannot grant an action
that the actor otherwise cannot use. The lower-level `createServiceToolCatalog`
accepts the same callback as `isActionAvailable`.

The API adapter sends these tool schemas using the selected provider's supported
protocol and continues after receiving each result. It resolves the same
authorized connection again before every inference. No reply-or-tool JSON
envelope is required in application instructions. Codex carries calls through its
native dynamic-tool protocol. Its search, contract and execute entry points stay
fixed for the native thread while action availability and permissions are checked
through the current catalogue. Claude uses the same fixed discovery tools through
its SDK MCP control connection. JSKIT matches each request to its admitted native
tool identity and arguments before shared execution. OpenCode's native plugin
uses a private authenticated loopback connection owned by its adapter. Each call
must match a native tool part in the currently admitted turn before shared
execution. Neither path requires a separately configured tool service.

Calls and results are committed in the accepted turn's
`metadata.applicationTools`. A reservation is saved before execution, and a result
is saved before inference continues. Repeated call IDs within that admitted turn
return their recorded result; conflicting arguments are rejected. A later user
or application turn owns separate call identities, even if the model reuses an
ID. An interrupted reservation without a
result or a server failure after execution stops the turn with an unknown-outcome
error instead of executing again. A `query` action changes nothing by its
declared kind, so its own failure, whatever its status, is a known outcome: its
result says `changedNothing: true`, the call is complete, and the model is told
of the failure and carries on. Applications
still make each action tolerate a repeated request in its own domain, and
inspect uncertain external effects.
The runtime cannot infer whether two different call IDs mean the same mutation.

Events with `type: "tool"` carry the call's `id`, `name`, `arguments`, `status` and,
after completion, `result`. The saved result distinguishes action success from
failure. If a result cannot be saved, `retrySave()` persists the retained result
without rerunning the action. Cancellation waits for an already invoked action to
settle; actions must honor their signal where cancellation is supported.

`limits.maxToolCalls` defaults to 32 per turn, including repeat requests. A tool
set may carry its own `limits.maxToolCalls` (a surface's
`assistantServer.<surface>.maxToolCalls`), which its conversations' calls are held
to instead, and which every engine is given as the tools' `maximumCalls`. Past
the limit no call runs. The API engine ends the turn with a step that answers
without tools (above). Claude and OpenCode name the model step a call comes from
(Claude's message, OpenCode's assistant message): the calls past the limit in the
step that went past it are refused without running, each answered with
`{ ok: false, error: { code: "assistant_tool_call_limit", status: 429, message } }`,
whose message tells the model to answer from what it has gathered and say what it
could not check, and a call from a later step fails the turn
(`assistant.claude.toolCallLimit` for Claude,
`assistant.conversation.toolCallLimit` for OpenCode). Codex names no step for its
calls, so each of its calls past the limit is refused the same way, up to
`REFUSALS_WITHOUT_STEP` (8, twice one step's usual batch of four calls), and a
call after those fails the turn with `assistant.conversation.toolCallLimit`. The
budget is the authored request's, so a native goal's later turns have their calls
refused too and still complete with the model's replies.
`maxToolArgumentBytes` and `maxToolResultBytes` use the service catalogue's existing
defaults (32 KiB and 48 KiB); a longer result reaches the model as its first part,
which it reads on in ([tool result size](./assistant.md#database-surface-action-tools)).
These bounds also apply during streaming and before
call reservation; discovery switches to bounded catalogue entry points using the
existing `maxDirectTools` and `discoveryPageSize` settings.

#### Unsaved tools

An action declaring `extensions.assistant.unsaved: true` is an unsaved tool: its
call and result live only in the turn's memory. The runtime saves no reservation
or result for it, publishes no `tool` event and leaves it out of
`metadata.applicationTools`, so a turn whose only calls were unsaved saves the
same `applicationTools: []` as a turn without calls. A repeated call id reads the
turn's memory. A lost outcome ends the turn with the generic
`assistant.turn.requestIncomplete` error, which names no tool. The kernel writes
no `action.execution` log line for the call.

The history holds no placeholder: one would sit beside the turn's dated message
and tell when the tool ran. Instead the tool's description carries a fixed note
that its call and result are kept only for this reply, so the model calls it again
when a later message needs them. A step that only ran unsaved tools takes no
`reply-N` number, so the saved message and call ids show no gap.

Only an engine whose whole history the runtime owns offers an unsaved tool. Each
driver declares `unsavedToolsRefusal`: empty for the API engine, and a plain
reason for the others, since Claude Code's session files, Codex's thread rollouts
and OpenCode's session store each hold every tool call and its result, out of the
app's reach. The catalogue's `resolveToolSet(context, { offerUnsaved,
unsavedRefusal })` offers unsaved tools only when `offerUnsaved` is true, and only
directly: the discovery tools never search, describe or run one. Each tool set
lists what it holds back in `withheld`, as `{ name, actionId, reason }`.
`createConversationTools()` refuses a supplied tool set that offers an unsaved
tool unless its `offerUnsaved` is true, so completed-response, bounded-task and
goal paths never save one.

A reply that offers an unsaved tool asks OpenAI's and xAI's Responses APIs not to
store the request (`store: false`). Other providers keep requests as their own
data-retention terms say, which is outside the app.

### Steering an active native turn

Codex, Claude and OpenCode report `capabilities.steering: true`. Send a distinct
message ID with `steer: true` while the conversation is working:

```js
await conversation.send({
  messageId: newMessageId,
  text: "Keep the existing layout and change only the colours.",
  steer: true
});
```

The runtime checks authorization with `operation: "steer"`, resolves any supplied
`attachmentIds`, and records a separate application turn only after native
admission. Earlier displayed output retains its identity. Application actions
already in flight keep their original actor and saved result. A repeated accepted
message returns its receipt without resending.

Codex uses its active-turn steering operation. Claude writes the instruction as a
plain user message on the same process; Claude Code acknowledges it as queued and
reads it when the running tool call returns. Steering never interrupts a running
command: Claude's Ctrl+B control moves a long foreground command to the background,
where it keeps running, so Claude reads the instruction at its next step. OpenCode
admits the instruction in the same session
and follows the new input through completion. No adapter recreates the native
conversation to imitate steering.

Steering an idle conversation fails; submit a normal message instead. A rejected
instruction does not become an accepted history entry. A lost acknowledgement
remains uncertain until `inspectDelivery()` finds native proof. `cancel()` stops
the whole active run, including steering and pending native work. A configured
request deadline applies to the whole run; steering does not extend it. API
connections report steering as unsupported.

### Stopping one background task

Claude and Codex report `capabilities.backgroundTasks: true`: their turns run
work beside the conversation (Claude's background Bash commands and agents,
Codex's background commands), list it, and stop one piece of it without
stopping the turn. API, OpenCode and scoped conversations do not.

```js
const answer = await runtime.stopPersistentConversationBackgroundTask({
  conversationId,
  namespace, // a host-prepared conversation's namespace; omit it otherwise
  taskId,
  context: authenticatedContext
});
// { ok: true, stopped: true }, or { ok: false, stopped: false, messageCode, error }
```

The runtime checks authorization with `operation: "cancel"` before anything
else, so another person's conversation is refused (`conversation_forbidden`)
whether or not it is open. It reaches only a conversation open on this server;
any other is refused (409, `conversation_background_task_unavailable`,
`assistant.conversation.backgroundTaskUnavailable`), and so is an engine without
the capability (400, `conversation_background_task_unsupported`,
`assistant.conversation.backgroundTaskUnsupported`). The engine's provider handle
(`stopBackgroundTask({ taskId, context })`) then answers, and refuses an id it
does not run. A stopped task never makes its turn read as interrupted or failed.

Claude's native turn lists its tasks in `read()` and the `background_tasks`
diagnostic, and stops one with Claude's `stop_task` control; how a stopped task
settles its turn is described with Claude's Stop, under
[Claude delivery, steering, Stop and background tasks](#claude-delivery-steering-stop-and-background-tasks).
Codex's provider keeps each background command it sees start (a
`commandExecution` item with a `processId` and `source: "unifiedExecStartup"`)
until Codex completes it. `readBackgroundTasks(threadId)` answers
`{ backgroundTasks, tasks }`: the count of the thread's open commands and the
oldest 50, each `{ id, kind: "command", description, startedAt, status }`, where
`id` is Codex's item id, `description` the command's first 200 characters,
`startedAt` when the provider first saw it, and `status` is `running`, or
`stopping` once a stop is asked for. The run owner publishes
`{ type: "diagnostic", stage: "background_tasks", nativeEvent, threadId,
backgroundTasks, tasks }`, the event Claude's turns publish, when a command
starts (`item/started`), completes (`item/completed`) or is asked to stop
(`stop_requested`, then `stop_unconfirmed` if Codex does not confirm it).
`stopBackgroundTask(threadId, taskId)` checks that Codex's terminal list still
names that command for its process, then ends only that process with
`thread/backgroundTerminals/terminate` (`{ threadId, processId }`), and answers
`{ ok: true, stopped: true }`. A stop Codex does not confirm answers
`{ ok: false, stopped: false, messageCode:
"assistant.codex.backgroundTaskStopUnconfirmed", error }`; the turn and its
observation stay as they were. An id that is not running, or a conversation with
no live Codex provider, is refused (404, `codex_background_task_not_running`,
`assistant.codex.backgroundTaskNotRunning`) without asking Codex.

### Native goals

Codex and Claude expose `capabilities.goals`; only Codex exposes
`capabilities.goalBudgets`. API and OpenCode conversations report goals as
unsupported. These operations belong
to the server runtime; an application calls them through its authorized transport.

```js
const state = await conversation.read();
await conversation.updateGoal({
  action: "set",
  messageId: goalCommandId, // Required when goalCommands.set.delivery is "message".
  expectedSegmentId: state.segmentId,
  objective: "Implement and verify the requested change.",
  tokenBudget: 40_000 // Optional; only when goalBudgets is supported.
});

const goal = await conversation.readGoal();
await conversation.updateGoal({
  action: "pause",
  expectedSegmentId: (await conversation.read()).segmentId,
  expectedGoalId: goal.id
});
```

Commands whose `goalCommands[action].delivery` is `"message"` require a stable
`messageId`. Resume, pause and cancel require the current `expectedGoalId` and
`expectedSegmentId`, preventing controls from acting on another native
conversation or goal.
Commands are authorized with `operation: "goal"`; inspection uses `readGoal`.

A host-bound native conversation can report `segmentId: null` before its first
thread exists. Pass that explicit value from the latest read; do not invent an
ID or omit the expected identity. The original native owner allows only the
initial Set to prepare a thread from that state. Later controls use the actual
thread and current goal identity. A stopped or replaced thread does not become
an unstarted conversation; its existing recovery and replacement checks still
apply. The supplied client binding preserves the value automatically.
Background goal reads keep controls available for the last verified current
conversation observation. An initial read or changed native segment blocks
commands until its goal target is verified; a supplied pinned goal target may
differ from the visible chat segment. Actual goal commands remain serialized,
and each sends the displayed goal and target identities for server validation.

Claude uses its original native `/goal` commands through ordinary message
admission. Set and resume require idle work; an unfinished goal must be cleared
before another is set. Pause stops the current work while retaining the goal.
Cancel proves the current work has stopped before sending `/goal clear`, so it
also requires a stable `messageId`. Failed cleanup blocks clear and leaves cleanup
retryable through `cancel()`. These commands accept neither attachments nor a token
budget. After replacement or engine change, an ordinary Send must deliver the
pending continuity briefing before a goal can start.

Claude's goal validation runs before native interruption or Send. Rejected
conditions, including reserved commands such as `clear`, return
`conversation_invalid_goal` (HTTP 400, `delivery: "not-sent"`). The shared
delivery binding retains a failed attempt for correction or dismissal rather
than presenting an uncertain receipt. Errors from native execution, storage or
acknowledgement remain separate; this validation result never licenses replay
after a transport failure.

Codex uses native goal controls and may attach a goal to ordinary active work.
Starting another goal after completion requires the completed goal's ID. These
controls accept neither attachments nor authored message receipts. They return
the native goal state; clearing returns `null`. Codex pause/clear prevents future
automatic continuations but does not interrupt an already running turn;
`cancel()` stops that work.

Claude Set, Resume and Clear return the same admission receipt as `send()`.
Reusing an accepted command's `messageId` returns its receipt without executing
it again. If a bound native turn finishes during Set or Resume preparation and
returns `conversation_steer_turn_finished` with `delivery: "not-sent"`, the runtime
waits for that dispatch's cleanup and final save, then tries the same goal command
once through normal admission. It rechecks access, cancellation and goal identity;
a repeated rejection or uncertain delivery remains an error.
A lost acknowledgement stays uncertain until `inspectDelivery()` finds
native proof. Codex controls use the existing native goal identity checks;
refresh `readGoal()` after a failed control before choosing another action.
Older Codex goal-message records remain inspection-only and require offline
inspection; native goal state cannot prove an authored message receipt.

Codex schedules its own continuations. The native turn owner preserves its
transcript grouping and saved output. When an admitted request continues, JSKIT
checks access again and retains that request's actor, tool budget and effect
receipts. A goal control alone grants no application-tool authority. A terminal
goal notification does not settle the run until its final native turn and
persistence callbacks have finished. The configured request deadline covers the
admitted request, including its continuations. `read()` includes the last observed
`goal`; `readGoal()` queries native state without pausing or resuming it, including
work started by another native client. Reopening does not resume unobserved goal
work automatically.

An admitted standalone Codex application-tool failure retains the same failure
through both native completion orders. If direct interruption reaches its saved
terminal before the native completion notification, the existing observation-stop
owner still pauses the same active goal, verifies native idleness and saves the
stopped barrier before the request settles. This handoff requires the same latched
tool error and current provider/thread/turn; user cancellation, account invalidation
and host-supplied native ownership keep their existing policies. It does not retry
an effect or grant goal controls application-tool authority.

A thrown Stop error remains a cleanup failure until the original native owner
confirms recovery. When a Stop checkpoint propagated the admitted tool error,
only the cleanup annotation introduced for that exact error is retired after its
same recovery task succeeds with the current provider/thread/turn unchanged.
The authored tool failure remains failed. This does not clear cleanup annotations
for genuine control refusals, prior cleanup failures, cancelled owners or failed
recovery.

After restart, call `inspectDelivery({ messageId })` for an actual authored Send
or steering message. Codex checks that exact native receipt and recovers output
through the original native turn owner when the saved thread and run establish
ownership. Saved cancellation, failure and application-tool receipts remain
authoritative. An older binding without the original run record, or a run owned
by a different request, reports a `recoveryLimitation` and preserves stored
history. Inspection never sends the message again. Use `readGoal()` to inspect
native goal controls; they have no authored message receipt to reconstruct.

### Native coding tools

The native drivers disable built-in tools by default. An application that intends
to run coding agents can explicitly grant them in its server-side host:

```js
host: { workdir: applicationWorkdir, nativeTools: true }
```

`conversation.capabilities.nativeTools` reports this grant. Codex can execute
commands and edit files; Claude enables its built-in command, file and notebook
tools; OpenCode enables its command, file and task-list tools. The application
still controls the execution account, working directory and environment. This
grant uses that account's filesystem permissions and adds no OS sandbox. A
multi-user host must supply its managed execution facility and appropriate
isolation. User messages and model configuration cannot enable these tools.

Custom-provider Codex model catalogues use the native Codex allowance of 10,000
tokens for tool output, rather than a 10,000-byte cap. This lets ordinary source
and guidance reads return the same amount of content as native models. Tool
output remains bounded; this allowance is separate from the model's context
window, response limit and provider usage quota.

Ambient hooks, MCP integrations and skills remain disabled. Native subagents and
interactive permission questions are not enabled by this grant. Application
`actions` continue through the authorized, durable tool executor above. The API
driver does not provide native coding tools.

Hosts that require a session command wrapper can also supply its absolute
executable path:

```js
host: {
  workdir: applicationWorkdir,
  nativeTools: true,
  commandWrapper: sessionCommandExecutable
}
```

The executable receives the original shell command as one argument and runs under
the configured host identity and environment. It owns the application's command
policy and execution. JSKIT owns the Codex hook, Claude SDK callback and OpenCode
tool interception that deliver the command. It quotes both the executable and
command without evaluating the command first. A missing or invalid wrapper is
an error; there is no unwrapped fallback.

Codex installs and trusts only this exact hook in its thread configuration; it
does not write the shared CLI account configuration. Claude retains safe mode
while registering the explicit SDK callback. Other ambient hooks stay disabled.
The wrapper applies to shell commands, not native file-editing tools; the managed
execution identity remains the filesystem boundary for those tools.

### Supplied Claude integration

Install Claude Code and log in with `claude auth login` under the application's
server identity. The ordinary single-user host uses that account and owned POSIX
process groups. It requires no hosted editor, project tooling or application-specific
startup callbacks:

```js
const runtime = createConversationRuntime({
  engine: "claude",
  host: { workdir: applicationWorkdir },
  storage: createFileConversationStorage({ directory: privateConversationDirectory }),
  authorize: ({ context, conversationId, operation }) => canAccessConversation(context, conversationId, operation)
});
const conversation = await runtime.open({
  id: applicationConversationId,
  context: authenticatedContext,
  configuration: { systemPrompt: "Answer concisely.", model: "haiku", effort: "low" }
});
await conversation.send({ messageId: applicationMessageId, text: "Hello" });
await conversation.wait();
await runtime.close();
```

The native identity, working directory and credential-home binding remain in
server-side runtime metadata. Prompt changes replace the process while preserving
native history; compatible model/effort changes use native controls. Account changes
are rejected by default. An application that owns its conversations and authorizes
the current workspace account may opt into `host.allowAccountChange: true`. At
the conversation's next idle admission, the existing account guard confirms the
old process has stopped before saving the new identity and resuming the same
native history; it never stops a running turn. Failed cleanup blocks adoption
until the existing Stop recovery succeeds. Completed response receipts still
require their original saved account; this option cannot rebind past effects. Application access
is checked again after native preparation and before dispatch. Built-in tools are
disabled unless the server grants `host.nativeTools`. Optional application `actions` use the shared
executor and authorized attachments use the common resolver above. Steering uses
the shared operation described above. Goals use the extracted native commands
through the same admission and delivery path; see Native goals above.
The application-tool transport was verified with Claude Code 2.1.287.

Native login checks use the extracted production status reader. Concurrent reads
share a query; public account details may be reused for 30 seconds while native
credential-file metadata is unchanged. File changes invalidate the result,
failed reads are retryable, and signed-out JSON is distinct from a failed query.
On macOS, only concurrent reads are shared because native credentials may live
in the keychain. JSKIT does not parse credential contents for this cache.
Without the explicit host opt-in, the extracted native account guard prevents a
different signed-in Claude account from resuming owned history. Authorized external-provider connections can rotate
their API keys while retaining the native conversation; application authorization
still decides which connection the caller may use.
Compatible connection/key changes use the production flag-then-model control
sequence on the existing process. Selected connection credentials and model
overrides are installed after initialization, rather than in process arguments
or its startup environment. Returning to the native connection clears those
overrides and restores any explicit standalone host routing. Changed system
instructions still require a confirmed stop and resume of the same native history.

An authorized API connection can use the same `connections` resolver and
`{ systemPrompt, integrationId, effort }` configuration as Codex. JSKIT configures
the selected provider's endpoint, exact model, background models and compaction
window. The native `[1m]` context flag is added where required; it does not rename
the model. No native subscription login is required for this connection. Use
`select()` with a complete configuration to change provider or return to the
native account while retaining the Claude conversation. An explicit `model` must
match the connection. The connection resolver authorizes the current key before
dispatch; rotating an authorized external-provider key preserves the conversation.

For a retained supplied-store host, verified native cleanup makes the saved turn
inactive even when its interrupted checkpoint rejects. The original checkpoint
error remains visible and is rethrown; the completion reports interruption rather
than successful teaching. Completed-answer checkpoints still gate settlement and
canonical final receipts. Failed native cleanup retains its original retry owner.

Advanced hosts may supply `host.execution` with `start`/`stop`, `host.env`,
`host.commands.claude` and `host.limits`. The common execution request carries the
executable, arguments, directory, environment, stream requirement and resource
limits. The supplied local facility rejects unenforceable resource limits. Each
process it starts leads its own process group, and its processes live and end
with the server that started them: with its first process group it starts a
reaper process, which ends every group still held when the server ends in any
way (a crash, `SIGKILL`, a closed terminal), with `SIGTERM` and then `SIGKILL`
after the 3-second grace an ordinary stop gives. Each execution id it hands out
is `<bootId>:<uuid>`, where `bootId` is new for each server process. A
`stop(id, { allowMissingRecordScopeRecovery: true })` for an id the facility
does not hold answers `{ ok: true, scopeEmpty: true, stopped: false }` when the
id is another boot's (the reaper ended that server's groups) or a finished one
of this boot, and `{ ok: false, scopeEmpty: false }` when another local facility
in this process still holds it or the id has no boot prefix; without that option
the stop throws. Clean runtime shutdown drains its owned processes and preserves
native history for resume.

For account inspection, an explicitly supplied `host.execution.run` receives
the native status command with `mode: "capture"`, `cwd`, `baseEnv`, `signal`,
`timeout`, `maxBuffer` and resource limits. This lets a managed host apply its
finite account-check policy independently of the conversation service policy;
the status command runs in the credential home. Hosts without this operation
retain the supplied streaming capture and cleanup path. Applications still use
the same conversation API.

### Supplied Codex integration

Use the same operations, storage and authorization with `engine: "codex"` after
installing Codex and running `codex login` as the server identity. Configuration
takes `systemPrompt` and optional `model` and `effort`; omit the latter two to use
the CLI defaults. `host.commands.codex` can select the executable. The host must
support POSIX process ownership and private Unix sockets. Codex must support
paginated thread history; the shared-driver check used Codex 0.160.0.

The common driver uses the extracted `createCodexAppServerRuntime()` and
`CodexAppServerAgentProvider`. Conversations own separate native threads and
observer connections on a shared server per account/runtime scope. Stopping or
closing one conversation leaves other consumers' work and shared server intact. The
former process-per-conversation launcher has been removed.

A Codex app-server lives and ends with the server process that started it, as
Claude and OpenCode processes do. The runtime reuses only an app-server this
process started (its `runtime.json`, schema 20, records the `runtimeToken` this
process gave it). Any other `runtime.json` in the runtime directory, whatever
its schema, including one an earlier release wrote, is an earlier server's: its
app-server is retired, never reused. Before a single new launch the runtime
stops it through `execution.stop(executionId, { allowMissingRecordScopeRecovery: true })`,
and only an answer of `scopeEmpty: true` proves it gone. An unproven stop
refuses the launch with `<errorPrefix>codex_app_server_cleanup_required`
(`cleanupRequired: true`, not retryable); a socket that still answers after a
proven stop refuses it with `<errorPrefix>codex_app_server_runtime_busy`,
retryable. An app-server this process started is stopped the same way before it
is replaced, and an unproven stop refuses with
`<errorPrefix>codex_app_server_process_identity_unverified`
(`cleanupRequired: true`, not retryable). `ensure` and `stop` on one runtime
directory run one after the other in this process; there is no cross-process
lock, process-identity check or command hash.

Every Codex process this owner launches (the shared app-server in interactive and
Helper mode, and a local `codexInteractiveArguments()` terminal) starts with
`-c features.plugins=false -c features.apps=false`. Codex otherwise syncs the
openai/plugins repository into `<CODEX_HOME>/.tmp/plugins` and downloads plugin,
app and connector catalogues into `<CODEX_HOME>/cache` at start, roughly 100-250 MB
per home that is refreshed and never pruned; no conversation uses either. A
terminal started with `--remote` uses its app-server's setting. The same
processes pass `-c features.daemon_auto_start=false`, because Codex's terminal
(on by default in 0.163) otherwise starts a shared app-server daemon whose detached
updater keeps it running after the terminal closes.

The existing owner preserves per-directory serialization of `ensure` and `stop`, waiter
revalidation, compatibility and liveness checks, verified retirement, helper
preparation and startup/publication cleanup. Execution and credential facilities
supply host policy; native threads remain independent.
The extracted `runCodexAppServerProcess()` leader already owns startup catalogue
preparation and the combined Codex/history-adapter lifetime. Its caller supplies
the command, runtime directory, runtime token and offered model definitions;
the shared runtime coordinates in-process reuse and recovery around this leader.

The existing native connection/thread owner has also moved into
`CodexAppServerAgentProvider` under `/server/codex-provider`. It consumes that shared
runtime with execution and credential-state facilities. Its native behavior includes
helper token activation/refresh, bounded inventories, control recovery, goals,
hook trust, exact command interruption and history export. Inventories bound
the thread IDs they keep (1,000 threads, 512-character IDs), not the preview
text Codex sends and the inventory discards; an existence check stops at the
page that holds its thread. A refused inventory names the check and thread that
failed. The existing
native consumer now supplies only its host policy and application callbacks. The common
driver uses this backend. Ordinary applications use the common conversation API
with its supplied execution and credential defaults.

Changed instructions use the existing thread-control restoration and verification
before sending new work; they do not replace the shared process. A healthy active
turn retains its installed instruction snapshot even if the source changes or is
temporarily unavailable. The next idle admission rereads the latest instructions;
if native work starts during that refresh, instruction-only recovery defers
without explicitly interrupting it.
Deferred host instruction composition is outside the native-control deadline,
as in the original preparation order. Native time already spent remains spent;
the subsequent controls receive only the remaining allowance. An exhausted
allowance still rejects recovery, and retired contexts cannot install the result.
Real account, environment, socket and provider recovery still runs normally.
Native compaction remains the engine's job.
JSKIT owns the local history adapter used for model-provider changes. It keeps
native history intact and translates only outgoing requests. For qualified
models (`codexHistoryRouting`: DeepSeek V4.1 Flash, DeepSeek V4 Pro and GLM 5.3),
an OpenAI encrypted compaction is supplemented with the exact readable records
from its saved native boundary. Recovery is bounded and
excludes only exact user-message copies retained by that same native boundary
and still present before it in the outgoing request, counting each occurrence.
Unmatched messages, tool results and images retain their original archive order.
The byte bound is not a destination-model token estimate. An explicit DeepSeek
HTTP 400 context-limit rejection with its established numeric error format is
forwarded as `context_length_exceeded` for native recovery; other errors retain
their original body and status. This classification does not retry inference or
guarantee that restored foreign history fits the model's token budget.
Recovery fails explicitly for unsupported or ambiguous history, including native Undo or
fork records. It never silently truncates, retries inference or rewrites a rollout.
For outgoing OpenAI history, a nonempty historical function-call name outside
`^[a-zA-Z0-9_-]+$` is quoted as assistant context with its exact call identity,
name and arguments. Its paired result stays in its original position as labeled
untrusted history, preserving supported text and images. Valid calls and unmatched
results stay unchanged; ambiguous identities or unsupported paired content fail
before the provider request. This does not rename tools, replay them or change the
selected model. Native previous-model compaction and its fallback remain Codex's
responsibility; this translation alone does not prove live compaction succeeds.

For a supported external provider, supply the existing `connections` resolver and
select `{ systemPrompt, integrationId, effort }`. For example, an integration
configured as `deepseek/deepseek-flash` uses that exact model and its private
credential. The driver supplies the native catalogue, Responses configuration and
history route. No CLI OpenAI login is needed for that external connection. Use
`select()` with a complete configuration when changing connection/provider; it
retains the Codex thread. `configure()` patches the current configuration. An
explicit `model` must agree with the authorized integration. Changing a provider's
account requires restoring that account or opening a new conversation.

The supplied host uses a stable private account/runtime directory, independent
of the conversation's workdir. `host.runtimeDirectory` can select an absolute
application-owned base directory. Runtime metadata, the history adapter and the
Unix socket belong to this shared scope. Closing one conversation retains
the service while another conversation uses it. Closing the last consumer stops
the service and preserves native history. Runtime retirement requires a stop of
its execution that proves its scope empty (`scopeEmpty: true`).

The same owner coordinates provider acquisition, account invalidation and lost
observation across consumers. Recovery first attempts to stop the affected native
thread. If that cannot be confirmed, it records every affected consumer's admission
barrier before stopping the shared service. A failed storage write does not leave
native work running; failed stop or final persistence remains retryable. Recovery
uses the recorded native owner after reopening and never replays the request.
Applications using the common runtime do not supply Codex recovery callbacks.

OpenCode reads provider credentials into each directory's native instance and
keeps them until that instance is disposed. An OpenCode connection change
(connecting, replacing or removing a key) never stops, kills or waits for running
turns, retained conversations or the shared server. After the application's
private `publish` operation saves the change, the owner reads the host's saved
connections from the invalidation preparation's `connections()`, writes each
changed key to the running server (`PUT /auth/{provider}`), removes each removed
one, and returns `{ closed: 0, ok: true }`. Directories with no turn in flight
reload at once (`POST /instance/dispose`). A directory with a turn in flight
reloads when its last turn there ends, so that turn finishes on the credentials
it started with. New work in a directory still awaiting its reload (a new main,
temporary or renewal turn, or a native terminal) waits for that reload and so
never starts on credentials the server no longer holds; the only wait is that
directory's own running turn, and a steer joins it. The server client records
every directory it has loaded (`instanceDirectories()`), so a directory that
only served storage reads reloads too, and `disposeInstance()` reloads one
directory. `ensure(selected, start, readConnections)` applies the same update
when an acquisition finds a changed key. It reads the saved connections instead
of trusting the caller's, so a preparation resolved before the change cannot
restore an older key. Without `readConnections`, or when a provider's route
changes, the shared server is replaced as before. A turn whose provider was
removed ends as a credential failure with "`<provider>` isn't connected. Connect
it again, then send your message again." An unconfirmed native terminal still
refuses the change before publication through the application's
`assertConnectionChange`; no second process owner or credential refresh proxy is
involved.

When the shared OpenCode server exits without being stopped, the owner stops
what remains of it at once (reason `opencode-server-exited`) through the same
stop as a failed health check, rather than leaving its execution and leftover
processes until the next health check, connection change or close.
`createOpenCodeServerProcess()` exposes that exit as `unexpectedExit`; hosts
wire nothing for it.

An application's selected provider credential change uses the existing owner's
`invalidateRuntimes({ modelProviderId, includeOwned, toolHomeSource })` branch.
It inventories loaded native thread identities and exact provider assignments,
stops only matching turns/goals, detaches their observers and verifies they are
not loaded. Other provider threads, their queues and the shared server stay
active. Malformed inventories or a retaining native terminal subscriber refuse
the change before credential publication; close that terminal and retry. This
branch never falls back to stopping the shared service. An exact isolated
provider HOME whose default config caches the key may use the existing verified
process retirement only after every loaded/cached thread is proved to belong to
that provider; mixed-provider homes refuse retirement. Genuine account/socket
changes retain the original whole-runtime invalidation and recovery.

A Codex account change (the runtime lifecycle's `includeOwned` invalidation)
never stops or waits for a running turn. A Codex process reads its credentials
once, so runtimes whose loaded threads are idle stop at once through the
verified stop, while a runtime with a running native turn is marked stale: its
active goals are paused so it starts no further turn, its provider still serves
that turn's output, steer and interrupt, never restarts its runtime and never
marks the current account after a rejection. The owner result lists it under
`deferred`; it stops through the same verified stop once its turn completes
and its output is recorded, or before the session's next runtime starts. The
application gives each sign-in its own runtime directory and provider key, so
the next message starts at once on the current account. The run owner's
`continueGoalAfterAccountChange(sessionId, { threadId })` option resumes a goal
the change paused once the previous runtime stopped; without it the goal stays
paused. A runtime that cannot be inspected, or whose control connection closes
while it is inspected, shows no running turn and stops at once like an idle
one. When the
application's `identity.write` returns `supersededRuntimeDir` (the runtime
directory the session recorded before), the owner removes that directory once
its runtime has verifiably stopped; a stale runtime still finishing its turn
keeps no exit proof when it stops.

The application owns independently saved orchestrator/provider records and
validation before publication. This native lifecycle facility copies no keys
and validates no other provider. Changed account fingerprints still require an
explicit existing replacement/selection operation or another conversation;
provider retirement does not weaken the native account guard.

A custom Codex execution facility supplies `run()` for capture/detached requests,
`stop(id, options)` with confirmed scope cleanup and an optional `prepare()`,
which the runtime awaits before it stops or starts an app-server. `stop` must
accept `allowMissingRecordScopeRecovery: true` for an execution it holds no
record of, answering `scopeEmpty: true` only when it can prove that execution's
scope is empty. The supplied local facility supports `run()` and `stop()`.
`createCodexAppServerRuntime()` throws a `TypeError` naming any removed option
it is still given: `stopOwned`, `authoritative` or `processGroupIsAlive` on its
`execution`, or `commandHashEnvironmentName` in its `configuration`.
`CodexAppServerAgentProvider` throws the same way for `processIdentityInspector`,
`signalProcessGroup`, `verifyOwnerScope` or `processGroupIsAlive` in its
`host.parameters`. An existing managed native integration may supply `host.codex({ providerId })`
with its prepared runtime, parameters, credential-state and execution facilities,
configuration and native options. This is a host-policy seam for existing managed
integrations; it supplies no alternative native process or protocol algorithm.
The public editor uses it to retain its account/login owner, resource profiles,
runtime packs and managed stop authority while its Main conversation uses the
same common runtime and original native owner.

Codex's native `turn/start` response is the admission receipt. A lost response
keeps the request uncertain; `inspectDelivery({ messageId })` reads the native
turns newest first, in pages of 100, until it finds its exact client message ID or
the history ends. If it cannot find proof, delivery
remains uncertain and the runtime does not resend. The basic driver disables
native tools unless the server grants `host.nativeTools`; hooks and ambient MCP integrations stay disabled through the shared policy
used by isolated assistants. Application tools use the shared executor described
above, as do authorized attachments, steering and the native goal operations
described above.

### Supplied OpenCode integration

Install OpenCode 1.18.31 and use `engine: "opencode"` with the same `connections`
resolver and `{ systemPrompt, integrationId }` configuration as the API driver.
The selected integration supplies the authorized provider, model, context/output
limits and API key. The native configuration includes that exact model definition,
so OpenCode's own catalogue need not contain the same entry;
there is no second account configuration. `host.commands.opencode` can select
the installed executable. The supplied host requires POSIX process ownership.

The host starts a shared authenticated loopback server on first use. Conversations
on the same account and runtime directory acquire that owner and retain separate
native session IDs. Its private
credential home contains only the selected account; ordinary project plugins,
configuration and external skills are disabled. Native history is kept under
`host.stateDirectory`, defaulting to `.assistant/native/opencode` beneath the
working directory, in the shared account directory's `opencode.db`. Keep this directory alongside application conversation storage
across restarts. The private process directory is removed only after confirmed
cleanup. The local host's reaper ends this process when its server ends in any
way, as described for the Claude integration above.

Instructions are installed through the native system transformation hook before
each inference, including after automatic compaction. Updating instructions keeps
the same process and native conversation without appending a user message. Each
turn selects its configured native model and tool permissions independently of
other conversations. A selected model must be available in that server's native
catalogue; unavailable definitions fail before dispatch.
A different account requires a new conversation or restoration of the original
connection. Built-in tools require the server's `host.nativeTools` grant; optional
application `actions` use the shared executor. Attachments and steering use the
shared operations above. Native goals are not supported by this driver.

With the registered execution guard, tool-free agents retain native tool definitions
behind approval so included providers can accept the request. This does not grant
file or command access: the plugin rejects every ungranted native call before
execution, including child sessions, and fails closed if its binding is missing
or unreadable. Without that registry, native tools remain denied. Application
tools still require the current authorized catalog and shared executor.

The native prompt response acknowledges admission. Lost acknowledgement remains
uncertain; inspection reads the native messages newest first, in pages of 100,
until it finds the exact submitted ID or the history ends, refuses a repeated
native history cursor, and never resends. Event observation is established before dispatch;
losing it uses the original native interrupt/idle check for that exact session.
If session stopping cannot be confirmed, the shared owner stops that exact server
and fails its affected peers. Closing an ordinary conversation releases its own
binding; the final user releases the server. A saved process reference alone does
not authorize an unopened conversation to stop the shared service.
The shared native turn observer follows automatic compaction continuations and
waits for a stable completed answer and native idle state, including after tool
rounds. If a successful response contains only reasoning, it requests the missing
final answer once within the same admitted application turn. A second empty
response fails explicitly; the original request is not submitted again.
Native event filtering excludes errors from older turns or another conversation.

Managed applications that already own an OpenCode service can supply
`host.opencode({ connection, context })`. It returns the existing shared `runtime`,
absolute `runtimeDirectory`, `registryPath` and `databasePath`, the authorized
`selected` connection identity, and lazy `prepareServer()` application preparation.
The common driver passes that preparation to the same runtime's
`startPreparedProcess`; native acquisition and startup stay inside the shared
owner. The host retains execution policy, credential resolution and durable
restart/stop proof. Ordinary apps use the supplied facility without writing one.
A managed host that already authorizes replacing its own connection may return
`allowCredentialRefresh: true`. Authored run preparation resolves that facility
again and retains the same shared runtime, runtime directory, native database and
session. The original shared owner verifies the old process's exit before starting
with the current key. This flag does not identify a historical remote account or
share credentials. Standalone defaults still reject a changed credential;
inspection and completed-response preparation cannot rotate a binding. An old
completed receipt must still match its original credential fingerprint before
any effect or reply publication.
Existing development bindings from the earlier private `history.db` implementation
are rejected before inference; changing the stored path does not migrate native
history. Their offline conversion remains unfinished.
Managed consumers retain their application-specific error presentation.

## Advanced host facilities

Ordinary applications use the [five entrypoints](./assistant.md#the-ordinary-api)
and the supplied runtime's engine defaults. The following modules support hosts
that already own one of the facilities in this table. They share the runtime's
native implementations; they are not separate conversation integration recipes.
Keep authorization, credentials, storage and verified cleanup with their named
owners. A custom host does not create another sender, monitor or receipt journal.

| Core subpath | Existing host responsibility |
| --- | --- |
| `/server/codex-configuration` | Account configuration, offered-model policy and authorized Helper isolation. |
| `/server/codex-process` | Managed execution, credential-home/runtime scope and native process-leader launch. |
| `/server/codex-provider` | Compose the original provider owner with host account, execution and history-preservation facilities. |
| `/server/codex-turn` | Compose the original run owner with the application's admitted transcript, checkpoint and publication effects. |
| `/server/codex-events` | Project authorized native event identities and history facts into product status. |
| `/server/claude-process` | Managed process launch and authorized account/model/usage inspection. |
| `/server/claude-turn` | Compose the original retained conversation owner with application admission, persistence and result effects. |
| `/server/claude-history` | Inventory and preserve authorized native history for explicit retirement. |
| `/server/opencode-process` | Managed shared-service execution, account setup and native instruction/environment plugin configuration. |
| `/server/opencode-turn` | Bounded renewal and authorized prompt/result projection for an existing native host. |
| `/server/opencode-client` | Preserve and retire authorized native history through the existing shared client. |
| `/shared/native-providers` | Native provider/model facts; the application still chooses its offerings and permissions. |

The advanced storage, transcript and hook helpers already
exported by `/server/conversation` support an application's existing storage or
execution boundary. They are not required beside `createConversationRuntime`
and a supplied storage adapter. The sections below explain their contracts.
No additional host aggregator or engine-specific entrypoint is needed for normal
API, Codex, Claude or OpenCode conversations.

### Testing entrypoints

These entries require disposable fixtures and explicit cleanup. They never grant
account access and are not an application startup path.

| Core subpath | Fixture purpose |
| --- | --- |
| `/testing/conversation-storage` | Exercise a custom adapter's transcript, scope, atomicity and rollback contract. |
| `/testing/native-codex` | Drive the original native protocol/history/catalogue probes against an isolated executable or endpoint. |
| `/testing/native-opencode` | Drive the original loopback client against an isolated host fixture. |
| `/server/native-history` | Retain the shared retirement-contract entry used by existing archive/deletion fixtures. Engine integrations use their engine-specific retirement operations. |

### Existing scoped native hosts

An application with an existing admitted scoped-operation owner can use the same
created runtime's `runScopedTurn({ operations, scope, input, context,
executionProfile })`. Supply that owner, whose existing methods are
`createEphemeralConversation`, `startEphemeralConversationTurn`,
`waitForEphemeralConversationTurn` and `stopEphemeralConversation`; each receives
`(scope, input, context)`. The operations retain their current account, profile
and access checks. Their native execution uses the same runtime instance. This
is a server-only host facility with no HTTP or socket command.

When an existing host must create a native identity before opening a retained
handle, its admitted server operation can call
`runtime.createNativeConversation({ id, context, input })`. Here `id` is the
existing parent session or Helper scope, not a placeholder native identity. The
runtime checks access with operation `create`, then calls only its configured
`host.conversation({ id, context, input, operation: "create" })`. This host branch
must return its prepared `{ sessionId: id, engine, native, input, context }` using
the same native owner and authorized application configuration. It must not build
a Main binding or open another conversation. The existing driver performs Create;
the original native owner allocates and records the real identity. The application
still owns profile validation, parent receipts and failed-creation cleanup.
This advanced host operation has no HTTP, socket or client counterpart and accepts
no caller-supplied engine, native descriptor or host override. Ordinary standalone
applications keep using `open()` and their existing storage contract.

Existing detached run/stream facades can call
`runtime.runNativeDetachedConversation({ id, context, input, options })` on that
same runtime. Authorization uses `runDetachedConversation`. Its configured host
returns `{ sessionId: id, engine, native, input, context, options }`, with the
admitted context separate from the original engine options. Optional submitted
`options` go only to that host; they never select a native owner or override the
host. The driver uses the existing native execution and cleanup owners without
opening Main, creating a retained handle or writing canonical message history.
The application retains profile approval, write leases and original event/result
codecs. Codex/OpenCode facade profile events remain unawaited;
Claude acquires its entry before the profile event and awaits that event before
starting work. This operation has no browser, HTTP or socket counterpart.

The same advanced host can prepare native readiness before retaining a handle
with `runtime.ensureNativeConversation({ id, context })`. Authorization uses
operation `ensure`; only the configured host supplies the prepared
`{ sessionId: id, engine, native, context }`. The existing driver and native owner
perform readiness. This operation creates no placeholder identity or additional
retained runtime handle. Closure during host preparation prevents acquisition.

`runtime.inspectNativeTemporaryActivity({ id, context })` authorizes
`inspectTemporaryActivity` and reads the selected owner's existing temporary-work
inventory. Its configured host supplies `{ sessionId: id, engine, native, context }`.
It opens no Main conversation and remains available during cleanup after runtime
closure. Activity exclusions are those of the same owner; there is no additional
cache. Claude answers from the temporary work this server runs and reopens no
saved conversation: a turn an earlier server saved as active ended with that
server. This advanced server operation has no browser route or caller-supplied
owner/engine override.

An existing application's renewal transaction can invoke
`runtime.generateNativeRenewalHandover({ id, context, input })` and
`runtime.seedNativeRenewalHandover({ id, context, input })`. The runtime authorizes
`generateRenewalHandover` or `seedRenewalHandover` and obtains
`{ sessionId: id, engine, native, context, input }` only from its configured host.
The driver uses the same native owner and application configuration/storage
effects. Neither operation opens a retained handle or replaces the application's
hidden-successor transaction. These advanced server operations have no browser
transport and accept no caller-selected engine, native owner or host. Applications
retain approved handover, private access, leases and ACK/commit policy.

An application's already-authorized renewal cleanup can release its predecessor
or successor evidence with
`runtime.releaseNativeRenewalPredecessorProcessExitProof({ id, context, input })`
and `runtime.releaseNativeRenewalSuccessorProcessExitProof({ id, context, input })`.
These trusted server operations obtain matching `{ sessionId: id, engine, native,
context, input }` synchronously from the configured host. They open no conversation,
admit no inference and remain retryable after runtime closure. They have no browser
endpoint and accept no caller-selected owner or engine. The host must preserve
its existing renewal authorization before native cleanup.

The same native owners preserve their original contracts: Codex validates
application renewal authority before its lifecycle queue, then reads saved runtime
facts inside that queue and releases persisted proof only after shared-peer checks;
Claude stops the session's retained work, closes its terminals and forgets the
session, reopening no saved conversation and writing nothing for an idle one (the
session's own close already recovered saved custody); OpenCode predecessor
cleanup awaits close before consuming proof, while successor cleanup only consumes
proof. OpenCode retains its original distinction between a resolved failed close
(which still consumes proof) and rejected close (which leaves proof retryable).
Deleting a scoped OpenCode conversation returns its scope's exit proof as
`providerExit` and keeps none, because no renewal ever releases a scope's proof.
Applications retain result projection and successful binding retirement.

Closing a session stops what this server runs for it and then reopens only the
saved custody an earlier server left (an execution whose exit is unproven, or a
turn saved as active), so a verified stop can retire it. Claude leaves idle saved
conversations closed and names an unreadable saved conversation by ID.

`runtime.disposeNative({ namespace, sessionId, context, options })` also supports
cleanup when no ready retained handle exists. It authorizes operation `dispose`
and requests `{ id: sessionId, context, input: options, operation: "dispose" }`
from its configured host. The response must carry the matching `sessionId` and
`namespace`, plus `engine`, `native`, `context` and `options`. The same driver
performs native cleanup through the existing owner. A failed cleanup remains
retryable, including after runtime closure; no Main record is opened. Ready
retained handles keep their existing queue and retire only after native and
awaited application completion succeed. An unready local handle retains its
existing early-retirement fence before falling back to the configured owner.
These server-only operations accept no caller-selected owner or engine and add
no browser endpoints. Ordinary applications still use their conversation handle.

A host can bind a logical conversation through its own `commands`, `read` and
`readStream`, for example an application's temporary chat. `open()` keeps one
entry for each such namespace, and browser handles opened per request share it.
When the application deletes or archives that logical conversation, call
`runtime.retireOpenConversation({ namespace, sessionId })` from the same trusted
server transaction. It retires the open entry, closes its handles and listeners,
and returns `{ retired: true }`. A namespace with no open entry returns
`{ retired: false }`: nothing is opened to retire it. Native and storage-owned
conversations are refused; they keep `dispose()` and `runtime.disposeNative()`.
The application has already stopped and removed the logical conversation's work
through its own commands; this operation stops nothing and has no browser endpoint.
A logical conversation streams through its own `readStream`, so retiring or
disposing it leaves the live reply of another conversation that shares its id,
such as the session's Main conversation, unchanged.

Historical native records can predate an application's retained scope identity.
An advanced host can clean up those exact records through
`runtime.interruptNativeDetachedConversation({ id, context, input })` or
`runtime.deleteNativeDetachedConversation({ id, context, input })`. Authorization
uses `interruptDetachedConversation` or `deleteDetachedConversation`; the configured
host returns `{ sessionId: id, engine, native, context, input }`. The same drivers
invoke the original native control owners without constructing a scope, opening
Main or acquiring a retained queue. Native identity, profile and shutdown checks
remain with those owners. Cleanup still checks caller authority after runtime
closure; the runtime does not add a new closed-state veto to an existing retry.

Saved-history maintenance uses
`runtime.listNativeConversationStorage({ id, context, binding })` and
`runtime.retireNativeConversationHistory({ id, context, binding })`. These are
trusted server storage operations: the host must already authorize the inventory
or archive transaction, preserve its idle/writer exclusion rules and provide the
retirement preservation effect. The configured host receives operations
`listNativeConversationStorage` or `retireConversationHistory` and returns
`{ sessionId: id, engine, native, context, binding }`. `engine` must match the
same saved `binding.engineId`; current conversation selection is not consulted.
The existing native owners enumerate, export and delete history. These calls add
no inference authorization or runtime-closure rule to the original storage policy.
Storage work borrows the shared native process; it is not a user that keeps it
running. Codex and OpenCode stop a process a storage read started about one
minute after the last such read (so one maintenance pass shares it), unless a
conversation, terminal or helper uses it by then. Persistent (Temporary chat)
conversations borrow it the same way: creating them, reading their history or
status, stopping idle work, deleting them and changing their settings borrow the
provider; a running persistent turn or an active goal holds it until it ends,
and it then stops after the same idle minute unless something else uses it. Any
other real Codex use of that provider claims it, and goal and plan-usage reads
ignore a borrowed provider.
All four operations are server-only, accept no caller-supplied native owner or
host, and have no HTTP, socket or client route. Ordinary applications continue
using their conversation handles.

`runtime.closeNativeProject({ context, input })` is trusted server lifecycle
cleanup, like `runtime.close()`. The application must already authorize the
project operation; it does not use conversation authorization or expose a browser
operation. The configured host receives `{ context, input, operation: "closeProject" }`
and synchronously returns `{ engine, native, context, input }` with its existing
native owner and application preparation. Codex, Claude and OpenCode support this
advanced operation. It opens no conversation or retained handle and remains
retryable after runtime closure, including when credentials have been revoked.
Claude closes each of the project's sessions from its retained entries alone,
independently and together, and then forgets them. A session that cannot close
is reported by ID in `failed` (with a combined `error`) while every other session
still stops.
Codex stops each scoped conversation through the provider that observes it,
then stops every provider of the project's sessions, including one that a
Temporary chat or a read borrowed and no Main thread names. A conversation
that cannot be stopped is reported in `failed` while the others still stop.
Helper ledger files that earlier releases wrote under the project's runtime root
(`codex-helper-thread-ownership/`) are no longer read: they never block closing,
reconciling or deleting a conversation, and JSKIT leaves them untouched. A host
may delete them.

`runtime.invalidateNativeRuntimes({ context, input })` uses the same trusted
server boundary for account changes and shutdown. Its configured host receives
operation `"invalidateRuntimes"` and supplies the existing native owner
synchronously. The runtime returns the native operation directly: shutdown
fences and synchronous errors are not deferred behind another await. The host
retains account policy and result presentation; the native owner retains its
original cleanup sequence and retryable failures. No conversation is opened:
at shutdown each native owner stops the processes this server runs, since none
outlives the server that started it, and saved conversations are not reopened to
be stopped. Claude stops its sessions together, leaves an idle chat untouched
(nothing to stop, nothing written) and reports a session that cannot stop by ID
in `failed` while the others still stop. A turn still running when its process
stops is not ended at shutdown: its saved record keeps the execution and the
active turn, as after a crash, so the next server's recovery proves that exit,
interrupts the turn and runs the host's interrupted checkpoint. OpenCode
likewise interrupts a running turn's native work and proves its shared process
exits, and marks that turn as stopped by shutdown. A main conversation's saved
run stays active with the mark (`stoppedByShutdown`), and the next server
records the turn interrupted, with the host's checkpoint, when the chat is next
prepared or a goal's recovery reconciles it. A temporary conversation's turn
ends interrupted, and `afterClose` receives `stoppedByShutdown: true` so the
host leaves its checkpoint to the next server: when the host's later read
passes the stopped run as `stoppedByShutdown: { runId, ended }`, that read
reports the run interrupted, not failed, and calls `ended` so the host makes
the checkpoint. A native abort without the mark (a timeout, or a crash's
leftover) still reads as that turn's failure. Codex marks a running main turn
the same way before any of its processes stops: the saved run stays active
with the turn's mark (`stoppedByShutdownTurnId`), and the next server's
recovery ends that turn as interrupted by a restart, with the host's
interrupted checkpoint. A running temporary Codex turn goes, before any
process stops, to the run owner's `deferCheckpoint(sessionId, { outerTurnId,
threadId, turnId, status, turnOutcome })`; the host records that checkpoint as
owed and passes the run back on its next read as
`stoppedByShutdown: { runId, ended }`, read as above. A Codex turn that ends
on its own once shutdown has begun is left to the next server too: a main
turn's end to its recovery, as after a crash, and a temporary turn's
checkpoint, with the turn's own status, to `deferCheckpoint`. Without
`deferCheckpoint`, a temporary Codex turn that ends during shutdown makes its
checkpoint then, and one the shutdown stops makes none. Either way a slow host
checkpoint, such as a Git snapshot, never holds up shutdown, and a Stop or
session close outside shutdown still ends its turn through that checkpoint.
Claude stops its sessions even when its
account-query cleanup fails; that failure is still the call's result. Once
shutdown has invalidated the owner, a later session close only releases retained
work. Failed cleanup can be retried after runtime closure. This is not a browser
operation or a way to submit a caller-selected native owner.
`runtime.beginNativeShutdown({ context, input })` begins the server's shutdown
before anything stops, on the same trusted boundary: its configured host
receives operation `"beginShutdown"` and supplies the native owner
synchronously, and the owner sets its closing fence before the call returns
(Codex also marks its running turns, as above). It stops no process. A host
that refuses new work as its shutdown begins calls it first, so a turn that
ends meanwhile starts no checkpoint the host would refuse; the later
invalidation with reason `"server-shutdown"` stops the processes as before and
also enters the fence when nothing began it. Once the fence is set, a Claude
or OpenCode turn that ends on its own is left to the next server like one the
shutdown stops: Claude's saved record keeps the execution and the active turn,
and OpenCode marks the turn `stoppedByShutdown` (a temporary conversation's
turn ends interrupted and `afterClose` receives `stoppedByShutdown: true`).
The next server decides how such a turn ended from the provider's own history,
read once the turn's process is gone, and runs the host's checkpoint once: the
turn is completed, through the host's completed checkpoint, when that history
holds the turn's answer, and interrupted otherwise. For Claude the answer is
the session file's last message, with `stop_reason` `"end_turn"` (Claude Code
saves no result frame; it saves the answer before it reports the result),
following the turn's latest prompt (the saved `lastMessageId`, else the turn's
own) and then its first, with no input queued after it, no API error, no
unfinished goal, and an end reported for every background task the turn
started. For OpenCode it is the history's last message: the run's assistant
answer, completed with finish `"stop"`, without an error and with text; an
answer that finished with tool calls is not one. A history that is unreadable,
ends mid-frame or lacks that answer leaves the turn interrupted. A temporary
OpenCode read reports such a run `completed` and calls
`ended({ outcome: "completed" })` (`ended` receives the read's `outcome` either
way), so the host makes the matching checkpoint. Codex's next server already
reads Codex's thread, where a turn Codex lists as completed completes.
A running Codex app-server keeps the credentials it started with. A Codex turn
whose OpenAI credentials were rejected after a sign-out or account switch
(ChatGPT's token-refresh failure, or a 401 from OpenAI) ends with "Codex (OpenAI)
isn't connected. Sign in to Codex, then send your message again."; another
provider's rejected key keeps its own error.

A Claude account change (sign-in, sign-out or switching accounts) stops and
waits on nothing. Claude Code reads its credentials for every request, so a
running turn continues on the newly connected account, and a conversation whose
account signed out ends its next request at once with "Claude isn't connected.
Sign in to Claude, then send your message again." The Claude owner only drops
the account's cached model and usage reads, without waiting for cancelled reads
to finish. Each conversation applies the account guard below at its next idle
admission; a status read during a running turn keeps that turn. A provider-key
change (`modelProviderId`) still stops the conversations using that provider,
because their key is fixed when the process starts.

`runtime.reconcileNativeSessions({ context, sessions, options })` restores an
application's saved session collection through those same configured native
owners. The host synchronously supplies `{ engine, native, context, sessions,
options }` for operation `"reconcileSessions"`. The application retains its
session inventory, authorization and storage codecs. Codex retains its original
concurrent recovery and prune coordination; OpenCode retains per-session failure
results and continues; Claude retains sequential, fail-fast restoration. Like a
session close, Claude reconciliation reopens only the saved custody an earlier
server left, so a verified stop can retire it; idle saved conversations stay
closed and unwritten.

`runtime.unsubscribeNativeSessions({ context, sessions })` supplies startup
subscription reset for Codex through operation `"unsubscribeSessions"` and a
synchronous `{ engine, native, context, sessions }` descriptor. It does not select
or stop every engine. These trusted server lifecycle calls open no conversation,
create no admission receipt and replay no submission. They return the original
owner operation directly, preserving its error and retry behavior. They are not
browser operations; ordinary applications continue using conversation handles.

The original coordinator creates a native conversation only when `input` has no
`conversationId` or `threadId`. It awaits `context.onEvent` for the native thread
before Start and for the native turn before waiting. Keep durable task ownership
in those awaited host writes, rather than a presentation subscription. Abort
stops the exact native turn and waits for the existing Stop proof; a Stop failure
retains precedence over the earlier wait or abort error. Parent-write failures
propagate to the application's existing cleanup owner.

Repeated calls retain the supplied conversation ID and return the current native
`threadId` and `turnId`. The coordinator creates no transcript, placeholder ID or
receipt registry, and does not delete the conversation between responses. The
optional `executionProfile` argument is an already-validated audit snapshot copied
only into the final result; it grants no authority and does not alter early
failure envelopes. The application retains native deletion, durable cleanup
receipts and retry policy. Ordinary standalone conversations continue using
`open`, `send`, `wait` and `cancel`.

An existing bounded structured-response workflow can compose those same native
turns with `runBoundedAssistantToolLoop` from `@jskit-ai/assistant-core/server`.
Supply the application instructions as `prompt`, a final-only `outputSchema`,
the existing `toolCatalog` and trusted `toolContext`, `signal`, and the response
policy. The shared owner derives a closed final-or-tool schema from the catalogue,
parses the reply, executes one selected action through `createConversationTools`,
and constructs the next untrusted-result prompt. The application supplies no
reply parser, action selector or next-prompt callback.

`policy.maximumResponses` counts completed responses. The existing
`complete(prompt, { timeoutMs, outputSchema })` facility runs one admitted native
turn and returns its `{ ok, text }` result; the loop returns the parsed final value.
`policy.timeoutMs` applies to each response, not the intervening application
operation. An operation requested by the last allowed response still completes
before `limitError` is thrown. There is no extra inference or recovery pass.
`invalidResponseError` and `failureError` may supply application error defaults;
provider failure messages/codes and thrown host errors retain their existing path.

Catalogue descriptors are resolved before each response to construct its bounded
schema, including a final response; no action executes for a final result. The
shared owner creates call IDs and permits one application operation per response.
This structured transport does not register native tools or grant new native
permissions. Keep application access checks, schema validation and result bounds
in the action definitions, and retain the existing scoped turn's native isolation.

This bounded path explicitly uses transient call ownership: it serializes the
operation and retains its result in memory for that response, without claiming
durable replay or creating an authored turn. A host exception is rethrown as the
same exception after safe result classification, ending the loop before another
native response; it is never put in a tool result or context. Applications retain
their existing parent cleanup receipt and restart policy. Canonical conversation
tool execution still requires its authorization, durable reservation/result
writer and event facilities.
Use this bounded operation for a task with an existing completed-response budget,
transient results and immediate failure policy. Ordinary conversations use the
runtime's durable tool calls. Disabling built-in native tools alone is not a reason
to select the bounded protocol: both paths can execute supplied application actions
through the same catalogue and execution owner.

#### Completed reply/tool envelopes

An existing application that uses completed `reply`/`tool` JSON envelopes can
opt into the same coordinator with `completedEnvelope: true`. This mode requires
`policy.maximumResponses: 24` and a server-owned `settle` function. The default
bounded workflow above retains its transient tools and existing error policy.

The fixed wire object contains `kind`, `text`, `toolName` and string `arguments`.
The moved decoder preserves limits of 16,000 characters for reply text, 256 for
the tool name, 262,144 for decoded arguments and 280 for tool progress text.
These are decoded string limits; the catalogue's argument byte limit remains
separate. `readAssistantResponseEnvelope` and `readPartialAssistantReply` are
exported from `@jskit-ai/assistant-core/server`. The partial reader exposes only
reply text and waits for complete JSON escapes; it never displays tool payloads.

`complete(prompt, { timeoutMs, outputSchema, previousResponse })` returns the
completed text and any `nativeToolAttempt` fact. A tool response also requires
the current durable `tools` instance and a stable `toolCallId` supplied by the
completed-response owner. Reusing that response must reuse its call ID and saved
records. The loop does not mint another ID during recovery. The existing tool
executor retains authorization, reservation, result persistence, conflict and
unknown-outcome checks. A sealed native request's old tools are not a valid
post-completion instance. This mode does not itself implement or prove a native
receipt bridge, application admission or history projection.

Before parsing, `settle({ phase: "before-parse", result })` returns `"use"`,
`"continue"` for a superseded response, or `"end"`. Before returning a final
reply, `settle({ phase: "after-final", response })` returns `"continue"` or
`"end"`; the application retains its final persistence and admission-tail check.
Unknown decisions fail. All completed responses, including discarded ones,
spend the same 24-response allowance. Two invalid responses permit correction;
the third fails. Valid tools and newly pending input do not reset that allowance.
A native application-tool attempt invalidates a reply, but a valid completed
tool envelope remains usable. `previousResponse` carries the actual tool result
or the invalid-response fact; product instructions and feedback stay with the
application. In this mode only, `invalidResponseError` may also be a factory
receiving `{ nativeToolAttempt }` from the third invalid response and returning
an `Error`. The existing `Error` option preserves its identity.

### Native instruction lifecycle

The created conversation runtime owns instruction installation and refresh.
Ordinary applications supply their current system prompt and authorized host
facilities through that runtime; they do not construct separate instruction
adapters. Native history remains intact, and instructions do not become authored
user messages. None of the native owners imports an application or a
project-guidance compiler.

| Native owner | Host supplies | Owner retains |
| --- | --- | --- |
| Claude turn | Current prompt/configuration and the existing process facility | Serialized preparation, compatible native settings updates, replacement against the same history and installation invalidation |
| Codex provider | Current instructions and its existing execution/environment/history facilities | Developer instruction installation, per-thread control serialization and verified recovery |
| OpenCode plugin | Registered conversation bindings and optional host prompt composition | Native/host transformer selection, instruction contributions and compaction/deletion invalidation |

Claude's retained conversation owner owns instruction preparation and the
ordered turn receiver. Managed hosts use `createClaudeConversationOwner` from
`/server/claude-turn`; ordinary applications use the common runtime. Neither
assembles a second turn receiver or supplies a parallel stop implementation.
Its activity query restores saved entries through the existing storage/acquisition
facilities before inspecting its own native state. Its history-idle query reads
that same state; the host separately checks durable process receipts and actual
terminal activity. No second activity cache or restoration loop is required.

The application that creates the owner may pass its own error builder as
`createError(message, { code })`. Every refusal the owner raises passes its own
code, such as `conversation_claude_session_closing` or
`conversation_claude_message_required`, so the builder forwards that code
instead of giving every refusal the same one.

The owner serializes preparation with native controls and preserves the original
control-interrupt followed by mandatory process drain. A failed drain stays an
error. The host retains execution policy, durable cleanup and publication at
their existing boundaries.

Preparation uses the current system prompt, context identity, instruction mode,
settings and model. Complete dedicated contexts replace native instructions;
append mode retains native coding defaults. Compatible live updates install
native flag settings before selecting a model. Failed controls retire the
process; active incompatible updates are rejected with
`conversation_claude_settings_change_while_working` without invalidating ordinary
steering. Ordinary steering never prepares instructions: in every conversation it
keeps the running installation, and changed instructions apply at the next idle
admission. Lost instruction installations are invalidated before new work.

The same owner prepares instruction flags for an explicitly opened native
terminal. The flags disable Claude's native system-prompt snapshot so resumed
history receives the current prompt before compaction. A host launches the
prepared terminal arguments unchanged and proves cleanup before replacement.

Codex's existing provider distinguishes a socket reconnect, native process loss
and a different native conversation. It serializes controls per thread,
pauses/resumes an active goal only when still authorized, verifies the owned
shell environment after reload and never retries the caller's operation.
Changed instructions or an unknown installation update native configuration and
add one explicit developer-context revision before new work. Acknowledged ordinary
active turns keep their installed instructions rather than interrupting for a
source-only change. Idle admission rereads the source, and socket reconnects with
unchanged acknowledged instructions do not repeat the revision. Compaction rebuilds context with the
current configuration; restricted consumers retain their own execution environment.
The same provider owner selects and replaces cached providers, constructs native
connections, acquires the shared runtime and retries an unconfirmed observation
stop before reconnecting. It retains the original command-control subscription and
native project-hook trust refresh before resume. A host supplies authorized account,
context, settings and managed execution preparation at their existing read points.
The existing run owner coordinates native readiness and Send preparation as well.
Managed readiness acquires its provider before entering the supplied startup gate;
Send acquisition stays inside that gate. Hosts supply authorized configuration,
identity storage and application health effects. Native preparation, observation,
managed registration and abandoned-start recovery retain their original order.
The same owner selects the first available managed provider matching the existing
session, workdir and thread. It reads its existing shared provider maps; a host
does not scan or duplicate that native inventory.
Ordinary Send uses the same preparation with its tool settings and durable binding.
The same native provider owner coordinates retained-thread release, drains its
existing notification queue and selects cached, shared or persisted-runtime
cleanup before classifying exit proof. The host supplies current identity values
and configured managed execution; application admission, renewal policy and
terminal/attachment cleanup remain outside that native release sequence.
The same provider owner releases preserved process-exit proof only after its
original shared-peer and persisted-runtime checks. It reuses the existing
verified stop and post-stop existence evidence; authorized lifecycle policy,
metadata-to-host preparation and application result/error projection stay with
the host.
For supplied provider sessions, output preparation returns identity and lazy runtime
options; the run owner performs acquisition through its existing provider selector.
The provider owner also performs managed-thread registration, recovery scheduling
and the before-resume observation guard using that same run owner. The host supplies
the authorized current run record and its original execution context.
For an advanced interactive terminal, the same run owner exposes full thread
readiness and visible-terminal runtime attachment as separate native operations.
The host keeps application admission and authorized PTY preparation between them:
readiness precedes source/account checks, and runtime attachment follows the
startup gate's current session/environment read. Both operations use the existing
shared provider inventory; they do not create a second terminal-native owner.
Interactive-terminal attachment grants also use this owner
(`allowTerminalAttachments`): it selects the existing retained native session
and issues the original grant before the host writes to the PTY. The host keeps
attachment admission, Git policy and the PTY namespace.
The same owner also retains native-target terminal attachment bookkeeping. It
reuses the host's existing terminal snapshot before attaching, records the
returned terminal ID on that target, and clears matching IDs after the host's
existing PTY close resolves. The host supplies only its original read, close
and namespace functions; a thrown close keeps the native attachment retryable.
Project cleanup closes the scoped native conversations, then selects and stops
their providers through these existing owners. Native activity and plan-usage queries read
the same owned maps; hosts retain authorization and result presentation.

`createOpenCodeConversationPlugin` from `/server/opencode-process` owns the native
system hook and event invalidation. An existing host that composes its own
instructions may supply `resolveHostInstructions(id)`, returning
`{ conversation, instructions }`. `conversation` is the selected registry row's
native conversation binding; `instructions` is the original host descriptor
`{ identity, read, placement }` or `null` for an unowned prompt. Prompt composition
and its errors remain host-owned.

The plugin resolves the host selection first, then lets the selected native or
host instruction owner resolve its current input again. Its native registry path
remains the path captured at plugin creation; the host resolver retains its own
lookup policy. The two existing caches stay separate, and events invalidate host
then native state. Do not add application event/system-hook fanout around this
plugin.

Omit a host descriptor's `identity` to read current text before every inference.
Supply one only when it covers every source of prompt content; unchanged identities
share a pending or completed read. Changed identity, compaction or deletion forces
a fresh read. Failed reads remain retryable, and an invalidated pending read cannot
install stale text. `placement: "append"` preserves native defaults;
`"replace"` supplies the complete system context. A conversation ID or project
path alone is not a content revision.

`createConversationHookBridge({ resolveConversation, readInstructions })` connects
an existing native hook to the same ownership boundary. An absent binding returns
`{ kind: "unclaimed" }`; `{ delivery: "native" }` returns
`{ kind: "delivery", text: "" }`, yielding to the engine's native system field.
`{ delivery: "hook" }` reads the complete current instructions on every invocation
and returns `{ kind: "delivery", text }`. The host must propagate lookup and
instruction failures. `readInstructions` is required only for hook delivery.
Independent native IDs sharing a directory do not share
ownership. Keep bindings through browser closure and resolve native ancestry
through a trusted engine API before inheriting a parent's binding. The bridge
owns no durable registry and never imports a project compiler.

`createConversationSystemPrompt()` remains the low-level installation primitive
for adapters and custom transports. `ensure({ systemPrompt, contextIdentity,
install, retained })` acknowledges only successful installation, serializes updates
and rejects invalidation during installation. `isCurrent()` checks the acknowledged
binding; it is not a provider health check. `retained: false` supports protocols
requiring a system field on every request without adding history entries.

Instruction updates grant no permissions. Keep discovery bounded, authorize every
tool execution against current application state, and preserve ordinary message
text. These adapters do not own credentials, application tools, durable storage,
process admission or UI. Native integration changes belong here; applications
continue to own their content and resource facilities. Model caching, token
accounting and the engine's own compaction remain native behavior.

API-model apps can use `createAiConnectionClient` with an authorized AI integration resolver (see [Assistant](./assistant.md)), or `createAiClient` for existing environment-based configurations, and the tool-catalog helpers
from `@jskit-ai/assistant-core/server`, or the complete assistant runtime.
`createAiConnectionClient` preserves immediate rejection for a provider error,
cancellation or invalid tool call. It does not wait for transport EOF to report
that failure. Later text, tool calls, completion frames or transport errors cannot
replace the reported failure or become another yielded chunk. The original signal
reason remains the cancellation error. This does not retry the request or execute
later tool calls.
The common API conversation enables `reportUnavailableToolCalls` only for its
application catalogue. A well-formed object call rejected specifically as an
unavailable tool reaches that existing catalogue, which records a no-effect
refusal and supplies it to the same bounded model/tool loop. This grants no tool
access. Provider-executed calls, malformed or non-object arguments and every
other validation error remain rejected. Direct SDK clients retain strict
validation by default.
Ordinary native conversations use `createConversationRuntime` and the supplied
server/client integration described above. The native facilities below support
hosts that already own managed execution, credential homes, authorized native
history or archive preservation. Each host supplies those existing facilities
while JSKIT retains the native protocol and lifecycle implementation. The common
runtime supplies its own defaults, so ordinary applications need no engine-specific
assembly. Native server entry points expose only the operations required by
these hosts; implementation helpers remain private. Isolated host tests obtain
the original Codex client, history-adapter, event and catalogue probes from
`/testing/native-codex`, or the original OpenCode client from
`/testing/native-opencode`. Tests own their executable or endpoint,
authorization and cleanup; these entries do not supply another conversation
runtime.

Claude's JSON control client is internal to the shared native implementation.
Use the common runtime for conversations and the documented process host facility
when supplying execution. Native admission, ordered events, bounded frames and
control deadlines remain owned by JSKIT; applications do not assemble that
protocol themselves.
The ordinary Claude driver uses the same retained-entry owner for process launch,
Send, steering, completion and verified Stop. Its binding storage and application
tools retain their admission and cleanup order. Confirmed disposal retires only
that entry; unconfirmed cleanup remains available for retry before reopening.
The retained owner also handles process readiness, scoped Start, saved-execution
recovery and verified native-history deletion. A managed host retains account
and profile authorization and removes its saved receipt at the original point
after native deletion succeeds.
The owner classifies native goal and usage updates after raw observer forwarding,
prepares native history/resume and terminal arguments, and stops selected entries
from its existing live inventory. A managed host supplies authorized terminal
configuration and performs its own PTY launch; account, storage and publication
effects retain their original awaited positions.
Managed Main and scoped conversations acquire this same owner through the common
Claude driver; they do not supply native Send/read/wait/Stop operation dictionaries.
The existing authorized acquisition and broad application cleanup facilities
remain explicit. One shared command lifetime follows the actual admitted
completion, preserving duplicate delivery, steering, cleanup retry and tool drains.

`/server/claude-turn` supplies the retained owner used by the common Claude
driver and managed native bindings. Its internal turn receiver owns native
acknowledgement, stream blocks, nested-event exclusion, background-task
completion and the interruption barrier for steering. Normalized owner events
let the host persist admissions and publish application state; receiver
completion alone does not prove process exit. `claudeNativeMessageId()`
retains the same stable native message IDs that a host's own adapter uses.
An exact native acknowledgement ends its ACK deadline before the admission
writer runs; a slow write remains awaited, and a rejected write rejects admission.
A missing acknowledgement remains uncertain. Native failure-result text stays
in the turn's error rather than becoming an assistant answer.
The retained owner also exposes
`readFinalAssistantResult(contextKey, conversationId, turnId)` for a trusted host
that returns its canonical turn from a successful complete-message publication.
This synchronous lookup clones the current native receipt; it does not acquire
a conversation, read history, resume, or resend work. It requires the exact
current context, conversation, turn, accepted input, process, execution and account,
and successful native settlement after pending commands and background tasks.
The receipt becomes readable before the original before-state checkpoint; a
failed publication or checkpoint invalidates it. Default event sinks and saved
completion metadata cannot supply this proof. New input, steering, account
changes, interruption and cleanup invalidate it. Pending or failed native Stop
cannot revive an older receipt. This optional getter preserves existing storage,
checkpoint and cleanup behavior; the host still owns question or grading policy.
For a supplied conversation running through the common runtime, native settlement
first releases the receiver queue. The same accepted delivery then joins reserved
steering in the original run owner before invoking the retained checkpoint, so
`assertCompletionCurrent()` is armed while the saved turn still reports active.
An accepted successor supersedes the earlier delivery; rejected preparation keeps
the earlier accepted receipt. The original direct Send/wait completion still
settles after the checkpoint and retains interruption and cleanup failures.
This coordination applies with or without application tools and adds no host
callback or execution-release capability.
The turn owner preserves the production receiver's block lifecycle: deltas are
temporary, block-stop removes them, and completed snapshots use their native
UUIDs. It does not group distinct history snapshots into a synthetic reply.
The retained owner's `createAccountQueries({ accountIdentity, createProcess })`
composes the existing native model/usage query owner with its own process inventory,
configuration root and closing state. A managed host supplies its authorized identity reader and
account-process factory. The original query caches, pending-query sharing and
retryable cleanup remain unchanged; account queries share already-owned processes
and the same conversation shutdown boundary. Matching owned processes
are reused for plan usage; temporary query processes must prove cleanup. The
model list is read through a temporary query process (a live conversation's list
dates from its start) and kept for its account until the account's
`.credentials.json` or the answering process's `command` changes by file
metadata: sign-in, sign-out, a token refresh or plan change, or a Claude Code
update. Rereading it otherwise starts nothing. A bare command name has no
metadata, so only the credentials refresh its list. A started process exposes
the `command` it ran. Failed stops remain
owned and are retried before another native query. `invalidate()` drains pending
queries, clears both caches and retries retained cleanup while new work is
blocked. For managed bindings, the existing retained conversation owner also
owns the original project and account cleanup sequence: it groups retained
contexts, drains queries before full account cleanup and retains the synchronous
closing fence. The host supplies current storage facts, authorized context,
terminal cleanup and product error conversion. These trusted server lifecycle
operations use the configured common runtime and are not browser actions.
The account owner's usage normalization retains only native windows whose values and reset times
are valid; it does not invent refreshed allowance. Plan usage keeps one reading
per account in the server process, shared by every account-query owner, page and
session that asks with the same `accountIdentity`, so that identity must name one
account. A request that arrives during the account's read shares it. It reads
through the asking owner's matching live conversation process at most once a
minute per account; with none, or when that answer cannot prove it is current,
it starts one temporary query process only when neither a verified reading nor a
temporary read is from the last five minutes, and stops it when the read
finishes. An account therefore starts at most one temporary Claude every five
minutes however many pages poll, and none while nothing asks; clients should
poll only while the page is visible. A refused fallback keeps the last reading.
`invalidate()` forgets the readings that owner used. Only an answer carrying the usage
endpoint's `limits` list replaces the reading: Claude Code's fallback answer,
taken from the answering process's last response headers while its endpoint read
fails or is held, can be hours old and has no age. A reading is returned as
`available` with `currentForMs` for seven minutes after `checkedAt`, and then as
`stale` with its windows and `checkedAt`; with no verified reading the result is
`{ status: "unavailable", windows: [] }`. A native usage change lets the next
request read again without hiding the last reading. Product model offerings and
account visibility remain application configuration. The same subpath supplies
`claudeCatalogueModels(initialization)` for the original native model and effort
projection, retaining native IDs, display-name fallbacks and effort labels.
It performs no query and does not change the account owner's cached result;
hosts still choose their offerings, defaults and visibility.

The configured Claude owner also acquires retained entries itself. Application
preparation supplies authorized context, original open options and fixed product
postconditions; native open and saved-entry restoration stay in the same owner.
Account binding, verified Stop and identity persistence run between the original
application configuration guards and settings preparation. The owner applies its
native closing checks after the application's replacement and PTY guards; an
optional application session-closing fact remains lazy. Passive retained-turn
projection reads the same entry and saved receipt without opening a native session.
Credential selection, storage and actual terminal access remain host facilities.
An application-owned `preparation.account(entry)` may explicitly return
`allowAccountChange: true` for a conversation whose authorized current account
is controlled by that application. The original account-binding owner then
requires verified process shutdown before saving the new identity and resuming
the same native history. The default continues to reject a changed native account;
this option does not authorize access to a conversation or credentials.
The same owner reads its closing state and retained turn snapshot; application
preparation supplies the current authorized session-closing fact, saved receipt
and PTY state at the original read points. Configured history retirement applies
its native busy check before the existing history-preservation operation, while
the application retains saved execution and terminal writer facts.

The retained owner handles the extracted native goal commands and status
interpretation using its history, activity, interrupt and ordinary Send operations. Pause interrupts the
work and retains the goal; Cancel interrupts and sends `/goal clear`.
Set and Resume may use the existing steering path during an active turn; Set
still refuses to replace an unfinished goal. Neither action needs a separate
process or a preliminary cancellation of the current work.
When only native background tasks remain, steering retires the previous result
before host preparation. A task completing during preparation cannot settle the
turn before the follow-up is admitted; the new input requires its own result.
Revision checks use the native conversation, creation time and objective. This native
facility is shared by managed native bindings and the common runtime. The runtime
supplies its existing serialized stop and Send operations, so clearing a goal
cannot bypass admission, authorization, delivery inspection or cleanup proof.

`/server/claude-history` supplies `readClaudeHistory`; native identity validation
and message-block mapping stay inside the owner. Pass an authorized
`configRoot`, `workdir` and native `conversationId` to the reader; these
operations do not authorize an account or conversation.
Stopped inspection can opt into `includeUserMessages: true` for raw native
`userMessages` (`id`, `text`) and `includeFinalCarriers: true` for
`completedResults` (`id`, `userId`, `text`), `failedResults` (`id`, `userId`) and `structuredOutputs`
(`id`, `userId`, `toolUseId`, `text`). Completed results come only from actual
successful native result frames. A recorded failed or interrupted result for the
same user must block conversion even if an earlier carrier matches. No native
error content is exposed by this field. Structured outputs are exact top-level
`StructuredOutput` tool-use candidates, not proof of completion; the application
must join its original completed receipt, exact user and final reply, and reject
newer or competing output. These opt-ins use the same selected branch and parser,
exclude sidechain/nested/meta carriers, and leave the default return shape intact.
Reads preserve the selected rewind branch and tolerate only an unfinished final
line in a growing transcript. `listClaudeConversationStorage` enumerates the
specified binding's native conversations. Export and deletion policy remain with
the host application. After confirming its temporary conversation has stopped,
the retained owner removes that conversation's active native transcript.
The host removes its ownership receipt only after the awaited operation succeeds.
The owner's internal deletion retains the original missing-file behavior and
propagates lookup and removal failures; native path lookup stays private. It does
not perform archival preservation or remove other native history files.
`retireClaudeConversationHistory({ configRoot, binding, beforeDelete, requireIdle,
signal })` provides the extracted native inventory, branch export and safe removal.
The host supplies authorization, preservation and writer exclusion; `requireIdle`
must reject any active writer. It works with archived source directories and
leaves shared settings and unrelated native conversations intact.

Hosts with an existing execution gateway or credential-home policy use
`/server/claude-process` for
`createClaudeCodeProcess`, `claudeCodeArguments`, `claudeFlagSettings` and
`claudeModelConfiguration`. `claudeFlagSettings({ effort, providerEnv, commandHook })`
assembles the extracted native settings. A managed host supplies an authorized
`commandHook: { command, timeout }`; JSKIT formats the native command-tool hook.
Advanced hosts can still supply explicit `hooks` when no `commandHook` is selected.
Install these settings before selecting the model through the existing
native turn owner's instruction lifecycle.
`verifyClaudeProviderKey(provider, apiKey, fetchImpl)` on the same subpath
performs the original single Messages compatibility request for an authorized
external provider's `claudeBaseUrl` and first model ID. It uses the supplied
fetch operation and preserves the 30-second deadline, redirect rejection,
64-token output bound, failure-body cancellation and exact Messages validation.
It returns no upstream body or credential and does not save keys. The host keeps
selected/optional engine-check order, account authorization and key replacement
policy. Both compatibility probes retain their sanitized connection errors;
neither operation is a conversation or an account store.
`readClaudeCodeAuthStatus` uses a supplied capture runner for native account
inspection. Hosts select the executable and credential home and retain their
execution policy; the reader returns only public account fields. Reads of one
account (configuration root, credential home and Claude identity variables)
share one answer whichever runner or executable asks, kept until a sign-in,
sign-out or token refresh changes `.credentials.json`; Claude Code's own
`.claude.json` rewrites, during turns and after each status run, do not repeat
the read. The ordinary runtime supplies this integration automatically. A read
the runner reports as timed out (`timedOut`) or refused for now (`retryable`) is
reported and reused for 30 seconds, so a busy host is not asked again by every
caller; a read that ran and failed is asked again next time. macOS reuses
nothing, because file metadata cannot show Keychain changes.
The retained owner stops its native process or recovers its durable execution
identity through the supplied host. Its internal stop operation preserves the
original stop-proof contract and throws `claude_stop_unconfirmed` when cleanup
cannot be confirmed. Process and execution identity remain owned until cleanup
succeeds; application persistence and run-state publication happen afterwards.
`bindClaudeConversationAccount` applies the same native-account guard to an
existing binding, with the owner's stop and persistence operations. Existing
managed integrations retain their binding storage and credential resolution.
The configuration helper accepts `{ providerId, model }` and the authorized
connection's `{ apiKey, baseUrl }`, returning native model flags and environment.
Applications choose permitted connections; JSKIT owns the provider rules.
The retained turn owner's existing `prepareTerminal` result also carries the
native updater-disable setting in its `env`, after the authorized terminal
environment. Hosts keep managed PTY launch, credential policy and their earlier
environment layers; they do not reconstruct that native setting themselves.
Its same conversation owner performs `stopForTerminal`: native active-turn and
closing checks, the existing authorized account binding, then verified Stop.
The host supplies its application closing fact and retains subsequent Git,
environment and managed PTY preparation.
Startup uses an execution
facility with `start({ command, args, cwd, env, stream })` and `stop(id)`;
`start` returns `{ id, stdin, stdout }` for duplex protocols. When the host also
supplies an `exited` promise reporting the native process's `{ code, signal }`,
startup rejects that confirmed exit even when the protocol stream remains open.
Hosts without this optional receipt retain the original protocol EOF path. The error retains
`processExit` and the acquired execution identity before the original exact-owner
cleanup. Exit does not prove scope cleanup: a successful stop must still return
`{ scopeEmpty: true }`. Engine flags, environment normalization and the JSON
initialization handshake stay inside JSKIT. A host may supply
`initializationTimeoutMs` for cold startup (default 30 seconds); ordinary controls
retain their separate 30-second deadline. Expired startup still performs verified
cleanup. Normal EOF event-draining order is unchanged.

Without a replacement execution facility, Claude startup uses the supplied local
POSIX process-group implementation. This is a trusted single-user host, not a
sandbox or resource limiter. It does not grant a permission bypass by default.
The native executable and its account login must already exist. Call `stop()`
and await its proof on shutdown; closing the protocol stream alone does not
prove that native work stopped. Failed cleanup remains an error or an unconfirmed
proof, and the owning application must retain its stop handle. Managed hosts
replace execution to enforce identity, resources and scope cleanup.

For native history retirement, `nativeConversationStoragePolicy(engineId)` from
`/server/conversation` describes the engine's writer requirements. Codex's native
deletion transaction owns writer locking. Claude and OpenCode require host writer
exclusion; their policy supplies `matchesProcess({ executable, commandLine })`,
where `commandLine` contains NUL-separated arguments. OpenCode permits a managed
server exception only after the host independently verifies that server's identity.
The host still authorizes retirement, inventories processes, verifies ownership
and holds its exclusion lock until the operation finishes. Matching a command
name alone never establishes a managed identity.
`retireNativeConversation` from `/server/native-history` owns the shared retirement
sequence used by all three native integrations. Its existing `beforeDelete`
contract requires `{ preserved: true, exclusive: true }` after exporting every
inspected conversation. It rechecks exact export revisions and inventory before
removal, then verifies absence. A failed proof, changed history or unconfirmed
deletion remains an error; application retention and archive publication stay
outside this operation. An export hands the host one record at a time and
holds none, so a conversation of any size exports and retires: the largest are
the ones a host retires to free its disk. `createNativeHistoryExport(onRecord,
{ maxBytes })` and Codex's `maxPages` bound an export only where a caller passes
them; a native history that repeats a page cursor is refused. The Claude and
OpenCode exports each stop after 300 seconds.

`retireCodexConversationHistory(provider, binding, { toolHomeSource, beforeDelete,
signal, errorPrefix })` from `/server/codex-provider` composes that sequence for
an already authorized Codex provider. It checks the complete idle family, exact
saved directory, paginated history and safe native rollout files before exporting
and deleting. The host supplies its authorized native home and preservation
callback; it still owns provider acquisition, archive publication and retirement
policy.

### After a compaction

A host can give a running turn text back once its context has been compacted,
such as the working notes a long task needs to keep going. Every native owner
takes the same two options: `afterCompaction` and `logger`. Pass them to
`createClaudeConversationOwner`, Codex's `createCodexAppServerRunOwner` or
OpenCode's `createOpenCodeSharedRuntime`, or, through the common runtime, as
`host.afterCompaction` and `host.logger`.

```js
afterCompaction: async ({ conversationId, turnId, trigger }) => notesFor(conversationId)
```

- JSKIT calls it once per compaction, after the compaction has finished,
  while that turn is still active: Claude's `compact_boundary`, Codex's
  completed `contextCompaction` item, OpenCode's `session.compacted`.
- `conversationId` is the id the host addresses that conversation by in its
  own calls to the owner, the same for every engine: the runtime's
  conversation id, or a managed host's own (OpenCode's managed hosts hand it
  over as `conversationId` with the turn's `application`). `turnId` is the
  running turn's; `trigger` is `"auto"` or `"manual"` where the engine says.
- Non-empty text is steered into that same running turn with JSKIT's own
  steer, as a note from the application rather than the person: it starts
  `[Note from the application, not from the person]`, and it is never
  recorded or shown as the person's message.
- `""` steers nothing. A callback that throws is logged as a warning on
  `logger` (the silent logger when none is given), and the turn goes on
  untouched.

### Live native-provider text

`createConversationStreams()` from `/server/conversation` holds transient output
by an application-supplied scope. After authorizing the native thread and turn,
call `update(scope, { turnId, messageId, role, delta })` for incremental text or
`update(scope, { turnId, messageId, text })` for a provider snapshot. Deltas retain
all whitespace; snapshots replace text. A changed update returns
`{ revision, messages }`; an unchanged snapshot or a completed item returns `null`.
Messages carry `status: "inProgress"`. Preserve the provider's message IDs. If
the provider proves that different live and saved IDs represent one output,
carry that same `outputId` in both representations to retain stable output
identity. It does not replace either message ID or an admission receipt.

The Codex run owner interprets `assistant_started` (including assistant/commentary
role) and `assistant_delta` (including raw `delta`), starting each stream item before
its deltas to retain its role. OpenCode's shared runtime reads text from its
normalized native message rows, preserving whitespace at the partial-text
boundary; applications do not parse those rows for live output.

Send snapshots over the application's existing transport and include `read(scope)`
in its authorized history read for reconnects. On the client,
`mergeConversationStream(savedTurns, snapshot)` from `/shared/conversation`
overlays live messages without mutating saved turns. Saved message IDs win over
matching live messages. Consumers such as final-answer speech and answer actions
must wait until the message no longer has `status: "inProgress"`.

After successfully saving an item, call `complete(scope, messageId)` with the
live item's message ID and publish the returned snapshot with the saved turn.
Completed items reject late chunks until the next native turn. Call `clear(scope)`
when work stops or the scope is
retired. Applications must reject stale provider events before updating a stream;
the buffer does not authorize events or determine which native turn is current.
The buffer survives browser reconnects while its server process remains alive.
Provider history and application persistence remain responsible for process-restart
recovery; partial text is never persisted as a completed answer by this API.

For isolated host tests, the original Codex client in `/testing/native-codex`
takes `{ endpoint, maxMessageBytes, requestTimeoutMs,
WebSocketImpl }`. It connects to a WebSocket or `unix://` endpoint, then
`initialize({ clientInfo, capabilities })` performs the native handshake.
`request(method, params, { signal })`, `subscribe(callback)`,
`setRequestHandler(callback)` and `close()` expose the connection. The app must
authorize server-initiated tool/approval requests. Missing handlers reject them.
Set transport limits appropriate to the host; the default payload limit is
unbounded. A request abort retires the local request; interrupt a running native
turn with `turn/interrupt` when cancellation must stop provider work.

`prepareCodexModelCatalog({ command, runtimeDir, bundled, additionalModels,
codexHome, signal, env, cwd })` from the same entry point exports a runtime's
`models.json` with the CLI's `debug models` and reuses it until its revision
changes: the absolute command's file identity, `bundled`, `additionalModels`, or
the metadata of `auth.json` and `config.toml` in `codexHome` (default
`CODEX_HOME`, then `~/.codex`). A bare command name exports every time. Isolated
tests pass their own `codexHome`. `env` is the exporter's environment and `cwd`
its working directory when they are not this process's.

Every app-server start passes its exported catalogue as its last
`-c model_catalog_json=...`; without one, Codex's model manager fetches the
provider's model list (chatgpt.com for OpenAI) before each `turn/start` and
`thread/resume`. A managed start's leader (`runCodexAppServerProcess`) exports
it. A Helper start, which has no leader, exports the binary's bundled
definitions, which fetch nothing, with a copied provider home's rows, in the
Helper's own home and environment and with that home as its working directory,
so the export reads no project's configuration from wherever the server runs,
and refuses to start (`codex_helper_runtime_start_failed`) when that export
fails. A Helper's files (its home, which holds the copied provider home, its
workspace and log, `models.json` and `models.revision`) last only as long as
its runtime. Its stop removes the runtime directory. A start whose Helper home
or workspace cannot be created, whose provider home cannot be copied or whose
export fails removes them, never the socket or metadata, and sets the refusal's
`cleanupRequired` when it could not. A start that fails after its launch
removes them once its process is proved gone. A managed runtime keeps its
catalogue for its next start. Every start checks the
runtime's socket before it changes anything in the runtime directory: a socket
whose owner it has not proved gone refuses the start
(`codex_app_server_socket_owner_unverified`) and leaves that owner's files as
they were.

The original public import contracts remain available alongside these host and
testing surfaces. `/server/codex-client` exports `CodexAppServerJsonRpcClient`
and `socketPathFromCodexAppServerEndpoint`; `/server/codex-events` retains its
original event classification, text and notification helpers; `/server/codex-turn`
retains `createCodexAppServerDetachedTurnWatcher` and the original turn-status
predicates. `/server/opencode-client` retains `createOpenCodeServerClient`,
`readBoundedResponse`, `OPENCODE_RESPONSE_LIMIT_BYTES` and
`openCodeAssistantMessageText`. These exports forward to the same native owners;
using a low-level client does not supply application authorization, account
isolation or native cancellation. `/client/conversation-submit` retains
`createAssistantTextSubmission`, also exported by `/client/conversation`.
The newer host exports remain available.

Managed Codex hosts use `createCodexAppServerRunOwner` from
`/server/codex-turn`. It constructs the native notification queue from the
supplied request-context and logging facilities and its own shutdown fence.
The same original owner coordinates receipts, observation, goals, steering, interruption,
scoped turns and private renewal execution against the supplied application
store and publication policy. Detached waiting and run-transition helpers stay
inside that owner; hosts do not compose another observer or delivery journal.

The same notification queue exposes `captureDrain(sessionId)` for a bound
native driver's delayed settlement. Capture it while the opening namespace is
valid; the returned function waits for that exact queue key and any same-key
successors. It retains no request context or effect grant. The Codex driver uses
it only for its three delayed run drains, so completion cannot re-read an expired
admission scope. Ordinary `drain(sessionId)` still validates the current namespace;
inspection, standalone disposal and provider release retain that original path.
Different namespaces remain independent even when their session IDs are equal.


This advanced constructor adapts an existing managed host's retained run store
and application effects. Ordinary applications use `createConversationRuntime`
with their chosen conversation storage; they do not configure the following
run-owner facilities themselves.

| Existing run-owner input | Host supplies | Shared owner retains |
| --- | --- | --- |
| `createRuntime`, `createStore`, `namespace`, `normalizeRunState`, `deliveryStateMetadataKey` | Existing store access, identity and persisted-schema adapters; bounded reads stay separate from full runtime hydration | Native run transitions, receipt ordering and recovery |
| `providerSessions` | The shared provider `owner`, authorized `context`, `keyFields` and `connectionPolicy` | Managed registrations, provider acquisition, reuse, native identity checks and shared recovery; application closure/current-record fences surround the original native connection checks |
| `conversationPreparation.context` and `.scope` | Authorized session or scope, workdir, account/profile policy and settings | Native acquisition and isolation verification |
| `conversationPreparation.execution` and `.control` | Validated input/output limits, application admission, settings and result projection | Turn dispatch, stable-account checks, current-turn guards, stop and completion state |
| `conversationPreparation.response`, `.expired`, `.failure` | Existing product result/error contracts | Native outcome and cleanup evidence |
| `messageMetadata`, `checkpoint`, `deferCheckpoint`, `publish`, notices | Authenticated authorship, application metadata, checkpoints and publication | When each original effect runs relative to native delivery and completion |
| `serverClosingError` | Existing application error message, code and retryable value | The managed lifecycle shutdown assertion and its invocation points; error construction occurs only after the native closing fence |
| `captureContext`, `runInContext`, `debugLog`, `debugError` | Request-context isolation and application logging | Notification queue, shutdown fence and recovery coordination |

Managed observation supplies the provider key and application error presentation;
the run owner chooses retirement through its existing provider lifecycle. A
presenter can read the current managed record without allocating another map.
The ordinary driver's existing native close path remains internal to JSKIT.

`conversationPreparation.admissionError` reports application admission policy.
Supply the already-configured shared isolation owner once as
`conversationPreparation.isolation`; the run owner uses that same instance for
compatibility checks and scoped create/resume/turn execution. The execution
projection does not return another isolation reference. These preparation
functions supply policy and application effects, not alternate native algorithms.
The run owner has no helper-thread ledger: Codex helpers run as scoped turns
(`runScopedTurn`). A run owner given a `helperThreads` key, whatever its value,
throws a `TypeError` naming the fix: remove `helperThreads` and
`createCodexHelperThreadLedgerOwner` from the run owner.

For a bound Codex conversation, the application's existing `prepareInput`
projects its final authorized actor into `actorContext`. The driver passes that
same value to receipt attribution and turn preparation; it does not interpret
application-specific user fields. Derive this value from the authenticated
application context, not a browser-supplied identity.

Its `checkManagedConnection` and `restoreLoadedThread` operations also own
native status/control checks, loaded-thread pagination, observation before resume
and exact run reconciliation. The existing host supplies current-session
admission and closure checks, lazy resume settings, managed registration and
ready-state persistence at their original sequence points. The same run owner
selects the active provider for Stop and the retained failed-observation owner.
Observation recovery acquires its shared provider directly without taking an
active-turn shortcut. Its original reconciliation map and prune waiter retain
the full loaded-thread attempt and readiness fallback, including application
health/error handling and result projection. The host wraps that same native
readiness operation with authorization and persistence; it does not dispatch a
separate native fallback. The same run owner's private lifecycle facet owns
the original wellbeing timers, closing fence, generation, session-closure and
reconciliation-task collections. Shutdown retains its cached two-sweep operation:
start invalidation before draining existing work, preserve original error
priority, then complete the second sweep. The host supplies project inventory,
authorized preparation and result policy. Its private reconciliation facet owns
the original stale-generation pruning and startup unsubscribe/retirement; a host
supplies no helper restoration or helper inventory to it, and its result carries
no helper fields. It uses that same task/generation
state. Session and receipt reads, source-write leases and result presentation
remain supplied by the host; no second native recovery loop is created.
The run owner's `outputProvider` keeps active-provider reuse ahead of lazy host
configuration. Its `runtimeForVisibleTerminal` retains the existing authorized
provider choice, persisted project hook trust and tracked runtime acquisition;
the host still prepares and launches its terminal. These paths intentionally
retain their distinct configuration timing.
The existing goal owner also selects first-goal readiness before native acquisition;
later goal controls retain their authorized pinned command context. The host
supplies readiness health/storage policy and the stored-goal/result projection.
The provider-selection facet performs model discovery and account description,
retaining supplied-provider reuse, lifecycle gating and the original
per-connection catalog cache. Authorized scope/account preparation,
deadlines and result policy remain with the host.
Provider lifecycle work retains its owner-local FIFO and shutdown task tracking.
Its shared critical sections serialize only the same native runtime directory;
a held catalogue in a different owner and runtime does not delay cached Stop or
provider creation. Work in the same owner still follows its FIFO across runtime
directories. Catalogue preparation remains tracked before its directory is known.
Rejected work leaves both queues usable, and a settled runtime tail cannot remove
newer queued work. Peer inventory, exit proof and recovery barriers are unchanged.
Legacy detached host operations use that same owner's `acquireDetachedThread`,
`detachedThreadId` and `dispatchDetachedTurn`. The ID projection accepts the
original native response shapes and requested-thread fallback after ordinary
acquisition. Applications retain account/profile policy, bounds and result
policy around those operations. A detached Codex run whose input carries an
`executionProfile` (any value but `undefined` or `null`) is refused before
anything is admitted, started or written, with code
`<errorPrefix>codex_detached_helper_removed` and message code
`assistant.codex.detachedHelperRemoved`, through the host's
`conversationPreparation.failure` projection; it never runs as an ordinary turn
with tools. Run a helper as a scoped turn (`runScopedTurn`) instead.
Interrupting or deleting a thread goes straight to Codex, with no helper
inspection first.
Reconciliation continues for every session and retires each stale provider
independently.
Stable-account capture and completion validation also belong to the shared run
owner. They preserve the account check after native resume, and the exact
current-turn guard before completion changes state. A scoped Codex helper turn
whose account changes before it completes is refused with
`<errorPrefix>codex_helper_ownership_blocked` (message code
`assistant.codex.helperAccountChangedBeforeRun`) and returns no output. Hosts supply profile/output policy and synchronous
application result projection; they do not mutate native completion state.

Internally the retained run owner composes its original journal, message and
conversation commands, delivery, output, reasoning, notification observation,
readiness, result settlement, recovery and control operations. Each responsibility
retains its original collections; dependent operations receive those same owner
instances. The shared prompt-delivery marker remains in the coordinator because
both recovery and message admission use it. No second observer, provider,
transcript or dispatch implementation is introduced. Existing host imports remain
unchanged. Progress length, snapshot-recovery bounds and
native outcome names remain private native defaults, rather than host tuning
options.
`codexContextUsageFromNotification` from the existing `/server/codex-events`
host facility interprets native token-usage updates and validates their counts
and context window. Applications retain current-conversation checks, storage
and renewal presentation around the returned usage facts.

For an advanced integration, `/server/codex-turn` exposes
`sendPreparedCodexAppServerHelperTurn(provider, prepared, helperIsolation)`.
The host first validates its policy and supplies `prepared` with `threadId`,
`input`, `executionProfile` and `turnSettings(cwd)`. The shared operation obtains
the existing isolation facility's execution context, sends the native turn and
returns the frozen `{ executionProfile, input, turn }` result. Scoped runtime
work uses the same native statement. Ordinary applications use the conversation
runtime and do not need this host facility.
The same run owner recovers an abandoned starting claim before native turn
selection: it retains the original 15-second grace, requires both native IDs to
be absent and checks that no prompt delivery is active. Managed hosts may supply
`admissionTaskFinished(session, run)` for their existing task-completion policy;
they do not supply the claim classifier or its failed-run persistence sequence.
`/server/codex-events` retains only the event identities, thread-history
projections and context-refresh facts used by existing host policy. The native
renewal owner resumes the exact predecessor or creates/adopts the successor,
then inspects its snapshot for the original operation, missing turns, unreadable
predecessor history or unrelated successor history. The host supplies lazy
settings and authorized identity/receipt storage, retaining renewal approval,
metadata names, user-facing errors and retry policy. Hidden successor preparation
does not open or publish an ordinary Main conversation. The snapshot classifier
is now internal to that native owner.

`/server/codex-provider` supplies the original provider, shared acquisition and
thread-selection operations. Its existing provider owner also selects cached or
uncached verified shutdown. `stopProvider` uses the supplied host `stopRuntime`
facility when no retained provider exists; `stopThreadBeforeRelease` preserves
the original shared-peer check before allowing process shutdown as the fallback
for an unconfirmed thread stop. The host retains its application cleanup and
must still obtain the existing exit proof. `/server/codex-process` supplies the shared runtime
and process-leader operations for an existing execution host.
`/server/codex-configuration` supplies model/account configuration and the
verified Helper isolation facility. Its `codexCatalogRows` reads the original
array or native `data` response without copying its rows; an optional lazy error
factory preserves a managed host's existing failure type. `codexCatalogModels`
and `codexCatalogReasoningEfforts` retain native IDs, display-name fallbacks and
reasoning-option order. Hosts choose offerings, defaults, connection visibility
and product labels; they may use the original row fields `model`, `hidden`,
`isDefault` and `defaultReasoningEffort` for that policy.
`codexHomeDisposablePaths(codexHome, { retired = false })` returns the sorted
absolute paths of Codex-owned entries no JSKIT-launched Codex uses: the plugin
and app leftovers in `.tmp` (`plugins*`, `git-*`, `bundled-marketplaces`) and
`cache` (`remote_plugin_catalog`, `codex_apps_tools`, `codex_apps_server_info`,
`codex_app_directory`, `bundled_plugin_exclusions`). With `retired: true`, for a
home that will not launch again, it returns `logs_<n>.sqlite` with its `-wal` and
`-shm` files, `.tmp`, `cache` and `tmp`, and keeps auth, config, the catalogue,
sessions and the state, goal, memory, queue and thread-history databases that
retained conversations may still read. It never follows a linked home or
subdirectory, returns a link as itself and reads no file content. The host
removes the paths, and only while no Codex process uses that home.
`codexProviderFileConfiguration(provider, key, codexHome)` formats the original
private `config.toml` text from the host's authorized provider record and key.
The record supplies `id`, `label`, `baseUrl`, `webSearch` and the selected first
model's `id` and `defaultThinking`; the native catalogue path remains
`<codexHome>/models.json`. The formatter does not read or write credentials.
`verifyCodexProviderKey(provider, apiKey, fetchImpl = fetch)` performs the original
single Responses compatibility request using that first model. It retains the
30-second deadline, redirect rejection, 64-token output bound, failure-body
cancellation and exact successful-response validation. It returns no provider
response or credential. Hosts authorize the provider record and key before
verification and preserve their existing connection until verification and
required runtime invalidation succeed; they own private file writes and account
publication. The formatter's returned text contains the key and must stay in
private server storage.
`codexConfiguredModelCatalog` formats a host-selected model and effort without
querying a provider. The host decides whether to include that configured row. Its ordinary thread/turn formatters and
`codexInteractiveArguments` serialize native request and CLI shapes from the
host's authorized settings; they do not choose sandbox, approval or managed
execution policy. A host that already provides the execution sandbox can select
`externalSandbox: true` in `codexAppServerTurnSettings`; the codec supplies the
native external-sandbox/network fields. The default grants no such policy.
The isolation owner's `threadStartSettings(settings, threadSource)` only adds
native start metadata, so retained conversations can reuse it with their own
source label without applying Helper policy.
`normalizeCodexThreadId` retains the native UUID grammar used
for interactive resume and saved native identities. A host that has selected a
restricted, read-only scope can apply `codexAppServerReadOnlyThreadSettings`
to its prepared thread settings: it overlays the original empty native facility
lists and read-only sandbox. The host retains selection and preparation of the
tool-free configuration; this formatter does not replace isolation verification.
Ordinary conversations use the common runtime; Helper isolation is not a
substitute policy for a retained conversation.
The same isolation owner formats authorized Helper start, resume and turn
settings after profile validation. It preserves the verified configuration object
and the distinct start/resume field sets; hosts retain their permission and
output-bound policy.

For isolated host tests, `createOpenCodeServerClient` from
`/testing/native-opencode` accepts a loopback HTTP `baseUrl`, `directory`, credentials,
and optional `fetchImpl`. It exposes native sessions, prompt, interruption,
messages, status, events, model/agent catalogues and account operations. Response
and event reads are bounded. `allowAttachmentDirectories` defaults to false;
enabling it grants the native conversation access to parent directories of
supplied attachments. Only the host can make that permission decision after
resolving and authorizing each file descriptor.

Its `readConversationStorage`, `readConversationStoragePage`,
`listConversationChildren` and `listConversationsForDirectory` operations read
native persisted records without initializing a live project directory. Inventories
reject incomplete results; page reads preserve the native continuation cursor and
support cancellation. `allowConversationAttachments` updates only that native
conversation's retained file permissions. These operations do not authorize the
caller or implement retention policy.

`/server/opencode-client` supplies
`retireOpenCodeConversationHistory(storageClient, controlClient, binding,
{ beforeDelete, signal })`. A managed host supplies its authorized shared storage
client, control client scoped to the exact saved directory, saved binding and
durable preservation callback. The operation owns native family inspection,
bounded export and deletion through the existing preserve/recheck/remove/verify
sequence. Its private inspection rejects busy or foreign-directory children;
export retains native records and text projections, checks message and cursor
identity, and bounds pages, duration and output. Incomplete exports never
authorize deletion. Process acquisition, access policy and archive persistence
remain with the host.

`/server/opencode-turn` also owns `runOpenCodeConversationTurn` for an approved,
bounded native request. It first checks the exact input's history, dispatches
only when that result is absent, and rechecks admission if waiting fails. Hosts
supply the authorized native input/model/agent, deadline and optional diagnostic
or error-construction hooks. It does not choose renewal policy or create another
conversation store.

An existing renewal host may pass a fourth argument containing
`{ expectedThreadId, forbiddenThreadId, requireFreshHistory, completeResult, close }`.
The owner checks native identity and optional bounded freshness before reading a
lazily supplied `input.prompt`, then keeps its separate receipt-history read.
For seeding, `completeResult(result)` awaits the host's acknowledgement validation
and durable metadata; only success invokes its original `close()` facility.
Native failure or failed result projection does not add automatic cleanup.
The result includes the original freshness fact and exit proof. Prompt grammar,
authorization and private successor storage stay with the host. Ordinary chats
use the common runtime's existing operations.

`/server/opencode-turn` exposes `openCodeRowsForInput` for the existing host's
presentation of authorized native history. Its `openCodeMessageError(message)`
extracts the original native error text; a host can apply its application-specific
diagnostics afterward without decoding another native error envelope.
Managed turn control and completion stay in `createOpenCodeSharedRuntime`;
the host supplies its existing `readError(message)` diagnostic projection to that
owner. Native history interpretation and observation loss remain internal.
The same owner answers temporary activity from its original conversation map,
excluding cosmetic reasoning-summary work. The host validates its session ID and
keeps application preparation gates; it does not scan native entries itself.
The shared runtime's internal observer retains production readiness, failure
propagation and awaited closure; waiting for readiness preserves native event
order. Its internal admission inspection uses the native user-message lookup, which reads pages of 100 newest first until it finds the message or the history ends: a missing or unreadable receipt is
unknown, never permission to resend. The shared runtime owns admitted-turn
steering and the original one-attempt missing-answer recovery. Its existing
monitor projection preserves completed reasoning before recovery advances the
native input boundary. An overlapping newer input joins that turn's exact native
recovery receipt before dispatch; native created-time/ID ordering is checked before
its final is accepted. The admitted input keeps its durable receipt if observation
fails. This uses the original turn lifetime, cancellation and cleanup, with no
additional message queue or automatic resend. Applications retain their authorization and durable
delivery receipts. The shared runtime's internal dispatch preserves event readiness before
the application's admission hook, then records the attempted native send and
submits the original resumed prompt. Delivery defaults to queue; a host steering
through its existing connected observer supplies `input.delivery: "steer"` and
omits the new-observer wait. The owner reads `options.signal` after readiness, so
a retained host can resolve its current turn's cancellation signal at that same
boundary. The host keeps its durable acceptance policy: an authored row and its
publication may precede advancing the observed input ID. Main, managed temporary
and standalone consumers use this same dispatch operation.
For a retained target that can refresh during readiness or admission, the
existing options object can supply `client` and `conversationId` getters. The
owner reads them, then the prompt envelope, after the admission hook completes.
The shared runtime retains native completion, interruption and verified failure
cleanup. Its projection and after-close notifications preserve application output
validation and checkpoint ordering without moving product policy into the native
layer. Unconfirmed cleanup retains the active native record for retry. The common
driver uses that same sender, native admission gate, monitor and Stop owner. Its
connection, local execution, tool, attachment and structured-output facilities
adapt to that owner. Tool effects await the exact authored delivery receipt;
rejected steering preserves the previous active request. `/server/opencode-process` exports
`createOpenCodeServerProcess` and the existing `openCodeConversationAgent`
selector for advanced managed integration. The selector returns the matching
original native agent identity for explicit native-tool and application-tool
capabilities; it does not change a saved model or launch inference. An agent
without the application-tool capability is not offered the three discovery tools,
and no conversation agent waits for OpenCode's repeated-call approval. A turn whose
model keeps calling native tools that the conversation was not granted stops with
a visible failure and keeps the authored message instead of running without an answer. The common driver's internal configuration
uses that same server startup, authentication, version, observation and cleanup
implementation. `openCodeProcessEnvironment(baseEnv, { cacheRoot, dbPath,
inlineConfig, outputTokenMax, packageInstalls, password })` assembles native
flags, cache, loopback proxy bypass and supplied inline configuration.
`packageInstalls: false` is for short-lived servers that need no packages, such
as a catalogue read: OpenCode's background plugin install then fails at once, so
it cannot hold the server alive after its first SIGTERM. A managed host supplies
its isolated environment, credential roots, approved plugin configuration and
application command hooks around those native values. That boundary preserves
the host's existing permission and process policies while using the same native
startup, cleanup and acquisition owner.
The same owner selects retained scoped targets, projects persistent native
status and admission, reconciles restored turns, and reads final native output
before application validation. A retained host binding supplies its existing
owner with authorized configuration and application effects; the common driver
invokes that owner directly for Main and scoped conversations. It does not route
native operations back through an application controller. Process acquisition
and native event observation stay with the shared owner, using the original
managed-execution, storage and publication facilities. Managed hosts retain their
existing storage transactions, saved-run fences, authorized profile limits and
publication. This internal binding adaptation is not a second application
integration API; ordinary applications use the common conversation runtime.
The lower-level operation takes an owned `execution` facility, private environment,
absolute `workdir` and `privateRoot`, and authorized `{ providerId, apiKey }`
connections. It removes the private root only after confirmed host cleanup.
Without an explicit `port`, OpenCode starts with `--port 0` and chooses its own
port as it listens; the server's address is the port its output names in
`opencode server listening on http://127.0.0.1:<port>`. The execution facility
therefore lets that output be read while the server runs: through the started
process's `readLogs()`, or by writing the server's stdout and stderr to the
`logPath` it is given, as the local facility does. A server that exits before
that line fails with its last output line as the reason; one that never prints
it fails with `assistant_opencode_start_timeout` within the same 30-second
startup deadline. An explicit `port` is passed to OpenCode as it is.
Readiness keeps the production 30-second deadline, bounded health probes, strict
`healthy: true` response and exact trimmed version check. Startup timeout errors
retain the last health failure as their cause. Authentication follows readiness
once per provider; it uses the caller's cancellation signal, not the readiness
deadline. A successful stop retains its complete proof for repeated calls; an
unconfirmed or rejected stop remains retryable. The execution facility receives
the native stop reason and three-second termination grace period.
The application still owns its database path and retention. Startup errors retain
the execution ID and cleanup proof; optional host `readLogs()` supplies bounded
diagnostics. A server that exits before readiness names why in its message: its
last stderr line as plain text, at most 300 characters. If cleanup is unconfirmed, the error also retains `retryCleanup`,
the same native stop operation. The shared owner holds that operation until exit
is verified and blocks replacement startup while cleanup remains unconfirmed.
Its `cleanupPending` flag lets a managed host retry cleanup during project close
or shutdown even when acquisition never returned a server. An unconfirmed stop
leaves state intact for host recovery. Ordinary
applications use `createConversationRuntime()` rather than assembling these
native setup options.

For an advanced host's connection-setup flow, the same subpath provides
`readOpenCodeCatalog({ privateRoot, workdir, createServerProcess })`. It writes
OpenCode's non-secret public catalogue identity, calls the supplied server factory
with `{ dbPath, privateRoot, providerConnections: [], workdir }`, reads providers
and agents, and awaits confirmed Stop before returning. A cleanup failure takes
precedence over a captured read error. The host retains managed execution,
catalogue caching and model eligibility. `readOpenCodeZenModelIds({ fetchImpl,
timeoutMs })` reads the bounded credential-free public model list without
borrowing an account key.

`verifyOpenCodeApiKey({ apiKey, agentId, modelId, modelProviderId, privateRoot,
workdir, prepareCommand })` owns the original isolated auth-file write, one pure
native request, result classification and credential cleanup. Its synchronous
`prepareCommand({ providerId, modelId, privateRoot, workdir, outputTokenMax })`
returns the host's existing command operation. The owner calls that operation
once with `{ args, maxBuffer, mode, timeout }`; the host supplies approved
execution identity, credential-home policy and environment. Preparation runs
after the auth write, outside the command-failure sanitization boundary and
inside the credential-cleanup `finally`. This preserves setup errors separately
from sanitized invocation failures. The request keeps its 16-token output limit,
256-KiB capture bound and 30-second deadline. The host supplies an isolated
tool-free agent configuration; `agentId` defaults to the existing common
`jskit-assistant` agent name. Hosts may translate the shared `assistant_opencode_*`
error categories to their existing public errors without copying native logic.
These operations support host account setup; ordinary conversation consumers
continue to use the common runtime.

The same subpath exposes the extracted `createOpenCodeSharedRuntime` for hosts
whose managed service is shared by several conversation consumers. It owns server
reuse, pending acquisition, verified final release and exact-server recovery.
An expired health-probe deadline is reported to the caller without stopping the
shared server or its other conversations. Retry the readiness operation after
the server responds again. A refused connection still follows the existing
server recovery path; a probe timeout alone is not evidence of process failure.
Its retained Main turn and monitor maps also back the original
`interruptTurn(key, target, { threadId, writeRun })` operation. The host selects
the authorized target, supplies a saved identity only when no target exists, and
binds its existing run writer. Ordinary Stop retains the five-second native
acknowledgement, retryable failure flags, admission release and current-monitor
wait. It does not add an idle query. The existing observation-loss branch keeps
its stronger native-stop or exact-process-exit proof. `turnSnapshot` supplies the
same result fields to host readers.
For a supplied native conversation, per-Send `acquire(context)` may return
`runInContext(operation)` alongside its existing key and options. The application
captures its durable control context before admission ends; the driver re-enters
that context for retained HTTP application-tool callbacks. It does not retain a
finite effect grant. The existing native identity, authored admission and current
turn checks still apply, and application operations must obtain fresh permissions.
Without this optional facility, the callback executes directly as before.

The existing Main monitor projection may also supply `runInContext(operation)`.
The shared owner enters it while preparing, creating and registering that monitor,
so its asynchronous observation, publication, checkpoint and retirement callbacks
inherit the captured control context. Restored monitors use the same boundary.
Enter the context synchronously and return the operation's result; do not wrap
fresh Send preparation, retain an effect grant or capture context on the shared
process. An absent facility preserves the original direct monitor behavior.

The bound OpenCode driver uses the same owner's `readSessionState` for canonical
and native reads. Application context, saved identity and terminal-state facilities
retain their original read order. Passive reads do not prepare or start a native
server; ordinary consumers use the common conversation read API.
The same native host subpath supplies `openCodeModel(selection, executionProfile)`
for the existing selected-model shape. It retains the original model fallback,
profile effort override and native `{ id, providerID, variant? }` formatting.
Hosts authorize the account and validate their execution profile before calling;
the formatter does not select a workload or grant tools. Ordinary applications
continue to pass common configuration to `createConversationRuntime`.
Before native identity selection or publication, `ensureOpenCodeSession` and
the shared scoped create/select operations await the actual directory's startup.
The scoped client's `prepareDirectory` uses the authenticated, read-only native
`GET /path` operation with the normal 30-second initialization bound. Global
health and v2 session reads alone do not initialize the directory used by native
prompt and Stop. Preparation performs no inference, preserves the saved native
identity on failure, and is retried through the existing acquisition operation.
There is no permanent readiness cache or change to Stop's five-second deadline.
`inspectSessionReadiness(target)` retains the original health/session read and
captured server facts. The host revalidates its session, selection and closure
before accepting that result. Inside its existing write admission,
`recoverSessionReadiness(target, recovery, prepare)` stops only the captured
unhealthy process still owned by this runtime, clears a missing native session
only on the same target, and invokes the host's existing preparation. A lazy
`recovery.key` preserves a key read after the awaited stop. The separate
`recoverObservation(target, threadId, commit)` confirms that exact thread is idle
before the host's existing saved-run comparison and commit. Its synchronous
`needsObservationRecovery(key, run)` predicate uses the same owned monitor map;
an existing host checks it before write admission and again after refreshing its
saved run inside that admission. The host's full current-run comparison remains
inside its storage transaction. Recovery does not interrupt or start native work.
Healthy inspection does not require write admission.
The same owner's `beginMonitor(key, target, turn, options)` retains the original
Main admission, native completion, compaction phase and failure-cleanup sequence.
It uses the host's already-prepared run record and existing observation adapter.
The three application effects are `writeRun`, `projectMessages` and
`completeResult`: run persistence, transcript projection and final notices.
The owner's history projection supplies ordered reasoning facts (`messageId`,
`partId`, unmodified `text`, `createdAt` and `complete`) to its reasoning presenter,
with separate message-level `complete` and `flush` options. Native part selection
and end-marker decoding stay inside JSKIT. The host keeps saved-message identity,
headline policy, first-write timestamp formatting and publication.
An explicitly supplied `outputId(nativeId, role)` projection forwards that actual
native identity mapping to the same stream and persisted-message writers.
Omitting it preserves their original payloads; this carries no completion or
application policy and rewrites no retained history.
Final-response inputs are read after admission and the Active write. Observer
closure precedes notices and the final write. The existing `onRetired` resource
continuation starts only after identity-safe monitor removal; its original
fire-and-forget cleanup does not become an awaited native shutdown step.
The same temporary records also back `createConversation`, `selectConversation`,
`runConversationTurn`, `readConversation`, `readPersistentConversation` and
`waitForConversationTurn`. These methods retain native creation and model/agent
selection, active-turn steering, admission, completion and history-read ordering.
Scoped completion also uses the owner's existing native row and structured-result
codecs. Applications receive normalized messages for publication and retain their
raw-output bounds and result metadata; native structured unwrapping follows that
bound at its original late read point.
The host supplies authorized targets, profile policy and native message-ID mapping;
its existing observation presenter, registry write, bounded result projection,
publication and checkpoint effects run at their original positions. Selection
awaits registry publication after recording the native identity. Turn admission
attaches completion notices before returning; bounded Helper waits retain the
saved completion even when a caller supplies another timeout. Ordinary consumers
continue to use `createConversationRuntime()`.
`releaseTarget` drains the exact active native threads and retained completions
before the existing shared release. The host keeps prior PTY/resource cleanup
and its registry-removal notification. The same temporary records back native
`stopConversation` and `deleteConversation`: persistent Stop retains its separate
idle confirmation, and deletion precedes observer retirement and awaited
registry removal. Hosts retain access checks, Helper scope release and durable
parent cleanup receipts; those are not replaced by process disposal.
For an existing scoped binding, explicit deletion calls
`preparation.existing(input, context, { operation: "delete" })`. The host resolves
its scope/persistence policy from that current context. Read, wait and Stop use
the same preparation without the deletion descriptor; closing the handle still
uses its supplied close operation. The driver does not interpret application
scope fields to choose deletion policy. A Codex ephemeral thread lives only in
the process that created it, so deleting one this server no longer holds needs
no native delete. Deleting a scoped conversation stops only what this server
runs for the scope: its live providers, and a runtime whose earlier stop could
not prove its exit (a runtime other providers share stays theirs). It never
starts a provider to stop it, so it needs no account, tool home or workdir. Closing a session stops each
persistent temporary conversation through the provider that observes it and
reports those it could not stop, which stay retryable.
A host supplies authorized startup and its application removal notification.
`openCodeServerForDirectory` keeps each consumer's native client scoped to its
working directory. `openCodeEnvironmentForDirectory` and
`openCodeEnvironmentForSession` use supplied private bindings, choosing the most
specific directory or following at most 32 native parents. Hosts retain the
binding values and application authorization. `writeBindings(path, scope, rows)`
publishes each consumer's contribution through one private atomic registry;
updating or removing one scope retains the others. `readOpenCodeEnvironments`
reads that registry for native plugin lookup. The common driver uses this same
acquisition layer. Its plugin resolves the current instructions, environment,
command wrapper and application-tool bridge by the registered native session.
Changing one conversation's grant does not change another's permissions.

For an explicitly stopped offline upgrade, `readCodexHistoryRows(file, start,
end, signal, { strictComplete: true })` from `/server/codex-provider` reads the
existing fixed file snapshot as `{ row, offset }` entries, with the original
32 MiB bound per record. Strict inspection rejects an unfinished final JSON
record or invalid UTF-8. Omitting the option preserves compaction recovery's
original unfinished-append tolerance. The caller owns opening and closing the
file, trusted runtime/path and file-identity checks, cancellation, and native
thread/account/turn/goal validation. Raw rows alone do not prove an idle native
turn or authorize resuming it. This read does not start or stop an app-server,
write history, or obtain credentials.

`readCodexNativeGoal(databasePath, { threadId, signal })` from
`/server/codex-provider` inspects the native `goals_1.sqlite` store without
starting an app-server or resuming a thread. It returns the original SQL goal
fields or `null` for an absent row in that verified database; a missing database,
journal sidecar, changed file or unknown goal representation is refused.
Known unfinished goal statuses remain present. The stopped conversion caller
must qualify its native producer and actual SQLite home, including any original
`CODEX_SQLITE_HOME` override, and retain its existing goal/account/thread guards.
A completed rollout or missing database does not establish goal absence.

## Companions and templates

A companion can receive an app-selected layer containing conversation state and
`submitText`, rather than searching the DOM. `createAssistantTextSubmission`
from `/client/conversation` builds that action from
`{ getState, setDraft, submit, afterDraftChange }`. State is
`{ id, active, draft, canSend, turnActive }`. It preserves existing drafts,
supports `{ sendImmediately: false }`, waits briefly for send readiness, and
checks draft/ownership again before using the canonical submit action.
Pass an `AbortSignal` and abort it when selection, visibility or ownership
changes, including switching away and back to the same retained conversation.

The `assistant-core/examples/conversation` directory demonstrates lower-level
UI, delivery and HTTP primitives. For a new conversation application, start with
`assistant-voice/examples/conversation`: speech is optional, and its text cards
and headless task use the supplied runtime, transport and browser binding.
The lower-level example has a Node backend and no editor dependency. It runs without credentials using a labelled demo
provider; an explicit integration configuration enables real AI inference.
Its backend validates configuration independently of the UI and accepts a
replacement storage module. See its README for commands and scope limits.

## Observation loss and composer responsiveness

For isolated host tests, `CodexAppServerJsonRpcClient({ endpoint,
onDisconnect(error) })` from `/testing/native-codex` reports an unexpected close,
socket error, or unreadable message once for the current connection. An explicit
`close()` does not call the callback. Obsolete socket events cannot settle current
requests or reach subscribers. A test harness using this low-level transport owns
callback failures, verified cancellation and reconnection. Ordinary applications
use `createConversationRuntime()` for that native coordination and retain their
admission and presentation policy. A transport disconnect is not proof that native
execution stopped. OpenCode's SSE iterator ending likewise does not prove that
the native session is idle; the shared native owner establishes that separately.

Update `draft` synchronously in `setDraft`. Keep the composer mounted during
external state changes, and change `canSend`, `canStop`, `stopPending` and labels
from authoritative state. Use `disabled` only when typing itself is unavailable.
The retained voice presentation applies a shallow composer `canSend` guard while
its existing session has unfinished capture, transcription or review. It keeps
the typed draft editable and shows how to resolve the speech first. Sending or
discarding the speech restores typed Send; the guard does not replace delivery,
attachments, questions or runtime ownership.
A stopped session must become sendable without waiting for an unrelated pending
HTTP response. Do not clear the draft on connection recovery or Stop.

The textbox coalesces height measurements once per animation frame, after Vue
applies model changes, and remeasures when its pane width or density changes.
External state changes retain focus and selection. IME composition does not
submit or move focus to Send.

## Stopped native SQLite inspection

`readStoppedNativeDatabase` from `/server/native-history` is the shared read-only
lifecycle for stopped native SQLite readers. It requires a canonical regular
file and stopped writers. With no journal it opens immutable read-only. A valid
stopped WAL/SHM pair is fingerprinted with the base file; exact private base/WAL
copies let SQLite read committed pages and create its own temporary SHM. The
native files are never opened writable. Both paths use `query_only` and one
fixed transaction. Changed files, invalid journal headers, rollback journals and
noncanonical files refuse inspection; private copies are removed on success,
failure and cancellation. It never starts a native CLI, checkpoints, deletes a
native sidecar or stops admitted work. The host must keep writers stopped through
inspection and publication; a missing database is not proof of absent native state.

`readOpenCodeConversationDatabase` from `/server/opencode-client` streams the
native session/message/part projection through the existing bounded export and
message normalizer. It returns original session fields and revision/count
receipts, refuses pending native admissions or foreign part identities, and
leaves account authorization and historical-conversion policy to the host.
`claudeConnectionIdentity` from `/server/claude-process` exposes the same native
provider/configuration/endpoint/key digest already used by the live driver;
hosts may translate a verified historical pin without changing its caller or
copying credentials. These functions do not authorize native continuation.

## Claude delivery, steering, Stop and background tasks

A Claude turn that ends before the native sender writes the prompt is a definite
rejection. The sender reports `delivery: "not-sent"`, and the common runtime
notifies the bound host through its existing `onPromptRejected` callback. The
host can clear its dispatch marker and offer Retry. A pipe write without native
acknowledgement remains uncertain; never use absence from history alone to resend.

Subscription failures and terminal outcomes taking at least five seconds are
logged at warning level with the last stage and elapsed duration. Normal stage
diagnostics remain at info; no transcript or unvalidated client identity is logged.


A retained user steering request can race with native turn completion. The server's
`conversation_steer_turn_finished` conflict is a specific pre-admission rejection,
not a generic steering/transport failure. The conversation binding retries that
queued request once as ordinary Send with the same message ID, authored content,
attachments and application data, retaining Send intent if it later fails. It
never converts goals or prepared application submissions, never retries accepted
or uncertain delivery, and checks that the original actor/conversation remains
current. Other `conversation_not_steerable` refusals retain their existing policy.
Claude also classifies this race before native interruption, but only a completed
result qualifies; idle state, Stop, cancellation and another interrupt do not.
The scoped retained-conversation owner restores the prior admitted identity on
definite rejection before reading late output, and anchors the first answer to
the original unanswered authored turn. Further native messages retain the
ordinary multi-message projection. Every newly outgoing input reserves the
existing continuity pending record, including ordinary same-model sends: bare
authored text stays unchanged when no catch-up is needed. Only the matching
pending record with `attempted: false` permits retry after definite rejection,
including after reload. Missing evidence remains inspection-only. Rejected rows
remain intact; no historical rows or pending records are rewritten.

Accepted Claude steering also preserves output ownership. Scoped reads pass the
saved authored `requestMessageIds` to the native read operation. The Claude owner
retains the native input `userId` on live blocks and restored history, and resolves
it to `requestMessageId` using those known IDs. The scoped transcript writer uses
that exact authored turn for partial output and final replies; an identified
output without a matching authored turn is left in native history for a later
read, never assigned to the latest request. Providers without this identity
continue using their existing projection. This is read-time routing into the
existing transcript format, not a historical repair or a new persisted field.
After verified Claude Stop, buffered and already displayed partial text remains
readable as interrupted commentary with its original input/output identity. The
scoped reader saves it through the same transcript writer before retiring live
state. It is not a completed-answer receipt, and unconfirmed process cleanup
does not finalize a still-running stream.

When Stop races with native history persistence, Claude's explicit API block
identity reconciles the saved frame and live fragment before transcript admission.
The existing output ID also prevents a later native-history read from appending
the interrupted output again under another frame UUID. This does not promote an
interruption to a completed-answer receipt or rewrite earlier saved transcripts.

Claude's internal task notifications do not become user requests. Their command
lifecycle events must not leave a completed user request busy or replace its
receipt identity. The shared native owner clears completed commands while still
waiting for the generation result and any remaining background work. Hosts should
keep using the shared owner for steering and goal admission.

Claude steering and active-turn goal Set/Resume never interrupt the running turn.
The new input is written as a plain stream-json user message. Claude Code 2.1.307
acknowledges it with a `queued` command lifecycle event and reads the input when
the running foreground tool call returns, in the same loop (or in its next loop when
it arrives after the final model request). So that a long foreground command or a
wait loop cannot hold the input for minutes, each steer sends the
`background_tasks` control request (Claude's Ctrl+B equivalent) after its write,
and again on each `task_started` event until Claude reads it. Foreground Bash
commands and subagents keep running in the background and report completion with
a task notification; the blocked tool call returns at once. A Bash command moved
this way keeps its own time limit (its `timeout`, or Claude's two-minute default),
counted from when it started: when that passes, the shared owner stops its task
with the `stop_task` control and publishes the `steered_command_limit` diagnostic
(`steered_command_stop_failed` if Claude refuses it). A stopped task is not
answered, so a turn that has already answered settles with that answer when the
task's notification arrives; if Claude does answer the notification, the turn
reopens and settles with that answer.
Commands Claude itself starts with `run_in_background` have no limit.
Claude Code 2.1.308 supports the control. A refused control (an older CLI) only
leaves the input waiting for the tool call and publishes the
`steering_background_failed` diagnostic; `steering_backgrounded` reports success.
The ordinary receipt owner admits it
on that acknowledgement or replay. One native result can then finish the original
and the queued input; inputs not yet started stay in flight until their own result.
Interrupting for a steer would kill a running foreground tool such as a deploy.
Only explicit **Stop** (and goal Pause, Block and Cancel) sends the interrupt
control. The client keeps its capability-gated targeted Send now control for an
explicit action, but conversation steering does not use it.

The native turn keeps Claude's background tasks by task id, from
`task_started`, `background_tasks_changed` (Claude's full list, which replaces
the open set) and `task_notification` or `task_updated`; ambient tasks are
never counted. `read()` and the `background_tasks` diagnostic carry
`backgroundTasks`, the count of open tasks, and `tasks`, at most 50 open tasks,
each `{ id, kind, description, startedAt, status }`: `kind` is Claude's
`task_type` (such as `local_bash` or `local_agent`), `description` is Claude's
own description cut to 200 characters (never the command), `startedAt` is when
the turn first saw the task, and `status` is `running`, or `stopping` once a
stop was asked for. `stopBackgroundTask(taskId)` stops one open task with
Claude's `stop_task` control through the process's control client and answers
`{ ok: true, stopped: true }`, or `{ ok: false, stopped: false, messageCode:
"assistant.claude.backgroundTaskStopRefused", error }` when Claude refuses the
control. It refuses an id that is not open (`assistant_claude_background_task_not_running`,
`assistant.claude.backgroundTaskNotRunning`) and a turn with no Claude process
to reach (`assistant_claude_background_task_control_unavailable`,
`assistant.claude.backgroundTaskControlUnavailable`).

A task that ends on its own (`completed` or `failed`) is reported to Claude's
main model, which answers it, so the answer the turn already had is retired
until that new answer. A task that ends by a stop (`stopped` or `killed`: one
the AI stopped itself, a steered command's time limit, or `stopBackgroundTask`)
is not answered: when it is the turn's last open task after its answer, the
turn settles at once as completed with that answer, never as interrupted. A
task Claude's list drops before its notification retires the answer until the
notification arrives; a `stopped` or `killed` notification with no new model
loop in between gives it back.

A person's **Stop** ends Claude's running turn as Esc does in Claude Code and
keeps the process. A native-representation conversation's Stop (the provider's
`cancel`) reaches the retained owner this way, and the person's running command
then settles with the interrupted turn. Claude's drain loop starts queued input as soon as an
interrupted turn ends, so the retained owner first writes `cancel_async_message`
for each of the turn's inputs Claude has not begun, then the plain `interrupt`
control. Background agents and commands keep running because every Claude
process declares `perTaskStopAffordance: true` in its `initialize` request
(Claude Code 2.1.246 and later; Claude reads it from a process's first
initialize, and the interrupt carries no such field). Without that declaration,
and in Claude Code before 2.1.246, an interrupt ends background agents. The
interrupt's `cancel_queued` is not used: it would also drop a background task's
queued report. It waits for the result of the loop that
was under way where Claude wrote its receipt, then records the turn
`interrupted`, keeping displayed partial output as commentary. Background tasks
stay counted: their progress does not reopen the stopped turn, while their
report, which Claude answers in a loop of its own, does. The next message goes
to the same process, and a selection change between turns (another model or
effort with the same instructions and tools) applies to it through
`apply_flag_settings` and `set_model`; changed instructions, instruction mode or
live-update identity still start a new process, which ends its background tasks.
The owner stops the process instead, through its verified stop, when Claude does
not answer and end the turn within `interruptTimeoutMs` (an owner option, 15
seconds by default), when an input of the turn may still run (Claude could not
answer its withdrawal, or its receipt still lists it), and for a runtime binding,
a turn without a live process, lost observation, a stop already under way or a
closing owner. Goal Pause and Block, a canonical conversation's Stop (which
aborts its running command), a wait that reaches its time limit or loses its
caller, session and conversation close and account changes still stop the
process.

Native Claude `system/local_command_output` messages retain their origin in
`data.native` (`engineId`, `type`, `subtype`). Transcript writers preserve supplied
message data for agent messages as well as user messages. A consuming application
can distinguish command confirmations from ordinary assistant prose without
altering native history or treating matching text alone as protocol evidence.
Claude also emits local-command confirmations as synthetic assistant frames.
When `local_command_run.command` and `local_command_source` identify their origin,
`data.native` carries `engineId: "claude"`, `type: "assistant"`, `command`, and
`output: "stdout"` or `"stderr"`. Successful result-only confirmations with
`local_command` use `type: "result"` and `output: "stdout"`. Ordinary replies do
not acquire this metadata because of their wording or model name. Applications
can hide successful management output while retaining command errors. This
applies to newly written messages; it does not enrich older stored records.

For a host-owned goal admission, the conversation context may carry an `AbortSignal`
as `signal`. Abort it when the person cancels that admission while authorization or
native preparation is still pending. The native goal dispatch checks cancellation
before writing; a command already acknowledged keeps its receipt. Continue to use
the ordinary Stop/Pause operation to stop work that has already reached the provider.

Connection warnings render a compact full-width row with Reload on the left and
wrapped status text on the right. The avatar stays over the transcript below
that row; its selected size cannot push recovery controls down. Reload preserves
loaded messages and drafts, and its disabled pending state remains visible.

Status/history reads and reconciliation do not stop a Claude process while its
current runtime still owns the pending initialization cleanup lease. The lease
is transient and tied to the exact execution ID; after initialization fails,
ordinary cleanup/reconciliation applies again. Explicit Stop can always use that
lease to stop startup. A restored execution has no pending lease and still needs
verified cleanup before reuse.

For a bound Claude goal, command admission can precede its native goal attachment.
The retained goal owner waits up to 30 seconds for the attachment linked to that
exact native command UUID before returning the goal result; it does not await the
model's whole turn. An attachment timeout reports accepted delivery and leaves the
original receipt authoritative. Native goal reads expose `goalCommandId` as derived
history evidence for a host recovering that same pending command. A goal with the
same condition but a different command is not proof of that command's goal.


Offline native-history inspection may set `includeCommandMessages: true` on
`readClaudeHistory`. Its separate `commandMessages` list contains exact native
IDs, unwrapped text and `data.native` for `system/local_command` records with
explicit command identity and matching stdout/stderr wrappers. Ordinary history
projection is unchanged. Sidechain, nested and meta records are excluded, and
existing rewind branch selection still applies. Use `allowIncompleteTail: false`
with stopped writers when these records prove a historical application repair.
The native reader writes nothing; the application owns its repair and backups.

Claude native goal reads preserve `blocked` when the main history records a
structured `goal_status` evaluation with `met: false, failed: true`, or the
explicit informational event terminating repeated stop-hook attempts. The failed
evaluation means the native evaluator found the goal impossible and removed its
Stop hook; it is not an active goal or a user Pause. The same
goal identity and last evaluator reason remain available across process shutdown.
Quoted assistant text and nested tool events are not evidence of blocking. A
later native goal attachment supersedes the block; a completed goal is not reopened
by a hook notice. Hosts must not automatically resume this blocked state on
restart. This projection records the native termination; it does not prevent
Claude's preceding retry loop or turn an assistant's “paused” reply into a control
operation.


The same Claude goal owner accepts an admitted native `block` control with the
exact goal identity and a nonempty reason of at most 1,000 characters. It stores
`blockedGoal` alongside the existing optional `pausedGoal` (never both), stops
native execution and disarms the checker before ordinary input. Hosts must
round-trip both optional fields. Resume and Cancel clear retained state only
after their exact native command receipt. Host application tools decide who may
report an external blocker; this owner does not interpret message prose or
schedule retries. Blocked status and reason survive owner recreation.
