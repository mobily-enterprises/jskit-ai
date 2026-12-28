# Voice conversations

`@jskit-ai/assistant-voice` adds push-to-talk, hands-free conversation, captions,
transcript review, streamed playback and interruption to an application's existing
conversations. One controller and one modal live above the routed screens. The
application keeps its agent, history, message admission and authorization.

The optional `@jskit-ai/assistant-voice-sherpa` package supplies native speech
recognition, synthesis and explicit model preparation. Installing the browser
package does not install native inference or download models.

## Application integration

Install `@jskit-ai/assistant-voice` in a Vue 3/Vuetify application. Mount
`VoiceConversationHost` once inside the root `v-app`, and create its controller
in that root's setup scope:

```js
import { onScopeDispose } from "vue";
import { createVoiceConversationController, VoiceConversationHost }
  from "@jskit-ai/assistant-voice/client";

const voice = createVoiceConversationController({
  connectSpeech: binding => `/api/conversations/${encodeURIComponent(binding.id)}/voice`
});
onScopeDispose(() => { void voice.dispose(); });
```

```vue
<VoiceConversationHost :controller="voice" />
```

For the ordinary setup, use the [standard Assistant integration](./assistant.md).
`AssistantConversationClientElement` supplies the same retained `runtime` to its
`composer-tools` slot. The five-chat example in
`@jskit-ai/assistant-voice/examples/conversation` uses
`useAssistantConversationFactory()` to keep a voice-held reader of that same
runtime and its current adapter. It projects canonical turns with
`projectConversationVoiceState`, and forwards
text and Stop through `runtime.send()` and `runtime.cancel()`, rejecting with a
refused Stop's `error` so voice shows it. The application
supplies the speech URL, target label and text-view navigation; it does not build
another transcript, delivery ledger or realtime subscription.

### Custom conversation binding

Applications with an existing authorized conversation reader can instead supply
this binding contract to the same voice controller:

```js
await voice.open({ conversation: {
  id: conversationId,
  label: "Planning",
  get state() { return store.conversations[conversationId]; },
  get available() { return store.canUse(conversationId); },
  captureContext: () => ({ conversationId }),
  submitText: (text, { messageId, context }) =>
    store.send(context.conversationId, { text, messageId }),
  cancelWork: () => store.stop(conversationId)
} });
```

The store and its operations are application-owned. `state` exposes `messages`,
an optional `streamingReply`, and `status: "working"` while the agent is running.
Each message has a stable `id`, `role` and `text`. A streaming answer and its saved
replacement use the same ID. Supply user and assistant content; exclude tool
output, reasoning and private operational details.

`submitText` resolves when the application's normal server operation accepts the
message. Reject failures and deduplicate retries by `messageId` in that operation.
Voice preserves the captured destination and message identity; it does not create
another history or infer whether an uncertain server request was accepted.

Optional `openText()` opens the application's text conversation. It adds Talk and
Text controls at the top of the modal. Selecting Text calls that operation and
minimizes voice while capture and playback retain their current state. An
application can open this modal as its default conversation view; opening never
starts the microphone.

Optional synchronous `retain()` and `release()` keep a conversation reader alive
outside its screen. A binding's `available` value must reflect access loss.
Include the current identity scope in the binding ID when IDs can overlap between
people; dispose the controller on identity replacement. Server authorization is
still required for every message and speech connection.

### Retained conversation presentation

A binding may expose `get adapter()` returning its existing
`AssistantConversationElement` adapter. `VoiceConversationHost` reads that getter
for the current presentation. It renders the full core transcript and typed
composer, including the adapter's delivery, questions, attachments and goal
controls. Supply the live retained adapter; do not capture one computed snapshot
or rebuild a transcript from voice `state.messages`.

The five-chat example acquires its voice reader through
`useAssistantConversationFactory()` with the original runtime's conversation,
actor, endpoint, target/host surface and workspace identity. That reader shares
the runtime, realtime subscription and typed draft with the text card. Closing
the text card leaves the voice reader active; ending voice releases it through
the existing binding lifecycle. Reader presentation does not create another
conversation or submit a message.

Optional `binding.conversationId` carries the logical conversation ID, separately
from the scoped `binding.id`. The controller still compares `binding.id` to reveal
or switch targets; adding the logical ID does not change that equality or captured
recording destinations. Bindings without an adapter retain the original portrait
and latest-word/latest-answer caption presentation while their consumers migrate.
Headless controller/session use requires no adapter or mounted view.

An adapter-backed combined view has no Talk/Text tabs: its typed composer and
voice controls are available together. Minimize it to return to the application's
existing text navigation; revealing it retains the same conversation. Caption-only
bindings keep Talk/Text when `openText` is supplied, and Text calls that original
navigation action without replacing the retained voice session.

`VoiceConversation` accepts `adapter`, `session`, `disabled`, and controlled
`avatarSize`, and emits `update:avatarSize`. `VoiceConversationHost` forwards that
preference and event; its default is `hidden`. Supply `v-model:avatar-size` from the application's existing
preference owner. Its avatar slot receives the original visual state plus the
core slot's requested `size` and effective `height`; temporary clamping preserves
the preference.

`VoiceConversation` also accepts `showAvatar`, which defaults to `true`.
Set `binding.showAvatar: false` when using `VoiceConversationHost` to omit the
portrait entirely. Caption-only views then give that space to the existing
captions and controls; adapter-backed views omit the core avatar slot and its
visibility control. This presentation choice does not change the retained session,
typed draft, capture, review or playback operations.

`VoiceConversationControls` reuses the session's original Talk/Pause gesture,
speaker, Stop speaking, error and recording review operations. `compact` uses
48px voice actions. Optional `iconOnly`, default `false`, replaces the Talk label
with its microphone icon while retaining the full state label in `aria-label`,
the gesture hint and the original pointer/keyboard handlers. The microphone
tooltip reads “click or long press to talk”.
Stop speaking keeps a 48px target. Icon-only Talk, speaker and the compact
settings cog use 32px visible circles inside transparent targets 40px wide and
44px tall, with no gap between targets and 8px between visible circles. The
expanded avatar's minimise button uses the same compact target; collapsed Show
avatar keeps its 44px square target. All voice controls remain visible while idle. Stop speaking sits beside that pair without changing its position.
The adapter-backed voice view places these icons below the fixed upper-right
avatar, outside the composer. Hidden preserves the tools target. Its default
collapsed presentation shows passive Listening and Speaking icons only while
those states are active; Show avatar restores the ordinary controls. An idle or
muted microphone has no Listening indicator. Icon-only presentation omits the
routine Listening footer; errors, provisional words, review and sound recovery
remain visible.
Its `avatar-control` slot forwards the core scope for an always-visible control
supplied by the application. Hiding is presentation only; it does not pause
capture, cancel speech or end the session. Compact review keeps its
independent editable textarea beside the 48px Discard and Send actions, with up
to two rows and scrolling. Errors keep their full text in small body typography
to preserve readable history in short containers. Compact Talk keeps one bounded track across Talk, Pause,
Connecting and held-recording labels. In the labelled compact layout, space for Stop speaking and the normal
status line remains allocated while idle; an unavailable Stop speaking action
is absent from keyboard and accessibility navigation. These reservations keep
capture and playback state changes from moving Talk. Captured words stay
explicitly Not sent until normal admission;
review edits do not replace the typed draft. An open hands-free microphone
does not block typed steering. `session.composerBlocked` gates Send during startup and non-live or
non-hands-free capture, admission or review. Live hands-free keeps typed Send
available while spoken requests await admission;
`session.hasUnsentSpeech` independently protects target switching. The latest
recognized words remain observable through `binding.onTranscript`, including
while an earlier request awaits admission. Pause remains usable during that wait
and does not discard either recording or stop playback. This presentation guard keeps the original adapter's
actions, attachments and questions. Send retries keep the recording's
UUID and captured destination; Discard uses the original cleanup operation.

`onTranscript(transcript, { canTake })` preserves the original `{ id, text }` or
null projection and supplies eligibility for unsent-preview controls.
`session.takeTranscript(messageId, transfer?)` refuses wrong, admitted,
committing or sending messages. An optional synchronous `transfer(text)` must
recheck the host's empty typed draft, set it through its original setter, and
return true; false leaves speech untouched. Taking an active partial uses the
original capture cancellation and guarded hands-free restart, preserving the
session and playback. Taking a pending review clears only that review. Once an
interrupted review is resolved, stale partial words from its idle capture do not
block a fresh Talk gesture or become a new request. If capture interrupts an
endpoint commitment, only that recording's unfinished commitment is retired;
its retained words stay available for explicit Send, Edit or Discard. Late finals
and resets cannot admit or replace the retained review. Active capture, including
transcription, and pending startup, review and delivery retain their guards. Hosts
also gate these controls while their canonical delivery has uncertain admission.

For custom compositions, its optional `toolsTarget` is a DOM element belonging
to the local host, such as an `avatar-tools` target. One controls instance moves
its buttons there with Vue Teleport, while review and errors stay in the host's
visible feedback region. Optional `feedbackTarget` moves those existing
feedback controls into a local composer element without creating another
controller or replacing its typed draft. Keep these targets mounted, including while the avatar
is hidden; there is no global portal or second
gesture/session owner. With no target, the controls render together in place.

`VoiceConversationHost` accepts `presentation: 'dialog' | 'inline'`, defaulting
to `dialog`. Inline replaces the modal wrapper with an in-flow section using
the same settings, error, target-switch recovery and conversation slot. It omits
the separate window title, settings and close-button header. Its settings control
sits with the avatar tools when using the built-in conversation. It has
no scrim, activator, focus trap, floating reopen button or modal sizing. Its body
remains mounted for the retained session even when the controller is minimized.
The application chooses inline only while its existing conversation host is
present and chooses dialog for fallback; changing presentation does not end or
replace the controller/session. The `conversation` slot still receives
`{ binding, session, disabled }`, and the existing `settings` slot receives
`{ voice }` in either presentation.

The host's optional `conversation` slot receives `{ binding, session, disabled }`
and replaces its primary body. Settings, target-switch guards, minimizing,
reopening and controller lifetime stay with the same host. An application can
render its retained conversation in this slot; the slot does not acquire a
runtime or change capture and playback policy.

## Interaction ownership

Opening voice shows its controls without acquiring the microphone. The single
Talk button connects automatically: tap for hands-free, hold for push-to-talk,
and release to send. Tap Pause to pause hands-free capture. Hands-free can listen
while answers play. The browser
requires microphone permission and a secure origin, including recognized localhost
origins for development.

Opening the same binding ID reveals the existing modal. Minimizing or changing
the visible screen preserves its destination. Opening another target first
releases the old audio. Unfinished words must be sent or explicitly discarded
before switching. A send in progress cannot be discarded to switch targets.

Microphone and speaker choices are independent. Opening or restoring a voice
view starts neither direction. Sound defaults off unless the application supplies
`defaults.readAloud: true`. Tap or hold Talk starts capture without changing that
choice; Pause or ending live capture leaves queued/current playback intact.
Ordinary typed or spoken steering also leaves playback intact. An explicit
silence command, Stop speaking, switching the speaker off, or releasing the voice
target interrupts it.

The speaker button changes the requested preference. Its optional
`binding.onReadAloudChange(value)` callback runs only for that explicit change,
never for preference hydration, microphone actions or navigation. The application
owns storing it for the correct authenticated user. A live optional
`binding.readAloudChangePending: true` fences the next explicit preference change
before the local toggle. The session exposes that computed flag; controls disable
only the speaker choice (or an explicit `speakerDisabled` prop), leaving
**Enable sound**, microphone capture and typing available. `defaults.readAloud` initializes
a new session and hydrates a live boolean preference without emitting the callback;
it is not a second preference store. Sound on applies to future
outputs and does not replay history. If browser playback is blocked, the speaker
choice stays on and **Enable sound** retries unlocking it. Microphone permission
and capture continue independently, including while sound unlock is pending.

Stop speaking cancels playback and queued speech. Stop agent work calls the
binding's separate `cancelWork` operation. `end()` releases voice after pending
words are resolved; `dispose()` always releases it. Reconnection does not replay
messages, resend captured audio or automatically restart the microphone.

Bindings may supply `defaults.mode` (`push-to-talk` or `hands-free`),
`defaults.reviewBeforeSend`, `defaults.voiceId`, and boolean `defaults.readAloud`. Recordings started through
`startHeldRecording()` require review; the modal's push-to-talk gesture uses
`reviewBeforeSend`. The Talk/Pause microphone icon and speaker toggle show their states. The
Voice settings cog loads the service's installed voices without recording.
Pause stops new microphone input immediately, preserves buffered audio for the
original final flush, and applies the recording's review preference. If an earlier
request is pending, Pause finishes the newer recording after that request settles.
Resume retains the unfinished recording and its audio tail, or starts a fresh
recording after it ends. Talk and
hold remain available during pending delivery, while transcribing and committing
retain their original guards.
The transport exposes genuine `transcript.stale` acknowledgements through
`utteranceStale`, retaining the rejected turn ID and revision. The controller
clears only the matching commit so a waiting Pause can finish the same recording.
An obsolete acknowledgement neither releases a newer commit nor supplies final words.
The review panel stays hidden during automatic admission; failed admission keeps
the words and message identity available for review and retry.
The retained-adapter view scrolls the shared full history while its composer and
voice controls remain available. In the original caption presentation, the
portrait and controls stay fixed while captions scroll. A voice selection affects the next reply; streamed
phrases of a reply retain the original speaker. Voice does not change the agent's
reasoning model.

### Output playback observation

Supply optional `binding.onPlayback(event)` before requesting the output:

```js
onPlayback({ conversationId, outputId, phase, reason }) {
  // Store application-owned playback status for this canonical output.
}
```

`conversationId` is the binding's logical `conversationId`, falling back to its
scoped `id` for existing bindings. `outputId` is the canonical assistant output
identity, never the internal synthesis chunk UUID. `phase` is `started`,
`completed`, `interrupted` or `failed`; `reason` is optional and generic, such as
`muted`, `cancelled`, `disconnected`, `playback-error` or `no-audio`.

Start is observed from the running audio clock reaching scheduled PCM, or a
natural end of a very short sound. Text arrival, synthesis requests and future
scheduled audio do not claim playback. Completion requires the canonical output
to be final and its server stream, queued frames and scheduled audio to drain
successfully. The existing bounded speech projection still limits each output
to 4,000 source characters; reaching that limit is not canonical finalization.
A queued output cancelled before audio begins emits interrupted without started.
A final projection with no speakable text, or declined playback, retires as
interrupted with `no-audio`; it does not claim a start or completion.
A disappearing unfinished output is interrupted. Each output starts at most once
and has one terminal outcome; delayed audio from an old epoch cannot change it.
Silent text mode emits no invented audio receipts.

Observers cannot control scheduling or cleanup. Synchronous exceptions and
rejected observer promises are isolated. Keep application actions, teaching cues
and any interpretation of these generic receipts in the consuming application.

`ConversationDialog` is the shared Vue frame for voice and application Text views.
It fixes header/tab geometry, uses full screen below 600 pixels, and switches
without content or backdrop transitions. It accepts `title`, `mode`, `showModes`, `minimizable` and
`closeLabel`; `update:modelValue`, `update:mode` and `minimize` report actions.
The host's X calls `end({ discard: true })`; minus preserves capture/playback.
Both `VoiceConversationHost` and `ConversationDialog` accept an optional
`activator` DOM element. A click over that launcher while the dialog is open
minimizes it; the backdrop cannot turn that gesture into an audio shutdown.
An application can replace the host's default floating reopen control through
the `reopen` slot and use `controller.reveal()` from its own header indicator.

The host's `avatar` slot receives `state`, `mouthLevel`, `mouthPose`, `avatar` and
`binding`. `VoiceAvatar` and `useVoiceAvatar` supply generic presentation; an
application may provide artwork without acquiring audio ownership. A `still`
avatar (`VoiceAvatar`'s `still` prop, or `still: true` in the props given to
`useVoiceAvatar`), such as a thumbnail, holds its state's expression: it never
blinks, gestures, cycles expressions or moves its mouth, and `reducedMotion` is
true for it, so the artwork can stop its own CSS motion too.

## Authorized speech connection

Register the WebSocket plugin on the application's Fastify server, then expose a
proxy route through `@jskit-ai/assistant-voice/server`:

```js
registerVoiceProxyRoute(fastify, {
  route: "/api/conversations/:id/voice",
  proxyConfig: resolveVoiceProxyConfig({ endpoint, accessTokenFile }),
  async authorize(request) {
    await checkOrigin(request);
    await requireConversationAccess(request.user, request.params.id);
  }
});
```

Import `registerVoiceProxyRoute` and `resolveVoiceProxyConfig` from that server
entrypoint. The endpoint and token are operator inputs: a protected
`accessTokenFile`, or the value as `accessToken`, never both. The
application supplies the illustrated origin and conversation checks; authorization
runs before connecting upstream. `authorize` admits by returning nothing (or
`true`) and refuses by throwing, which closes the browser socket with 1008 for
an error whose `statusCode` is 401 or 403 and 1011 otherwise, or by returning
`false` (1008). Any other result, such as `{ ok: false }` or `null`, also
refuses with 1008 and logs an error naming this rule, so a result shape never
opens the speech connection. No service key or token belongs in browser code.
A speech grant does not authorize access to a conversation or execution of tools.

Register the WebSocket plugin before starting the supplied realtime provider.
The existing realtime attachment hands only `/socket.io` WebSocket upgrades to
Socket.IO, so Fastify does not close that connection as an unknown speech route.
Other upgrades remain with their application routes and authorization. The
application does not need a separate upgrade handler.

`createVoiceDaemon({ engine, credentialsFile, ... })` supplies the bounded
service; the engine owns recognition and asynchronous synthesis. The speech
service is run by its host like a database, and each application is a client
of it with its own token. The host's credentials file lists the clients by name
with the SHA-256 of each token (`jskit.assistant-voice.credentials.v1`; the
package README has the format), and the service checks it every second: a
removed token's sessions end with `voice_access_revoked`, an added client
connects without a restart, and `/health` reports the `credentialsSha256` in use
once revoked sessions have ended. `GET /v1/catalogue` (with a token) lists the
recognition models and voices; `/health` stays open and names the protocol and
package versions. One JSON line per connection (client, start, end, audio
seconds heard, characters spoken, how it closed; never audio or words) and per
credentials change is written to standard output.

## Native service and configurable voices

Install `@jskit-ai/assistant-voice-sherpa` where the service will run. Model
preparation requires Bash, tar with bzip2, sha256sum, Node and curl unless the
archives are cached. Models have separate upstream licenses and are not bundled
in npm. Preparation verifies pinned archives and installed files.

```sh
npx jskit-assistant-voice prepare --models-root /srv/speech/models --pack cori
npx jskit-assistant-voice verify --models-root /srv/speech/models
npx jskit-assistant-voice serve --models-root /srv/speech/models --credentials-file /srv/speech/credentials.json
```

`createVoiceClientToken()` and `voiceTokenSha256(token)` from
`@jskit-ai/assistant-voice/server` make a client's token and the hash its
credentials entry holds; the client's server keeps the token in a protected
file. Service defaults are `127.0.0.1:3092`, `/v1/voice`, `/v1/catalogue`,
`/voices` and readiness at `/health`. Recognition and synthesis each run in a
pool of processes, one per CPU unless `--workers`, `--recognition-workers` or
`--synthesis-workers` says otherwise, and the connection limits are sized from
the pools. `--hotwords-file` adds a host's words to JSKIT's 48 recognizer
hotwords; `--spellings-file` (one `spoken phrase => Written form` per line) adds
a host's spellings to JSKIT's, a host's winning on a clash. A host's tests run the
real service with no model through `runVoiceCli(argv, { createEngine })` from
`@jskit-ai/assistant-voice-sherpa/cli` and `createStandInSpeechEngine` from
`@jskit-ai/assistant-voice/stand-in`, passing `--port 0` so the system chooses a
free port, which the returned service gives as `address.port`.

The `cori` preparation preset supplies one English voice. `piper` adds Alba
(female, Scottish English), Joe and Bryce (male, American English) and
Northern English (male, British English), retaining
Cori (female, British English) as the default. These are separate Piper medium
models; each synthesis worker retains one model, and a reply prefers an idle
worker that already has its model. Changing a worker's model releases its
previous process and native caches before loading the next, while recognition
and the connection stay running. The first reply after a change includes loading
time. Resident model RAM grows with the synthesis worker count, not the choices.
The native engine advertises a bounded 120-second first-audio allowance at each
new phrase's acquired queue slot: its unchanged load and generation requests each
have a 60-second deadline. The browser returns to its original 20-second progress
watchdog on actual PCM and after chunk completion. This allowance does not change
microphone controls, playback cancellation or the separate connection heartbeat.
Other engines omit `synthesisTimeoutMs` and retain the original 20-second policy;
optional segment metadata must be an integer above 20,000 and at most 120,000 ms.
Only the current turn's advancing segment can arm it; duplicate or stale metadata
and pongs cannot extend generation indefinitely.
`kokoro` supplies Heart, Bella,
Emma, Michael, Adam, George and Daniel. `kokoro-q8f16` offers all 28 English
Kokoro voices using the exact pinned `model_q8f16.onnx` (86 MB). Its preparation
adds only required ONNX metadata to the unchanged graph/weight bytes and ships a
CPU configuration disabling the crashing `NchwcTransformer` optimizer. It reuses
the same Sherpa worker and 24,000 Hz output; benchmark CPU latency before choosing
it as a default. The original full-size `kokoro` preset remains available.
`piper-kitten-kokoro-q8f16` retains Piper's five voices/default Cori and Kitten's
eight unchanged IDs/speeds, adding the 28 Kokoro choices (41 total). Kokoro files
are namespaced separately. Each worker's model switching releases its
previous native model, and the original combined-pack resampler keeps 22,050 Hz
output. Saved Piper/Kitten voice choices remain valid.
All presets use the English streaming
Zipformer recognizer. Operators can supply
`prepare --sources-file FILE` for pinned model archives and `serve --config FILE`
for native recognition/synthesis settings, voice IDs, labels and speaker IDs.
`recognitionVocabulary` maps literal phrases to application spellings, for example
`{ "acme labs": "Acme Labs" }`. It applies when normalizing uppercase recognition;
mixed-case input remains intact. CLI hosts can supply the same option as a
default, overridden by an explicit speech configuration vocabulary; a
`--spellings-file` adds to either.
A voice's optional `speed` sets its synthesis pace from `0.5` to `2`, default `1`.
Multiple native models use a `synthesizers` map and a `modelId` on each voice;
their output sample rates must match unless `outputSampleRate` configures a shared
rate. The worker then uses Sherpa's resampler before sending audio.
`kitten` provides Kitten Micro 0.8 Bella, Luna, Rosie and Kiki (female), and
Jasper, Bruno, Hugo and Leo (male). All eight share one model. Bella uses
`speed: 1.15`; the others use normal speed. Their upstream catalogue does not
identify British or Australian accents.
`piper-kitten` lists Kitten before the five Piper voices, defaults to Cori and
normalizes output to 22,050 Hz. Each synthesis worker keeps one model resident
across engine changes. The settings cog lists installed voices.
The package README documents the exact source manifest and configuration fields.
Stop the service before replacing its prepared pack, verify it, then restart.

Measure first-audio latency and sustained synthesis on the intended host. Voice
quality, language support and CPU cost depend on the configured models. Browser
echo cancellation and text filtering need physical microphone/speaker testing;
generated audio cannot prove acoustic isolation. The recognizer's configurable
onset RMS floor prevents silence from starting an utterance, but is not a
speech-versus-noise classifier.

The published package's `examples/conversation/` directory contains an independent
five-conversation Vue/Fastify application using the supplied file storage and
retained binding, plus a separately addressed headless task. Model credentials
and an optional speech endpoint are explicit setup inputs. Use it to check
installation, retained targets, interruption and recovery.

### Application-owned voice preferences

`VoiceConversationHost` has an optional `settings` slot for an application-owned
selector. Persist the voice choice in your application, then supply its current
value through reactive `binding.defaults.voiceId`. Changes apply to subsequent
replies. An unavailable ID uses the server default without rewriting the saved
choice; reconnecting can restore it if the voice returns. An empty string selects
the server default. The built-in selector remains local to the voice session.

`readVoiceCatalogue(proxyConfig)` from `/server` retrieves the daemon's authorized
`GET /voices` metadata without reserving an audio connection. Expose it only
through an application-authorized route; credentials stay on the server. The
result contains `voices` (IDs, labels and optional languages) and `defaultVoice`,
matching the WebSocket greeting. Listing voices does not synthesize or load
additional voice models.

`VoiceConversationSettings` from `/client` extracts that same menu for hosts
which supply their own conversation body. Pass the existing `voice` object and
use its default slot for application-owned avatar and voice preferences. The
slot receives `{ voice }`; saved identity, scope, permissions and defaults remain
the application's responsibility. With no slot, opening connects the existing
voice object and lists installed voices, without recording. `compact` gives the
cog the same 32-pixel visual circle and the 40-pixel-wide, 44-pixel-tall target
as the avatar voice tools; without it the cog keeps a 48-pixel target.
Use `VoiceConversationControls`'s `settings-control` slot to put it after the
microphone and speaker controls. A custom conversation body owns placement of
its extracted settings menu.

When Pause occurs while an earlier message is awaiting admission, the original
recording retains its words, ID and captured destination. Pause immediately mutes
input without discarding the already captured tail; once that earlier admission
settles, the existing capture owner finalizes and sends the retained utterance
exactly once. Resuming before admission settles
keeps that recording open. Cancellation retires the requested finish; genuinely
unknown delivery remains unresolved until the person uses existing recovery.


### Optional activity narration

A host can supply a live `binding.narration` object with `turns`, `loading`,
`working`, `eligible`, `vocalizeThinking`, `vocalizeInterimTurns` and
`thinkingSounds`. Without it, the existing canonical-answer behavior is unchanged.
The host owns these preferences and eligibility; JSKIT does not persist them or
change the shared default for read aloud.

The retained narration tracker observes thinking/commentary once, retires old or
disabled content, and settles an unchanged trailing phrase after 700ms while work
continues. The tracker retains the full activity history, so later short deltas can continue
beyond 4000 cumulative characters. The original splitter caps each newly observed
delta at 4000 characters before producing activity chunks of at most 300
characters; a larger single burst can lose its remaining tail. With thinking sounds
selected, an idle working conversation may say “Hmm...” after 20 seconds; it does
not overlap existing audio.

Optional activity and canonical answers join the original speech queue in arrival
order. A new message never cancels an earlier message being read. Repeated updates
to an observed message do not restart it. Only the optional “Hmm...” filler yields
to an answer. Canonical answers keep their existing output IDs and playback callbacks. Activity and thinking
sounds have no canonical output identity and emit no `onPlayback` receipt; they
cannot satisfy lesson audio completion. Optional speech yields to microphone
startup, capture and transcription. Canonical answers retain full duplex playback.
Hiding the avatar is presentation only and does not disable either facility.

Stop speaking, speaker-off hydration, target retirement, loading, hidden pages and
close retire the applicable optional speech and timers. Returning or enabling a
flag does not replay old activity. An explicit new request or speaker choice can
lift the existing Stop-speaking silence policy; preference hydration never writes
back through `onReadAloudChange`.

For a binding that opts into narration, hiding the browser tab consumes newly
observed canonical outputs without speaking or replaying them on return. A
streamed output first finalized while hidden is interrupted with its existing
output ID, never reported as completed. Completed answers already queued while
visible may finish playing when no capture is active.

Hiding that tab cancels microphone startup and unfinished capture. These current
words are discarded under the original Main capture policy; an earlier pending,
admitted or unresolved delivery retains its text, ID and destination. Returning
does not restart capture; use Talk explicitly. This document-hidden boundary is
independent of avatar collapse or chat minimization, which preserve the session
and ordinary full duplex. Bindings without narration retain their existing tab
behavior; page suspension still uses the original transport recovery.
