# Changelog

## Unreleased

- The server stops a database-backed assistant turn at its time limit, the app's existing `assistant.timeoutMs` (120 s by default), as Stop does, whether or not its browser is still there, so a turn whose tab is gone stays bounded (#500). The limit counts from the turn's claim, so a message waiting for its conversation's running turn spends its wait within it. `resolveTurnTimeoutMs(appConfig)` (`src/shared/assistantRuntimeConfig.js`) is its one reader and holds its one default, which the server and `useAssistantRuntime` both use; the browser's own timer is now only the screen's end of the turn. A turn stopped at its limit ends, and replays, on error `assistant_turn_time_limit`, messageCode `assistant.runtime.request.timeLimit` ("The assistant's turn reached its time limit, so it was stopped."), status `aborted`; an app that translates the runtime's messages adds `jskit.assistant.runtime.request.timeLimit` to its catalogs. A tool already running when the limit passes hears it on its `context.signal` and is not cut short; the turn ends once the tool answers, and the model never hears that result. `test/chatStreamStop.test.js` proves a turn whose stream closed during a slow tool is stopped at its limit, with its outcome saved, and that a message sent once Stop has reached the server is answered when the stopped turn ends.
- Stop asks the server again until it answers (#500). A stop request that fails without the server's answer (the network, a proxy, a server restarting) is sent again after 250 ms, doubling to every 2 s, within the turn's time limit, and the turn shows Stopping… (Send off, the reply still in progress) until the server has answered, which it does once the turn has ended; only then does the reply show as stopped. A stop request the server refuses (a 4xx) is not sent again. When the server never answers, the reply ends on the new `jskit.assistant.runtime.request.stopFailed` ("The assistant could not be stopped on the server, so it stops at its time limit."); an app that translates the runtime's messages adds that key. A failed stop request used to end the turn in the view at once, as stopped, while the server's turn ran on. Release E's `test/assistantRuntimeStop.test.js` test "a Stop the server cannot be asked for still ends the turn on the client" is replaced by tests of a stop request that fails twice then succeeds, one that never succeeds, and one that is refused.
- The browser asks the server to stop a turn in each case a closed stream used to (#500). The turn's time limit (`assistant.timeoutMs`, 120 s by default) posts the conversation's cancel route as Stop does, whether the stream is open or being read again, so a turn the browser gives up on is still bounded by it. Stop pressed before the server has named the turn's conversation (its `meta` event) waits for that event, then asks: before it, the turn may not have started on the server, and a stop request could miss it. `test/assistantRuntimeRecovery.test.js` proves both time limits and the early Stop.
- Only Stop stops a database-backed assistant turn on the server (#500). A chat stream that closes, whether the browser left, the network dropped it or a proxy closed it, leaves its turn running to its end, its outcome saved for the browser to read again with the same message id; the chat/stream route stopped the turn when its response closed unfinished (the Stop entry below), which lost the answer of every turn whose connection dropped. Stop (`POST .../conversations/:conversationId/cancel`, `chatService.cancelTurn`) also stops the person's messages waiting for the conversation's running turn: such a message never runs, ends as `aborted` and replays so. A turn whose browser has gone for good runs until its end or its time limit (the entry above). `chatService.streamChat` no longer takes an `abortSignal`, and the chat stream action passes none. `test/chatStreamStop.test.js` proves a turn closed during a slow tool runs to its end and replays its answer, Stop after the close still stops it, and Stop stops a waiting message; release E's test of Stop with the stream open is unchanged.
- A chat stream that ends without its turn's outcome no longer ends the turn on "network error" (#500). `useAssistantRuntime` (and so `AssistantSurfaceClientElement`) sends the same request again, with the same message id, which the server never runs twice: at once, then after 1, 2 and 4 s and every 5 s after that, within the turn's existing `assistant.timeoutMs` (120 s from the send by default). While the turn still runs the server answers `assistant_request_unconfirmed`, which is no longer shown as an error during a read, and the turn stays running in the view; once it has ended, its replay shows the stored answer, the saved messages' `storedId`s and the tools it ran. A failure the server reports, on the stream or in the replay, still shows as an error, a 4xx answer ends the reads, and Stop works throughout. A turn whose outcome never arrives in time ends on the new `jskit.assistant.runtime.request.streamLost` message ("The connection to the assistant dropped, and its answer did not arrive in time, so the assistant was asked to stop. Open this conversation again to see what it finished."); an app that translates the runtime's messages adds that key to its catalogs. Each read is one lookup of the turn's request by its message id, the same in a long conversation as in a short one. A request's saved response now holds each tool's `toolCallId`, `name` and `ok` (never its arguments or result), and a completed turn's replay sends them as `tool_call` and `tool_result` events, so a tool the dropped stream saw start ends as done or failed rather than interrupted; a request recorded before this release replays without them. `test/assistantRuntimeRecovery.test.js` (the runtime over the real assistant API on a scripted transport) and `test/chatStreamRecovery.test.js` (the real route on SQLite) prove it.
- A chat stream sends an empty line every 15 s while it is open (`STREAM_HEARTBEAT_INTERVAL_MS` in the chat route), so a proxy's idle timeout (60 s at an AWS load balancer and nginx's default `proxy_read_timeout`, 100 s at Cloudflare) never closes a turn whose tool or model works longer than that without a word (#500). In CompAS Next production a 71 s AI drafting tool sent nothing, the load balancer closed the stream at 60 s, and the operator saw "network error" while the server finished the turn and saved its answer. Every NDJSON reader skips an empty line (http-runtime's `requestStream` already does), so no client changes. The heartbeat starts with the stream's first event and is cleared when the route ends the stream, whether the turn completed, failed or stopped. A message that waits for its conversation's running turn starts its stream at once with its `meta` event, where it sent nothing, not even its headers, until that turn ended, so its heartbeat runs through the wait too and a replay meanwhile answers that it still runs. `test/chatStreamHeartbeat.test.js` proves it with a slow tool through the real route on SQLite, the heartbeat's clock mocked: a line at 15, 30, 45 and 60 s into the tool, none after the turn's end, the stream's one interval cleared after a completed and after a failed turn, and a message queued behind that tool's turn getting its meta at once and the same four lines.
- A surface's `effort` (or `<PREFIX>_AI_EFFORT`) may be `provider-default`, which sends no reasoning setting, for a model that cannot reason. Without an effort, a reply through any AI integration now reasons by default (see `@jskit-ai/assistant-core`).
- Stop stops a database-backed assistant turn on the server. `useAssistantRuntime().actions.cancelStream()` (the surface's Stop) also asks `POST .../:surfaceId/conversations/:conversationId/cancel` (action `assistant.conversation.cancel`, `chatService.cancelTurn`) to stop the person's running turn, and the turn counts as running, Send off, until the server answers, once the turn has ended; a failed stop request still ends the turn in the view. Stop only aborted the stream's request, and the chat/stream route stopped a turn only on the request's close, which has already fired once Fastify has read the body: a browser that left never stopped its turn, and a proxy that keeps the upstream open hid it anyway (on Staging a stopped turn ran about 40 s more, a tool call included). The route now stops the turn when its response closes unfinished.
- A message sent while its database-backed conversation's turn runs in the same process waits for that turn to end and is then answered. It was refused with 409 `conversation_busy`, telling the person to use steer, which the API engine cannot do.
- The SQL conversation storage saves assistant-core's revision stamps with each message row (`metadata.conversationRuntime`) and a turn's with its authored row's turn metadata, so a native engine's send to a long conversation reads only the turns changed since its last delivery, on another server too.
- An assistant surface can set how hard its replies reason, with no application code: an AI integration's `settings.effort`, or, on the `aiConfigPrefix` path, `assistantServer.<surface>.effort` or `<PREFIX>_AI_EFFORT` (which wins), one of `none`, `minimal`, `low`, `medium`, `high` or `xhigh`; any other value is refused where it is configured. Without one, a DeepSeek model asks for reasoning at high effort, so DeepSeek V4.1 Flash on DeepInfra (`provider: "deepseek"` with that host's `baseUrl`) now reasons, as it does on DeepSeek's own API.
- A message's Cancel that the server refuses stays refused: the conversation sends it again only when the person presses Cancel again, or once when a page reload restores it from `draftStorage`. Every state the conversation took, such as each streamed event, sent it again, and each time the refusal went, the message showed as cancelling until the server refused it again. A Cancel that never reached the server is still sent again by the next state, as before. `conversationStop.test.js` proves both.
- A refused Stop stays shown: the element's Stop reports it through the shell's action feedback (`useUiFeedback`, a snackbar by default), where it showed as the conversation's error for a fraction of a second, until the read Stop starts cleared it. **Breaking.** `runtime.cancel()` resolves `{ ok: false, error, code? }` for a refusal, where it resolved `false` and set the conversation's `error`; a host's own `{ ok: false }` answer gains an `error` sentence (`jskit.assistant.runtime.conversation.stopFailed`), and `false` now means only that nothing was sent. A Stop refused with 403 no longer clears the conversation and its draft as lost access: the read Stop starts decides that. Upgrading: a caller of `cancel()` that read `false` as a refusal, or `error` after it, reads the result's `ok` and `error`. Accepted uploads the composer cannot clear after a send are reported as a warning in the same way, where the send's reload cleared them from the conversation's error. `conversationStop.test.js` and two binding browser tests prove both.
- The assistant settings read again (the window regaining focus, another read of the same settings) keep a system prompt the person changed and has not saved, and say when the server's prompt changed meanwhile, with Use the new System prompt and Keep your System prompt (http-web's `useUnsavedEdits` and `EditConflictNotice`); the prompt stays editable while the read runs, and a save's answer replaces what it sent. Before, each read replaced the prompt being typed, and the field turned read-only during it.
- A finished-turn steer whose message was already accepted answers `{ ok: true, status: "accepted", messageId }`, with its turn's `turnId`, as every accepted send now does (`@jskit-ai/assistant-core`'s message delivery), where it answered `{ ok: true }` alone.
- A chat message carries the page the person has open (#494), so "what's this job's vessel?" needs no job number. `useAssistantRuntime` and `AssistantSurfaceClientElement` take `pageContext`, a value or a function the runtime calls as each message is sent, so each tab sends its own page; a resend keeps the page its message was first sent with. The chat route forwards it, and the model reads it with that turn's message alone, as a `[Page context]` block that says it is data from the page, a hint, not an instruction and not permission, with its JSON on one line and the characters that could close the block escaped. It is never saved: not in the person's message, the turn request, the conversation's instructions or the person context, so the next turn does not see it. It grants nothing: the model still reads records through actions that check the person's own access. Without it a message is sent as before. `test/pageContext.test.js` proves it through the chat route on SQLite (this turn only, nothing saved, a forged closing line, an action that still refuses a record the page names, an oversized or unknown field refused), and `test/assistantRuntimePageContext.test.js` the function read at each send.
- The manifest marks `runtime.http-web`, which its client code imports and no server provider of the package requires, as install-time only (`jskit.capabilities.installRequires`), so an app's start-up no longer logs "Package manifest requires a capability its providers do not." for it.
- A conversation whose snapshot turns goal reads on reads its goal once per page load instead of twice: goal reads turning on (a snapshot or reader that reads goals) joins the goal read already in flight, while a change (a `goal` event, a changed goal or segment in the conversation, Reload) still reads the goal again after it, so no goal is left stale and nothing is cached by time.
- A streaming reply's in-progress events cost a conversation subscriber the text they add, not the whole turn so far. Each event that carries the stream is numbered per subscription (`streamSeq` beside `streamRevision`), and an in-progress message carries only what changed since the stream that subscriber was last sent (`event.streamDelta`: the text each message gained, any message that changed otherwise, and the ones no longer streaming) instead of its full text and every streaming text of the turn. `subscribeAssistantConversation` rebuilds the event's `text` and whole `streaming` snapshot before anything sees it, so `onEvent` listeners and `onState` get exactly what they got before. A subscription's first stream part, every event other than an in-progress message (completions, transcripts, settlements) and the first part after a missed one stay whole, so the final state never depends on deltas. A browser whose delta does not follow the part before it (a delivery `authorizeEvent` refused, a failed publish) asks for the whole stream once (`assistant.conversation.resync`), gets it with the next part or, while the reply pauses, as a `stream-resync` event no listener sees; reconnecting resubscribes as before. Every delivery is still authorized by `authorizeEvent`. Server and client change together: a client from before this change shows a delta event's reply as unchanged until the next whole event. On a 500-chunk reply the subscriber's bytes fell from 4,236,784 to 194,792 (50 chunks: 63,582 to 19,439), growing with the reply instead of its square; `test/assistantConversationStreamDeltas.test.js` proves the cost, a turn of several texts arriving exactly as whole events would, a subscriber joining mid-reply, a missed part and a reconnect, and `assistantConversationSubscriptions.test.js` a delta `authorizeEvent` refuses over the real Socket.IO transport.

- An application serves the actions of one surface as the tools of a remote MCP server (Streamable HTTP, protocol 2025-11-25, 2025-06-18 and 2025-03-26) by naming the surface, `config.assistantMcp = { surfaceId }`: `AssistantMcpFeature`, one of this package's server providers, then answers `POST /api/mcp`, or `POST /api/w/:workspaceSlug/mcp` for a workspace surface, one JSON-RPC message per request (`initialize`, `ping`, `tools/list`, `tools/call`; a notification gets 202), as the person signed in to the request, through its own action `assistant.mcp.request`. Its callers are other applications' servers: each request signs in by a service key and names the user it acts as (`credentials: "bearer"`; local auth's service keys), never by a browser's cookies, and the answer names that user's id in `Acting-As-User`. `assistantMcp.rateLimit` (`{ max, timeWindow }`) limits calls from one address, and the server is named `config.app.name`. It keeps no session and opens no stream: `GET` and `DELETE` answer 405 without signing in. Without `assistantMcp` it registers nothing. `test/mcpRoute.test.js` proves the routes and the action on a workspace surface. The endpoint never offers the actions that change how the person signs in (`auth.*` and `settings.security.*`: signing out, their sessions, sign-in methods and linked providers), on top of the surface's own barred ids and skipped prefixes.
- `assistant_config_initial-collation`, `assistant_transcripts_initial-collation` and `assistant_turn_requests-collation`, migrations Knex runs just before the ones they name (run `npm run db:migrate`): on MySQL and MariaDB each creates its tables, where they do not exist yet, in the collation of the existing tables (`assistant_config`, then `users`, then `auth_local_users`) rather than the database's default, and converts one recorded in another collation when no character can be lost. They change nothing where the tables match.
- An application decides each new turn of the database-backed assistant by providing the optional `assistant.turnGuard` capability, `{ admit({ targetSurfaceId, context, input, conversationId, messageId }) }`, which the chat service asks once per new turn, after the replay check and before the AI connection is resolved, the turn is claimed or anything is saved or sent. `{ allowed: true }` runs the turn as before. `{ reply }` answers it with that text instead of the model: the message and the reply are saved as one completed turn and streamed like any answer, and no AI connection is resolved and the model is never called. An `AppError` it throws refuses the turn with its status, code and details (for example 429, `weekly_limit`, `{ resetsOn }`), and nothing is saved. Any other value fails the turn with a 500 and an error log naming the value. A replayed message ID never calls `admit`; two simultaneous first sends of one message ID can both call it, so a guard that counts counts each `messageId` once. Without the capability nothing changes. A fixed reply saves the message's text, not its files. `createAssistantRuntime` takes `turnGuard` (`AssistantFeature` passes `NO_TURN_GUARD` without the capability), and `createChatService` takes `conversationStorage` and `turnAdmission`. `test/turnGuard.test.js` proves each decision through the chat route on SQLite.
- A completed turn's `done` event names its two saved messages, `storedMessageIds: { user, assistant }`, and the replay of a completed turn repeats them. `useAssistantRuntime`'s messages carry `storedId`, the saved row's ID: a restored message has it at once, a message sent in the view gets it from the `done` event, and an unsaved one (a failed or stopped reply) has `null`.
- `AssistantSurfaceClientElement` forwards an application's `message-actions` slot, with `{ message }` (its `id`, `storedId` and `role`), under each assistant reply after the reply's failed or stopped notice, for controls such as a Report button. `conversation.browser.test.js` renders one beside the failed and stopped notices and checks each reply's role and stored ID, live and restored.
- A database surface's assistant offers the app's unsaved actions (`extensions.assistant.unsaved: true`) to its API conversations and lists them in its system prompt among the tools on offer. Their calls and results are never written to the conversation's message rows, its turn requests, the stream or the action log, and the conversation's export and later turns hold neither.
- A conversation's question form (`questions`) stays when the AI follows its questions with a short message in the same turn, such as "I'll build it once you've answered those three.": the retained conversation reads the form's questions with `@jskit-ai/assistant-core`'s new `latestAssistantQuestionsAwaitingUserReply`, the newest questions among the AI's last ten messages since the person's latest message, instead of only the AI's last reply. Nothing is offered while the reply is in progress, and dismissing or answering works as before.
- `assistantServer.<surface>.maxToolArgumentBytes` (a whole number of bytes, at most 1 MiB) raises a surface's limit on an application tool call's arguments from the default 32 KiB, for an assistant that writes a large document in one call. The surface's own limit is the one its conversations' calls are held to and the one every engine is given (the OpenCode tool connection included); before, the runtime enforced and handed engines the default surface's 32 KiB whatever a surface's catalogue allowed. `assistantServer.<surface>.maxToolResultBytes` (also at most 1 MiB) raises its limit on a tool call's result from the default 48 KiB in the same way, for an assistant that reads a large document back: a larger result reaches the model as `assistant_tool_result_too_large` instead. A malformed value of either stops the server from starting. **Breaking.** The surface-aware tool catalogue no longer has a `limits` property, which always answered the default surface's: each tool set it resolves carries its surface's `limits`. New migration `assistant_transcripts_tool_arguments`: on MySQL and MariaDB, `assistant_messages.content_text` becomes LONGTEXT, so a saved call's arguments and result may pass TEXT's 64 KiB; PostgreSQL and SQLite are unchanged.
- A Set or Resume goal that the server refuses after its message already appeared in the conversation shows the server's reason (for example that Claude's goal attachment is not available yet) instead of only `jskit.assistant.runtime.goal.changeFailed` ("Could not change the goal."): the transcript turn settled the optimistic message first, so the failure's own text was dropped with it.
- The saved-conversations list (`GET /api/assistant/:surfaceId/conversations`, and its workspace form) answers 200 again instead of 500 ("metadata is required!") once a person has a conversation: the route still serialized each item with the conversation's read schema, which requires `metadata`, after list items stopped carrying it. It serializes them with assistant-core's `assistantConversationListItemOutputValidator`, the item of `assistantContract`'s `conversationsList`. `conversationsListRoute.test.js` lists a saved conversation over HTTP through the real route, actions and SQL repositories.
- Each conversation request authenticates once: the route's access check and the action's request context share one sign-in lookup instead of each asking again.
- **Breaking.** Conversation list items no longer carry `metadata`: the conversations repository's `listForActorScope` reads only the fields a list shows, as `assistantContract`'s `conversationsList` now answers them. Upgrading: code that read `metadata` from a list item reads the conversation instead, with `findByIdForActorScope` or the conversation's messages read, which still answer it.
- A chat turn ends by reading the turn it waited on (`handle.wait({ turnId })`) instead of reading and cloning every turn of the conversation to keep one.
- The conversations and messages repositories hand their handle calls only the caller's transaction, with their own context and settings: a caller's other settings (a format, `missing`, `returning`, `fields`) no longer ride into every read and write they make. They take `passedOn` from `@jskit-ai/resource-core/shared/callOptions`, so `@jskit-ai/assistant-runtime/server` still loads on file storage, where `@jskit-ai/resource-runtime` (an optional peer) is not installed.
- Its table resources declare the foreign keys their migrations always create (`foreignKeys`), so json-rest-api 3.1.0 can skip the visibility query a system-context read makes for a record such a key guarantees exists. `jskit test --databases` checks each against an app's test database: assistant_conversations.created_by_user_id and assistant_turn_requests.actor_user_id to users, and assistant_messages.conversation_id to assistant_conversations and actor_user_id to users. The workspace_id keys exist only where the application has a workspaces table, so none declares them. `usersForeignKeysMigration.test.js` proves the declarations match the migrations.
- A database error in an assistant turn reaches the client only as the kernel's generic answer (`hideDatabaseError`: 409 `kernel.database.concurrentWrite` when the database refused the transaction for a concurrent one, else 500). A failure after the stream started was sent with its own message, which for a database error is the statement and its values, and the same message was saved with the turn and replayed, as an `AppError`, to a client that sent the message again; the chat route's error before the stream and a conversation subscription's acknowledgement carried the driver's code. Each now sends and saves the stand-in and logs the whole error; `createChatService` takes the runtime's `logger`.
- The assistant settings pane shows **Save** only to people the server lets change the settings. It offered Save to anyone who could read them, so a person without the permission (an employee, say) saw Save and was refused with `assistant.runtime.settings.updateForbidden` when they used it. The settings read now carries `canUpdate`, answered by the new `assistant.settings` service method `canUpdateSettings(input, { context })`, which runs the same check as `updateSettings` (an app's `assistantServer.<surface>.settingsUpdatePermission`, else `workspace.settings.update`, the console owner or `assistant.settings.update`) and answers false where that check refuses; a saved change carries `canUpdate: true`. Without it, the pane shows the instructions read-only, with no Save in the app bar. Apps change nothing; an app that supplies its own `assistant.settings` service adds `canUpdateSettings`.
- A conversation write through the SQL storage issues 8 statements on SQLite where it issued 12, whatever the conversation's length: the conversation and its transcript state come from one read, new messages take the next seq after the one the load read under the conversation's lock instead of reading it again, and one UPDATE writes the transcript state with the record's changes instead of an update, a read-back and a second update. A read issues 4 where it issued 5. `assistant.repositories`' conversations replace `readTranscriptState(id)` with `findWithTranscriptState(id, options)`, which answers `{ conversation, revision, summary }` (under a row lock with `forUpdate`), and `writeTranscriptState` takes the record's `changes` beside the revision and summary.
- `AssistantFeature` with neither `assistant.conversations` nor `AssistantStoreFeature` fails at startup naming `AssistantStoreFeature`, its import path and where to register it.
- `assistant.repositories`' messages gain `findNewestAssistantByUserId(userId, { kind }, options)`: the newest assistant message (latest `createdAt`, then highest id) in any of one user's conversations, in every workspace and surface, or null; `kind` narrows it, such as `"chat"` for a reply. It costs two reads for a user with up to 1,000 conversations. The messages table resource gains `role` and `kind` filters and a `conversationIds` list filter.
- `@jskit-ai/assistant-runtime/client/providers/AssistantClientProvider` exports the client provider by itself, so the client bootstrap loads it without the assistant's elements and what they import.
- `subscribeAssistantConversation()` takes `noticeMs`, how long an unanswered subscription waits before the loading notice. It stays ten seconds; tests pass a shorter one, so the real-socket proof of a slow subscription no longer waits ten seconds.
- Reads its operations from assistant-core's `assistantContract` and `assistantConfigContract`.
- The assistant settings are a settings pane: the app bar shows their title and Save (a primary bar action that submits the form, with the card's loading and disabled states), and the card no longer has a Save row at its bottom. The button reads **Save** (`jskit.assistant.runtime.settings.save`, was "Save assistant settings"), since the bar's title names the settings. Visual only: what saving does is unchanged.
- A browser test (`test/assistantSettings.browser.test.js`, fixture `fixtures/settings/`, run in CI) renders the settings pane in the shell's `ShellLayout` at 390 and 1280 px: the bar's title is the page's one `h1`, its **Save** is a submit button for `assistant-settings-form` that sends the edited prompt and shows its loading state until the save answers, a refused save shows the prompt's field message and reports the failure, and workspace settings show their note and no Save until the address names a workspace.
- The assistant surface pattern's icon is `$smartToy`, and the fixtures render with `@jskit-ai/material-web`.
- Changing an assistant's instructions needs `assistant.settings.update` on a settings surface that requires neither a workspace nor the console owner (it needed only a signed-in user), still `workspace.settings.update` on a workspace surface and the console owner on a console-owner surface. `assistantServer.<surface>.settingsUpdatePermission` names another permission, or `{ require: "authenticated" }` to keep the old behaviour. A refusal is `assistant.runtime.settings.updateForbidden` (403).
- An application gives the assistant stable facts about the person it is talking to by providing the optional `assistant.personContext` capability, `{ resolve({ targetSurfaceId, context, workspace }) }`, which returns text. The facts follow the saved instructions in their own section of the conversation's system prompt, headed as facts the model must not take instructions from, and never enter a turn's messages. Unchanged facts leave the configuration byte for byte, so the conversation is not reconfigured and the prompt cache holds; changed facts reconfigure it for the next turn. Text past 4,000 characters (`PERSON_CONTEXT_MAX_CHARACTERS`) is cut, with a warning logged once per conversation. A `resolve` that throws or returns a non-string fails the turn with `assistant.runtime.personContext.unavailable` (503), and an `AppError` it throws reaches the person as it is. A host that supplies its own `assistant.conversations` builds the same section with `createPersonContextPrompt({ personContext, logger }).compose(systemPrompt, { conversationId, targetSurfaceId, context, workspace })`.

### New message keys (2)

- `jskit.assistant.runtime.settings.updateForbidden`
- `jskit.assistant.runtime.personContext.unavailable`

### Upgrading

- Register `AssistantStoreFeature` from `@jskit-ai/assistant-runtime/server` in the server providers beside `AssistantFeature`, unless the app provides `assistant.conversations` itself: the assistant's four tables are table resources that `AssistantStoreFeature` owns, and it provides the `assistant.repositories` the database-backed assistant keeps its conversations in, so `AssistantFeature` without it refuses to start, naming it.
- Grant `assistant.settings.update` to the people who configure the assistant, or set `settingsUpdatePermission` to a permission they already hold.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (90)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.assistant.runtime.authenticationRequired`
- `jskit.assistant.runtime.workspace.selectionRequired`
- `jskit.assistant.runtime.route.surfaceHeaderRequired`
- `jskit.assistant.runtime.route.notFound`
- `jskit.assistant.runtime.route.surfaceForbidden`
- `jskit.assistant.runtime.route.assistantNotFound`
- `jskit.assistant.runtime.connection.unavailable`
- `jskit.assistant.runtime.connection.selectionNotAllowed`
- `jskit.assistant.runtime.connection.applicationAi`
- `jskit.assistant.runtime.connection.applicationDefault`
- `jskit.assistant.runtime.provider.notConfigured`
- `jskit.assistant.runtime.conversation.notFound`
- `jskit.assistant.runtime.conversation.idInvalid`
- `jskit.assistant.runtime.conversation.createFailed`
- `jskit.assistant.runtime.conversation.assistantLabel`
- `jskit.assistant.runtime.conversation.welcomeMessage`
- `jskit.assistant.runtime.conversation.placeholder`
- `jskit.assistant.runtime.conversation.startedAtUnknown`
- `jskit.assistant.runtime.conversation.status.active`
- `jskit.assistant.runtime.conversation.status.completed`
- `jskit.assistant.runtime.conversation.status.failed`
- `jskit.assistant.runtime.conversation.status.aborted`
- `jskit.assistant.runtime.conversation.status.unknown`
- `jskit.assistant.runtime.request.messageIdInvalid`
- `jskit.assistant.runtime.request.inputRequired`
- `jskit.assistant.runtime.request.messageIdConflict`
- `jskit.assistant.runtime.request.unconfirmed`
- `jskit.assistant.runtime.request.failed`
- `jskit.assistant.runtime.request.cancelled`
- `jskit.assistant.runtime.request.noOutput`
- `jskit.assistant.runtime.request.notConfirmed`
- `jskit.assistant.runtime.attachments.invalidIds`
- `jskit.assistant.runtime.attachments.notConfigured`
- `jskit.assistant.runtime.attachments.noLongerAccepted`
- `jskit.assistant.runtime.attachments.clearFailed`
- `jskit.assistant.runtime.subscription.idRequired`
- `jskit.assistant.runtime.subscription.failed`
- `jskit.assistant.runtime.history.refreshFailed`
- `jskit.assistant.runtime.history.loadFailed`
- `jskit.assistant.runtime.history.listFailed`
- `jskit.assistant.runtime.history.conversationLoadFailed`
- `jskit.assistant.runtime.accessDenied`
- `jskit.assistant.runtime.delivery.waitingForStep`
- `jskit.assistant.runtime.delivery.unconfirmedBeforeClose`
- `jskit.assistant.runtime.delivery.stillUnknown`
- `jskit.assistant.runtime.delivery.checkFailed`
- `jskit.assistant.runtime.delivery.notConfirmed`
- `jskit.assistant.runtime.goal.budgetsUnsupported`
- `jskit.assistant.runtime.goal.changeFailed`
- `jskit.assistant.runtime.goal.unavailable`
- `jskit.assistant.runtime.goal.resumeMessage`
- `jskit.assistant.runtime.goal.cancelMessage`
- `jskit.assistant.runtime.composer.questionsPlaceholder`
- `jskit.assistant.runtime.composer.choicesPlaceholder`
- `jskit.assistant.runtime.composer.questionsHint`
- `jskit.assistant.runtime.tool.progress`
- `jskit.assistant.runtime.tool.status.pending`
- `jskit.assistant.runtime.tool.status.done`
- `jskit.assistant.runtime.tool.status.failed`
- `jskit.assistant.runtime.tool.status.interrupted`
- `jskit.assistant.runtime.surface.newConversation`
- `jskit.assistant.runtime.surface.conversations`
- `jskit.assistant.runtime.surface.activity`
- `jskit.assistant.runtime.surface.toolActivity`
- `jskit.assistant.runtime.surface.conversation`
- `jskit.assistant.runtime.surface.responseCanceled`
- `jskit.assistant.runtime.surface.startNewConversation`
- `jskit.assistant.runtime.surface.refresh`
- `jskit.assistant.runtime.surface.close`
- `jskit.assistant.runtime.surface.loadingConversationsLabel`
- `jskit.assistant.runtime.surface.loadingConversations`
- `jskit.assistant.runtime.surface.savedConversations`
- `jskit.assistant.runtime.surface.noSavedConversations`
- `jskit.assistant.runtime.surface.untitledConversation`
- `jskit.assistant.runtime.surface.loadOlderConversations`
- `jskit.assistant.runtime.surface.messageCount`
- `jskit.assistant.runtime.viewer.you`
- `jskit.assistant.runtime.settings.title`
- `jskit.assistant.runtime.settings.noPermission`
- `jskit.assistant.runtime.settings.save`
- `jskit.assistant.runtime.settings.systemPrompt`
- `jskit.assistant.runtime.settings.subtitle`
- `jskit.assistant.runtime.settings.subtitleWorkspace`
- `jskit.assistant.runtime.settings.subtitleSurface`
- `jskit.assistant.runtime.settings.notConfigured`
- `jskit.assistant.runtime.settings.workspaceUnavailable`
- `jskit.assistant.runtime.settings.selectWorkspace`
- `jskit.assistant.runtime.settings.updateFailed`
- `jskit.errors.assistant_history_inspection_required`
- `jskit.errors.assistant_subscription_transport_failed`

</details>

### Codes (27)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `assistant.runtime.authenticationRequired` | Authentication required. |
| `assistant.runtime.workspace.selectionRequired` | Workspace selection required. |
| `assistant.runtime.route.surfaceHeaderRequired` | Assistant surface header x-jskit-surface is required. |
| `assistant.runtime.route.notFound` | Assistant route not found. |
| `assistant.runtime.route.surfaceForbidden` | Assistant route is not available on this surface. |
| `assistant.runtime.route.assistantNotFound` | Assistant not found. |
| `assistant.runtime.connection.unavailable` | This AI connection is not available in this assistant. |
| `assistant.runtime.connection.selectionNotAllowed` | This assistant does not allow selecting an AI connection. |
| `assistant.runtime.provider.notConfigured` | Assistant provider is not configured. |
| `assistant.runtime.conversation.notFound` | Conversation not found. |
| `assistant.runtime.conversation.idInvalid` | conversationId must be a valid record id. |
| `assistant.runtime.conversation.createFailed` | Assistant failed to create conversation. |
| `assistant.runtime.request.messageIdInvalid` | messageId is required and must be at most 128 characters. |
| `assistant.runtime.request.inputRequired` | input is required. |
| `assistant.runtime.request.messageIdConflict` | This message ID belongs to a different request. |
| `assistant.runtime.request.unconfirmed` | This message was already submitted. Its completion is not confirmed; check conversation history before sending new work. |
| `assistant.runtime.request.failed` | Assistant request failed. |
| `assistant.runtime.request.cancelled` | Assistant request was cancelled. |
| `assistant.runtime.request.noOutput` | Assistant returned no output. |
| `assistant.runtime.attachments.invalidIds` | Invalid attachment identifiers. |
| `assistant.runtime.attachments.notConfigured` | File attachments are not configured for this assistant. |
| `assistant.runtime.subscription.idRequired` | A conversation subscription id is required. |
| `assistant.runtime.subscription.failed` | Conversation subscription failed. |
| `assistant.runtime.history.refreshFailed` | Older conversation history could not be refreshed. Reload chat to try again. |
| `assistant.runtime.accessDenied` | Access denied. |
| `assistant_history_inspection_required` | This conversation has ambiguous historical SQL rows. Inspect the reported rows offline before using the common runtime; no history was changed. |
| `assistant_subscription_transport_failed` | Chat updates could not reconnect. Retrying automatically; Reload chat to try now. |
