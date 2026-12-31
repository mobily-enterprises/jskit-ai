# Changelog

## Unreleased

## 0.2.178 - 2026-12-31

- **Fix.** `readClaudeCodeAuthStatus` keeps a signed-out answer for at most 30 seconds instead of until `.credentials.json` changes, and takes `refresh: true` to ask Claude again at once. Before, on Linux a signed-out answer was kept forever while that file's details stayed the same, so Claude stayed shown as signed out after the person signed in. A signed-in answer is still kept until the file changes.

## 0.2.175 - 2026-12-29

- **Breaking.** The Codex Helper execution mode and its separate helper runtime are removed: Codex helpers run only as scoped turns (`runScopedTurn`) on the interactive app-server, in the execution context `currentHelperExecutionContext()` reports (`executionMode: "helper"`, the account identity and `helperWorkdir`, or `<runtimeDir>/workspace` without it), which the Helper isolation check still requires. No runtime starts with its own `codex-home`, workspace, environment allow-list or bundled catalogue export, signs in through `account/login/start`, answers `account/chatgptAuthTokens/refresh` itself or refuses the other server requests. `executionMode`, whatever its value, `undefined` included, throws a `TypeError` naming itself, the reason and where to remove it: in the options of `CodexAppServerAgentProvider`, in its `host.parameters`, and in the options of every runtime call (`ensure`, `start`, `stop`, `isLive` and `cleanupFailedStart`); so does `helper` in the started runtime `cleanupFailedStart(runtimeDir, started, options)` gets. A host removes them. Removed exports of `/server/codex-process`: `codexAppServerExecutionMode`, `codexAppServerIsHelper` and `codexAppServerHelperHomeDir`; an import of one fails as the module loads (`codexAppServerHelperWorkspaceDir` stays). The Codex provider no longer has `isHelperProvider`, and its provider owner no longer reads it, nor `executionMode` in a provider key's `keyFields`. The start result, `runtime.json` and `currentRuntimeInfo()` no longer carry `executionMode`, and the launch's `processProfile` no longer carries `helper`, `executionMode` or `historyAdapter`. Removed error codes: `<errorPrefix>codex_helper_runtime_start_failed`, `<errorPrefix>codex_helper_runtime_cleanup_required`, `<errorPrefix>codex_helper_runtime_metadata_failed`, `<errorPrefix>codex_helper_provider_request_failed`, `<errorPrefix>codex_helper_auth_changed`, `<errorPrefix>codex_helper_auth_refresh_rejected` and `<errorPrefix>codex_helper_auth_refresh_pending` (`<errorPrefix>codex_helper_auth_unavailable` and `<errorPrefix>codex_helper_auth_invalid` stay, from the account reader). Removed message codes: `assistant.codex.helperAccountChanged`, `assistant.codex.helperAccountChangedStarting`, `assistant.codex.helperAccountActivationFailed`, `assistant.codex.helperAuthRefreshRejected`, `assistant.codex.helperAccessTokenStale` and `assistant.codex.helperExecutionFailed`. A `codex-home` directory an earlier release's helper runtime left in its runtime directory is never read; it goes only when that whole runtime directory is removed, and a host may delete it.

- **Fix.** The supplied local execution facility replaces its reaper process at once when the reaper ends while process groups are still held, and sends the new one every held group, so a server killed with `SIGKILL` after its reaper ended still ends its groups. Before, the groups were sent to a new reaper only when the next group started, and a server killed in between left them running. A replacement that ends too is not replaced again, so a reaper that cannot start never respawns in a loop; the next group started brings a new one.

- **Breaking.** The Codex provider owner no longer reads `retire`, `reconcileRetirement` or `pendingThreadCleanup` on a provider's resources, which only the removed Helper ledger supplied: closing, stopping or invalidating a provider releases its resources (`release`) and stops its runtime as before, and an owned runtime's stop result no longer carries the always empty `pendingThreadCleanup`. The owner's `readModelCatalog` no longer takes `resources`. Account invalidation no longer reads `identityStatus`, which the removed process-identity proof produced: a stop it cannot verify still fails it when it was required to stop an owned runtime or when the stop reports `scopeEmpty: false`.

- **Breaking.** The options of each Codex runtime call (`ensure`, `start`, `stop`, `isLive` and `cleanupFailedStart` on the runtime `createCodexAppServerRuntime()` returns) refuse the removed process-identity options as `host.parameters` does: `processIdentityInspector`, `signalProcessGroup`, `verifyOwnerScope` or `processGroupIsAlive`, whatever its value, `undefined` included, rejects the call with a `TypeError` naming the option and the call, before anything runs. Before, each was ignored, so `ensure({ processGroupIsAlive })` or `stop({ runtimeDir, verifyOwnerScope: true })` ran without the check its caller asked for. A host removes them from its calls.

- **Fix.** The changeover owner's `remember` (`createConversationChangeover`) records the replies of the record's last engine whatever engine key it is given. Before, a host that passed another key (an integration-qualified engine id, for example) recorded nothing, so the last engine was later sent its own replies again as missed messages, and a record whose last engine had no entry yet failed. A missing entry for the last engine is now started; a record with no last engine (a fresh or replaced conversation) is written back unchanged.

- `storedConversationHistory(read, shown, options)` and the now exported `conversationNativeMessages(history, options)` (`@jskit-ai/assistant-core/server/conversation`) take `ConversationHistoryOptions`: `engineOf(turn)` names the engine that wrote a turn's replies (default `turn.metadata.runtime.engine`), `receipts: true` keeps `receipt: false` on a message still waiting for its native receipt, and `data: false` leaves each message's `data` out of the message and out of its version hash, so a host whose saved versions were hashed without `data` sees them still match and nothing is delivered again. Message ids are the same whatever the options, and the defaults produce the same ids and versions as before. A host that copied the reader to get these can use JSKIT's.

- The host's changeover record has readers exported from `@jskit-ai/assistant-core/server/conversation`: `changeoverPending(record, engineId)`, `changeoverPendingMessages(record)`, `changeoverCaughtUp(record, engineId)`, `changeoverReplacement(record)`, `changeoverBriefingPending(record)` and `changeoverRetiredConversations(record)`. Each reads records shaped as earlier releases stored them, takes `null` or `undefined` when none is stored, and throws a `TypeError` for any other value, an array included.

- **Breaking.** A host-bound native conversation's `replace()` accepts only `reason: "renewal"`, without `engine` or `configuration`, and refuses anything else with `conversation_replacement_request_invalid` (message code `assistant.conversation.hostReplacementRenewalOnly`). `select()` and `configure()` on a host-bound native conversation always refuse with `conversation_host_selection_required`, and the runtime no longer reads the host's `selection` field (`selection.write`). A host that selected engines or settings through it changes them through its own authorized operation.

- **Change.** `replace()` no longer checks for an unfinished historical Undo, which opening the conversation already refuses (`conversation_rewind_inspection_before_open`); its refusal `conversation_rewind_inspection_before_replace` and message code `assistant.conversation.rewindInspectionBeforeReplace` are removed.

- **Breaking.** Runtime-owned conversations (those whose records JSKIT stores itself) run on runtime state version 4, which keeps every engine's delivery record in `metadata.runtime.changeover`, in the shape of the host's changeover record (`lastEngine`, `engines` with each engine's `seen`, `seenThrough` and unconfirmed `pending` attempt, the API engine's under `api`, `replacement` and `retiredConversations`); `request` keeps only the fields the application authored. Opening a conversation saved at version 2 or 3 (or at version 4 without `changeover`) is refused with `conversation_storage_version`, whose message names `upgradeConversationRuntimeState`, until a host runs that offline upgrade over every stored runtime record, with its service stopped. `@jskit-ai/assistant-runtime` ships a migration that does this for the conversations its SQL storage keeps in `assistant_conversations`; a host with its own storage (for example `createFileConversationStorage`) runs the upgrade itself. Nothing saved is replayed or changed by the refusal. Every write keeps the whole record, so a change to another engine's entry is kept too. An accepted replacement still records `acceptedAt` and `successorConversationId` on its predecessor, lists it in `changeover.retiredConversations` and keeps `changeover.replacement` with `status: "accepted"`.

- **Change.** `upgradeConversationRuntimeState({ metadata, conversationLog, retirement })` (`@jskit-ai/assistant-core/server/conversation`) converts version 2 and 3 records to version 4, mid-delivery and mid-replacement ones included, and returns a version 4 record unchanged with `changed: false`. The stored `changeover` is exactly what earlier releases derived from the version 3 record at each read, with seen maps and cursors copied, never recomputed, so a conversation sends the same prompt before and after its upgrade, with nothing delivered again. A preparing replacement becomes `changeover.replacement` with `status: "preparing"`, a successor whose briefing is not delivered yet one with `status: "ready"`, and accepted predecessors become `retiredConversations` entries, in order. It refuses with `conversation_runtime_upgrade_unavailable`, leaving its input unchanged: a version 3 record that already has a `changeover` record; a preparing replacement together with a successor waiting for its briefing, or more than one such successor; a malformed version 4 record (an `engines` value that is not an object, a `replacement.status` other than `preparing`, `ready` or `accepted`, or a `retiredConversations` that is not a list); and, as before, a runtime version other than 2, 3 or 4, an unfinished historical Undo, an invalid last-delivered engine, an unsupported segment or one without its native binding, an OpenCode older private database binding, an unsupported pending request or replacement, an unsupported transcript turn, and a version 3 record whose current segment shares its engine's delivery state with a later retained segment of that engine (one OpenCode integration, then another, then back). `prepareConversationRuntimeCopy` and the upgrade's Codex `retirement` option work on version 4 records and check their segments, bindings and requests as the version 3 checks did; opening refuses a version 4 record whose `changeover` is malformed as well.

- **Breaking.** The Codex helper-thread ledger and the detached helper path are removed: Codex helpers run as scoped turns (`runScopedTurn`). `createCodexAppServerRunOwner` given a `helperThreads` key, whatever its value, throws a `TypeError` naming the fix; remove `helperThreads` and `createCodexHelperThreadLedgerOwner` from the run owner. Removed exports: `createCodexHelperThreadLedgerOwner`, `CODEX_HELPER_THREAD_LEDGER_SCHEMA_VERSION` and `CODEX_HELPER_THREAD_LIFECYCLES` (`/server/codex-turn`), `deleteCodexAppServerHelperThread` (`/server/codex-provider`) and the Codex provider's `listHelperThreads`. Removed message codes: `assistant.codex.helperThreadUnavailable` and `assistant.codex.helperThreadReconnectAccount`. Removed error codes: `<errorPrefix>codex_helper_thread_unavailable`, `<errorPrefix>codex_helper_thread_cleanup_failed`, `<errorPrefix>codex_helper_thread_inventory_invalid`, and the ledger's `<errorPrefix>ledger_busy`, `<errorPrefix>ledger_conflict` and `<errorPrefix>ledger_invalid`. A host no longer supplies `helperRestoration` or `helperInventory` in its conversation or reconciliation preparation, nor `helpers` in its session-close preparation; `closeProject` results no longer carry `helperRestore`, and reconciliation results no longer carry `helperRestore`, `helperFailure` or `helperInventory`. Interrupting or deleting a Codex thread goes straight to Codex, with no helper inspection first.

- **Breaking.** A detached Codex run (the run owner's `runDetachedConversation`, which `runtime.runNativeDetachedConversation` reaches for Codex) whose input carries an `executionProfile` (any value but `undefined` or `null`) is refused before anything is admitted, started or written, with code `<errorPrefix>codex_detached_helper_removed` and message code `assistant.codex.detachedHelperRemoved`, instead of running as a detached helper turn on a thread the Helper ledger recorded (or, for an `executionProfile` that is not an object, as an ordinary turn with tools). A host that ran helpers this way runs them as scoped turns (`runScopedTurn`).

- **Change.** Helper ledger files earlier releases wrote under a project's runtime root (`codex-helper-thread-ownership/`) are no longer read: they never block closing, reconciling or deleting a conversation, and JSKIT leaves them untouched. A host may delete them.

- **Fix.** The supplied local execution facility (the default when a host supplies no `host.execution`) ends its process groups when its server ends in any way, a crash, `SIGKILL` or a closed terminal included: with its first process group it starts a reaper process, which then sends every group it still holds `SIGTERM`, and `SIGKILL` after the 3-second grace an ordinary stop gives. Before, a hard-killed server left its native processes running.

- **Change.** The local execution facility's execution ids are `<bootId>:<uuid>`, where `bootId` is new for each server process. `stop(id, { allowMissingRecordScopeRecovery: true })` for an id the facility does not hold answers `{ ok: true, scopeEmpty: true, stopped: false }` when the id is another boot's or a finished one of this boot, and `{ ok: false, scopeEmpty: false }` when another local facility in this process still holds it or the id has no boot prefix.

- **Breaking.** A Codex app-server lives and ends with the server process that started it. The runtime reuses only an app-server this process started; any other `runtime.json`, an earlier release's included, is stopped through `execution.stop(executionId, { allowMissingRecordScopeRecovery: true })` before a single new launch, never reused. Only `scopeEmpty: true` proves a stop. An unproven stop refuses the launch with `<errorPrefix>codex_app_server_cleanup_required` (`cleanupRequired: true`, not retryable), and a socket that still answers after a proven stop refuses it with `<errorPrefix>codex_app_server_runtime_busy`, retryable. `ensure` and `stop` on one runtime directory run one after the other in this process. A custom Codex execution facility's `stop` must accept `allowMissingRecordScopeRecovery: true` for an execution it holds no record of and answer `scopeEmpty: true` only when it can prove that execution's scope empty.

- **Breaking.** The process-identity proof, the cross-process runtime lock (`runtime.lock`) and the command hash are removed. `runtime.json` is schema 20 (`CODEX_APP_SERVER_METADATA_SCHEMA_VERSION`) and records `runtimeToken` in place of `processIdentity`; the refusals `<errorPrefix>codex_app_server_process_identity_unreadable` and `<errorPrefix>codex_app_server_process_identity_unavailable` are gone, and `<errorPrefix>codex_app_server_process_identity_unverified` keeps its name but now means that an app-server this process started could not be proved stopped. Each removed option throws a `TypeError` naming itself: `stopOwned`, `authoritative` and `processGroupIsAlive` on the `execution` of `createCodexAppServerRuntime()`, `commandHashEnvironmentName` in its `configuration`, and `processIdentityInspector`, `signalProcessGroup`, `verifyOwnerScope` and `processGroupIsAlive` in the `host.parameters` of `CodexAppServerAgentProvider`; a host removes them. `createConversationProcessIdentity` is no longer exported from `@jskit-ai/assistant-core/server/conversation`. Internal exports no public subpath carried are gone too: `acquireCodexRuntimeLock`, `CODEX_APP_SERVER_PROCESS_IDENTITY_STATUS`, `codexAppServerProcessCommandHash`, `CODEX_APP_SERVER_RUNTIME_STATUS.UNVERIFIED` and `CODEX_APP_SERVER_DEFAULT_ENVIRONMENT.commandHash` (with its `JSKIT_EXECUTION_COMMAND_HASH` variable).

- **Fix.** A Claude run whose events arrive faster than the host stores them (an `onEvent` of `createClaudeJsonClient` that falls behind, as on a busy host with many helpers) now holds Claude back instead of ending: once more than twice `CLAUDE_JSON_MAX_FRAME_BYTES` of events wait, the client reads no further until they drain, so Claude's writes wait in the pipe, and every event is still delivered once, in order. While a control request of the host's (an interrupt, for example) waits for its reply, the client reads on past the waiting events, so that reply is never stuck behind them. Before, the run ended with "Claude event processing exceeded its queue limit."

- **Fix.** `readAssistantResponseEnvelope` refuses a completed response that is not a JSON object (an array, `null`, a string) with its own "Invalid assistant response envelope." error, as it refuses any other invalid envelope, instead of json-rest-schema's "create() expects a plain object input.".

- **Change.** The conversation storage contract (`@jskit-ai/assistant-core/testing/conversation-storage`, `verifyConversationStorageContract`) now also checks, for runtime storage, that `updateTurnMetadata`, `readTurnsAfter` and `writeSummary` refuse a turn the conversation does not have, that `writeSummary` refuses a summary without text, and that each refused write changes nothing; for a storage that keeps revisions, that `readChangesAfter` refuses a revision that is not a whole number from -1. An adapter that accepted these now fails the contract.

- **Fix.** An API reply whose only step ends in a provider stream error (for example an OpenAI-compatible stream that ends without a finish reason) now fails the turn with that error, as a reply with nothing done yet always should, instead of ending complete with the engine's account of where it stopped. A step that ended in an error no longer counts as a completed step.

- **Fix.** An OpenCode directory inventory (`client.listConversationsForDirectory`, the set of native conversations an OpenCode history retirement retires) reads every page of `/experimental/session`, 1,000 sessions at a time, following `x-next-cursor`, instead of one read refused past 1,000 sessions. A session sharing the last row's update time is not skipped. More than 10,000 sessions for one directory is refused with an error naming that bound.

- **Fix.** The conversation example (`examples/conversation`) accepts only plain text, Markdown, CSV, JSON, PNG, JPEG, WebP and GIF uploads and serves every file that is not an image as `text/plain; charset=utf-8`, so an uploaded HTML or script file no longer runs on the app's origin. Its server decodes a JSON body after all its bytes arrive, so a character split across two chunks is saved intact, reads only the last 10 turns for the model and 3 for suggestions, streams only the pending turn (a `turn` event the client merges by `turnId`) and sends the whole history once, when the answer is saved. `PORT` sets its port (default `3041`).

- **Fix.** The conversations list query (`assistantContract.operations.conversationsList.query`) accepts as `status` only a conversation status (`ASSISTANT_CONVERSATION_STATUSES`: active, completed, failed, aborted, in lower case) and refuses any other value with a field error, instead of accepting it and listing every conversation as if no filter had been given.

- **Fix.** A persistent OpenCode conversation read with no cursor (its first read) and the history an OpenCode retirement preserves now read every native history page, following each `x-next-cursor`, instead of one unpaged read that failed with `assistant_opencode_response_too_large` once a history passed 2 MiB.

- **Fix.** A page of OpenCode native history (`client.messages` with a `limit`) is bounded at 64 MiB, as a history export page is, instead of the 2 MiB status limit: a coding turn whose newest 100 rows hold more than 2 MiB of tool output no longer fails its history polls and stops the turn.

- **Fix.** The OpenCode plugin's application tool call reports a refusal the tool connection sends without a body (busy at 32 calls, or closed) as "The application tool request failed.", not as a JSON `SyntaxError`.

- **Fix.** A reserved application tool call that stops before its action begins (its authority revoked, its context refused by a throw, or the turn stopped) now emits a `tool` event with `status: "not-executed"`, as its saved record says; the error that stopped it is still the one thrown.

- **Fix.** A turns page (`readConversationLogPage` with the default `pageUnit: "turns"`) cuts its page from the turns that hold messages, so a turn without messages no longer makes the page shorter than `limit`, and `totalTurnCount` no longer counts it. A storage transaction without `listTurnFacts` now reads every turn once for this page too, as the message and presentation pages already did.

- **Fix.** The structured output bound counts an enum value and a property name at their longest JSON encoding (each UTF-16 code unit a six-character `\uXXXX` escape), as it already counted a `maxLength` string, so a schema that fits `maxOutputCharacters` can no longer produce longer output. A schema close to its limit may now be refused with "Helper output schema can exceed the resolved output limit."

- **Fix.** The conversation storage's `replaceAssistant` rejects a turn id that does not exist with "The conversation turn does not exist." instead of creating a turn that holds only a reply; `upsertConversationAssistantMessage` with an unknown `turnId` rejects the same way. The storage contract (`verifyConversationStorageContract`) checks it.

- **Fix.** An automation action whose `extensions.assistant.transformResult` is not a function, or that still declares a top-level `assistantTool`, now stops the service tool catalogue with a `TypeError` naming the action, as a wrong hint declaration does, instead of silently leaving the action out of the assistant and the MCP endpoint.

- **Fix.** Reading on in a kept tool result (`assistant_result_read`) starts each part from the string state recorded where the previous part ended, instead of rescanning the JSON text from its start, so reading a whole result costs time in proportion to its length.

- **Fix.** An OpenAI-compatible client's `createChatCompletionStream` sends no `tools` field when it has no tools, as `createChatCompletion` already did, instead of an empty array the API refuses.

- **Fix.** A Codex runtime preparation that waits for another caller's preparation of the same runtime directory no longer fails with that caller's error (for example its stale credentials): it then prepares the runtime with its own options (`codexRuntime.js` `ensure`).

- **Fix.** A stale Codex runtime (left running a turn by an account change) is no longer stopped when reading its running turns fails while its control connection is open: `retireStaleRuntime` reports it busy and the next turn end asks again. The running-turn inventory reads loaded threads eight at a time and refuses a listing longer than 100 pages.

- **Fix.** Recovering an abandoned Codex prompt claim reads the claim again under the session lock and fails it only if it is still abandoned, so a delivery that recorded its provider turn after the caller's read is left alone.

- The Codex run owner remembers at most the newest 4,096 settled, processed, finalized and interrupted turns in memory, instead of every turn for the life of the server; older turns are answered from their saved records.

- Preparing a completed response reads only the later turns that hold a completed envelope when the storage transaction offers `listTurnFacts()`, instead of every turn after the receipt, several times per operation.

- **Fix.** A steer with files sent through another server, while the turn runs on a different server, is refused (409 `conversation_steer_attachments_unverified`) unless both have a message author and it is the same person: the running server reads a steer's files as the person whose turn it runs.

- **Fix.** Claude's account status read no longer fails with "Cannot read properties of undefined (reading 'throwIfAborted')" when it runs through the driver's own process capture; the shared read passes no caller signal.

- An API segment started by a replacement records where its history begins (`historyAfterTurnId` in the runtime state) and each message reads only the turns after it (or after its summary), not every turn of the earlier segments.

- **Fix.** A long transcript no longer parses every message again on each streamed token. Its display cache (`transcriptEntries.js`) held 500 messages and evicted the oldest inserted, so past 500 messages each recompute missed on every one; it now keeps exactly the messages the transcript shows, and a recompute parses only those that changed. `transcriptEntries.test.js` streams a token into a 600-turn transcript.

- **Fix.** With `composer.queueWhileSending`, a cancelled attachment still in the queue no longer keeps Send disabled while a reply is in progress: only attachments a message would send hold it back (`AssistantConversationElement.vue`). `conversationQueueWhileSending.test.js` covers it.

- **Fix.** `useAssistantQuestions`'s `extraChoice` written as the guide shows it, `{ label, value }`, is labelled in the answer select: it takes the parsed choices' shape, `selectLabel` from its `selectLabel`, else `label`, else its value, where it showed blank or `[object Object]` before. The JSDoc now names `label` and `selectLabel`. `assistantQuestionsExtraChoice.test.js` covers it.

- **Fix.** A Claude background task that leaves Claude's list after more than 50 others closed still gives a finished turn's outcome back when its stop is notified. Pruning closed tasks (`claudeBackgroundTasks.js`) went by insertion order and could drop that very task, so its notification found nothing and the turn waited for an outcome that never came; it now drops the earliest ended, never the task just closed nor one whose notification holds the outcome. `claudeBackgroundTasks.test.js` covers it.

- Codex finds one saved message through the transcript's message index, never by reading the whole conversation: an accepted message whose row already exists (`codexDriverTurns.js`), a receipt inspection (`codexDriver.js` `inspectAdmission`, which also decides `recovered` from the transcript's revision instead of comparing two copies of the log, and reads absent delivery metadata as no pending request rather than throwing a TypeError) and the oversized-reply check of an outer application turn. The Codex store gains `findSubmittedTurn` and `readConversationRevision`; a host's bound store without them is still searched whole. `codexMessageIndexReads.test.js` inspects a lost acknowledgement at 50 and 5,000 turns and reads the same turns (10,008 before).

- **Fix.** `inspectPersistentConversationDelivery` reads the temporary conversation it is given (`{ sessionId, conversationId: record.conversationId }`), as its sibling operations do, not the session's bare id, so a store keyed by conversation no longer answers with the main conversation's turn. `scopedConversationHistoryReads.test.js` covers it.

- **Fix.** Claude's `reconcileSessions` reconciles each session on its own, as Codex's and OpenCode's do: a session whose context or saved record fails is reported in `failed` (`{ ok: false, sessionId, error }`, and `ok: false` overall) and the later sessions' saved custody is still recovered, where the first failure rejected the whole call. `claudeLifecycle.test.js` covers it.

- **Fix.** Closing a session tells a running Temporary (non-persistent) Codex turn's waiter that its conversation closed even when the thread's delete fails or is refused (a session already closing, or a provider without thread deletion); the delete's failure used to drop the conversation silently and leave that waiter waiting. The thread itself lives only in its Codex process, which the session's release stops, so close still goes on without retrying it (`codexConversationStops.js`). `codexLifecycleIsolation.test.js` covers it.

- **Fix.** One caller cancelling `readClaudeCodeAuthStatus` no longer fails the other callers reading the same account at the same time. The shared read ran under the first caller's `signal`; it now runs under none (its own 30-second timeout bounds it) and each caller's `signal` ends only that caller's wait, rejecting with the signal's reason. `claudeProcess.test.js` covers it.

- Claude's session close and reconciliation take each saved conversation's record from the store's `readSessionConversations` listing when it returns them as `records` (an object keyed by conversation id, read in the same query), instead of one `read` per conversation; a listing with only `ids` is read as before. The listing's shape is now the `ClaudeSessionConversations` typedef in `claudeTurn.js`. `claudeSessionCleanup.test.js` covers both.

- **Fix.** An ordinary Codex conversation is refused (409 `codex_helper_ownership_blocked`) while its project's helper thread ledger cannot be read in full (a malformed or unreadable record, or more than 1024 records), as restore and reconciliation already refused; it used to treat the thread as ordinary and could resume a helper thread. The guard now reads the ledger once and again only when the ledger directory changes, rather than every record on each request, and a helper restore reads each record's own file again (the ledger's new `read(record)`) instead of the whole ledger once per record. `codexHelperThreadLedger.test.js` covers the refusal and counts the reads.

- Codex finds the outer turn of a native write (`nativeAuthorship`) and a replayed reply's saved row (the Codex store's new `findAssistantTurn`, used by `codexOutput.js`) through the transcript's message index; each read every turn before. A host's bound store without the index is still searched whole. Recovering a reply from Codex reads at most the thread's 20 newest turns, one per request, instead of every turn of a thread that no longer holds it. `codexMessageIndexReads.test.js` and `codexOutputReads.test.js` cover them.

- **Fix.** A Codex runtime lock whose owner has created it but not yet written `owner.json` is busy, not stale; a second server used to delete it and take it, so both could start or stop the shared runtime at once. An ownerless lock is stale only after standing 5 seconds. The app-server log's tail (`tailTextFile`) reads only the file's last bytes, and returns at most `maxBytes` bytes rather than that many characters, instead of the whole log on every Codex request. `codexProcess.test.js` covers both.
- The OpenCode bridge client accepts a server on any loopback host (`http://127.0.0.2:4096`, `http://app.localhost:4096`), where only `127.0.0.1`, `localhost` and `[::1]` were; `127.attacker.example` and https are still refused. `test/openCodeClient.test.js` covers it.

### New message keys (1)

<details><summary>Key list</summary>

- `jskit.assistant.conversation.steerAttachmentsUnverified`

</details>

### Codes (1)

Error, field-error and message codes this package sends that 0.2.174 did not, with their English.

| Code | English |
| --- | --- |
| `assistant.conversation.steerAttachmentsUnverified` | Files can be added to an answer running on another server only by its author. Send them when it finishes. |

## 0.2.174 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.174. Those releases did not date their entries, so they are not split by version.

- **Fix.** A steer Claude never acknowledged still stopped Claude's process when its turn then completed normally: retiring it as uncertain failed the run (`claudeCommandRun.js`) or stopped the process (`claudePromptDelivery.js`), and the turn read failed. The retirement's error now carries `steerOnly`, and neither sender stops the process or fails the turn for it; the steer alone is reported uncertain (`delivery: "uncertain"`). Three related gaps in Claude's acknowledgement window (`claudeAdmissionWindows.js`) are closed: a late acknowledgement already read reclaims its steer at once, so a settling frame read before it no longer retires the steer as uncertain; only a queued lifecycle or a user echo counts as an acknowledgement, the same frames that settle an admission, so a started or completed lifecycle alone can no longer close a window and leave `send()` waiting forever; and a Stop rejects a steer already marked uncertain with its uncertain failure. A steer whose late receipt its engine recorded (Codex) now leaves no error on its turn (`conversationTurns.js`). `claudeConversationSession.test.js`, `claudeTurn.test.js` and `codexConversationSession.test.js` cover each case.

- A conversation subscription whose checks fail for two events at once ends once: one log line and one `subscription-ended`, not one each. An end because the conversation closed (409 `conversation_handle_closed`: the runtime closing, or its entry retired) is a normal shutdown and is logged at info ("A conversation subscription ended: its conversation closed."), not as a warning that the subscriber's check failed. `conversationSubscriptionEnded.test.js` covers both.

- A message whose acknowledgement came after its window, and which its engine then recorded in the conversation, settles as delivered when its turn settles: its pending request is cleared, so the conversation no longer reads `unconfirmed`. Codex answers a steer after the host's window with its own receipt, which was written to the conversation as the authored message while the request stayed pending until a retry or an inspection. `codexConversationSession.test.js` has Codex answer a steer only after its window and finds it delivered, without a resend.

- A message whose acknowledgement is late is delivered, not failed, and one uncertain mid-turn message (a steer) never ends a running turn. 20 Dec: Claude Code queued and answered a message sent while it worked, yet `send()` rejected it with `assistant_claude_admission_unknown` ("Claude has not acknowledged this prompt. Its delivery is uncertain."), and the turn, its tools and its helper agents were stopped, with nothing left to continue it. Claude's acknowledgement window now measures Claude (`claudeAdmissionWindows.js`): it opens once the prompt is written, an acknowledgement counts when its frame arrives (the client's new `onFrameRead`, ahead of the frames still waiting on store writes), a steer whose window passes is only marked uncertain while the turn and its tools go on, a late acknowledgement settles it as delivered, and it is retired as uncertain only if the turn settles without one. An uncertain OpenCode steer no longer aborts the running turn or stops its server: the turn keeps its input and goes on, and only the steer fails as uncertain. A first prompt's window still fails it as uncertain, and a steer left uncertain is resolved, once its turn ends or is stopped, by retrying it or inspecting its delivery. `claudeTurn.test.js`, `claudeClient.test.js`, `claudeConversationSession.test.js` and `opencodeConversationSession.test.js` cover a late acknowledgement, a never-acknowledged steer, a slow write, a backlogged frame and an uncertain OpenCode steer.

- A conversation subscription whose per-event check of its subscriber fails never ends silently. Each event a subscriber hears authorizes it again (`authorize` with operation `subscribe`), and one check that refused or threw, a database read that timed out included, removed the subscription with nothing logged and nothing sent: a page kept listening to a chat that sent it nothing until a reload or reconnect (a tab missed eight hours of messages while its socket stayed connected). Now the server logs the end (`assistant.conversation.subscription.ended`: the conversation, the subscriber's actor id, the code, the status and the error as `loggableError` writes it) and the subscriber hears one last event, `{ type: "subscription-ended", code, status }`: 403 `conversation_forbidden` when the identity may no longer see the conversation, 500 `assistant_subscription_check_failed` for a check that failed. `createConversationRuntime`'s `logger` now reaches it. `conversationSubscriptionEnded.test.js` ends a subscription by a thrown check and by a refusal.

- **Fix.** A Claude message sent after the account changed while a turn ran failed with "This Claude turn cannot accept steering now." (`assistant_claude_turn_failed`), a regression of 0.2.158: the delivery decided to steer before preparing the process, and the account's change (`bindAccount`) stopped that turn's process and started another. Steer or new turn is now decided once, after preparation and against the process that receives the message: it steers only the turn running on that very process (`entry.process === native && turnActive()`); otherwise the message begins a new turn there. `test/claudeTurn.test.js` sends after an account switch and expects a new turn on the new process.
- **Fix.** On a bound host (one with `releaseExecution`) a person's message, or a host steer, sent while a Claude turn ran could fail with "Stop the current Claude turn before changing its settings." (`conversation_claude_settings_change_while_working`): the delivery decided to steer from the entry's own record (`entry.turn.active`), which can read inactive while the native turn runs, and then sent the message to preparation, which refused it by the native turn's activity. The Claude owner now has one answer to whether a turn runs, the native turn's `turnActive()` (the native turn on a bound host, the entry's record on another), and every decision takes it: steering or preparing a message, a new turn's "still working", a person's Stop (which answered "not interrupted" and left such a turn running), the terminal, renewal, waiting, cleanup, recovery and the turn's status the host sees (`snapshot().active`). `waitForClaudeConversationTurn()` and `runClaudeRenewalTurn()` take it as `conversation.turnActive()`. `test/claudeTurn.test.js` steers past a drifted record, and fails when any Claude owner code decides from `entry.turn.active` again.
- A native history export of any size completes: `createNativeHistoryExport()` (shared by the Claude, Codex and OpenCode exports and `retireNativeConversation()`) no longer stops at 2 GiB with "Native export exceeded its byte limit; history was not retired.", nor Codex's export at 20,000 pages, nor OpenCode's at 20,000 messages. Each already held one record at a time; those bounds protected nothing that grows, and kept the largest conversations, the ones a host retires to free its disk, there for good. `maxBytes` and Codex's `maxPages` still bound an export where a caller passes them, and a repeated page cursor still refuses one. Each record is encoded once for its length and digest, about 11% less work per byte. `test/nativeConversationRetirement.test.js` retires a 2.3 GB history: exported, preserved, exported again to verify its revision, removed.
- An OpenCode server no longer fails to start with `EADDRINUSE` when another process takes its port first, as happened under parallel tests. `createOpenCodeServerProcess` chose a free port by listening on one and closing it, then started OpenCode on it, so the port could be taken in between. Without an explicit `port`, it now starts `opencode serve --port 0`, lets OpenCode choose its port as it listens, and reads that port from the line OpenCode prints then (`opencode server listening on http://127.0.0.1:<port>`), through the started process's `readLogs()` or the `logPath` file the execution host writes its output to. A server that exits before that line fails with "OpenCode exited before reporting where its server listens", naming its last output line; one that never prints it fails with `assistant_opencode_start_timeout` within the same startup deadline (`readinessTimeoutMs`). An explicit `port` is still passed to OpenCode as it is.
- A host option, `afterCompaction({ conversationId, turnId, trigger })`, with the same contract on all three engine owners (`createClaudeConversationOwner`, Codex's `createCodexAppServerRunOwner`, OpenCode's `createOpenCodeSharedRuntime`, and the common runtime's `host.afterCompaction`): once a running turn's context has been compacted, JSKIT calls it once, and steers non-empty text it returns into that same turn as a note from the application, never recorded as the person's message. `""` steers nothing; a callback that throws is logged on the new `logger` option (`host.logger`; silent when none is given) and the turn goes on untouched. `conversationId` is always the id the host addresses the conversation by; an OpenCode managed host hands it over as `conversationId` in the turn's `application`.
- An assistant question's answer select no longer opens Chrome's saved form values over its answer list, most often on a phone: its input, like the free-text answer's, has `autocomplete="off"`, and both carry a name and an id of their own, `assistant-answer-<question name>` (the select's visible input goes by its id, as Vuetify names only its hidden one), which Chrome has no saved values under even where it ignores `off`.
- A Claude turn that has answered no longer ends "interrupted" when its last background task ends by a stop (Vibe64 #64). A task Claude reports `stopped` or `killed` (one the AI stopped itself, a steered command's time limit, or a stop asked for with `stopBackgroundTask`) is not answered by Claude's main model, so the turn settles at once as completed with the answer it already gave. The turn retired that answer for any ending task and waited for a new result that never came, until a later stop or the process's end recorded it interrupted ("Stopped before it finished." in Vibe64). A task that ends on its own (`completed`, `failed`) still waits for Claude's answer to it, and a stop Claude's task list reports before the task's notification gives the answer back when that notification says `stopped` or `killed`. The native turn also lists its open background tasks: `read()` and the `background_tasks` diagnostic carry `tasks`, at most 50 open tasks, each `{ id, kind, description, startedAt, status }` (`kind` is Claude's `task_type`, `description` Claude's own description cut to 200 characters, never the command; `status` is `running`, or `stopping` once a stop is asked for), while `backgroundTasks` stays the count of every open task. `stopBackgroundTask(taskId)` on the native turn sends Claude's `stop_task` control for an open task and answers `{ ok: true, stopped: true }`, or `{ ok: false, stopped: false, messageCode: "assistant.claude.backgroundTaskStopRefused", error }` when Claude refuses it; it refuses an id that is not open (`assistant_claude_background_task_not_running`) and a turn with no Claude process to reach (`assistant_claude_background_task_control_unavailable`). Three catalog keys are new: `jskit.assistant.claude.backgroundTaskNotRunning`, `.backgroundTaskControlUnavailable` and `.backgroundTaskStopRefused`.
- A Codex conversation lists its open background commands and stops one alone (Vibe64 #64), as a Claude turn does its tasks. The Codex provider's `readBackgroundTasks(threadId)` answers `{ backgroundTasks, tasks }`: the count of the thread's background commands still running (unified exec commands with their own process) and the oldest 50 of them, each `{ id, kind: "command", description, startedAt, status }` (`id` is Codex's item id, `description` the command's first 200 characters, `startedAt` when it was first seen, `status` `running`, or `stopping` once a stop is asked for). The run owner publishes the same `{ type: "diagnostic", stage: "background_tasks", nativeEvent, threadId, backgroundTasks, tasks }` event Claude's turns publish when a background command starts, completes or is asked to stop (`publishBackgroundTasks`). `stopBackgroundTask(threadId, taskId)` ends only that command's process with Codex's `thread/backgroundTerminals/terminate` (`{ threadId, processId }`), once Codex's terminal list still names that command for the process, and answers `{ ok: true, stopped: true }`; the turn keeps running and reads neither interrupted nor failed. A stop Codex does not confirm answers `{ ok: false, stopped: false, messageCode: "assistant.codex.backgroundTaskStopUnconfirmed", error }` and leaves the turn and its observation as they were; an id that is not running is refused (404, `codex_background_task_not_running`, `assistant.codex.backgroundTaskNotRunning`) without asking Codex. Two catalog keys are new: `jskit.assistant.codex.backgroundTaskNotRunning` and `.backgroundTaskStopUnconfirmed`.
- `runtime.stopPersistentConversationBackgroundTask({ conversationId, namespace, taskId, context })` stops one background task of a conversation open on this server, through its engine: Claude's `stop_task` control or Codex's terminate, with that engine's answer and refusals. The application authorizes it as a Stop (`authorize` with `operation: "cancel"`) before anything else, so another person's conversation is refused (`conversation_forbidden`) whether or not it is open. A conversation not open on this server is refused (409, `conversation_background_task_unavailable`, `assistant.conversation.backgroundTaskUnavailable`), and so is an engine without background tasks, such as the API engine, OpenCode or a scoped conversation (400, `conversation_background_task_unsupported`, `assistant.conversation.backgroundTaskUnsupported`). Claude's and Codex's conversations have the new `backgroundTasks: true` capability, and their provider handles `stopBackgroundTask({ taskId, context })`. Two catalog keys are new: `jskit.assistant.conversation.backgroundTaskUnavailable` and `.backgroundTaskUnsupported`.

- A runtime-stored conversation (an application's own `assistant.conversations`) runs one turn at a time across every server sharing its storage: a turn holds its conversation's lease (`readTurnLease(scope)` and `writeTurnLease(scope, version, lease)` on the storage, written only over the version it names), renewed every second and taken over 15 seconds after its last renewal, its abandoned turn marked interrupted (`assistant.conversation.serverStopped`). Stop, steer, `configure()`, `replace()`/`select()` and `read()` find a turn another server runs, and subscribers on any server hear it start, admit messages and settle. A storage without the methods shares leases only within its process. A second server's first open no longer marks another server's running turn as restarted, and a second copy opening a Claude conversation no longer stops the first copy's Claude process. `createConversationRuntime` takes `turnLease` timing and `logger` and exposes `missingTurnLeaseMethods`; `verifyConversationStorageContract` checks an adapter's turn leases.
- A message cancelled with `cancelDelivery` in a conversation the runtime stores is saved as cancelled with the conversation's runtime state (`cancelledMessageIds`, its newest 100), so a send of it through another server sharing that storage is refused with `conversation_message_cancelled`, as one through the same server was. Only the open conversation's memory held it, so another server sent the cancelled message to the model.

- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- The API provider replays an earlier turn's recorded application action results, and a check's carry-on its own steps, as the model read them, no longer cut past 6,000 characters (`clipOldResult`, removed from `@jskit-ai/agent`), so the prompt cache matches them.
- `createServiceToolCatalog(actions, { logger })` logs each tool call's server fault (a 5xx) at error level as "Assistant tool call failed", with its tool, action id, code, status and the error itself; the model is still told only "Tool call failed.", and a refusal (4xx) is not logged. Without a logger nothing changes. Before, such a failure left no server log line at all.
- A query action whose own execution fails, whatever its status (an `AppError(503, "Web search is not set up.")`, a provider outage behind a read), is a known outcome (#507): the service tool catalogue's failure result says `changedNothing: true`, from the action's declared kind, so the call is recorded complete, the model gets the error and the turn goes on. It ended the turn with "The application operation did not return a verified result." (`conversation_tool_outcome_unknown`), though a query changes nothing. A command's 5xx keeps that unknown outcome.

- A Codex provider error with no person's Stop ends its turn "failed" whatever the timing. The run's cleanup interrupts the native turn, and Codex can report that interrupt before answering it; the report waited the grace for a failure's details (`codexFailureDetailGraceMs`), and when the grace ended first its checkpoint wrote the turn "interrupted" while the run was still finishing, which the run's own "failed" then left in place. The run's failure now replaces that interrupted ending.

- Discovery runs an action in one call after its search (#509). `assistant_action_execute` no longer refuses an action whose contract was not read first (`assistant_action_contract_required` is gone): the action checks its input as it always does, and input it refuses (`ACTION_VALIDATION_FAILED`) comes back with its validation errors and the action's exact contract in `error.contract`. Each `assistant_action_search` match carries its input in one line (`input`, such as `tariffId: string (required), amount: number (required), note: string or null`): each top-level field with the type the action declares, the required ones marked. The contract tool stays for a model that wants the whole contract first. In a production month of one application, 42% of its assistant's tool calls were searches and contract reads, and a model that executed before reading a contract was refused 7 times. `createServiceToolCatalog` takes `maxAlwaysAvailableTools` (the always-available actions listed directly beside discovery, 8 by default, from 1 to 100; any other value throws). The slots never drop an action: the always-available actions marked `extensions.assistant.priority: true` take them first, then the others by id (a stable order, where a tool set kept whichever came first), and discovery finds and runs the rest, which `discoveryOnlyActions(surfaceId)` names; every unsaved action, which discovery never finds, is offered directly ahead of them.

- A regression of 0.2.117, fixed: a Claude Stop whose process exit is not confirmed says "Claude process exit has not been confirmed. Try Stop again." again, and is not recorded as a stopped turn; it said the Stop's sentence ("Stopped by …"), so a failed stop looked done while the process might still run. A prompt Claude never acknowledged fails with "Claude stopped before acknowledging the prompt." again, not the Stop's sentence. A Stop's sentence (or a failure's) is why a turn stopped, never what became of its process or prompt.

- Codex's own turn outcome, which a host's checkpoint shows, follows who or what stopped the turn: only a person's Stop is `user_cancelled`; the application's Stop and its time limit are `interrupted` and its shutdown `service_restart` (Codex has no outcome of its own for them); a failure stays `interrupted`. Every stop was `user_cancelled`, and so was a persistent temporary conversation's checkpoint for any stop. Neither a stop's own ending nor Codex's report of a turn a stop was asked of (nor of one the shutdown stopped) waits the grace for a failure's details (`codexFailureDetailGraceMs`); the application's and the time limit's did. A scoped Codex or OpenCode conversation's Stop records the stop the runtime gives it (`createScopedConversationHandle`'s `cancel(input, context, stop)`); it made one again from the handle's person, so a time limit read as that person's Stop.

- Every engine's own record says the stop the runtime asked for, on every path: Codex's interrupt of a turn the runtime runs got no stop and its saved run state said "Stopped when the application shut down." (for a person's Stop, the time limit or a failure); the runtime's time limit aborted with a plain error, which Claude and OpenCode recorded as their sender's Stop; an abort that is a failure records that failure on the engine's own record (Claude's and OpenCode's had no error, and Codex's run said the user cancelled it), never anyone's stop (`turnEnding`); a Stop that retries a cleanup that was not confirmed records its person, not the shutdown; and a host's own logical conversation hears the stop as `commands.cancel(input, context, { stop })`, so a time limit is not its handle person's Stop. The time limit aborts with its stop (`stopped.by: "timeLimit"`), which the turn keeps. A stop names a person only by their display name; one without a display name is "someone" (`stoppedBySomeone`), never their email or id, which everyone who sees the conversation would read. `failureText` (`@jskit-ai/assistant-core/client/conversation-delivery`) shows a failure in the active language and a stop's time in the viewer's zone; assistant-core's own delivery messages use it, so every client shows the time the same way (new catalog keys `stoppedBySomeone` and the `…At` sentences with `{time}`).

- A stop carries who stopped the turn and when as fields, `stopped: { by, name?, at }` (`by`: `person`, `application`, `timeLimit` or `shutdown`), on the turn's `metadata.runtime`, the snapshot and the `settled` event, and its sentence no longer holds the time: "Stopped by Ava Moretti.", "Stopped by the application.", "Stopped when the application shut down." (`stoppedBy`, `stoppedByApplication`, `stoppedOnClose`). The sentence held a raw UTC instant that every path not formatting it showed as it was, and `stateErrorFields` read who stopped a turn back out of it, so a person named "the application" read as the application. `stateErrorFields(error, stopped)` now takes the code from the fields, and reads no sentence for who stopped a turn; `conversationStop()` also returns `stopped`. Every engine's own Stop now says the same, not only a turn the runtime runs: Codex's own goal turn and a turn an earlier server left (it said "Codex app-server was interrupted before completing this turn. Stopped by user.", or nothing), Claude's and OpenCode's stop through their owners (a host's conversation commands, the native representation, scoped and detached conversations), whose turn records had no error. A host that calls an engine owner's stop itself passes `stop: conversationStop(context)` (Codex `interruptTurn`'s context, `stopConversation`'s options; Claude `stopConversation`'s options and `cancel`; OpenCode `stopPreparedConversation` and `interruptPreparedTurn`); without it Claude's `cancel` reads the Stop's context, and Codex's `interruptTurn` keeps "Stopped by user.".

- A reply a check sends back is never a turn's saved answer, nor in a later turn's model input. It stayed the turn's answer until the rewrite's first words took its place, so a Stop or the time limit during the rewrite's first call, a rewrite of markup alone, or a Stop while its claims were being checked saved it as the answer. The API engine now withdraws it the moment it is sent back (or when a stop ends its claims check): the message shown in its place carries it as `withdrawn` with no words until the rewrite's arrive, and a turn no rewrite completes saves its failure and no answer. A rewrite with no words fails the reply with "The answer a check sent back was rewritten without any words to show." (`assistant.conversation.rewriteEmpty`, a new catalog key). The transcript shows the "rewritten after checking" reason only once the rewrite has words, and the draft's line names the region it opens (`aria-controls`, labelled by the line) for screen readers. An answer that replaces another (`replaceAssistant`, so `upsertConversationAssistantMessage`) carries only its own draft; it kept the replaced answer's. The storage contract (`@jskit-ai/assistant-core/testing/conversation-storage`) now checks both.

- A stopped turn says who stopped it and when, the same for every engine (built-in API, Claude, Codex, OpenCode) the conversation runtime runs: "Stopped by Ava Moretti at 2026-12-03T09:41:00.000Z.", with messageCode `assistant.conversation.stoppedBy` and messageParams `{ name, time }` on the turn, the snapshot and its `settled` event. It said "Work stopped." (Codex's runtime-run turns too), which told no one who had stopped the work. The name is the Stop request's own signed-in person (`resolveActor(context)`: its `displayName`, else its email), never a name sent with the stop; `time` is the stop's UTC moment, for a browser to show in its viewer's time zone. A stop no person made says what made it: `stoppedByApplication` ("Stopped by the application at {time}.") for a context with no signed-in person, `stoppedOnClose` ("Stopped at {time}, when the application shut down.") for the runtime's `close()`, and `cancel(input, { timeLimit: true })`, new for an application's own time limit, keeps "The conversation request exceeded its time limit." The sentence is made once, in the shared stop path (`conversationStop(context, { timeLimit })`, exported from `@jskit-ai/assistant-core/server/conversation`), and reaches the engine as its abort reason; Claude's process stop records it too. Saved "Work stopped." and "Stopped by user." keep their codes. Three catalog keys are new: `jskit.assistant.conversation.stoppedBy`, `.stoppedByApplication` and `.stoppedOnClose`. A conversation a host prepares keeps its engine's own stop text.

- An API engine reply that a check sends back (raw markup, stopping at announcing its next step, or claiming actions it did not take) is no longer replaced on screen silently. Its redo still takes its place, but every message shown there carries `withdrawn: { text, check }`, the words the person read and the check that sent them back; the runtime keeps it on that message in the live stream (`createConversationStreams().update` takes `withdrawn`), its `message` events and the saved turn, never as a message of its own, so nothing counts it as an answer, and no later turn's model input reads it. When the conversation keeps no progress (`persistCommentary: false`) and the redo's progress carried it, the answer keeps it. The transcript (`AssistantTranscript`) shows it as a collapsed "Withdrawn draft" line above the rewrite, which the person opens to read the first version, and says why it was rewritten, naming the assistant: `jskit.assistant.transcript.withdrawn.draft`, `.markup`, `.stoppedShort`, `.unsupported` and `.rewritten` (for a check the client does not know) are new catalog keys. `conversationWithdrawnDraft(value)` (`@jskit-ai/assistant-core/shared/conversation`) reads one, and `normalizeConversationMessage` keeps it. In an app's assistant (3 December) the replaced answer read as a glitch: "it answered twice, then the first one vanished". The tests that asserted the silent replacement now assert the replacement and the draft it carries.
- The API engine's answer checks can be turned off: the client an application's `apiClientFactory.resolveClient` returns may carry `answerChecks: false`, beside its `effort`, and each reply is then shown as the model wrote it, with no check, no extra model call, no redo and no withdrawn draft. They are on when it is absent or `true`; any other value fails the reply before any model call, with "An API client's answerChecks must be true or false." A conversation that reaches its model through an AI connection resolver keeps them on.

- An answer choice that gives its recommendation a reason, `- No, remove it everywhere (recommended: one way to do things)` (or after `—`, `–` or ` - `), now sends its answer, `No, remove it everywhere`, and is marked recommended (`answerChoiceFromLine`, so `parseAnswerChoicePrompt` and `parseNumberedQuestionPrompt` too). Only a bare `(recommended)` was recognised, so the `Label: value` rule split the line at the colon inside the parenthesis and picking the choice sent the reason: a person who picked three recommended answers sent three reasons. The reason is kept as the choice's `reason`, never sent, and the transcript shows it after the choice ("· Recommended: one way to do things"). `Label: value` now splits only at a colon outside brackets and quotes, so `- Keep both (note: slower)` is one answer, while `- Compact: use the compact density` still shows `Compact` and sends its value.
- A native runtime's stop (`createConversationProcessIdentity().stop`) on a host starved of CPU no longer reports its group ambiguous, or still running, from one inspection that outlasted its wait. Each inspection reads every process on the host, and a wait's window (1000 ms to settle, `termTimeoutMs` and `killTimeoutMs` to exit) was checked only after it: an inspection that began inside the window and took longer (1217 ms seen) ended the wait with what the group was when that inspection began, so a stop came back unverified (`processExitVerified: false`, its group `ambiguous` or `exact`) though the group had left, or went on to SIGKILL. Both waits now end on a still-waiting answer only from an inspection that began once the window had ended: at most one more inspection, with the same windows, polls and identity rules.
- **Security.** Requires `ws` ^8.23.0, the first release past GHSA-37g9-w4hg-h9qr (published 1 December 2026: a peer that sends many pings makes `ws` before 8.23.0 queue unbounded automatic pongs and exhaust the process's memory). The range admitted 8.20 and later, so an app could keep a vulnerable `ws` in its lock; installing this version moves it.
- An API turn near its application tool-call limit ends with the model's answer instead of failing with "The assistant reached the application tool-call limit for this turn." and no answer at all (jskit-ai#506). A model that asks for two calls a step (DeepSeek usually does) spent the 32 calls in 16 steps, so the step limit (`min(40, maxToolCalls)`), meant to end a long turn with the model's account, never came, and the 33rd call failed the turn: CompAS Next lost a 32-call answer about agency fee rules this way. The API engine now counts calls, not steps (`runLoop`'s new `maxToolCalls` in `@jskit-ai/agent`): once the calls left cannot cover another step as wide as the widest so far, or none are left, one final step withholds the tools (`tool_choice: "none"`) and tells the model to answer from what it has gathered and say what it could not check, and the turn completes with that answer. No call past the limit runs; a step that asks for more calls than are left runs only those, and the rest are answered as not run. Only a final step that asks for tools again fails the turn, with the same error. A check's redo has only the calls the turn has left. The engine's step limit is now `limits.maxSteps`, or by default one more than the turn's call limit (it was at most 40), so the call limit ends a long turn.
- A tool set may carry `limits.maxToolCalls`, which its conversation tools hold calls to instead of the runtime's `limits.maxToolCalls` and give engines as `maximumCalls`; `createServiceToolCatalog(actions, { maxToolCalls })` puts it in every tool set it resolves. The API engine's call and step limits, and Claude's call limit, come from the tools' `maximumCalls`.
- Claude's application calls past the turn's limit no longer fail the turn at once with `assistant.claude.toolCallLimit` (jskit-ai#506). The calls past it in the message that went past it are refused without running, each answered with `{ ok: false, error: { code: "assistant_tool_call_limit", status: 429, message } }`, whose message tells Claude to answer from what it has gathered and say what it could not check; a call in a later message (or in a message without an id) still fails the turn with `assistant.claude.toolCallLimit`. OpenCode's calls are held the same way, its assistant message being the step (`tools.execute(input, { step })`), with `assistant.conversation.toolCallLimit` for a later message's call. Codex names no step for its dynamic tool calls, so each of its calls past the limit is refused the same way, never run, up to `REFUSALS_WITHOUT_STEP` (8, twice one step's usual batch of four calls, named in `conversation/tools.js`), and only a call after those fails the turn with `assistant.conversation.toolCallLimit`; its first call past the limit used to fail the turn with no answer. A native goal's later turns share the authored request's budget, so their calls are refused and the goal completes with the model's replies.

- A read whose result the service tool catalogue cannot show (its assistant transform or its output check fails) answers `{ ok: false, error: { code, message: "The read failed and changed nothing.", status: 500, changedNothing: true } }`, its `code` that of what failed (`assistant_tool_output_invalid` for a result its output schema refuses) or `assistant_read_failed` when that has none, and the conversation's tools record the call `complete` and give the model that result, so the turn goes on (jskit-ai#503). It answered the generic `Tool call failed.`, and the turn ended with "The application operation did not return a verified result.", though a read changes nothing. An action whose kind is not `query` keeps the generic failure and its unknown outcome; a read whose own execution fails is unchanged. The failure observer (`onFailure`) receives the read failure, with what failed as its `cause`.
- A tool result over the assistant's result limit (`maxToolResultBytes`, 48 KiB by default, 256 KiB on the MCP endpoint) reaches the model as its first part instead of the error `assistant_tool_result_too_large` (413), which left the model nothing to answer from (CompAS, jskit-ai#502). The part is `{ toolResultPart: { note, resultId, offset, nextOffset, total, text } }`: a stretch of the result's JSON text, as large as fits the limit with its own fields, cut between two items or members when one is near, else after a space in a long string, and never inside an escape or a character; its note says how many characters are left out and how to read on, only if what the model needs may be further on. Every direct tool set ends with the `assistant_result_read` tool (`{ resultId, offset }`), and discovery reads on through `assistant_action_execute` with `actionId: "assistant.result.read"`, so a native thread's three discovery tools are unchanged; the parts join to the whole result, with no gap or overlap. The catalogue keeps a cut result in its process's memory for 15 minutes, at most 4 Mi characters of all of them, oldest out first, for the signed-in person, surface and workspace it answered and while the action is still theirs (a call with no signed-in person keeps none); a result no longer kept answers `assistant_tool_result_unknown` (404). An unsaved action's result, and one for a tool set resolved with `resolveToolSet(context, { offerResultReader: false })`, as the bounded structured-response loop now resolves its own, is cut with nothing kept, and its note says to ask for less. A discovery page or an action contract over the limit is cut the same way, instead of `assistant_tool_result_too_large` or `assistant_tool_contract_too_large`. The MCP endpoint's `tools/list` lists `assistant_result_read` after the application's tools, and a client reads on one message at a time.
- An action declares its long text in `extensions.assistant.longText`: each text field's path in the tool's result (`bodyText`, `messages[].bodyText`, or `[].bodyText` for an array result) maps to `{ partLength, readAction, input }`, and a text longer than `partLength` characters comes as its first part, with `<field>Rest: { characters, actionId, input }` beside it, the call that reads the next part: `readAction`, an automation query, with `input(record)` and the `offset` it starts at. The catalogue cuts after the output check, so the output schema names no `Rest` field, and the tool's description tells the model how its long text comes; a wrong declaration stops the catalogue with an error naming the action and the path. `readTextPart(text, offset, length)` from `@jskit-ai/assistant-core/server` answers one part as `{ text, offset, nextOffset, total }` and never splits a character outside the Basic Multilingual Plane; the catalogue cuts with it too, so a read action that answers from the same stored text with it reads on exactly where the first part ended. The pattern `assistant/model-sized-results` shows an inbox conversation read that gives each email's first 2,000 characters, and the action that reads the rest.
- A Temporary chat's Codex, OpenCode and Claude reads after the record's native output cursor return only the output from the cursor's message on (`fromCursor: true`). Codex read every turn of the thread at each read, 100 at a time, and OpenCode every message of the session: now Codex reads its newest turns 5 at a time and OpenCode its newest messages 100 at a time, back to the cursor's message (one page when nothing much is new, the same at 50 turns as at 5,000), and Claude returns its messages from the cursor's place, naming the requests of those alone. A thread or session that no longer holds the cursor's message, or (Claude) holds it at another place, returns every message, so the conversation reconciles in full.
- A scoped (temporary) conversation's turn start, and each read of its native output, read only what is new since the record's native output cursor. Each read checked every saved turn and took every native message to find the output its transcript lacked: on the built-in storage a turn start in a 12,000-turn chat read 12,001 turns and 24,000 native messages (501 and 1,000 at 500 turns), and a read for the chat's screen did the same and returned all 36,001 messages. Now a turn start reads 21 turns and the native messages from the cursor's on (1 when nothing is new), at 500 turns and at 12,000 alike. The record keeps `nativeOutput: { conversationId, settled, lastId }`: how many of its native conversation's messages are settled and the identity of the last (`nativeOutputKey`), plus `admittedMessageId` once its request was found admitted. A read gives its engine `after: { settled, lastId }` (`persistentConversationReadAfter(record)`, also on the runtime); an engine that returns only the messages from that one on says so with `fromCursor: true`, and one that returns them all is checked at the cursor's place. A record without the field, from an earlier release, reconciles in full once and keeps one; so does a native history that changed before the cursor, and output answering a request older than the newest 20 turns. A retried request still reads in full, to find its admission wherever it is. `readPersistentConversation` and `projectStoredPersistentConversation` take `messageWindow: { beforeMessageId, limit }`, returning that window of messages with `earlierMessages` and, for an unknown message, `missingMessageCursor`: a 12-message window reads 33 turns at both sizes. The turn start's and an AI change's own reads show no messages; a failed start's answer still shows the chat as its caller reads it. Without a window a snapshot holds every message, as before.
- An API engine reply's steps reason by default whatever the connection's provider is called. Without a conversation or connection effort they went through `REASONING.on`, which reaches only adapters named `anthropic` or `deepseek`, so the same model reached through another provider id or SDK (OpenCode Zen's or an application's DeepInfra OpenAI-compatible connection, OpenAI, Google, Groq, xAI, Mistral, Cerebras, Together, OpenRouter) was never asked to reason. Each step now uses `runLoop`'s default (`reasoningOn`), which each SDK sends in its own field; a declared effort, now also as OpenRouter's own option, still wins on every call. A provider that refuses a call asking its model to reason (400 or 422) fails the reply with its message, naming the setting that turns it off; nothing is sent again without reasoning. `provider-default` joins the efforts (`AI_REASONING_EFFORTS`): it sends no reasoning setting, for a model that cannot reason. `createAiConnectionClient`'s declared effort also reaches OpenRouter.
- A message sent while an API engine conversation's turn works is refused with "Wait for this answer, or stop it, before sending another message." (`assistant.conversation.waitForAnswerOrStop`). It said "or use steer", which that engine cannot do; an engine that steers keeps the old wording.
- Opening a saved conversation reads only the turns changed since the last open, to mark the work a restart interrupted. Each open read every saved turn: 12,000 turns read at every open of a 12,000-turn chat (500 at 500 turns); now an open reads every turn once, the first time it looks, and then only the turns changed since (none, for a chat untouched between two opens), saving that revision as the runtime state's `openedThrough`. A storage without revisions reads every turn at each open, as before.
- A Codex native turn's end reads only the turns changed since its request was first dispatched, to give the turn's outcome to the turns that native turn wrote. It read every saved turn: on the built-in storage, a send to a 12,000-turn chat read 12,031 turns joining it and 12,017 returning (531 and 517 at 500 turns); now 31 and 16 at both sizes. A native turn the request did not start, or a storage without revisions, is still looked for in every turn.
- A native engine's send (Claude, Codex, OpenCode) to a long conversation reads only the turns changed since its last delivery, and saves one number for what it has delivered; an API engine's send no longer saves the version of every message it has sent. Each send read every saved turn to find what its engine had missed and saved the version of every message delivered so far, in the pending prompt and again once delivered. On the built-in storage, joining a saved chat and then returning to it: Claude read 502 and 503 turns and wrote 0.96 and 0.77 MB at 500 turns, 12,002 and 12,003 turns and 16.5 and 18.3 MB at 12,000; OpenCode the same turns and up to 18.6 MB; the API engine wrote 0.42 MB a send at 500 turns and 10.1 MB at 12,000. Now Claude reads 19 and 4 turns and writes 286 KB and 7 KB, OpenCode 19 and 4 turns and 333 KB and 10 KB, the API engine 6 and 7 turns and 2 KB, at 500 turns and at 12,000 alike. `createConversationStorage` keeps a revision that each write changing a turn raises, with stamps on the saved messages and turns that `readTurn` leaves out, and its transactions offer `readRevision()` and `readChangesAfter(revision)`; `storedConversationHistory(read, shown)` is the changeover's reader over them, and `verifyConversationStorageContract` checks them with `runtime: true`. Each engine's delivery record becomes a cursor, `seenThrough`: one an earlier release saved is compared with the whole transcript once, at the next send (the API engine's when the conversation opens). Two cases are delivered once that were not before: an edit changed back before the next delivery is sent as a correction, and a hidden turn's messages are reported removed again when that turn changes later. A storage without the two reads, and a bound conversation whose transcript does not offer `readChangesAfter`, `readRecentMessages` and `readMessage`, read the whole history at each send as before. A native goal command looks up its messageId's turn by id instead of reading every turn.
- An API engine reply reasons by default with DeepSeek models in the OpenAI style: through the agent engine's `REASONING.on`, each step sends `reasoning_effort: "high"`, for a surface's `deepseek` client at any base URL and for the catalogue's DeepSeek provider; Anthropic-format models keep adaptive thinking at high effort, and other providers their own default. A reply reasons at the conversation's `effort`, else the one its connection declares: the resolved connection's `effort` (an AI integration's `settings.effort`), or the application client's `effort` (`createAiClient({ effort })`, `createAiConnectionClient`, which also exposes the connection's). That effort reaches every call of the model, the engine's checks, summaries and accounts too, as a conversation's effort always has. A connection's effort outside `AI_REASONING_EFFORTS` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, now exported from `@jskit-ai/assistant-core/server`) is refused before any model call.
- A presentation or message page of a conversation (`readConversationLogPage` with `presentation: true` or `pageUnit: "messages"`) reads only the turns it returns. It read and copied every stored turn to learn which ones it could show, so its cost grew with the chat's history, not with the page: on a 12,000-turn chat (37,726 messages, 23.8 MB as JSON) a 20-message page took 97 to 102 ms on a quiet host (135 to 141 ms of CPU, 12 ms of it collecting garbage) and up to 44 MB of heap; it now takes 3 to 6 ms and up to 6 MB (office i7-7700, the chat's record already loaded). At 40 turns it took 0.4 to 0.8 ms and takes 0.2 to 0.5 ms. The page is chosen from the storage transaction's new optional `listTurnFacts()`, which `createConversationStorage` implements, and with it `createMemoryConversationStorage`, `createFileConversationStorage` and `@jskit-ai/assistant-runtime`'s SQL storage: for every turn, in `listTurnIds()` order, `{ turnId, roles, hasMessages, completedEnvelope }`, read without copying the turn. A transaction without it reads every turn as before, and every page is the one it was: 26,861 pages, cursors and limits compared with the previous release, none different. `verifyConversationStorageContract` checks an adapter's `listTurnFacts()` against `readTurn`, inside a rolled-back write too with `runtime: true`. The shared pagination exports `CONVERSATION_LOG_PAGE_ROLES`, `conversationLogPageWindow()` and `conversationLogPageTurns()`, which `conversationLogPage()` composes.
- An API engine reply's claim that the unsupported-claims check names is judged again on the passages of the reply's own action results that best match it, read in full, so a fact the reply passes on from a record it read, even in its own words, no longer sends it back (`@jskit-ai/agent`'s `unsupportedClaims` with `transcript`; jskit-ai#495).
- An API engine reply that a check sends back (raw markup, stopping short or an unsupported claim) is replaced on screen by its redo instead of staying beside it. The reply's answer had already streamed as `reply-N`; the redo published its messages under later ids, so the runtime kept `reply-N` as progress once the redo answered, and the person saw two answers, a little different (CompAS, jskit-ai#495). The redo's first message, the progress of a step that calls actions or its answer, is now published under the sent-back answer's id, and the runtime replaces that text where it is; the saved turn no longer keeps it. A reply that streamed no answer before a check sent it back, and ordinary progress next to actions, are unchanged. The claims check also gets the reply's transcript, so a claim the reply's own action results hold word for word (an email saying "We forwarded this to OCEAN EMERALD at 19:03", repeated) is a reported fact, not a claim (`@jskit-ai/agent`'s `unsupportedClaims`).
- An accepted message send answers with the conversation route's receipt whichever reply settles it first. When the message's transcript turn, or an `accept()` of the message delivery, came before the route's answer (a busy server answers late), the send answered `{ ok: true }` alone, so a caller reading `status` found none; it now answers `{ ok: true, status: "accepted", messageId }`, with the turn's `turnId` when its transcript turn settled it, as it does when the HTTP request fails after the message was accepted. A route's own answer is still returned as it came.
- `assistantContract`'s chat body (`chatStream`) takes an optional `pageContext`, the page the person has open: `path` (at most 2048 characters), `title` (at most 200) and up to 10 `records`, each `type` and `id` (at most 64 each, required) with an optional `label` (at most 200). Any other field, and any value past its limit, is refused with a field error naming it. Without it the body is as before. `createConversationRuntime` takes `apiTurnNote({ context })`, a server-owned function beside `apiHistory`: the text it returns for an API turn's context goes before that turn's message to the model alone and is never saved, so no later turn reads it; `""` adds nothing, and anything but a string fails the turn. `test/assistantResource.test.js` proves the limits and the refused fields.
- A message the person sends while a Claude or Codex turn works now gets the agent's answer to it as a reply, an assistant message, instead of commentary, which a chat that shows commentary as progress folded away ("Show all 14 progress updates") so the question looked unanswered. Claude Code reads such a message only after its running tool call returns (its replay arrives while an earlier input of the loop has begun and has no result yet), answers it and works on, often with a tool call in the same API message. The native Claude turn now owes that message a reply: the first text Claude writes after reading it, streamed or in one frame, is an assistant message with that input's `userId`, even when a tool call follows it. Codex records a message steered into its running turn as a `userMessage` item of that turn, one completed after the turn's first item, and answers it in its next agent message, which is written with `writeConversationAssistantMessage` instead of `writeConversationCommentaryMessage` (published, as before, as `codex-app-server-commentary`). A `commentary` one is written as it completes. One without a phase is written once the next item that is not an agent message shows work follows it; when it ends the turn it is the turn's final answer, saved once from Codex's history as before. The phase is the model provider's, not the Codex version's: Codex passes on the phase the model's response carries, and the curated DeepSeek and GLM providers and custom endpoints carry none, so phase-less agent messages are ordinary in a shipped Vibe64. Narration after the reply stays commentary, as do text in a Claude loop the message starts itself after the running loop's result, a Codex turn's own opening message and a final answer. A transcript turn closes at its reply, so the progress after it, and the turn's final answer, go to turns of their own. A note the host steers into a working turn (a message that is not the person's) also gets its answer as a reply. Claude's saved history reads the same way, so the answer does not fold back after a restart: `readClaudeHistory`, which delivery recovery (`inspectDelivery` after an editor restart), a Claude conversation's `read` and its delivery inspection read, makes the first text after an authored message an assistant message, even with a tool call in its API message, when the API message before that authored message called a tool and no interrupt marker followed it (Claude was working through tool calls and read the message at its next step).
- A long (over 320 characters) or multi-line Codex agent message without a phase, followed by more work in its turn, is now saved as commentary. It was never saved: the live writer dropped such text, since it could be the turn's final answer, which is saved from Codex's history at the turn's end, and a message work follows is not, so the text was lost once the live stream was cleared. A phase-less agent message too long or multi-line to show at once, a phase-less reply to a steered message, and any phase-less agent message after one of those, now wait for the turn's next item: one that is not an agent message (a tool call, reasoning, a user message) writes them in order, in full; the turn's end leaves them to its final answer. A short one with nothing waiting is still written as it completes. A turn the person runs in Codex's terminal is unchanged: its agent messages are mirrored in full.
- A starting Codex app-server whose socket exists but refuses or drops its first connection (bound and not yet listening, a window a busy host stretches) is probed again every 100 ms until it answers or its ready timeout (60 s) passes. The start probed it once and failed at once with `codex_app_server_ready_timeout` ("did not become ready"), throwing away the rest of the 60 seconds; the wait is `waitForCodexAppServerEndpoint` in `codexRuntime.js`.
- `createMcpToolServer({ catalog, serverInfo, pageSize })` answers MCP JSON-RPC messages from a service tool catalogue for the person in the context it is given, and `MCP_TOOL_CATALOG_OPTIONS` builds that catalogue: every automation action a person may run is a tool of its own, with no discovery tools, `tools/list` pages 50 at a time by an opaque cursor, and a call's refusal answers as a tool error (`isError: true`) while a tool the person may not run is unknown to them. Each tool's annotations come from three hints, frozen on every catalogue entry as `hints: { readOnly, destructive, sendsOutside }`: a `query` is read-only, and a command says more with `extensions.assistant.destructive` or `sendsOutside` (any value but a boolean stops the catalogue, naming the action). `createServiceToolCatalog` takes `includeActionsWithoutOutput`: an action without an output schema becomes a tool whose result passes through as it ran, held to the surface's result size. The in-app assistant's catalogue is unchanged.
- A Codex Helper start that fails or is refused leaves none of the Helper's files in its runtime directory, as its stop leaves none: no Helper home (with the copied provider home, which can hold the provider's sign-in), workspace, log, `models.json` or `models.revision`. A managed start that fails still keeps its catalogue, which its next start reuses until the revision changes. The failed start's cleanup removed the Helper's home, workspace and log but not the catalogue the Helper catalogue change added, so a host that checks a failed Helper's runtime directory is empty found both files. A Helper refused before its launch, because its home or workspace could not be created, its provider home could not be copied or its catalogue could not be exported, removed nothing and left the copied provider home, or the one of the two directories that was created, on disk. It now removes the Helper's files, never the socket or metadata, whose owner it has not proved gone; the refusal keeps its error and code and sets `cleanupRequired` when those files could not be removed. A start also checks the runtime's socket before it changes anything in the runtime directory. A Helper start that reached a live app-server whose `runtime.json` was missing or unreadable (so `ensure` passed its socket undrained) wiped that owner's Helper home and workspace, copied the provider home and, since the Helper catalogue change, rewrote its `models.json` and `models.revision`, all before refusing with `codex_app_server_socket_owner_unverified`; that refusal now comes first and leaves the owner's files as they were. The export also runs in the Helper's home: `prepareCodexModelCatalog` takes the exporter's `cwd`, and the Helper start passes its home, so the export never reads a project's configuration from wherever the server runs. `codexModelCatalogPaths(runtimeDir)` names both files for the export, the context-window read and the cleanup.
- A Codex Helper app-server starts with an exported model catalogue, as a managed one does, instead of none. Without one, Codex's model manager fetched the provider's model list (chatgpt.com for OpenAI) before each Helper `turn/start` and `thread/resume`, which inside a private network stalled each request for 5 seconds. A Helper has no leader process, so its start exports the binary's bundled definitions (which fetch nothing) with a copied provider home's rows, in the Helper's own home and environment, and passes them last as `-c model_catalog_json=...`; a Helper whose export fails is refused with `codex_helper_runtime_start_failed` before it is launched. `prepareCodexModelCatalog` takes the exporter's `env`.
- The Codex history adapter survives a peer that resets a WebSocket upgrade. It answers an upgrade (the built-in OpenAI provider's first attempt) with `426 Upgrade Required`, on a socket Node hands over without its own error listener, and it attached none: a reset before or while the 426 was written was an unhandled `'error'`, which ended the process that runs the adapter, the Codex app-server's leader. The upgrade's socket now has an error listener before anything is written to it, and an error destroys it; the adapter goes on serving.
- A native process's identity check that cannot read the host's process table now refuses, and says why, wherever it had let a process through. On Linux, a process whose `/proc/<pid>/environ` read failed for any reason but its having gone was marked unreadable, and outside the leader's process group that left it out of the scan: a runtime process in a group of its own whose read failed with `EMFILE` went unsignalled, and `stop()` proved an exit while it ran. That read now throws for anything but having gone (`ENOENT`, `ESRCH`, left out) or belonging to another user (`EACCES`, `EPERM`, kept as unreadable: in a group of the runtime it makes the inspection ambiguous; outside it is not the runtime's, as every process on a host shared by several users is), and the inspection is `ambiguous` with `processTableError`, the error that kept the table from being read; `stop()` returns it beside `processExitVerified: false`. A Codex app-server whose table could not be read was `suspect` and reused unchecked; its runtime status is now `unverified` (`CODEX_APP_SERVER_RUNTIME_STATUS.UNVERIFIED`), neither reused nor replaced, and `ensure` fails with `<errorPrefix>codex_app_server_process_identity_unreadable` (retryable), naming the error. A group whose table was read but whose members are still settling stays `suspect` and reused, as hosts rely on. A replacement refused because the earlier app-server's exit could not be proved names the unreadable table too, and `capture()` names the stat or `ps` read that failed.
- A Claude or OpenCode turn whose answer arrives after the server's shutdown has begun is recorded completed on the next server, through the host's completed checkpoint, instead of interrupted. Such a turn is left to the next server like one the shutdown stops, so that no checkpoint (a Git snapshot, say) runs during shutdown, and that server called it interrupted however it had ended: a host that resumes interrupted turns resumed one whose answer was complete and saved. The next server now reads the provider's own history once the turn's process is gone. Claude's session file must end with the turn's answer (`stop_reason` `"end_turn"`; Claude Code 2.1.331 saves no result frame and saves the answer before it reports the result), following the turn's latest prompt, with no input queued after it, no API error or unfinished goal, and an end reported for every background task the turn started. OpenCode's history must end with the run's answer, completed with finish `"stop"`, without an error and with text. A history that is unreadable, ends mid-frame or lacks that answer leaves the turn interrupted, as before. A temporary OpenCode conversation's read reports that run `completed` and passes `{ outcome }` to the host's `stoppedByShutdown.ended`. Codex already completed such a turn from Codex's thread.
- A host's refusal of one application tool call no longer ends the turn. A bound conversation's `applicationTools.prepareContext` checks, before each call, that the person the turn runs for may still act; when it refused with a 4xx error (a host that had not given a turn it sent on a person's behalf that person's authority refused each of its calls), the call's error ended the turn, which a Claude conversation reports as interrupted, mid-work. That refusal now comes back to the model as the call's error, `{ ok: false, error: { code, message, status } }`, as an action's own refusal does: the call is recorded `not-executed` with it, nothing runs, and the turn goes on. A replay of a recorded call is refused the same way and keeps its recorded result. A stale message (`conversation_application_tool_message_stale`, `conversation_native_completion_message_stale`), a stopped turn and any other failure, a plain `Error` among them, still end the turn. `createConversationTools()` takes `contextRefusalsAreResults` (default `false`), which the conversation runtime sets for a bound conversation's tools.

- A native process's identity check on Linux no longer reports a running process group as exited when some other process on the host is reaped while `/proc` is being listed. `/proc` lists a process being reaped mid-listing without an entry type; a listing asked for entry types, as the scan's was, then `lstat`s that entry, and once the process has gone the whole listing rejects with `ENOENT`. The scan read that as no processes at all: an owned group whose processes were all running inspected as `mismatch`, `stop()` returned `processExitVerified: true` and `stopped: false` without signalling it, and a Codex app-server's status check could read a live runtime as exited. The scan now lists `/proc` by name. A process table that cannot be listed, or a process whose stat cannot be read for any reason but having gone (`ENOENT`, `ESRCH`) or being hidden from this user by `hidepid` (`EACCES`, `EPERM`), now makes the inspection `ambiguous`, as a failed `ps` already did on macOS, and an ambiguous inspection never proves an exit.

- Closing a Codex session, or a project, now ends only after the observation stops of its providers have finished. An observation stop starts from a failure nothing awaits: a notification the queue could not save, for example. Its last step saves the session's stopped work under the session's lock, but the close stopped the session's providers and returned without waiting for it. A host that removed or moved the session right after the close then raced those writes, and a recursive removal of the session's folder could fail with `ENOTEMPTY` on its lock folder. `releaseSession` now waits for its session's stops after draining the notification queue, including any stop those writes start. `stopProvidersForProject` waits for the stops of the sessions it stops. A stop that fails is still reported as `stopFailed`, and the close goes on after it.
- A Codex conversation no longer fails to start on a busy host because its app-server took longer to answer than the conversation's admission deadline. The common runtime's Codex driver passed `limits.admissionTimeoutMs` as the app-server's start deadline, so a host that set a short admission deadline (2 seconds, say, to notice a lost acknowledgement soon) also gave each start that long, and a start slowed by the host's load failed with `codex_app_server_ready_timeout` ("Codex app-server did not become ready at …"). The start now has its own 30-second bound, as OpenCode's has, and `admissionTimeoutMs` bounds only the requests that admit a message.
- An OpenCode message no longer fails with `TimeoutError: The operation was aborted due to timeout` when the shared OpenCode server answers its health probe in more than a second. Before each message's preparation, and when a conversation checks that its native session is ready, the runtime probed the running server with a fixed one-second deadline and failed the message when a busy host answered later. Each probe now waits up to the readiness bound a starting server has (`OPENCODE_READY_TIMEOUT_MS`, 30 seconds), so only a hung server fails it; `createOpenCodeSharedRuntime` takes `healthTimeoutMs` to set another. A refused connection still replaces the stopped server at once, and a probe that times out still keeps every other conversation on the server.
- A native process's identity check on Linux reads `/proc` 32 processes at a time instead of one at a time. Every process is still read, since a runtime's processes can leave its process group, but each of a scan's two reads per process had waited behind the host's other file work: on a busy desktop a scan took a third of a second, and stopping and settling a Codex app-server scans several times.
- An application tool's failure takes the status the HTTP layer answers with (`resolveApiErrorStatus` from `@jskit-ai/kernel/server/runtime/errors`), so a refusal json-rest-api throws without a status, such as a `REST_API_VALIDATION` "Foreign key fields cannot be set directly in attributes", reaches the model as a 422 with its message, as a person reads it, instead of "Tool call failed." with status 500, which also ended the turn as an operation whose outcome is unknown. A json-rest-api resource that is missing, forbidden or in conflict answers 404, 403 or 409 with its message and code, as over HTTP. A refusal json-rest-api wraps in a `RestApiWriteError`, which copies its message, code, status and details, reads as the refusal itself, field errors included. An internal failure, `REST_API_TEMPORAL_DATA_INVALID` among them, still reads only "Tool call failed.".
- A refusal json-rest-api raises itself reaches the model with its status and code but the message "Tool call failed.", no longer json-rest-api's own text: those sentences are for the code that called it, and name internal resource types and record ids ("Cannot create relationship to non-existent <type> with id <id>", "Resource not found", "Foreign key fields cannot be set directly in attributes"), while the model relays a tool's failure to people. The message is a refusal's own only when the application raised it with its status (an `AppError`, a `DomainValidationError`, an action's input check or permission refusal), as the failure itself or inside json-rest-api's `RestApiWriteError`, field errors included as before. An error that copies a json-rest-api error's message (the resource runtime's 400 for an invalid sparse fieldset) and a database error json-rest-api wraps in a conflict read as json-rest-api's. An application that wants a person to read why a write was refused raises its own refusal before the write, in its own words.
- A validation error an action throws as it runs, such as `createValidationError({ parcels: "..." })` or a `DomainValidationError` with field errors, now reaches the model with its field errors, as a refusal by the action's input check already did: the tool result's message is the error's own followed by each field error (`Validation failed. parcels: The parcel weights add up to 12 kg, not the 15 kg recorded.`) instead of only `Validation failed.`, so the AI can tell the person what to fix. The catalogue recognises a validation error as the HTTP layer does, by the field errors a refusal carries (`errorFieldErrors` from `@jskit-ai/kernel/shared/validators`), so the model reads the field errors a person would see on screen. An internal failure still reads only `Tool call failed.`, and any other refusal, a permission or not-found refusal among them, still gives only its message and code, never its details. An unsaved action's refusal, like its result, stays in the live reply.
- An action may declare `extensions.assistant.unsaved: true` for a tool whose call must not outlive the reply, such as listing the anonymous surveys open to a person. Its call (name, arguments) and result reach the model only within the live turn: no reservation or result is saved, no `tool` event is published, `metadata.applicationTools` leaves it out, the kernel writes no `action.execution` line, and a later turn never reads it. No placeholder marks where it ran; instead the tool's description carries a fixed note that its call and result are kept only for this reply. A step that only ran unsaved tools takes no `reply-N` number, a lost outcome ends the turn with the generic `assistant.turn.requestIncomplete` error, and a reply offering one sends `store: false` to OpenAI's and xAI's Responses APIs. The catalogue's descriptors carry `unsaved`, so an app test can assert it. `resolveToolSet(context, { offerUnsaved, unsavedRefusal })` offers unsaved tools only to a caller that keeps them (`offerUnsaved: true`), only as direct tools (ahead of `alwaysAvailable` actions beside discovery, within the same eight), never through discovery, and lists the actions it holds back in the tool set's `withheld` with a plain reason. Each driver declares `unsavedToolsRefusal`: empty for the API engine; Claude, Codex and OpenCode, which save every tool call in their own history, refuse with their reason. `createConversationTools()` takes `offerUnsaved` and `unsavedRefusal`, and refuses a supplied tool set that offers an unsaved tool without `offerUnsaved`. A malformed `unsaved` (anything but `true` or `false`) stops the catalogue with an error naming the action, instead of leaving the action out.
- A message to a Claude conversation whose previous Claude process stopped during a background command no longer fails with "Claude has no active turn for this message." (`conversation_steer_turn_finished`). The resumed Claude reports that command as stopped, with a result, while the message's turn is being prepared, and that result ended the turn before the message was written. That exact pre-write rejection now admits the same message once more, as a goal command's already did; a second such rejection still fails, unsent.
- A Claude goal that Claude pauses or blocks through its own goal tool, or that its host pauses or blocks while Claude is idle, now has Claude's goal checker stood down at once, with `/goal clear` on the process still running (Claude's own turn is interrupted first), instead of the next time Claude starts. Claude's "Goal cleared" record then sits beside that Pause in its history rather than just above the person's next message, where a model read the goal as gone and would not resume it when asked. Without a running process, during another turn, or when that clear fails, the next start clears the checker as before; a start whose history shows no goal sends no second `/goal clear`.
- The Claude engine lists the application's MCP tools as always loaded (`_meta["anthropic/alwaysLoad"]`), so Claude calls them directly instead of first searching for them with ToolSearch.
- `AssistantGoalControl` shows when a host continues a goal waiting at its AI account's usage limit by itself. A goal state's `goal` may carry `resumesAt` (epoch seconds): the time the host continues it, once the limit has reset. A `usageLimited` goal with `resumesAt` (and not `outOfCredit`) reads **Goal waits: usage limit** on the chip, with the orange waiting light, and its details say "The goal continues by itself at 05:01, once the limit has reset; choose Resume goal to try sooner." (with the day when that is not today); Pause, Resume and Cancel stay offered. Without `resumesAt` it reads as before, **Goal paused: usage limit** with the reset time and "does not continue by itself", and out of credit never shows a continuation time. New texts `jskit.assistant.goal.usageLimitedResumes` and `jskit.assistant.goal.usageLimitedResumesHint`; the goal state's type documents `resetsAt`, `outOfCredit` and `resumesAt`.
- New `latestAssistantQuestionsAwaitingUserReply(conversationLog, { lookback = 10 })` (from `/shared/conversation`) finds the questions the AI is still waiting for an answer to when it added a short message after them, such as "No files have changed. I'll build it once you've answered those three." `latestAssistantMessageAwaitingUserReply` returns only that last message, so a question form fed by it disappeared. The new helper starts where that one does, at the AI's newest completed reply (nothing while it is in progress, nothing after the person's latest message), reads back over that reply and the AI's earlier replies and commentary since the person's latest message, at most `lookback` of them (thinking does not count), and returns the text of the newest one with numbered questions or answer choices, or "". Questions the AI wrote before a tool call are saved as commentary, so they count. `latestAssistantMessageAwaitingUserReply` is unchanged and now reads the same walk.
- A message lost on its way to an OpenCode conversation bound to its host no longer makes every later message fail as unconfirmed (`conversation_delivery_uncertain`, or the host's own changeover code). When the host's prepared-message inspection proves that the prompt never arrived (`admission: "not-admitted"`, for example a prompt absent from complete native history whose receiving server was replaced), the OpenCode driver passes that proof to the runtime as `notAdmitted`, as the Claude driver does, instead of dropping it so that the runtime read it as unknown. `inspectDelivery({ messageId })` then reports the message `not-sent`, the conversation is ready again and the next message is sent; the lost prompt is never sent again. An inspection that answers `unknown` stays unknown.
- A Claude conversation keeps working when a Stop, a crashed Claude process or the next message arrives while Claude's previous turn still waits on its host (publishing, saving, storing an admission). The shared Claude turn now gives each native frame a lease on its turn: a Stop, a reset or the next turn's start supersedes it, and a superseded frame ends at that wait before it reads, changes or publishes anything of the turn that replaced it. Such a frame used to fail with "Cannot read properties of null (reading 'status')", publish the old turn's message, phase or diagnostic into the next turn, or complete the next turn with the old turn's result; a finished turn's goal refresh now resolves that turn's own completion. A steer to the same turn still lands, and a frame decides from the state it finds after each wait. A message being prepared for a turn that a Stop or the next message replaces meanwhile is no longer written to the stopped Claude, and its failure no longer stops the Claude that replaced it: it fails as not sent (`conversation_claude_turn_superseded`).
- A message lost with a failed Claude process no longer makes every later message fail as unconfirmed (`conversation_delivery_uncertain`, or the host's own changeover code). When the next message checks the earlier attempt, a Claude history without it and no live process that it was written to prove that it never arrived (`not-admitted`), and the conversation runtime now passes that proof to the changeover instead of reading every answer but `accepted` as unknown. A message Claude did record is accepted and never sent again, a prompt whose pipe write failed is reported `delivery: "not-sent"`, and a prompt written to a process still running stays unknown until that process settles it. The server records which process it wrote each prompt to, so a prompt it has no record of was written, if at all, by an earlier server, and only that server's Claude can still record it while its exit is unproven: a conversation already holding such an attempt clears it with its next message.
- A Claude goal's running time no longer counts the time a server was stopped mid-turn. When Claude starts again after a request that was cut off, it saves a "No response requested." placeholder just before the goal continues, and the history reader counted the wait up to that placeholder as work: a restart in the middle of a turn added the whole downtime to the goal's clock. The wait before that placeholder now counts like the wait before an authored message; the cut-off request's unsaved part is not counted.
- `AssistantGoalControl`'s chip says why a goal stopped in a few words, so it no longer runs across the message box: a goal stopped at its AI account's usage limit reads **Goal paused: usage limit**, or **Goal paused: no credit** when it is out of credit, with the orange paused light, instead of "Waiting: AI usage limit, resets at Wed 09:00" or "Out of credit: top up or switch AI account". Its details say what happened, when the limit resets and what to do. `jskit.assistant.goal.usageLimitedUntil` is replaced by `jskit.assistant.goal.usageLimitedUntilHint`, and `jskit.assistant.goal.outOfCreditHint` is new; `usageLimited`, `outOfCredit` and `usageLimitedHint` are reworded.
- The Claude engine keeps an application tool result within its tool set's raised `maxToolResultBytes` whole. Claude Code saves an MCP tool result past 50,000 characters, or past its MCP output token cap, to a file and shows the model only a preview, which a tool-free conversation cannot read: a 128 KiB result reached the model as its first 2 KB. A tool set whose result limit is above the default 48 KiB now starts Claude with `MAX_MCP_OUTPUT_TOKENS` at that limit plus 1 KiB, and its application tools declare that many characters as their `anthropic/maxResultSizeChars` (Claude Code allows at most 500,000); a character and a token each cover at least one byte of the result. At the default limit Claude keeps its own. `createClaudeCodeProcess` takes `maximumToolResultBytes`, and conversation tools give engines `maximumResultBytes` beside `maximumArgumentBytes`.
- A hand-written tool catalogue whose tool sets carry no `limits` keeps the default limits (32 KiB of arguments, 48 KiB of result) instead of every turn with its tools failing with "Cannot read properties of undefined (reading 'maxToolArgumentBytes')". `createServiceToolCatalog`'s module exports `DEFAULT_MAX_TOOL_ARGUMENT_BYTES` and `DEFAULT_MAX_TOOL_RESULT_BYTES`.
- Each tool set `createServiceToolCatalog` resolves carries its catalogue's `limits` (`maxToolArgumentBytes` and `maxToolResultBytes`), and an application conversation's tools hold calls to that tool set's `maxToolArgumentBytes` and give engines that value as `maximumArgumentBytes`, instead of reading the catalogue's own `limits`. A catalogue that resolves each surface's tool set from a catalogue of its own, as `@jskit-ai/assistant-runtime`'s does, now has each surface's argument limit enforced; its result limit already was, by that surface's catalogue. **Breaking** for a hand-written tool catalogue passed as `toolCatalog`: its `resolveToolSet` returns `limits: { maxToolArgumentBytes }` with its tools.
- A Claude goal keeps its identity when Claude compacts its context. Claude re-attaches the unfinished goal with a `goal_status` sentinel that no `/goal` command follows, and the history read it as a new start, so the goal's `createdAt` and id moved and a host's restart recovery refused it as a changed goal. Only a sentinel that its own authored `/goal` command names as parent starts the goal again; a re-attached one keeps `createdAt`, the id and `goalCommandId`.
- A Claude goal carries `timeUsedSeconds`, the time Claude spent working on it, current as of its `updatedAt`, as a Codex goal does: the time up to each history frame Claude saved itself, never the wait before a message the person or the host sent (between turns, while paused, or across a restart), with file order winning over timestamps that run slightly backwards. Resume, restart recovery and compaction carry it on; a new goal starts from zero. It replaces `startedAt` (0.2.44), whose wall-clock time counted idle, paused and restart time.
- `AssistantGoalControl` looks running (red flashing light, clock beside it) only while the conversation works on an active goal. An active goal with nothing working on it says **Goal not running**, with no red light and no clock, and its details say the next message continues it, beside any error. Its clock is the goal's running time (`elapsedSeconds` as of `sampledAt`), counting on only while running, from the later of the sample and the turn start the control saw; a goal without a running time shows none, and the wall-clock fallback and `jskit.assistant.goal.elapsedSinceStart` are removed.
- The goal menu is 360 pixels wide, or the screen's width less the menu's 12-pixel margins on a narrower phone (the menu's `width` and `max-width`), so the new-goal objective box fills it instead of shrinking to its label.
- `assistantConversationListItemOutputValidator` (from `@jskit-ai/assistant-core/shared`) is one conversation of `assistantContract`'s `conversationsList`, the record without its `metadata`; the contract's list output is built from it, and `@jskit-ai/assistant-runtime`'s conversations list route serializes its items with it.
- `createConversationStorage`'s `write` saves nothing when its callback called no write method: the adapter's `writeRecord` does not run, so file storage no longer rewrites and flushes the whole conversation file, or creates an empty one for a missing conversation, when a write only looked (a delivery check, a message already saved), and the saved record stays cached.
- Checking or recovering one message's delivery (`inspectDelivery`, and a send that finds its message already saved) finds that message's turn by its id instead of reading and cloning every turn of the conversation to find it.
- With completed envelopes, a streamed turn's saved completed-envelope marker is read once per turn instead of once per delta: the marker is written with the turn's authored message and never changes, and a reply's hundreds of deltas each opened a storage read. A turn not saved yet is read again until it is.
- **Breaking.** `assistantContract`'s `conversationsList` items have no `metadata`: a list shows a conversation's title, status and times, and the runtime metadata, which held the system prompt, every tool's schema and a note per message ever written, made each history page grow with every message. `conversationMessagesList` still answers the conversation with its metadata. Upgrading: a client that read `metadata` from a list item reads it from the conversation's messages read.
- A conversation handle's `wait(query)` takes the query `read(query)` does, and `wait({ turnId })` answers only that turn (an empty `conversationLog` when it has no messages, or is a hidden completed-envelope turn), reading that turn and the latest one instead of reading and cloning every turn of the conversation.
- The API driver gives `runLoop` its model's own turn limits (`turnLimits`), so inside one long turn old action results give way before a smaller model's window overflows; they waited for the default limits, sized for a million-token window.
- A Bash command that Claude steering moves to the background keeps its own time limit: its `timeout`, or Claude's two-minute default, counted from when it started. Moved by the `background_tasks` control (Ctrl+B) so a person's message reaches Claude, the command used to lose that limit, so a wait loop that never ended held the turn in its background phase (and the host's Save behind it) until it failed half an hour later. When its limit passes, the shared Claude turn stops its task with the `stop_task` control and publishes the `steered_command_limit` diagnostic (`steered_command_stop_failed` when Claude refuses it); Claude answers the task notification and the turn settles as after a foreground timeout. Commands Claude starts with `run_in_background`, and subagents, keep running as before.
- Claude's model list is kept once per account in the server process instead of once per account-query owner, as plan usage already is: an owner the host creates again (a restarted service, a reopened project) answers `readCatalogue` from the list another owner read, without starting a tool-free Claude, while the account's credentials and Claude Code are unchanged. A credentials change (sign-in, sign-out, token refresh) or a Claude Code update still reads it again, and an owner's `invalidate()` drops the list of every account it used, for every owner.
- Test fixture only: the responsive assistant fixture's avatar is drawn in the theme's `primary` and `on-primary` roles instead of a raw `#6750a4` and `white`, so it follows the dark scheme like the rest of the conversation. A package test runs `jskit check m3`'s raw-colour rule over the fixture, which the check itself skips with every `fixtures/` folder.
- The assistant settings resource (`assistantConfigResource`) has a required boolean `canUpdate` attribute: whether the signed-in person may change the settings, as the server decides (`@jskit-ai/assistant-runtime`'s settings pane shows Save only when it is true).
- **Breaking (data-access redesign).** The assistant operations are API contracts: `assistantContract` and `assistantConfigContract` (view and patch, the two its routes serve), which replace `assistantResource` and `assistantConfigResource`.
- The OpenAI SDK loads with an OpenAI-compatible client's first completion instead of with the server, so a boot of an app with the assistant loads 154 fewer modules (0.13 s on their own).
- A subscriber hears a streamed delta (an in-progress message) on an authorization under a second old instead of authorizing again for each one: every delta used to wait for one `authorize` call per subscriber before the stream continued (one SELECT each in `@jskit-ai/assistant-runtime`), so a 200-delta reply to one open page cost about 200 reads and now costs as many as a 10-delta one. Every other event (admission, phase, saved message, settlement) still authorizes again, and a revoked subscriber stops hearing the turn within a second.
- The conversation's remaining boxes are Material 3 tonal containers instead of outlines, visual only: queued and sent attachments and the questions are `surface-container-high`, code blocks and inline code `surface-container-highest`, tables and details `surface-container-low` (a table keeps `outline-variant` row dividers), question numbers `secondary-container` badges, and the model menu a `surface-container` surface at elevation level 2 with `outline-variant` dividers. The composer stays Material 3's outlined text field, the only outline left.
- `AssistantSettingsFormCard` takes a `formId`: its form gets that id and the card draws no Save button of its own, so the page's app bar can carry Save as a submit button for the form (`type="submit" form="<formId>"`), as a Material 3 settings pane does. Without one, the card keeps its Save; a person who may not save still sees the read-only note.
- Material 3 containers in the conversation, visual only: the transcript area is no longer outlined (its bubbles are the only containers, and the welcome bubble is a tonal fill without an outline), the composer is Material 3's outlined text field (4dp corners, the `outline` role, a 2dp primary outline on focus, 16dp side padding) with Send and the other actions 12dp from it (8dp when compact), and `AssistantSettingsFormCard` adds no heading or divider inside the settings pane that titles it: its subtitle is the card's first line and its title names the section for assistive technology.
- The avatar's Show and Minimise buttons set no fixed size: they are 40dp icon buttons with material-web's 48dp touch target, so `jskit check m3` passes on `AssistantConversationElement`. The collapsed Show button is 40dp wide like Minimise, no longer 44dp.
- The goal menu closes when Cancel succeeds, as it does after Start; Pause and Resume keep it open.
- `AssistantConversationElement` has an `avatar-thumbnail` slot, with the `{ size, height }` scope of the other avatar slots: while the avatar is hidden, the **Show avatar** button draws its content instead of the anonymous account icon, such as a still miniature of the avatar, clipped to the button's round 32-pixel disc. The button keeps its label, title and 44-pixel target, and shows the icon as before without the slot.
- A delivered Codex turn is held as not yet started only until Codex reports it: a `turn/started` that arrives before the `turn/start` answer counts, and a thread read listing exactly that turn as completed or failed settles a turn whose notifications were missed, so its answer is no longer kept waiting for a notification that never comes.
- The API driver's state note, which carries the current time, follows the conversation as its last message instead of ending the system prompt, so the provider's prompt cache keeps the whole history from one turn to the next instead of charging it uncached on each turn's first model call (`@jskit-ai/agent` `runLoop`).
- The assistant settings card is an elevated Material 3 card without a border, and the long-text preview's table alignment no longer needs `!important`.
- Icons are Material Symbols `$aliases` (from `@jskit-ai/material-web`) instead of `@mdi/js` paths, and text uses Vuetify 4's Material 3 type classes (`text-body-large`, `text-title-medium`, ...) instead of Material 2 ones, which Vuetify 4 no longer styles. Upgrading: see the guide's [Move an app to the Material 3 defaults](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/material-3-migration).
- Assistant failures that reach a person translate: 63 more undotted codes render from `jskit.errors.<code>`, and 98 sentences that share a code with others, or are sent without one, carry a `messageCode` (`assistant.claude.*`, `assistant.codex.*`, `assistant.opencode.*`, `assistant.conversation.*`, `assistant.turn.*`). The English messages are unchanged.
- The OpenCode version mismatch, Claude control-request timeout and unreadable saved Claude conversation errors carry `params` for their catalog English.
- The assistant settings resource sends its system prompt field messages in the coded `{ code, message, params }` form.

- Custom model endpoints: `customAiProvider({ engineId, baseUrl, model, contextWindow })` (with `CUSTOM_AI_PROVIDER_ID`, `CUSTOM_AI_MINIMUM_CONTEXT`, `CUSTOM_AI_PLACEHOLDER_TOKEN` and `connectionAiProvider`) in `shared/native-providers` describes a model server the host's user runs, such as Ollama, LM Studio, `llama-server` or vLLM, in the native provider shape, so Codex, Claude Code and the Colleague drivers connect to it. Codex gets no bearer token without a key, no freeform `apply_patch` and no parallel tool calls; Claude Code always gets a token (the key, or `local`) so a saved claude.ai login never reaches the endpoint, its model in every slot and an output limit of a quarter of the context. The Codex history adapter routes `custom~<base64url(baseUrl)>` to plain `http(s)` upstreams only and ends a turn whose server is down with `assistant_custom_endpoint_unreachable`. `readCodexCustomModels(codexHome)` reads a custom Codex home's catalogue.
- `server/custom-endpoint` adds `checkCustomEndpoint` (one bounded request on the engine's own API, up to 2 minutes, then Ollama's loaded context from `/api/ps`, refusing one smaller than entered), `verifyCustomEndpoint`, `readOllamaLoadedContext` and `probeCustomEndpoint` (one model-list read for health). Errors carry `custom_endpoint_*` codes and say what to fix.

### New message keys (207)

<details><summary>Key list</summary>

- `jskit.assistant.settings.systemPromptTooLong`
- `jskit.assistant.settings.systemPromptInvalid`
- `jskit.assistant.turn.invalidResponse`
- `jskit.assistant.turn.requestIncomplete`
- `jskit.assistant.conversation.contextChangedInstallingPrompt`
- `jskit.assistant.conversation.contextChangedReadingInstructions`
- `jskit.assistant.conversation.messageNotAcknowledged`
- `jskit.assistant.conversation.stopTemporaryBeforeChange`
- `jskit.assistant.conversation.toolArgumentsTooLarge`
- `jskit.assistant.conversation.toolCallLimit`
- `jskit.assistant.claude.accountChangedRefreshModels`
- `jskit.assistant.claude.accountQueryCancelled`
- `jskit.assistant.claude.accountQueryCleanupUnconfirmed`
- `jskit.assistant.claude.answerInterrupted`
- `jskit.assistant.claude.chooseConnectedModel`
- `jskit.assistant.claude.closedOrWorking`
- `jskit.assistant.claude.connectionClosed`
- `jskit.assistant.claude.connectionWasClosed`
- `jskit.assistant.claude.controlNeedsTerminal`
- `jskit.assistant.claude.eventConnectionEnded`
- `jskit.assistant.claude.exitedUnexpectedly`
- `jskit.assistant.claude.modelUnsupported`
- `jskit.assistant.claude.noTurnToSteer`
- `jskit.assistant.claude.otherHostConfiguration`
- `jskit.assistant.claude.reasoningEffortUnsupported`
- `jskit.assistant.claude.reconnecting`
- `jskit.assistant.claude.sendNowUnsupported`
- `jskit.assistant.claude.signInRequired`
- `jskit.assistant.claude.stopBeforeReset`
- `jskit.assistant.claude.toolCallLimit`
- `jskit.assistant.claude.turnStillWorking`
- `jskit.assistant.claude.workEnded`
- `jskit.assistant.claude.outputTooLarge`
- `jskit.assistant.codex.accountChangedSendAgain`
- `jskit.assistant.codex.accountUnavailable`
- `jskit.assistant.codex.assistantChangedRefresh`
- `jskit.assistant.codex.authChangedReopen`
- `jskit.assistant.codex.authModeUnsupported`
- `jskit.assistant.codex.authRecordInvalid`
- `jskit.assistant.codex.authRecordTooLarge`
- `jskit.assistant.codex.authRecordUnreadable`
- `jskit.assistant.codex.authorizedSettingsRequired`
- `jskit.assistant.codex.connectionClosedBeforeSettings`
- `jskit.assistant.codex.connectionUnverified`
- `jskit.assistant.codex.credentialsUnreadable`
- `jskit.assistant.codex.ephemeralInstructionsFixed`
- `jskit.assistant.codex.goalPauseUnconfirmed`
- `jskit.assistant.codex.goalsAreControls`
- `jskit.assistant.codex.helperAccessTokenStale`
- `jskit.assistant.codex.helperAccountActivationFailed`
- `jskit.assistant.codex.helperAccountChanged`
- `jskit.assistant.codex.helperAccountChangedBeforeRun`
- `jskit.assistant.codex.helperAccountChangedStarting`
- `jskit.assistant.codex.helperAccountIdentityInvalid`
- `jskit.assistant.codex.helperAuthRefreshRejected`
- `jskit.assistant.codex.helperAuthUnavailable`
- `jskit.assistant.codex.helperExecutionFailed`
- `jskit.assistant.codex.helperThreadReconnectAccount`
- `jskit.assistant.codex.historyFormatStartFresh`
- `jskit.assistant.codex.historyFormatUnsupported`
- `jskit.assistant.codex.loadedThreadsInvalid`
- `jskit.assistant.codex.modelDiscoveryUnavailable`
- `jskit.assistant.codex.modelUnsupported`
- `jskit.assistant.codex.nativeGoalChanged`
- `jskit.assistant.codex.observationLostStopUnverified`
- `jskit.assistant.codex.oldThreadUnreadable`
- `jskit.assistant.codex.otherAccount`
- `jskit.assistant.codex.otherHostConfiguration`
- `jskit.assistant.codex.otherProviderAccount`
- `jskit.assistant.codex.outputTooLarge`
- `jskit.assistant.codex.paginatedConversationHistoryMissing`
- `jskit.assistant.codex.paginatedHistoryMissing`
- `jskit.assistant.codex.reasoningEffortUnsupported`
- `jskit.assistant.codex.reconnectOpenAi`
- `jskit.assistant.codex.responseTimeout`
- `jskit.assistant.codex.signInRequired`
- `jskit.assistant.codex.stillReconnecting`
- `jskit.assistant.codex.stoppedUseResume`
- `jskit.assistant.codex.temporaryConnectionLost`
- `jskit.assistant.codex.temporaryConversationClosed`
- `jskit.assistant.codex.temporaryTurnStopped`
- `jskit.assistant.codex.threadInventoryUntrusted`
- `jskit.assistant.codex.toolEntryPointsChanged`
- `jskit.assistant.codex.turnStopUnconfirmed`
- `jskit.assistant.opencode.cleanupUnconfirmed`
- `jskit.assistant.opencode.closedOrWorking`
- `jskit.assistant.opencode.messageNotAcknowledged`
- `jskit.assistant.opencode.modelDefinitionUnavailable`
- `jskit.assistant.opencode.nativeStillWorking`
- `jskit.assistant.opencode.noTurnToSteer`
- `jskit.assistant.opencode.otherAccount`
- `jskit.assistant.opencode.otherHistoryStore`
- `jskit.assistant.opencode.otherHistoryStoreOrRuntime`
- `jskit.assistant.opencode.otherWorkingDirectory`
- `jskit.assistant.opencode.reasoningEffortUnsupported`
- `jskit.assistant.opencode.reopenTerminalToAttach`
- `jskit.assistant.opencode.savedConversationUnavailable`
- `jskit.assistant.opencode.turnFailed`
- `jskit.assistant.opencode.turnUnreadable`
- `jskit.assistant.opencode.turnNotFinished`
- `jskit.errors.conversation_claude_turn_timeout`
- `jskit.errors.conversation_claude_renewal_history_mismatch`
- `jskit.errors.conversation_claude_renewal_unrelated_history`
- `jskit.errors.conversation_claude_renewal_turn_active`
- `jskit.errors.conversation_claude_unavailable`
- `jskit.errors.conversation_claude_retained_goal_invalid`
- `jskit.errors.conversation_claude_retained_goal_conflict`
- `jskit.errors.conversation_claude_session_closing`
- `jskit.errors.conversation_claude_preparation_stopped`
- `jskit.errors.conversation_claude_terminal_turn_active`
- `jskit.errors.conversation_claude_still_working`
- `jskit.errors.conversation_claude_history_retire_busy`
- `jskit.errors.conversation_claude_message_required`
- `jskit.errors.conversation_claude_command_stopped`
- `jskit.errors.conversation_claude_context_usage_unavailable`
- `jskit.errors.conversation_claude_goal_clear_unconfirmed`
- `jskit.errors.conversation_claude_saved_state_unreadable`
- `jskit.errors.conversation_tool_not_executed`
- `jskit.errors.conversation_tool_outcome_unknown`
- `jskit.errors.conversation_unsupported`
- `jskit.errors.assistant_claude_goal_attachment_pending`
- `jskit.errors.assistant_claude_admission_unknown`
- `jskit.errors.assistant_claude_startup_exited`
- `jskit.errors.claude_stop_unconfirmed`
- `jskit.errors.claude_account_changed`
- `jskit.errors.assistant_opencode_recovery_order_unconfirmed`
- `jskit.errors.assistant_opencode_interrupt_unconfirmed`
- `jskit.errors.assistant_opencode_interrupt_timeout`
- `jskit.errors.assistant_opencode_key_verification_unavailable`
- `jskit.errors.assistant_opencode_stop_unverified`
- `jskit.errors.assistant_opencode_connection_reload_failed`
- `jskit.errors.assistant_opencode_response_too_large`
- `jskit.errors.assistant_opencode_event_too_large`
- `jskit.errors.assistant_opencode_directory_unavailable`
- `jskit.errors.assistant_opencode_catalog_invalid`
- `jskit.errors.assistant_opencode_catalog_stop_failed`
- `jskit.errors.assistant_opencode_events_timeout`
- `jskit.errors.assistant_opencode_observation_lost`
- `jskit.errors.assistant_opencode_parent_unverified`
- `jskit.errors.assistant_opencode_start_timeout`
- `jskit.errors.assistant_opencode_version_mismatch`
- `jskit.errors.assistant_opencode_zen_catalog_unavailable`
- `jskit.errors.assistant_agent_control_binding_retained`
- `jskit.errors.assistant_codex_provider_binding_retained`
- `jskit.errors.assistant_codex_provider_switch_busy`
- `jskit.errors.assistant_codex_history_request_too_large`
- `jskit.errors.assistant_codex_history_request_unreadable`
- `jskit.errors.assistant_codex_app_server_message_too_large`
- `jskit.errors.codex_reconnect_required`
- `jskit.errors.codex_provider_connection_changed`
- `jskit.errors.codex_runtime_invalidated`
- `jskit.errors.assistant_provider_fetch_missing`
- `jskit.errors.assistant_tool_arguments_invalid`
- `jskit.errors.assistant_tool_result_unserializable`
- `jskit.errors.assistant_tool_arguments_too_large`
- `jskit.errors.assistant_action_cursor_invalid`
- `jskit.errors.assistant_action_unknown`
- `jskit.errors.assistant_tool_output_invalid`
- `jskit.errors.assistant_tool_unknown`
- `jskit.errors.assistant_claude_control_timeout`
- `jskit.errors.assistant_custom_endpoint_unreachable`
- `jskit.assistant.delivery.cancelling`
- `jskit.assistant.delivery.cancelUnreachable`
- `jskit.assistant.goal.notRunning`
- `jskit.assistant.goal.notRunningHint`
- `jskit.assistant.goal.outOfCredit`
- `jskit.assistant.goal.outOfCreditHint`
- `jskit.assistant.goal.usageLimitedHint`
- `jskit.assistant.goal.usageLimitedResumes`
- `jskit.assistant.goal.usageLimitedResumesHint`
- `jskit.assistant.goal.usageLimitedUntilHint`
- `jskit.assistant.transcript.anotherPerson`
- `jskit.assistant.transcript.recommendedBecause`
- `jskit.assistant.transcript.withdrawn.draft`
- `jskit.assistant.transcript.withdrawn.markup`
- `jskit.assistant.transcript.withdrawn.rewritten`
- `jskit.assistant.transcript.withdrawn.stoppedShort`
- `jskit.assistant.transcript.withdrawn.unsupported`
- `jskit.assistant.conversation.backgroundTaskUnavailable`
- `jskit.assistant.conversation.backgroundTaskUnsupported`
- `jskit.assistant.conversation.messageCancelUnsupported`
- `jskit.assistant.conversation.messageCancelled`
- `jskit.assistant.conversation.waitForAnswerOrStop`
- `jskit.assistant.conversation.steerOtherAuthor`
- `jskit.assistant.conversation.serverStopped`
- `jskit.assistant.conversation.steerUnconfirmed`
- `jskit.assistant.conversation.rewriteEmpty`
- `jskit.assistant.conversation.stoppedBy`
- `jskit.assistant.conversation.stoppedByApplication`
- `jskit.assistant.conversation.stoppedOnClose`
- `jskit.assistant.conversation.stoppedBySomeone`
- `jskit.assistant.conversation.stoppedByMessage`
- `jskit.assistant.conversation.stoppedBySomeoneMessage`
- `jskit.assistant.conversation.stoppedByMessageAt`
- `jskit.assistant.conversation.stoppedBySomeoneMessageAt`
- `jskit.assistant.conversation.stoppedByAt`
- `jskit.assistant.conversation.stoppedBySomeoneAt`
- `jskit.assistant.conversation.stoppedByApplicationAt`
- `jskit.assistant.conversation.stoppedOnCloseAt`
- `jskit.assistant.claude.settingsChangeWhileWorking`
- `jskit.assistant.claude.backgroundTaskNotRunning`
- `jskit.assistant.claude.backgroundTaskControlUnavailable`
- `jskit.assistant.claude.backgroundTaskStopRefused`
- `jskit.assistant.codex.backgroundTaskNotRunning`
- `jskit.assistant.codex.backgroundTaskStopUnconfirmed`
- `jskit.errors.assistant_tool_result_unknown`
- `jskit.errors.assistant_tool_result_read_invalid`

</details>

### Codes (207)

Error, field-error and message codes this package now sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `assistant.settings.systemPromptTooLong` | Assistant system prompt must be at most {max} characters. |
| `assistant.settings.systemPromptInvalid` | Assistant system prompt must be valid text. |
| `assistant.turn.invalidResponse` | The assistant returned an invalid response. |
| `assistant.turn.requestIncomplete` | The assistant could not complete this request. |
| `assistant.conversation.contextChangedInstallingPrompt` | Conversation context changed while installing its system prompt. Retry before sending. |
| `assistant.conversation.contextChangedReadingInstructions` | Conversation context changed while reading instructions. Retry before sending. |
| `assistant.conversation.messageNotAcknowledged` | The engine did not acknowledge the message. |
| `assistant.conversation.stopTemporaryBeforeChange` | Stop this temporary conversation before changing its AI. |
| `assistant.conversation.toolArgumentsTooLarge` | The application tool arguments exceed their size limit. |
| `assistant.conversation.toolCallLimit` | The assistant reached the application tool-call limit for this turn. |
| `assistant.claude.accountChangedRefreshModels` | The signed-in Claude account changed. Refresh the model list. |
| `assistant.claude.accountQueryCancelled` | Claude account query was cancelled for reconnection. |
| `assistant.claude.accountQueryCleanupUnconfirmed` | Claude account query process cleanup could not be confirmed. |
| `assistant.claude.answerInterrupted` | Claude interrupted this answer. |
| `assistant.claude.chooseConnectedModel` | Choose a connected Claude Code model. |
| `assistant.claude.closedOrWorking` | This Claude conversation is closed or already working. |
| `assistant.claude.connectionClosed` | Claude connection is closed. |
| `assistant.claude.connectionWasClosed` | Claude connection was closed. |
| `assistant.claude.controlNeedsTerminal` | This control request requires the native Claude Code terminal. |
| `assistant.claude.eventConnectionEnded` | Claude event connection ended unexpectedly. |
| `assistant.claude.exitedUnexpectedly` | Claude exited unexpectedly. |
| `assistant.claude.modelUnsupported` | This exact provider/model is not supported by the Claude integration. Choose a supported model without renaming it. |
| `assistant.claude.noTurnToSteer` | Claude has no active turn to steer. |
| `assistant.claude.otherHostConfiguration` | This Claude conversation belongs to another working directory or credential home. Restore its original host configuration. |
| `assistant.claude.reasoningEffortUnsupported` | The selected Claude model does not support this reasoning effort. |
| `assistant.claude.reconnecting` | Claude is reconnecting. |
| `assistant.claude.sendNowUnsupported` | This Claude version does not support targeted Send now. |
| `assistant.claude.signInRequired` | Sign in with claude auth login before using this conversation. |
| `assistant.claude.stopBeforeReset` | Stop Claude before resetting its turn view. |
| `assistant.claude.toolCallLimit` | Claude exceeded the application tool-call limit. |
| `assistant.claude.turnStillWorking` | This Claude turn is still working. |
| `assistant.claude.workEnded` | Claude work ended. |
| `assistant.claude.outputTooLarge` | Claude output exceeded its size limit. |
| `assistant.codex.accountChangedSendAgain` | Codex (OpenAI) changed account. Send your message again. |
| `assistant.codex.accountUnavailable` | The selected Codex account is unavailable. Reconnect Codex and retry. |
| `assistant.codex.assistantChangedRefresh` | The assistant changed. Refresh before resuming. |
| `assistant.codex.authChangedReopen` | Codex authentication changed. Reopen the conversation with its original account. |
| `assistant.codex.authModeUnsupported` | The selected Codex authentication mode is unsupported. Reconnect Codex and retry. |
| `assistant.codex.authRecordInvalid` | The selected Codex authentication record is invalid. Reconnect Codex and retry. |
| `assistant.codex.authRecordTooLarge` | The selected Codex authentication record is too large. Reconnect Codex and retry. |
| `assistant.codex.authRecordUnreadable` | The selected Codex authentication record could not be read. Reconnect Codex and retry. |
| `assistant.codex.authorizedSettingsRequired` | Codex requires current authorized settings before resuming this conversation. |
| `assistant.codex.connectionClosedBeforeSettings` | The assistant connection closed before confirming its settings. |
| `assistant.codex.connectionUnverified` | The assistant connection could not be verified. Your conversation and files are preserved. Retry the connection, or renew the session to continue in a fresh conversation. |
| `assistant.codex.credentialsUnreadable` | Codex credential data could not be read. Restore its account configuration. |
| `assistant.codex.ephemeralInstructionsFixed` | Start a new ephemeral conversation to change its instructions. |
| `assistant.codex.goalPauseUnconfirmed` | Codex did not confirm that the same goal was paused. |
| `assistant.codex.goalsAreControls` | Codex goals are controls. Inspect any unresolved goal-message record before continuing. |
| `assistant.codex.helperAccessTokenStale` | The selected Codex account has not produced a newer access token yet. Reconnect Codex and retry. |
| `assistant.codex.helperAccountActivationFailed` | Codex could not activate the selected account for isolated helper work. Reconnect Codex and retry. |
| `assistant.codex.helperAccountChanged` | The selected Codex account changed during helper work. Retry the task with the current account. |
| `assistant.codex.helperAccountChangedBeforeRun` | The selected Codex account changed before low-cost assistant work could run. Retry the task with the current account. |
| `assistant.codex.helperAccountChangedStarting` | The selected Codex account changed while helper execution was starting. Retry the task. |
| `assistant.codex.helperAccountIdentityInvalid` | The requested low-cost assistant account identity is invalid. Refresh the task and retry. |
| `assistant.codex.helperAuthRefreshRejected` | Codex helper authentication refresh was rejected. Reconnect Codex and retry. |
| `assistant.codex.helperAuthUnavailable` | Codex helper authentication is unavailable. Reconnect Codex and retry. |
| `assistant.codex.helperExecutionFailed` | Codex isolated helper execution failed. Retry the task. |
| `assistant.codex.helperThreadReconnectAccount` | Reconnect the original Codex account to resume or delete this helper thread. |
| `assistant.codex.historyFormatStartFresh` | This conversation uses an unsupported Codex history format. Start a fresh conversation. |
| `assistant.codex.historyFormatUnsupported` | This conversation uses an unsupported Codex history format. Renew the session to keep your files and saved chat and start a fresh conversation. You can write the handover yourself. |
| `assistant.codex.loadedThreadsInvalid` | Codex returned an invalid loaded-thread inventory. Restore its connection before retrying. |
| `assistant.codex.modelDiscoveryUnavailable` | Codex live model discovery is unavailable. |
| `assistant.codex.modelUnsupported` | This exact provider/model is not supported by the Codex integration. Choose a supported model without renaming it. |
| `assistant.codex.nativeGoalChanged` | The native goal changed. Read it again before changing it. |
| `assistant.codex.observationLostStopUnverified` | Codex observation was lost and a stop is not yet verified. Retry after the service has stopped. |
| `assistant.codex.oldThreadUnreadable` | The old assistant thread cannot be read. Write or edit the handover manually instead. |
| `assistant.codex.otherAccount` | This conversation belongs to another Codex account. Restore that account or start a new conversation. |
| `assistant.codex.otherHostConfiguration` | This Codex conversation belongs to another working directory or credential home. Restore its original host configuration. |
| `assistant.codex.otherProviderAccount` | This conversation belongs to another Codex provider account. Restore that connection or start a new conversation. |
| `assistant.codex.outputTooLarge` | Codex output exceeded the configured limit. |
| `assistant.codex.paginatedConversationHistoryMissing` | Codex did not create the required paginated conversation history. Update Codex before starting a conversation. |
| `assistant.codex.paginatedHistoryMissing` | Codex did not create the required paginated history. Update Codex before starting this conversation. |
| `assistant.codex.reasoningEffortUnsupported` | The selected Codex model does not support this reasoning effort. |
| `assistant.codex.reconnectOpenAi` | Reconnect the OpenAI account before using this model. |
| `assistant.codex.responseTimeout` | Timed out waiting for Codex app-server response. |
| `assistant.codex.signInRequired` | Sign in with codex login before using this conversation. |
| `assistant.codex.stillReconnecting` | Codex is still reconnecting: its shared runtime is busy starting or stopping. Please try again shortly. |
| `assistant.codex.stoppedUseResume` | Codex is stopped. Use Resume or Send to continue. |
| `assistant.codex.temporaryConnectionLost` | Connection to Codex was lost while the temporary AI was working. |
| `assistant.codex.temporaryConversationClosed` | Temporary AI conversation was closed. |
| `assistant.codex.temporaryTurnStopped` | Temporary AI turn was stopped. |
| `assistant.codex.threadInventoryUntrusted` | Codex returned an untrustworthy thread/provider inventory. Restore its connection before changing credentials. |
| `assistant.codex.toolEntryPointsChanged` | This Codex conversation was created with different application tool entry points. Start a new conversation to enable or remove application tools. |
| `assistant.codex.turnStopUnconfirmed` | Codex did not confirm that its turn stopped. |
| `assistant.opencode.cleanupUnconfirmed` | OpenCode process cleanup could not be confirmed. Restore its execution host before continuing. |
| `assistant.opencode.closedOrWorking` | This OpenCode conversation is closed or already working. |
| `assistant.opencode.messageNotAcknowledged` | OpenCode did not acknowledge the message. |
| `assistant.opencode.modelDefinitionUnavailable` | OpenCode could not load the configured model definition. Check the selected integration before sending. |
| `assistant.opencode.nativeStillWorking` | The native OpenCode conversation is still working. Stop or inspect it before sending another message. |
| `assistant.opencode.noTurnToSteer` | OpenCode has no active turn to steer. |
| `assistant.opencode.otherAccount` | This conversation belongs to another OpenCode account. Restore that connection or start a new conversation. |
| `assistant.opencode.otherHistoryStore` | This OpenCode conversation belongs to another native history store. Restore its original host configuration. |
| `assistant.opencode.otherHistoryStoreOrRuntime` | This OpenCode conversation belongs to another native history store or runtime. Restore its original host configuration. |
| `assistant.opencode.otherWorkingDirectory` | This OpenCode conversation belongs to another working directory or native state directory. Restore its original host configuration. |
| `assistant.opencode.reasoningEffortUnsupported` | The selected OpenCode model does not support this reasoning effort. |
| `assistant.opencode.reopenTerminalToAttach` | Reopen the OpenCode terminal before attaching files. |
| `assistant.opencode.savedConversationUnavailable` | The saved OpenCode conversation is unavailable. Restore its native history before continuing. |
| `assistant.opencode.turnFailed` | OpenCode turn failed. |
| `assistant.opencode.turnUnreadable` | The exact OpenCode turn did not produce a readable result. |
| `assistant.opencode.turnNotFinished` | OpenCode did not finish the turn. |
| `conversation_claude_turn_timeout` | Claude did not finish within the time limit. |
| `conversation_claude_renewal_history_mismatch` | The Claude renewal conversation does not match the expected native history. |
| `conversation_claude_renewal_unrelated_history` | The successor Claude conversation already contains unrelated messages. |
| `conversation_claude_renewal_turn_active` | Stop the current turn before renewing this conversation. |
| `conversation_claude_unavailable` | This Claude conversation is unavailable. |
| `conversation_claude_retained_goal_invalid` | The retained Claude goal is invalid. Restore its saved conversation state. |
| `conversation_claude_retained_goal_conflict` | The saved Claude goal cannot be both paused and blocked. |
| `conversation_claude_session_closing` | This session is closing. |
| `conversation_claude_preparation_stopped` | Claude preparation was stopped while this session was closing or changing. |
| `conversation_claude_terminal_turn_active` | Stop the current turn before opening the Claude Code terminal. |
| `conversation_claude_still_working` | This conversation is still working. |
| `conversation_claude_history_retire_busy` | Stop the saved Claude process and its terminal before retiring native history. |
| `conversation_claude_message_required` | Enter a message for Claude. |
| `conversation_claude_command_stopped` | The goal command was stopped before delivery. |
| `conversation_claude_context_usage_unavailable` | Claude's current context usage is unavailable. |
| `conversation_claude_goal_clear_unconfirmed` | Claude has not saved the retained goal's native clear receipt. |
| `conversation_claude_saved_state_unreadable` | The saved Claude conversation {conversationId} is unreadable. Restore its saved conversation state. |
| `conversation_tool_not_executed` | Execution stopped before the action began. |
| `conversation_tool_outcome_unknown` | The application operation did not return a verified result. Inspect its target before requesting another execution. |
| `conversation_unsupported` | This original scoped conversation has no canonical message or goal receipt. |
| `assistant_claude_goal_attachment_pending` | Claude accepted the goal command, but its goal attachment is not available yet. Check its original receipt before trying again. |
| `assistant_claude_admission_unknown` | Claude has not acknowledged this prompt. Its delivery is uncertain. |
| `assistant_claude_startup_exited` | Claude exited before initialization completed. |
| `claude_stop_unconfirmed` | Claude process cleanup could not be confirmed. Restore its execution host before continuing. |
| `claude_account_changed` | This conversation belongs to another Claude account. Reconnect that account or start a new session. |
| `assistant_opencode_recovery_order_unconfirmed` | OpenCode could not confirm that the new input follows its final-answer recovery. The admitted message was not resent. |
| `assistant_opencode_interrupt_unconfirmed` | OpenCode did not confirm Stop. Try Stop again. |
| `assistant_opencode_interrupt_timeout` | OpenCode did not confirm Stop within 5 seconds. Try Stop again. |
| `assistant_opencode_key_verification_unavailable` | OpenCode API-key verification could not run. |
| `assistant_opencode_stop_unverified` | OpenCode process exit could not be verified. |
| `assistant_opencode_connection_reload_failed` | OpenCode could not load the changed AI connection for this work. Send your message again. |
| `assistant_opencode_response_too_large` | OpenCode returned more data than the bridge accepts. |
| `assistant_opencode_event_too_large` | An OpenCode event exceeded the bridge limit. |
| `assistant_opencode_directory_unavailable` | OpenCode did not confirm its conversation directory is ready. |
| `assistant_opencode_catalog_invalid` | OpenCode returned an invalid provider catalogue. |
| `assistant_opencode_catalog_stop_failed` | The temporary OpenCode catalogue process did not stop cleanly. |
| `assistant_opencode_events_timeout` | OpenCode's event connection did not become ready. |
| `assistant_opencode_observation_lost` | OpenCode's event connection ended before observation was closed. |
| `assistant_opencode_parent_unverified` | The subagent's parent session could not be verified. |
| `assistant_opencode_start_timeout` | OpenCode did not become ready before the startup deadline. |
| `assistant_opencode_version_mismatch` | OpenCode {installed} is installed; this host requires {required}. |
| `assistant_opencode_zen_catalog_unavailable` | OpenCode Zen's current model list could not be read. Try again. |
| `assistant_agent_control_binding_retained` | Another native subscriber retained the previous assistant settings. Close the native assistant terminal and retry Resume. |
| `assistant_codex_provider_binding_retained` | Another native subscriber retained the previous model provider. Close the native assistant terminal and retry. |
| `assistant_codex_provider_switch_busy` | Stop the current turn before immediately changing model providers. |
| `assistant_codex_history_request_too_large` | Codex history exceeds the adapter request limit. |
| `assistant_codex_history_request_unreadable` | Codex sent an unreadable or oversized history request. |
| `assistant_codex_app_server_message_too_large` | Codex app-server message exceeded the configured transport limit. |
| `codex_reconnect_required` | Sign in with codex login before continuing. |
| `codex_provider_connection_changed` | This Codex provider connection changed. Work is stopped; use Send or Resume after reconnecting. |
| `codex_runtime_invalidated` | Codex's native runtime was invalidated. |
| `assistant_provider_fetch_missing` | Global fetch is not available for anthropic provider. |
| `assistant_tool_arguments_invalid` | Tool arguments must be a JSON object. |
| `assistant_tool_result_unserializable` | Tool result could not be serialized. |
| `assistant_tool_arguments_too_large` | Tool arguments exceed the assistant size limit. Narrow the request and try again. |
| `assistant_action_cursor_invalid` | Action search cursor is invalid for this query. |
| `assistant_action_unknown` | Action is not available. |
| `assistant_tool_output_invalid` | Assistant tool output validation failed. |
| `assistant_tool_unknown` | Unknown tool. |
| `assistant_claude_control_timeout` | Claude {request} timed out. |
| `assistant_custom_endpoint_unreachable` | Your model server at {upstream} isn't answering. Start it, then send your message again. |
| `assistant.delivery.cancelling` | Cancelling… |
| `assistant.delivery.cancelUnreachable` | Couldn't reach the server — Cancel again |
| `assistant.goal.notRunning` | Goal not running |
| `assistant.goal.notRunningHint` | Nothing is working on this goal right now. Your next message continues it. |
| `assistant.goal.outOfCredit` | Goal paused: no credit |
| `assistant.goal.outOfCreditHint` | The AI account is out of credit. The goal does not continue by itself: top up or switch AI account, then choose Resume goal. |
| `assistant.goal.usageLimitedHint` | The AI account reached its usage limit. The goal does not continue by itself: choose Resume goal once the AI account can work again. |
| `assistant.goal.usageLimitedResumes` | Goal waits: usage limit |
| `assistant.goal.usageLimitedResumesHint` | The AI account reached its usage limit. The goal continues by itself at {time}, once the limit has reset; choose Resume goal to try sooner. |
| `assistant.goal.usageLimitedUntilHint` | The AI account reached its usage limit, which resets at {time}. The goal does not continue by itself: choose Resume goal once it resets. |
| `assistant.transcript.anotherPerson` | Another person |
| `assistant.transcript.recommendedBecause` |  · Recommended: {reason} |
| `assistant.transcript.withdrawn.draft` | Withdrawn draft |
| `assistant.transcript.withdrawn.markup` | Rewritten after checking: the first version showed raw markup instead of a readable answer. |
| `assistant.transcript.withdrawn.rewritten` | Rewritten after checking. |
| `assistant.transcript.withdrawn.stoppedShort` | Rewritten after checking: the first version stopped at saying what {name} would do next, without doing it. |
| `assistant.transcript.withdrawn.unsupported` | Rewritten after checking: the first version said things {name} hadn't looked up. |
| `assistant.conversation.backgroundTaskUnavailable` | This conversation is not open on this server, so its background tasks cannot be stopped here. |
| `assistant.conversation.backgroundTaskUnsupported` | This assistant cannot stop a single background task. |
| `assistant.conversation.messageCancelUnsupported` | This conversation cannot cancel one message. |
| `assistant.conversation.messageCancelled` | This message was cancelled. Send it again as a new message. |
| `assistant.conversation.waitForAnswerOrStop` | Wait for this answer, or stop it, before sending another message. |
| `assistant.conversation.steerOtherAuthor` | Another person's answer is running. Send your message when it finishes. |
| `assistant.conversation.serverStopped` | The server running this answer stopped before it completed. The request was not replayed. |
| `assistant.conversation.steerUnconfirmed` | The server running this answer stopped before it confirmed this instruction. |
| `assistant.conversation.rewriteEmpty` | The answer a check sent back was rewritten without any words to show. |
| `assistant.conversation.stoppedBy` | Stopped by {name}. |
| `assistant.conversation.stoppedByApplication` | Stopped by the application. |
| `assistant.conversation.stoppedOnClose` | Stopped when the application shut down. |
| `assistant.conversation.stoppedBySomeone` | Stopped by someone. |
| `assistant.conversation.stoppedByMessage` | Stopped by {name}'s message. |
| `assistant.conversation.stoppedBySomeoneMessage` | Stopped by a new message. |
| `assistant.conversation.stoppedByMessageAt` | Stopped by {name}'s message at {time}. |
| `assistant.conversation.stoppedBySomeoneMessageAt` | Stopped by a new message at {time}. |
| `assistant.conversation.stoppedByAt` | Stopped by {name} at {time}. |
| `assistant.conversation.stoppedBySomeoneAt` | Stopped by someone at {time}. |
| `assistant.conversation.stoppedByApplicationAt` | Stopped by the application at {time}. |
| `assistant.conversation.stoppedOnCloseAt` | Stopped when the application shut down, at {time}. |
| `assistant.claude.settingsChangeWhileWorking` | Stop the current Claude turn before changing its settings. |
| `assistant.claude.backgroundTaskNotRunning` | This Claude background task is not running. |
| `assistant.claude.backgroundTaskControlUnavailable` | Claude can't be reached to stop this background task. |
| `assistant.claude.backgroundTaskStopRefused` | Claude could not stop this background task. |
| `assistant.codex.backgroundTaskNotRunning` | This Codex background command is not running. |
| `assistant.codex.backgroundTaskStopUnconfirmed` | Codex did not confirm that the background command stopped. Try again. |
| `assistant_tool_result_unknown` | This tool result is no longer kept. Call its tool again, asking for less if it was too long. |
| `assistant_tool_result_read_invalid` | Read on with the resultId and nextOffset that the last part named. |

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".
- `failure(message, code, statusCode, { messageCode, messageParams })`; a non-AppError before streaming now reports `request_failed` (or `internal_server_error`) instead of `app_error`.

### Upgrading

- NDJSON error events (`mapStreamError`) also carry `params`, `messageCode` and `messageParams` when the error has them.

### New message keys (331)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.assistant.api.requestFailed`
- `jskit.assistant.attachments.announcement.cancelled`
- `jskit.assistant.attachments.announcement.inProgress`
- `jskit.assistant.attachments.announcement.needAttention`
- `jskit.assistant.attachments.announcement.ready`
- `jskit.assistant.attachments.attached`
- `jskit.assistant.attachments.bytes`
- `jskit.assistant.attachments.bytesPercent`
- `jskit.assistant.attachments.cancelItem`
- `jskit.assistant.attachments.close`
- `jskit.assistant.attachments.download`
- `jskit.assistant.attachments.error.cleanupFailed`
- `jskit.assistant.attachments.error.localFilePaste`
- `jskit.assistant.attachments.error.noFile`
- `jskit.assistant.attachments.error.preparationFailed`
- `jskit.assistant.attachments.error.tooLarge`
- `jskit.assistant.attachments.error.tooMany`
- `jskit.assistant.attachments.error.unusable`
- `jskit.assistant.attachments.error.uploadFailed`
- `jskit.assistant.attachments.limit`
- `jskit.assistant.attachments.preparingName`
- `jskit.assistant.attachments.previewUnavailable`
- `jskit.assistant.attachments.queue`
- `jskit.assistant.attachments.removeItem`
- `jskit.assistant.attachments.retryItem`
- `jskit.assistant.attachments.sizeBytes`
- `jskit.assistant.attachments.sizeKilobytes`
- `jskit.assistant.attachments.sizeMebibytes`
- `jskit.assistant.attachments.sizeMegabytes`
- `jskit.assistant.attachments.status.cancelled`
- `jskit.assistant.attachments.status.delivering`
- `jskit.assistant.attachments.status.preparationFailed`
- `jskit.assistant.attachments.status.preparing`
- `jskit.assistant.attachments.status.queued`
- `jskit.assistant.attachments.status.ready`
- `jskit.assistant.attachments.status.sendingFailed`
- `jskit.assistant.attachments.status.uploadFailed`
- `jskit.assistant.attachments.status.uploading`
- `jskit.assistant.attachments.summary.cancelled`
- `jskit.assistant.attachments.summary.inProgress`
- `jskit.assistant.attachments.summary.needAttention`
- `jskit.assistant.attachments.summary.percent`
- `jskit.assistant.attachments.summary.ready`
- `jskit.assistant.attachments.unnamed`
- `jskit.assistant.attachments.uploadProgress`
- `jskit.assistant.chat.attachFiles`
- `jskit.assistant.chat.avatar`
- `jskit.assistant.chat.discardUnsent`
- `jskit.assistant.chat.editUnsent`
- `jskit.assistant.chat.label`
- `jskit.assistant.chat.messageAssistant`
- `jskit.assistant.chat.minimiseAvatar`
- `jskit.assistant.chat.reviewAttachedFiles`
- `jskit.assistant.chat.sendingToAssistant`
- `jskit.assistant.chat.showAvatar`
- `jskit.assistant.chat.working`
- `jskit.assistant.composer.cannotSendYet`
- `jskit.assistant.composer.chatChanged`
- `jskit.assistant.composer.notReady`
- `jskit.assistant.composer.send`
- `jskit.assistant.composer.sendMessage`
- `jskit.assistant.composer.sending`
- `jskit.assistant.composer.stop`
- `jskit.assistant.composer.stopping`
- `jskit.assistant.composer.suggestedPrompts`
- `jskit.assistant.composer.suggestionsAvailable`
- `jskit.assistant.composer.thinkingOfIdeas`
- `jskit.assistant.composer.thinkingOfIdeasStatus`
- `jskit.assistant.composer.useSuggestion`
- `jskit.assistant.delivery.checkBeforeResend`
- `jskit.assistant.delivery.checkPrevious`
- `jskit.assistant.delivery.checking`
- `jskit.assistant.delivery.notConfirmed`
- `jskit.assistant.delivery.notSent`
- `jskit.assistant.delivery.retry`
- `jskit.assistant.delivery.retryCheck`
- `jskit.assistant.delivery.unconfirmed`
- `jskit.assistant.delivery.unconfirmedShort`
- `jskit.assistant.goal.blocked`
- `jskit.assistant.goal.budgetLimited`
- `jskit.assistant.goal.cancel`
- `jskit.assistant.goal.cancelInterruptsTurn`
- `jskit.assistant.goal.cancelRemovesGoal`
- `jskit.assistant.goal.cancelling`
- `jskit.assistant.goal.complete`
- `jskit.assistant.goal.elapsed`
- `jskit.assistant.goal.elapsedSinceStart`
- `jskit.assistant.goal.goal`
- `jskit.assistant.goal.loading`
- `jskit.assistant.goal.objective`
- `jskit.assistant.goal.pause`
- `jskit.assistant.goal.pauseInterruptsTurn`
- `jskit.assistant.goal.pausePreventsTurns`
- `jskit.assistant.goal.paused`
- `jskit.assistant.goal.pausing`
- `jskit.assistant.goal.resume`
- `jskit.assistant.goal.resuming`
- `jskit.assistant.goal.running`
- `jskit.assistant.goal.runningTime`
- `jskit.assistant.goal.set`
- `jskit.assistant.goal.start`
- `jskit.assistant.goal.starting`
- `jskit.assistant.goal.tokenBudget`
- `jskit.assistant.goal.unavailable`
- `jskit.assistant.goal.usageLimited`
- `jskit.assistant.longText.details`
- `jskit.assistant.longText.table`
- `jskit.assistant.model.apply`
- `jskit.assistant.model.applying`
- `jskit.assistant.model.chooseAi`
- `jskit.assistant.model.chooseModel`
- `jskit.assistant.model.controls`
- `jskit.assistant.model.loading`
- `jskit.assistant.model.model`
- `jskit.assistant.model.noMatchingModels`
- `jskit.assistant.model.noModels`
- `jskit.assistant.model.noneConfigured`
- `jskit.assistant.model.provider`
- `jskit.assistant.model.selector`
- `jskit.assistant.model.thinking`
- `jskit.assistant.model.tryAgain`
- `jskit.assistant.model.viewOnly`
- `jskit.assistant.model.waitBeforeChanging`
- `jskit.assistant.progress.hide`
- `jskit.assistant.progress.showAll`
- `jskit.assistant.progress.showLatest`
- `jskit.assistant.questions.answerNormally`
- `jskit.assistant.questions.answerRequired`
- `jskit.assistant.questions.fieldLabel`
- `jskit.assistant.questions.label`
- `jskit.assistant.questions.suggestedAnswers`
- `jskit.assistant.settings.readOnly`
- `jskit.assistant.transcript.assistant`
- `jskit.assistant.transcript.cancel`
- `jskit.assistant.transcript.edit`
- `jskit.assistant.transcript.failed`
- `jskit.assistant.transcript.history`
- `jskit.assistant.transcript.loadOlder`
- `jskit.assistant.transcript.loading`
- `jskit.assistant.transcript.loadingOlder`
- `jskit.assistant.transcript.messages`
- `jskit.assistant.transcript.pending`
- `jskit.assistant.transcript.pendingReason`
- `jskit.assistant.transcript.preparing`
- `jskit.assistant.transcript.progress`
- `jskit.assistant.transcript.readMore`
- `jskit.assistant.transcript.recommended`
- `jskit.assistant.transcript.reload`
- `jskit.assistant.transcript.reloading`
- `jskit.assistant.transcript.reloadingShort`
- `jskit.assistant.transcript.reviewMessage`
- `jskit.assistant.transcript.showLess`
- `jskit.assistant.transcript.status`
- `jskit.assistant.turn.failed`
- `jskit.assistant.turn.stopped`
- `jskit.assistant.conversation.handleClosed`
- `jskit.assistant.conversation.handleDisposed`
- `jskit.assistant.conversation.runtimeClosed`
- `jskit.assistant.conversation.pagedHistoryUnsupported`
- `jskit.assistant.conversation.completedEnvelopesNeedNativeOwner`
- `jskit.assistant.conversation.completedEnvelopesNotOwned`
- `jskit.assistant.conversation.goalAttachmentContentUnsupported`
- `jskit.assistant.conversation.originalSendOnly`
- `jskit.assistant.conversation.attachmentIdsOnly`
- `jskit.assistant.conversation.attachmentsNotConfigured`
- `jskit.assistant.conversation.steeringUnsupported`
- `jskit.assistant.conversation.goalsUnsupported`
- `jskit.assistant.conversation.goalTokenBudgetsUnsupported`
- `jskit.assistant.conversation.goalCommandUnsupported`
- `jskit.assistant.conversation.goalAttachmentsUnsupported`
- `jskit.assistant.conversation.completedEnvelopesNeedNativeEngine`
- `jskit.assistant.conversation.replacementPolicyRetained`
- `jskit.assistant.conversation.selectedProfileRetained`
- `jskit.assistant.conversation.hostSelectionRequired`
- `jskit.assistant.conversation.liveSettingsUnsupported`
- `jskit.assistant.conversation.completedEnvelopesNeedStorage`
- `jskit.assistant.conversation.originalReadOnly`
- `jskit.assistant.conversation.authorizedSelectionRequired`
- `jskit.assistant.conversation.eventDeliveryRetained`
- `jskit.assistant.conversation.engineChanged`
- `jskit.assistant.conversation.useReplaceForEngine`
- `jskit.assistant.conversation.rewindInspectionBeforeOpen`
- `jskit.assistant.conversation.rewindInspectionBeforeReplace`
- `jskit.assistant.conversation.responseOwnerChanged`
- `jskit.assistant.conversation.newerResponseOwnsWorker`
- `jskit.assistant.conversation.responseIdentityChanged`
- `jskit.assistant.conversation.applicationToolMessageStale`
- `jskit.assistant.conversation.nativeCompletionMessageStale`
- `jskit.assistant.conversation.toolObservationRetired`
- `jskit.assistant.conversation.toolObservationReceiptLost`
- `jskit.assistant.conversation.waitForNativeResponse`
- `jskit.assistant.conversation.waitForAnswer`
- `jskit.assistant.conversation.waitForTurnSaving`
- `jskit.assistant.conversation.waitForInstructionAdmission`
- `jskit.assistant.conversation.waitForGoalCommand`
- `jskit.assistant.conversation.waitForSubmission`
- `jskit.assistant.conversation.stopBeforeReplace`
- `jskit.assistant.conversation.stopBeforeSettings`
- `jskit.assistant.conversation.completedResponseNoReceipt`
- `jskit.assistant.conversation.completedResponseNoTurnReceipt`
- `jskit.assistant.conversation.completedClaudeNoToolEvidence`
- `jskit.assistant.conversation.responseAssociationUnverified`
- `jskit.assistant.conversation.responseOtherOperation`
- `jskit.assistant.conversation.completedResponseNoPlainReply`
- `jskit.assistant.conversation.completedReplyNoTarget`
- `jskit.assistant.conversation.publishedReplyChanged`
- `jskit.assistant.conversation.replyTargetUsed`
- `jskit.assistant.conversation.operationResponseIdentity`
- `jskit.assistant.conversation.plainReplyPublished`
- `jskit.assistant.conversation.savedOperationChanged`
- `jskit.assistant.conversation.turnFinishedBeforeSend`
- `jskit.assistant.conversation.noActiveTurnToSteer`
- `jskit.assistant.conversation.briefingBeforeTerminal`
- `jskit.assistant.conversation.briefingBeforeGoal`
- `jskit.assistant.conversation.briefingBeforeReplacement`
- `jskit.assistant.conversation.historyExclusionsInvalid`
- `jskit.assistant.conversation.messageContentRequired`
- `jskit.assistant.conversation.steerNotBoolean`
- `jskit.assistant.conversation.applicationDataInvalid`
- `jskit.assistant.conversation.goalMessageIdRequired`
- `jskit.assistant.conversation.goalConversationChanged`
- `jskit.assistant.conversation.goalNeedsNativeConversation`
- `jskit.assistant.conversation.messageIdExclusionsConflict`
- `jskit.assistant.conversation.messageIdContentConflict`
- `jskit.assistant.conversation.completedClaudeNotSteerable`
- `jskit.assistant.conversation.replacementPendingBeforeSend`
- `jskit.assistant.conversation.replacementPendingBeforeRecovery`
- `jskit.assistant.conversation.replacementUnfinished`
- `jskit.assistant.conversation.replacementPendingBeforeSettings`
- `jskit.assistant.conversation.retainedDeliveryUncertain`
- `jskit.assistant.conversation.previousInstructionUnchecked`
- `jskit.assistant.conversation.previousSubmissionUncertain`
- `jskit.assistant.conversation.goalCommandDeliveryUncertain`
- `jskit.assistant.conversation.earlierGoalCommandUnresolved`
- `jskit.assistant.conversation.pendingDeliveryBeforeReplace`
- `jskit.assistant.conversation.deliveryUncertainBeforeSettings`
- `jskit.assistant.conversation.goalActionRequired`
- `jskit.assistant.conversation.goalObjectiveInvalid`
- `jskit.assistant.conversation.goalToResumeRequired`
- `jskit.assistant.conversation.goalToStopRequired`
- `jskit.assistant.conversation.replacementRequestInvalid`
- `jskit.assistant.conversation.replacementBriefingRequired`
- `jskit.assistant.conversation.predecessorChanged`
- `jskit.assistant.conversation.replacementOperationConflict`
- `jskit.assistant.conversation.replacementChangedBeforeWrite`
- `jskit.assistant.conversation.replacementChangedBeforeRelease`
- `jskit.assistant.conversation.predecessorChangedBeforeRelease`
- `jskit.assistant.conversation.predecessorIncomplete`
- `jskit.assistant.conversation.hostScopeMismatch`
- `jskit.assistant.conversation.cleanupNeedsOriginalConversation`
- `jskit.assistant.conversation.deliveryUnconfirmed`
- `jskit.assistant.conversation.messageNotSent`
- `jskit.assistant.conversation.attachmentIdsInvalid`
- `jskit.assistant.conversation.attachmentResolverIncomplete`
- `jskit.assistant.conversation.attachmentLocalFilesUnsupported`
- `jskit.assistant.conversation.attachmentReceiptInvalid`
- `jskit.assistant.conversation.attachmentLocalFileInvalid`
- `jskit.assistant.conversation.attachmentFormatUnsupported`
- `jskit.assistant.conversation.attachmentTextEmpty`
- `jskit.assistant.conversation.attachmentBytesRequired`
- `jskit.assistant.conversation.attachmentBytesExceeded`
- `jskit.assistant.conversation.replacementRetryMismatch`
- `jskit.assistant.conversation.previousReplacementUnfinished`
- `jskit.assistant.conversation.previousReleaseUndoUnfinished`
- `jskit.assistant.conversation.pendingDeliveryBeforeContextReplace`
- `jskit.assistant.conversation.shutdownUnconfirmed`
- `jskit.assistant.conversation.submissionInterrupted`
- `jskit.assistant.conversation.restartInterrupted`
- `jskit.assistant.conversation.copiedInterrupted`
- `jskit.assistant.conversation.operationResultUnsaved`
- `jskit.assistant.conversation.progressUnsaved`
- `jskit.assistant.conversation.requestTimedOut`
- `jskit.assistant.conversation.workStopped`
- `jskit.assistant.conversation.stoppedByUser`
- `jskit.assistant.conversation.apiHistoryLimit`
- `jskit.assistant.conversation.outputTokenLimit`
- `jskit.assistant.conversation.toolCallsUnconfirmed`
- `jskit.assistant.conversation.answerUnconfirmed`
- `jskit.assistant.conversation.toolProgressLimit`
- `jskit.assistant.conversation.finalReplyLimit`
- `jskit.assistant.conversation.historyBudgetExceeded`
- `jskit.assistant.conversation.briefingBudgetExceeded`
- `jskit.assistant.claude.goalChanged`
- `jskit.assistant.claude.goalTokenBudgetUnsupported`
- `jskit.assistant.claude.goalBlockerReasonRequired`
- `jskit.assistant.claude.goalConditionRequired`
- `jskit.assistant.claude.goalAlreadySet`
- `jskit.assistant.claude.goalActionUnknown`
- `jskit.assistant.claude.compactWhileWorking`
- `jskit.assistant.claude.noActiveTurn`
- `jskit.assistant.claude.steeringUnavailable`
- `jskit.assistant.claude.notConnected`
- `jskit.assistant.claude.accountStatusInvalid`
- `jskit.assistant.codex.helperThreadUnavailable`
- `jskit.assistant.codex.helperOwnershipBlocked`
- `jskit.assistant.codex.threadDeleteUnavailable`
- `jskit.assistant.codex.goalActionInvalid`
- `jskit.assistant.codex.goalObjectiveInvalid`
- `jskit.assistant.codex.goalConversationChanged`
- `jskit.assistant.codex.goalConversationStopped`
- `jskit.assistant.codex.goalChangedBeforeSet`
- `jskit.assistant.codex.goalChanged`
- `jskit.assistant.codex.goalAlreadyStopped`
- `jskit.assistant.codex.goalStopUnconfirmed`
- `jskit.assistant.codex.goalNotResumable`
- `jskit.assistant.codex.stopUnverified`
- `jskit.assistant.codex.turnNotReady`
- `jskit.assistant.codex.messageEmpty`
- `jskit.assistant.codex.messageInputEmpty`
- `jskit.assistant.codex.operationNotSteerable`
- `jskit.assistant.codex.temporaryConversationBusy`
- `jskit.assistant.provider.notConfigured`
- `jskit.assistant.provider.requestFailed`
- `jskit.assistant.provider.requestRejected`
- `jskit.assistant.stream.failed`
- `jskit.assistant.stream.requestFailed`
- `jskit.errors.conversation_forbidden`
- `jskit.errors.conversation_storage_version`
- `jskit.errors.conversation_configuration_mismatch`
- `jskit.errors.conversation_goal_stopped`
- `jskit.errors.conversation_attachment_manifest_changed`
- `jskit.errors.conversation_receipt_unavailable`
- `jskit.errors.conversation_goal_unavailable`
- `jskit.errors.assistant_provider_invalid_response`
- `jskit.errors.assistant_opencode_connection_changing`
- `jskit.errors.assistant_opencode_connection_in_use`
- `jskit.errors.assistant_opencode_conversation_busy`
- `jskit.errors.assistant_opencode_key_verification_failed`
- `jskit.errors.assistant_opencode_turn_thread_mismatch`
- `jskit.errors.assistant_opencode_turn_fresh_thread_required`
- `jskit.errors.assistant_opencode_turn_unrelated_history`

</details>

### Codes (182)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `assistant.api.requestFailed` | Assistant request failed. |
| `assistant.attachments.error.noFile` | The prepared attachment did not produce a file. |
| `assistant.composer.cannotSendYet` | Your words are in the chat box, but this conversation cannot send yet. |
| `assistant.composer.chatChanged` | The chat changed before sending. Review the draft before sending. |
| `assistant.composer.notReady` | The chat composer is not ready yet. |
| `assistant.longText.details` | Details |
| `assistant.questions.answerRequired` | Answer question {number}. |
| `assistant.turn.failed` | Assistant stopped with an error. |
| `assistant.turn.stopped` | Stopped. |
| `assistant.conversation.handleClosed` | This conversation handle is closed. |
| `assistant.conversation.handleDisposed` | This conversation handle is disposed. |
| `assistant.conversation.runtimeClosed` | This conversation runtime is closed. |
| `assistant.conversation.pagedHistoryUnsupported` | This conversation does not supply paged history. |
| `assistant.conversation.completedEnvelopesNeedNativeOwner` | Completed envelopes require a runtime-owned native conversation. |
| `assistant.conversation.completedEnvelopesNotOwned` | This conversation does not own completed envelopes. |
| `assistant.conversation.goalAttachmentContentUnsupported` | Native goals require extracted text or supported image bytes for attachments. |
| `assistant.conversation.originalSendOnly` | This conversation supports its original application Send operation. |
| `assistant.conversation.attachmentIdsOnly` | Supply attachmentIds; only the application's resolver can supply file content. |
| `assistant.conversation.attachmentsNotConfigured` | File attachments are not configured for this conversation. |
| `assistant.conversation.steeringUnsupported` | This connection does not support steering. |
| `assistant.conversation.goalsUnsupported` | This connection does not support native goals. |
| `assistant.conversation.goalTokenBudgetsUnsupported` | This connection does not support goal token budgets. |
| `assistant.conversation.goalCommandUnsupported` | This connection does not support that goal command. |
| `assistant.conversation.goalAttachmentsUnsupported` | This engine's native goal commands do not accept attachments. |
| `assistant.conversation.completedEnvelopesNeedNativeEngine` | Completed envelopes require a native engine. |
| `assistant.conversation.replacementPolicyRetained` | This conversation retains its original replacement policy. |
| `assistant.conversation.selectedProfileRetained` | This scoped conversation retains its original selected profile. |
| `assistant.conversation.hostSelectionRequired` | This host requires its authorized assistant selection operation. |
| `assistant.conversation.liveSettingsUnsupported` | This provider does not support live native settings. |
| `assistant.conversation.completedEnvelopesNeedStorage` | Completed envelopes require runtime-owned canonical storage. |
| `assistant.conversation.originalReadOnly` | This conversation uses its original read and subscription operations. |
| `assistant.conversation.authorizedSelectionRequired` | Use the conversation's authorized selection operation. |
| `assistant.conversation.eventDeliveryRetained` | This scoped conversation retains its original event delivery. |
| `assistant.conversation.engineChanged` | The selected native engine changed. |
| `assistant.conversation.useReplaceForEngine` | Use replace() to change this conversation's engine. |
| `assistant.conversation.rewindInspectionBeforeOpen` | This conversation has an unfinished Undo operation from an earlier runtime. Inspect its saved native and local history offline before opening it; no history was changed. |
| `assistant.conversation.rewindInspectionBeforeReplace` | This conversation has an unfinished Undo operation from an earlier runtime. Inspect its saved native and local history offline before replacing it; no history was changed. |
| `assistant.conversation.responseOwnerChanged` | The completed response owner changed. |
| `assistant.conversation.newerResponseOwnsWorker` | A newer completed response owns this worker. |
| `assistant.conversation.responseIdentityChanged` | The completed response identity changed. |
| `assistant.conversation.applicationToolMessageStale` | This application tool's admitted message is no longer current. |
| `assistant.conversation.nativeCompletionMessageStale` | This native completion's admitted message is no longer current. |
| `assistant.conversation.toolObservationRetired` | The native tool observation belongs to a retired response. |
| `assistant.conversation.toolObservationReceiptLost` | The native tool observation lost its exact admitted receipt. |
| `assistant.conversation.waitForNativeResponse` | Wait for the native response to finish. |
| `assistant.conversation.waitForAnswer` | Wait for this answer or use steer to send another instruction. |
| `assistant.conversation.waitForTurnSaving` | Wait for the current turn to finish saving before starting the goal. |
| `assistant.conversation.waitForInstructionAdmission` | Wait for the pending instruction to be admitted before steering again. |
| `assistant.conversation.waitForGoalCommand` | Wait for the goal command to be admitted. |
| `assistant.conversation.waitForSubmission` | Wait for the current submission before checking delivery. |
| `assistant.conversation.stopBeforeReplace` | Stop the current turn before replacing its native conversation. |
| `assistant.conversation.stopBeforeSettings` | Stop the current turn before changing its settings. |
| `assistant.conversation.completedResponseNoReceipt` | The completed response has no current verified receipt. |
| `assistant.conversation.completedResponseNoTurnReceipt` | The completed response has no exact native turn receipt. |
| `assistant.conversation.completedClaudeNoToolEvidence` | The completed Claude response has no native tool-attempt evidence. |
| `assistant.conversation.responseAssociationUnverified` | The native owner could not verify this response association. |
| `assistant.conversation.responseOtherOperation` | This response already belongs to a different application operation. |
| `assistant.conversation.completedResponseNoPlainReply` | This completed response does not own a plain reply. |
| `assistant.conversation.completedReplyNoTarget` | The completed reply has no current plain authored target. |
| `assistant.conversation.publishedReplyChanged` | The published reply target or text changed. |
| `assistant.conversation.replyTargetUsed` | This plain reply target already has unassociated content or consumption. |
| `assistant.conversation.operationResponseIdentity` | The operation has a different completed response identity. |
| `assistant.conversation.plainReplyPublished` | This completed response already published its plain reply. |
| `assistant.conversation.savedOperationChanged` | The saved response operation changed. |
| `assistant.conversation.turnFinishedBeforeSend` | The native turn finished before this instruction was sent. Send it as a new message. |
| `assistant.conversation.noActiveTurnToSteer` | There is no active native turn to steer. Send a new message. |
| `assistant.conversation.briefingBeforeTerminal` | Send a chat message to deliver the saved continuity briefing before starting a native terminal or goal. |
| `assistant.conversation.briefingBeforeGoal` | Send a message to catch this AI up before starting or resuming its goal. |
| `assistant.conversation.briefingBeforeReplacement` | Deliver the previous replacement's briefing before replacing native history again. |
| `assistant.conversation.historyExclusionsInvalid` | Native history exclusions require a server-owned completed application wake and exact message IDs. |
| `assistant.conversation.messageContentRequired` | Bounded text or attachment IDs and a stable messageId are required. |
| `assistant.conversation.steerNotBoolean` | steer must be a boolean. |
| `assistant.conversation.applicationDataInvalid` | Application data must be a JSON object within the conversation input limit. |
| `assistant.conversation.goalMessageIdRequired` | A stable messageId is required for this goal command. |
| `assistant.conversation.goalConversationChanged` | The conversation changed before this goal command was sent. |
| `assistant.conversation.goalNeedsNativeConversation` | This command requires an existing native conversation. |
| `assistant.conversation.messageIdExclusionsConflict` | This messageId already belongs to different native history exclusions. |
| `assistant.conversation.messageIdContentConflict` | This messageId already belongs to different content. |
| `assistant.conversation.completedClaudeNotSteerable` | Completed Claude responses cannot share a native steering turn. Wait for the response or stop it. |
| `assistant.conversation.replacementPendingBeforeSend` | Finish the pending native replacement before sending another message. |
| `assistant.conversation.replacementPendingBeforeRecovery` | Finish the native replacement before recovering output. |
| `assistant.conversation.replacementUnfinished` | Retry the unfinished native replacement before starting another one. |
| `assistant.conversation.replacementPendingBeforeSettings` | Finish the pending native replacement before changing settings. |
| `assistant.conversation.retainedDeliveryUncertain` | This message has uncertain delivery in a retained conversation. Select that engine and check its receipt before submitting it again. |
| `assistant.conversation.previousInstructionUnchecked` | Check delivery of the previous instruction before preparing another completed response. |
| `assistant.conversation.previousSubmissionUncertain` | The previous submission has uncertain delivery. It will not be resent automatically. |
| `assistant.conversation.goalCommandDeliveryUncertain` | Check the uncertain command's delivery before changing the goal. |
| `assistant.conversation.earlierGoalCommandUnresolved` | A goal command from an earlier runtime has unresolved delivery. Inspect its saved state before changing the goal. |
| `assistant.conversation.pendingDeliveryBeforeReplace` | Resolve pending delivery before replacing native history. Another engine may be selected while its receipt stays pending. |
| `assistant.conversation.deliveryUncertainBeforeSettings` | Resolve uncertain delivery before changing settings. |
| `assistant.conversation.goalActionRequired` | A goal action and current conversation segment are required. |
| `assistant.conversation.goalObjectiveInvalid` | A bounded objective and optional positive token budget are required. |
| `assistant.conversation.goalToResumeRequired` | Select the goal to resume. |
| `assistant.conversation.goalToStopRequired` | Select the goal to stop. |
| `assistant.conversation.replacementRequestInvalid` | Replacement needs an operationId, exact predecessor segment, and an engine-change, model-change or renewal reason. |
| `assistant.conversation.replacementBriefingRequired` | Native replacement requires a continuity briefing. |
| `assistant.conversation.predecessorChanged` | The native predecessor has changed. Read the conversation before replacing it. |
| `assistant.conversation.replacementOperationConflict` | This replacement operationId already belongs to another request. |
| `assistant.conversation.replacementChangedBeforeWrite` | The saved replacement changed before it could be written. |
| `assistant.conversation.replacementChangedBeforeRelease` | The saved replacement changed before its binding was released. |
| `assistant.conversation.predecessorChangedBeforeRelease` | The native predecessor identity changed before its binding was released. |
| `assistant.conversation.predecessorIncomplete` | The native predecessor identity changed or is incomplete. |
| `assistant.conversation.hostScopeMismatch` | This open conversation already belongs to another host scope. Dispose its handle before reopening it on the original host. |
| `assistant.conversation.cleanupNeedsOriginalConversation` | Native cleanup requires its original bound conversation. |
| `assistant.conversation.deliveryUnconfirmed` | Native delivery could not be confirmed. |
| `assistant.conversation.messageNotSent` | This message was not sent. Review it before sending a new message. |
| `assistant.conversation.attachmentIdsInvalid` | Attachments require at most {max} distinct, nonempty attachment IDs. |
| `assistant.conversation.attachmentResolverIncomplete` | The attachment resolver must return a receipt for every requested file and bounded model content. |
| `assistant.conversation.attachmentLocalFilesUnsupported` | This engine cannot accept local attachment files. Supply extracted text or supported image bytes. |
| `assistant.conversation.attachmentReceiptInvalid` | Attachment receipts require the requested ID, a bounded fileName and a nonnegative size. |
| `assistant.conversation.attachmentLocalFileInvalid` | Local attachment files require their exact requested receipt and an authorized absolute native path. |
| `assistant.conversation.attachmentFormatUnsupported` | This engine cannot accept that attachment format. Supply extracted text or a supported image. |
| `assistant.conversation.attachmentTextEmpty` | Attachment text must be nonempty. |
| `assistant.conversation.attachmentBytesRequired` | Attachments require authorized bytes and a supported media type; remote URLs and paths are not accepted. |
| `assistant.conversation.attachmentBytesExceeded` | Attachment content exceeds the configured byte limit for this request. |
| `assistant.conversation.replacementRetryMismatch` | Replacement retry does not match the saved operation. |
| `assistant.conversation.previousReplacementUnfinished` | Finish the previous native conversation replacement first. |
| `assistant.conversation.previousReleaseUndoUnfinished` | An unfinished conversation Undo from a previous release blocks assistant work. Complete it using the previous release before upgrading. |
| `assistant.conversation.pendingDeliveryBeforeContextReplace` | Finish pending delivery before replacing native context. |
| `assistant.conversation.shutdownUnconfirmed` | Native conversation shutdown was not confirmed. |
| `assistant.conversation.submissionInterrupted` | The previous submission was interrupted. Check delivery before submitting it again. |
| `assistant.conversation.restartInterrupted` | The application restarted before this answer completed. The request was not replayed. |
| `assistant.conversation.copiedInterrupted` | Copied into a stopped development environment. This request was not replayed. |
| `assistant.conversation.operationResultUnsaved` | The application operation result could not be saved. Restore storage access and retry saving. |
| `assistant.conversation.progressUnsaved` | Conversation progress could not be saved. Restore access to its storage before continuing. |
| `assistant.conversation.requestTimedOut` | The conversation request exceeded its time limit. |
| `assistant.conversation.workStopped` | Work stopped. |
| `assistant.conversation.stoppedByUser` | Stopped by user. |
| `assistant.conversation.apiHistoryLimit` | This conversation exceeds the configured API history limit. Start another conversation or increase the limit. |
| `assistant.conversation.outputTokenLimit` | The model reached its output token limit before completing the answer. Increase maxOutputTokens in the conversation limits. |
| `assistant.conversation.toolCallsUnconfirmed` | The model stream ended without confirming its application tool calls. |
| `assistant.conversation.answerUnconfirmed` | The model stream ended without confirming a completed answer. |
| `assistant.conversation.toolProgressLimit` | Application tool progress text exceeds the configured API limit. |
| `assistant.conversation.finalReplyLimit` | The assistant exceeded the configured final reply limit. |
| `assistant.conversation.historyBudgetExceeded` | Conversation updates exceed the configured history budget. Renew the context with a continuity briefing before continuing. |
| `assistant.conversation.briefingBudgetExceeded` | The continuity briefing exceeds the configured history budget. |
| `assistant.claude.goalChanged` | The Claude goal changed. Refresh before trying again. |
| `assistant.claude.goalTokenBudgetUnsupported` | Claude goals do not support a token budget. |
| `assistant.claude.goalBlockerReasonRequired` | An active Claude goal needs a blocker reason of up to 1,000 characters. |
| `assistant.claude.goalConditionRequired` | Enter a goal condition of up to 4,000 characters. |
| `assistant.claude.goalAlreadySet` | Cancel the existing goal before setting another. |
| `assistant.claude.goalActionUnknown` | Unknown Claude goal action. |
| `assistant.claude.compactWhileWorking` | Claude is still working. Wait for it to finish before freeing its context. |
| `assistant.claude.noActiveTurn` | Claude has no active turn for this message. |
| `assistant.claude.steeringUnavailable` | This Claude turn cannot accept steering now. |
| `assistant.claude.notConnected` | Claude Code is not connected. |
| `assistant.claude.accountStatusInvalid` | Claude Code returned an invalid account status. |
| `assistant.codex.helperThreadUnavailable` | This low-cost assistant thread is no longer available. Start the background task again instead of reusing another assistant conversation. |
| `assistant.codex.helperOwnershipBlocked` | {applicationName} could not prove ownership of a persisted low-cost assistant thread. |
| `assistant.codex.threadDeleteUnavailable` | Codex app-server thread deletion is not available. |
| `assistant.codex.goalActionInvalid` | Choose set, pause, resume, or cancel. |
| `assistant.codex.goalObjectiveInvalid` | Enter a goal objective and an optional positive whole-number token budget. |
| `assistant.codex.goalConversationChanged` | The Codex conversation changed. Refresh the goal before trying again. |
| `assistant.codex.goalConversationStopped` | Resume or send a message to restore the stopped conversation before setting a goal. |
| `assistant.codex.goalChangedBeforeSet` | The Codex goal changed. Refresh it before setting a new goal. |
| `assistant.codex.goalChanged` | The Codex goal changed. Refresh it before trying again. |
| `assistant.codex.goalAlreadyStopped` | This goal is already stopped. Refresh its details. |
| `assistant.codex.goalStopUnconfirmed` | Codex has not yet confirmed a stop. Retry after the service has stopped. |
| `assistant.codex.goalNotResumable` | This goal cannot be resumed from its current status. Refresh its details. |
| `assistant.codex.stopUnverified` | Codex's stop could not be verified. Its runtime owner is unavailable. |
| `assistant.codex.turnNotReady` | The active assistant turn is not ready to accept this message yet. |
| `assistant.codex.messageEmpty` | Codex message is empty. |
| `assistant.codex.messageInputEmpty` | Codex message input is empty. |
| `assistant.codex.operationNotSteerable` | The active assistant operation cannot accept messages yet. |
| `assistant.codex.temporaryConversationBusy` | Temporary AI is already working on this conversation. |
| `assistant.provider.notConfigured` | Assistant provider is not configured. |
| `assistant.provider.requestFailed` | Assistant provider request failed. |
| `assistant.provider.requestRejected` | Request failed. |
| `assistant.stream.failed` | Assistant stream failed. |
| `assistant.stream.requestFailed` | Request failed. |
| `conversation_forbidden` | This conversation is not available to this identity. |
| `conversation_storage_version` | This conversation needs its offline runtime-state upgrade before it can be opened. Its saved requests were not replayed or changed. |
| `conversation_configuration_mismatch` | Use configure() to change a saved conversation's settings. |
| `conversation_goal_stopped` | The goal command was stopped before delivery. |
| `conversation_attachment_manifest_changed` | Authorized attachment paths changed after this instruction was prepared. Restore the original files or send a new message. |
| `conversation_receipt_unavailable` | The native receipt has no stored authored message. |
| `conversation_goal_unavailable` | The native goal is unavailable. Try reading its status again. |
| `assistant_provider_invalid_response` | Assistant provider returned an invalid response payload. |
| `assistant_opencode_connection_changing` | OpenCode is changing a connection. Retry after the connection change finishes. |
| `assistant_opencode_connection_in_use` | Close the other OpenCode conversations that use this connection, then retry this connection change. The saved connection has not changed. |
| `assistant_opencode_conversation_busy` | This conversation is still working. |
| `assistant_opencode_key_verification_failed` | OpenCode rejected the API-key verification request. |
