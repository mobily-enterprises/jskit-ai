import { isDeepStrictEqual } from "node:util";
import { normalizeNullableText } from "../normalize.js";
import { nativeOutputKey } from "../nativeOutputCursor.js";
import { createConversationChangeover } from "../continuity.js";
import { ignorePromptRejection } from "../nativeCommandCallbacks.js";

/** A scoped turn whose caller follows no thread or turn events. */
function ignoreScopedEvent() {}

// The host retains profile authority and durable parent receipts. This
// coordinator uses its admitted operations before and after native creation.
export async function runScopedConversationTurn({ operations, scope = {}, input = {}, context: options = {},
  executionProfile: profileSnapshot } = {}) {
  const request = { ...input, ephemeral: true, message: input.prompt || input.message };
  const { onEvent = ignoreScopedEvent } = options;
  options.signal?.throwIfAborted();
  let conversationId = normalizeNullableText(input.conversationId || input.threadId);
  if (!conversationId) {
    const created = await operations.createEphemeralConversation(scope, request, options);
    if (created?.ok === false) return created;
    conversationId = normalizeNullableText(created.conversationId);
    if (!conversationId) throw new Error("The helper did not return its conversation identity.");
  }
  // Await ownership before starting: Stop or a failed parent write must not
  // leave an unidentified native turn running.
  await onEvent({ type: "thread", threadId: conversationId });
  options.signal?.throwIfAborted();
  const started = await operations.startEphemeralConversationTurn(scope, { ...request, conversationId }, options);
  if (started?.ok === false) return { ...started, threadId: conversationId };
  const runId = normalizeNullableText(started.runId);
  await onEvent({ type: "turn", threadId: conversationId, turnId: runId, status: started.status });
  if (options.signal?.aborted) {
    const stopped = await operations.stopEphemeralConversation(scope, { ...request, conversationId, runId }, options);
    if (stopped?.ok === false) return { ...stopped, threadId: conversationId, turnId: runId };
    options.signal.throwIfAborted();
  }
  let stop;
  const interrupt = () => {
    stop ||= operations.stopEphemeralConversation(scope, { ...request, conversationId, runId }, options);
    void stop.catch(() => {});
  };
  options.signal?.addEventListener("abort", interrupt, { once: true });
  let result;
  let failure;
  try {
    result = await operations.waitForEphemeralConversationTurn(scope, { ...request, conversationId, runId }, options);
    options.signal?.throwIfAborted();
  } catch (error) { failure = error; }
  finally {
    options.signal?.removeEventListener("abort", interrupt);
  }
  try {
    const stopped = await stop;
    if (stopped?.ok === false) throw Object.assign(new Error(stopped.error || "The helper could not confirm a stop."), { code: stopped.code });
  } catch (error) {
    if (failure && error !== failure) error.cause = failure;
    failure = error;
  }
  if (failure) throw failure;
  return { ...result, threadId: conversationId, turnId: runId,
    text: result.rawText || result.text || result.message || "", executionProfile: profileSnapshot,
    ...(["failed", "cancelled", "interrupted"].includes(result.status) ? { ok: false,
      error: result.error || "The helper stopped before completing its answer." } : {}) };
}

export const SCOPED_CONVERSATION_CAPABILITIES = Object.freeze({ streaming: false, instructions: false, configuration: false,
  goals: false, goalBudgets: false, goalCommands: Object.freeze({}), attachments: false, tools: false, nativeTools: false,
  backgroundTasks: false });

/** Bind an operation's input to this scoped conversation, refusing another one. */
export function scopedConversationInput(conversationId) {
  return (input = {}) => {
    if (input.conversationId && String(input.conversationId).trim() !== conversationId) {
      throw new TypeError("This operation belongs to a different scoped conversation.");
    }
    return { ...input, conversationId };
  };
}

export function unsupportedScopedConversation() {
  throw Object.assign(new Error("This original scoped conversation has no canonical message or goal receipt."), {
    code: "conversation_unsupported"
  });
}

/**
 * One engine's native owner call for a scoped conversation.
 * @typedef {(input: Record<string, any>, context: Record<string, any>) => Promise<any>} ScopedNativeCall
 */

/**
 * Driver handle for a scoped conversation. Each engine supplies its
 * native owner calls; every call receives input bound to `conversationId`.
 * `disposeOpening` releases the opening without deleting the native conversation.
 * @param {object} owner
 * @param {string} owner.conversationId
 * @param {ScopedNativeCall} owner.sendNative
 * @param {ScopedNativeCall} owner.readNative
 * @param {ScopedNativeCall} owner.waitNative
 * @param {(input: Record<string, any>, context: Record<string, any>, stop?: object) => Promise<any>} owner.cancel The run
 *   owner's stop, given the stop the runtime gives (conversationStop).
 * @param {ScopedNativeCall} owner.deleteConversation
 * @param {() => Promise<any>} owner.disposeOpening
 */
export function createScopedConversationHandle({ conversationId, sendNative, readNative, waitNative, cancel,
  deleteConversation, disposeOpening }) {
  const inputFor = scopedConversationInput(conversationId);

  /** Sends to the native conversation. */
  async function sendScoped({ input, context }) {
    return sendNative(inputFor(input), context);
  }

  /** Reads the native conversation. */
  async function readScoped({ input, context }) {
    return readNative(inputFor(input), context);
  }

  /** Waits for the native conversation's turn. */
  async function waitScoped({ input, context }) {
    return waitNative(inputFor(input), context);
  }

  /** Stops the native conversation's turn, with the stop the runtime gives (conversationStop). */
  async function cancelScoped({ input, context, stop }) {
    return cancel(inputFor(input), context, stop);
  }

  /** Deletes the conversation when given its input, or releases only the opening. */
  async function dispose(options) {
    if (options) return deleteConversation(inputFor(options.input), options.context);
    const result = await disposeOpening();
    if (result?.ok === false) throw Object.assign(new Error(result.error || "Scoped cleanup could not be confirmed."), result);
    return result;
  }

  return Object.freeze({
    capabilities: SCOPED_CONVERSATION_CAPABILITIES,
    sendNative: sendScoped,
    readNative: readScoped,
    waitNative: waitScoped,
    cancel: cancelScoped,
    readGoal: unsupportedScopedConversation,
    updateGoal: unsupportedScopedConversation,
    inspectAdmission: unsupportedScopedConversation,
    dispose
  });
}

const messageWriters = {
  assistant: "writeConversationAssistantMessage",
  commentary: "writeConversationCommentaryMessage",
  thinking: "writeConversationThinkingMessage",
  system: "writeConversationSystemMessage"
};

function requireSuccess(result) {
  if (result?.ok === false) throw Object.assign(new Error(result.error || "Assistant conversation operation failed."), result);
  return result;
}

function qualifyTranscript(turns, record, response, receipts) {
  return turns.map(turn => {
    if (!turn.user || receipts.persisted(turn) ||
        response.admitted === true && turn.user.messageId === record.messageId) return turn;
    const user = { ...turn.user, receipt: false };
    return { ...turn, user, messages: turn.messages.map(message => message.role === "user" ? { ...message, receipt: false } : message) };
  });
}

async function publishTranscript({ sessionId, store, receipts, publish }, context, record, turns, response = {}) {
  const scope = { sessionId, conversationId: record.conversationId };
  const identities = new Set(turns.flatMap(turn => turn.messages.flatMap(message => [message.messageId, message.outputId].filter(Boolean))));
  for (const message of store.readConversationStream(scope).messages) {
    if (identities.has(message.messageId) || identities.has(message.outputId)) store.completeConversationStreamMessage(scope, message.messageId);
  }
  for (const turn of qualifyTranscript(turns, record, response, receipts)) {
    await publish(context, record.conversationId, { payload: {
      conversationLogPatch: { type: "upsert-turn", turn }, conversationStream: store.readConversationStream(scope)
    } });
  }
}

function streamMessage({ sessionId, store, projection, publish }, context, record, event) {
  const message = event.message;
  if (!message || event.threadId !== record.providerConversationId || !event.turnId ||
      !["assistant", "commentary"].includes(message.role || "assistant")) return;
  const value = projection.message(message, record, "stream");
  if (!value) return;
  const scope = { sessionId, conversationId: record.conversationId };
  const conversationStream = store.updateConversationStream(scope, {
    ...value, messageId: value.messageId || value.id,
    turnId: `${event.threadId}:${event.turnId}`,
    nativeIdentity: { threadId: event.threadId, turnId: event.turnId }
  });
  if (conversationStream) void publish(context, record.conversationId, {
    reason: "assistant-stream", payload: { conversationStream }
  }).catch(() => {});
}

// A read finds the request identified output answers among this many newest turns, or the current request's turn
// wherever it is. Output answering an older request is read again with every request (readNativeOutput).
const REQUEST_WINDOW_TURNS = 20;
// The most turns a message window reads at a time: a window of `limit` messages reads `limit + 1` turns at a time,
// each holding at least one message, so one read usually fills it and says whether earlier messages exist.
const WINDOW_PAGE_TURNS = 100;
// The snapshot of a turn start's or an AI change's own read, which shows none of the chat's messages. A failed
// start's read still shows them as its caller reads them, for the answer it gives.
const NO_MESSAGES = Object.freeze({ limit: 0 });

/** The record's native output cursor, when it describes the native conversation the record is bound to. */
function nativeOutputCursor(record) {
  const cursor = record.nativeOutput;
  return cursor && cursor.conversationId === record.providerConversationId ? cursor : null;
}

/**
 * What a native read of this record needs to return only the output after its cursor (nothing without one). A read
 * of the native conversation's state alone, such as its status or goal, passes it too.
 * @param {object} record
 */
export function persistentConversationReadAfter(record) {
  const cursor = nativeOutputCursor(record);
  return cursor ? { after: { settled: cursor.settled, lastId: cursor.lastId } } : {};
}

/** The saved turn holding a message, through the transcript's message index; undefined when its storage keeps none. */
function indexedTurn(store, scope, messageId) {
  return store.conversationStorage?.read(scope, async (transaction) => {
    // readable-check: allow method-probe - optional operation: a storage transaction may find a message's turn directly
    if (typeof transaction.findMessageTurnId !== "function") return undefined;
    const turnId = await transaction.findMessageTurnId(messageId);
    return turnId ? transaction.readTurn(turnId) : null;
  });
}

/** The turn a request message started, through the transcript's message index where its storage keeps one, else from its whole log. */
async function requestTurn(store, scope, messageId) {
  const indexed = await indexedTurn(store, scope, messageId);
  if (indexed !== undefined) return indexed?.messages?.length && indexed.user?.messageId === messageId ? indexed : null;
  return (await store.readConversationLog(scope)).find(turn => turn.user?.messageId === messageId);
}

/** Request turns by their message ids, the latest of each. */
function requestTurnsOf(turns) {
  return new Map(turns.filter(turn => turn.user?.messageId).map(turn => [turn.user.messageId, turn]));
}

/** Whether a saved turn holds this native message, by its identity or its output's. */
function holdsNativeMessage(turn, message) {
  return Boolean(turn?.messages.some(saved => [saved.messageId, saved.outputId]
    .some(savedId => savedId && (savedId === message.id || savedId === message.outputId))));
}

/**
 * Reads the native conversation and saves the output its transcript lacks. With the record's cursor it reads the
 * newest turns' requests and only the output after the cursor, and returns null when that cannot place the output:
 * the native history changed before the cursor, or output answers a request older than those turns. Without one it
 * reads every saved turn and the whole native conversation. Each returns the native response, the turns it wrote and
 * the cursor after the output it settled: every message before the first that is still being written or whose
 * request's row is not committed yet, which the next read reads again.
 */
async function readNativeOutput(options, context, record, cursor) {
  const { sessionId, operations, store, records, projection } = options;
  const scope = { sessionId, conversationId: record.conversationId };
  let requestTurns;
  let savedIds = null;
  if (cursor) {
    requestTurns = requestTurnsOf((await store.readConversationLogPage(scope, { limit: REQUEST_WINDOW_TURNS })).conversationLog);
    if (record.messageId && !requestTurns.has(record.messageId)) {
      const turn = await requestTurn(store, scope, record.messageId);
      if (turn) requestTurns.set(record.messageId, turn);
    }
  } else {
    const turns = await store.readConversationLog(scope);
    requestTurns = requestTurnsOf(turns);
    savedIds = new Set(turns.flatMap(turn => turn.messages.flatMap(message => [message.messageId, message.outputId].filter(Boolean))));
  }
  const { fromCursor, ...response } = requireSuccess(await operations.readConversation(sessionId, records.input(record, {
    requestMessageIds: [...new Set([...requestTurns.keys(), record.messageId].filter(Boolean))],
    ...(cursor ? persistentConversationReadAfter(record) : {})
  }), context));
  const messages = response.messages || [];
  // The settled messages a windowed read leaves out (`base`), and where this read's output starts among those it has.
  let base = 0;
  let start = 0;
  if (cursor?.lastId) {
    if (fromCursor === true && nativeOutputKey(messages[0]) === cursor.lastId) [base, start] = [cursor.settled - 1, 1];
    else if (nativeOutputKey(messages[cursor.settled - 1]) === cursor.lastId) start = cursor.settled;
    else return null;
  }
  const writable = message => Boolean(messageWriters[message.role] && message.text);
  // Output answering a request older than the newest turns names no request here: only every request places it.
  if (cursor && messages.slice(start).some(message => writable(message) && message.complete !== false &&
      Object.hasOwn(message, "requestMessageId") && !message.requestMessageId)) return null;
  let current = requestTurns.get(record.messageId);
  const written = new Map();
  let settled = start;
  let holding = false;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    const identified = Object.hasOwn(message, "requestMessageId");
    const target = identified ? requestTurns.get(message.requestMessageId) : current;
    // An identified output must never fall through to the latest request. Its authored row may not have been
    // committed yet; retain native proof and read it again, as output still being written is.
    if (writable(message) && (message.complete === false || identified && message.requestMessageId && !target)) holding = true;
    else if (writable(message) && !(identified && !message.requestMessageId) &&
        !(savedIds ? savedIds.has(message.id) || savedIds.has(message.outputId) : holdsNativeMessage(target, message))) {
      const turn = await store[messageWriters[message.role]](projection.messageScope(context, scope, target), {
        ...projection.message(message, record, "stored"), messageId: message.id,
        ...(target && (identified || !target.assistant) ? { turnId: target.turnId } : {})
      });
      if (turn) {
        savedIds?.add(message.id);
        if (message.outputId) savedIds?.add(message.outputId);
        written.set(turn.turnId, turn);
        if (turn.user?.messageId) requestTurns.set(turn.user.messageId, turn);
        if (turn.turnId === current?.turnId) current = turn;
      }
    }
    if (!holding) settled = index + 1;
  }
  // A request found admitted stays admitted when later reads no longer reach the native turn that admitted it.
  const admitted = response.admitted === true || Boolean(record.messageId) && cursor?.admittedMessageId === record.messageId;
  return {
    response: admitted ? { ...response, admitted } : response,
    written: [...written.values()],
    nativeOutput: { conversationId: record.providerConversationId, settled: base + settled,
      lastId: settled > 0 ? nativeOutputKey(messages[settled - 1]) : "",
      ...(admitted || cursor?.admittedMessageId ? { admittedMessageId: admitted ? record.messageId : cursor.admittedMessageId } : {}) }
  };
}

/** Saved turns' messages as a snapshot shows them. */
function snapshotMessages(turns, record, response, { receipts, projection }) {
  return turns.flatMap((turn) => turn.messages.map((message) => ({
    ...message,
    id: message.messageId || `${turn.turnId}:${message.role}:${message.at}`,
    ...(message.role === "user" ? { attachments: turn.user?.attachments || [] } : {}),
    ...(message.role === "user" && !receipts.persisted(turn) &&
      !(response.admitted === true && message.messageId === record.messageId) ? { receipt: false } : {}),
    status: "completed",
    ...projection.messageMetadata(turn)
  })));
}

/** The native messages still being written, after those `shown`, which no saved message is. */
function incompleteMessages(response, record, projection, shown) {
  const ids = new Set(shown.map(message => message.id));
  const messages = [];
  for (const message of response.messages || []) {
    if (message.complete === false && !ids.has(message.id)) {
      const projected = projection.message(message, record, "incomplete");
      if (projected) {
        messages.push({ ...projected, status: response.status });
        ids.add(projected.id);
      }
    }
  }
  return messages;
}

/**
 * A window of a snapshot's messages: the `limit` before `beforeMessageId` (the newest when it is ""), whether earlier
 * ones exist, and `missingMessageCursor` when no message has that id. It reads only the turns those come from,
 * finding the cursor's turn through the transcript's message index where its storage keeps one, and otherwise reading
 * back from the newest turn to it.
 */
async function windowedMessages(options, scope, record, response, { beforeMessageId = "", limit = 0 }) {
  if (!limit) return { messages: [], earlierMessages: false };
  let shown = [];
  let beforeTurnId = "";
  let more = true;
  const readEarlier = async () => {
    const { conversationLog, pagination } = await options.store.readConversationLogPage(scope, {
      beforeTurnId, limit: Math.min(WINDOW_PAGE_TURNS, limit + 1)
    });
    shown = [...snapshotMessages(conversationLog, record, response, options), ...shown];
    beforeTurnId = pagination.nextBeforeTurnId;
    more = pagination.hasMoreBefore;
  };
  const cursorTurn = beforeMessageId ? await indexedTurn(options.store, scope, beforeMessageId) : null;
  if (cursorTurn) {
    shown = snapshotMessages([cursorTurn], record, response, options);
    beforeTurnId = cursorTurn.turnId;
  } else {
    await readEarlier();
    shown.push(...incompleteMessages(response, record, options.projection, shown));
  }
  const at = () => beforeMessageId ? shown.findIndex(message => message.id === beforeMessageId) : shown.length;
  let end = at();
  while (end < 0 && more) {
    await readEarlier();
    end = at();
  }
  if (end < 0) return { messages: [], earlierMessages: false, missingMessageCursor: true };
  while (end <= limit && more) {
    const before = shown.length;
    await readEarlier();
    end += shown.length - before;
  }
  const start = Math.max(0, end - limit);
  return { messages: shown.slice(start, end), earlierMessages: start > 0 };
}

// Saved transcript projection is also used while a host's source lease is busy.
// Keep provider observation and transcript writes in readPersistentConversation.
// With `messageWindow`, the snapshot holds that window of the chat's messages; without it, all of them.
async function projectPersistentConversation(options, context, record, response) {
  const { sessionId, store, projection, receipts, includeAccess = false, transcriptQuery, messageWindow } = options;
  const scope = { sessionId, conversationId: record.conversationId };
  let messages;
  let window = {};
  if (messageWindow) {
    ({ messages, ...window } = await windowedMessages(options, scope, record, response, messageWindow));
  } else {
    messages = snapshotMessages(await store.readConversationLog(scope), record, response, options);
    messages.push(...incompleteMessages(response, record, projection, messages));
  }
  const snapshot = await projection.snapshot({ context, record, response, messages, includeAccess,
    readPage: transcriptQuery ? async () => {
      const page = await store.readConversationLogPage(scope, transcriptQuery);
      return { ...page, conversationLog: qualifyTranscript(page.conversationLog, record, response, receipts) };
    } : null
  });
  return { ...snapshot, ...window };
}

export async function projectStoredPersistentConversation(options) {
  const { record, projection } = options;
  const context = projection.context(options.context, record);
  return projectPersistentConversation(options, context, record, {
    status: record.status, runId: record.runId, error: record.error
  });
}

// These persistent-conversation operations run inside the host's
// write lease. Their record, transcript and native operations are the
// same facilities used by its retained conversation; no state is copied here.
// `wholeNativeRead` reads every saved turn and the whole native conversation, as a record without a cursor does.
export async function readPersistentConversation(options) {
  const { sessionId, store, records, projection, publish } = options;
  let { record } = options;
  const context = projection.context(options.context, record);
  const scope = { sessionId, conversationId: record.conversationId };
  let response = {};
  let written = [];
  if (record.providerConversationId && record.state !== "closing") {
    try {
      const cursor = options.wholeNativeRead ? null : nativeOutputCursor(record);
      const read = (cursor && await readNativeOutput(options, context, record, cursor)) ||
        await readNativeOutput(options, context, record, null);
      ({ response, written } = read);
      const patch = {
        status: response.status || record.status,
        runId: response.runId || record.runId,
        error: response.error || ""
      };
      if (record.status === "starting" && response.admitted) Object.assign(patch, { draft: "", attachments: [] });
      if (!isDeepStrictEqual(record.nativeOutput, read.nativeOutput)) patch.nativeOutput = read.nativeOutput;
      if (Object.entries(patch).some(([key, value]) => record[key] !== value)) record = await records.save(context, record, patch);
    } catch (error) {
      // A failed read cannot establish that work stopped. Keep Stop available.
      response = { error: error.message, readError: true };
    }
  }
  if (written.length) await publishTranscript(options, context, record, written, response);
  if (!response.readError && response.status && !["starting", "inProgress"].includes(response.status) &&
      store.readConversationStream(scope).messages.length) {
    await publish(context, record.conversationId, { payload: { conversationStream: store.clearConversationStream(scope) } });
  }
  return projectPersistentConversation(options, context, record, response);
}

export async function startPersistentConversationTurn(options) {
  const { sessionId, input, operations, store, records, prepare, receipts } = options;
  let { record, context } = options;
  const priorInput = { messageId: record.messageId || "", runId: record.runId || "" };
  // A retried request is found admitted wherever its native turn is, however far the cursor has moved past it.
  const previous = await readPersistentConversation({ ...options, record: { ...record, messageId: input.messageId },
    messageWindow: NO_MESSAGES, wholeNativeRead: Boolean(input.messageId) && input.messageId === record.messageId });
  if (previous.readError) throw new Error(previous.error);
  if (previous.admitted) return { ...previous, delivered: true, turnId: previous.runId };
  const steering = ["starting", "inProgress"].includes(previous.status);
  const selected = await prepare.selection(sessionId, input, record, steering, context);
  const { settings, assistantSelection } = selected;
  context = selected.context;
  if (!record.providerConversationId) {
    const created = requireSuccess(await operations.createConversation(sessionId, selected.creation, context));
    // A new native conversation has no output yet: its cursor starts empty, and its first read reads it all.
    record = await records.bind(context, record, { providerConversationId: created.conversationId,
      nativeOutput: { conversationId: created.conversationId, settled: 0, lastId: "" } }, {
      ...record, providerConversationId: created.conversationId, assistantSelection, agentSettings: settings
    });
  }
  const prepared = await prepare.message(sessionId, input, record, context, assistantSelection);
  let authoredTurn;
  const writeReceipt = async () => {
    authoredTurn = await store.writeConversationUserMessage({ sessionId, conversationId: record.conversationId }, prepared.receipt);
    return authoredTurn;
  };
  if (!receipts.afterAdmission(input)) await writeReceipt();
  record = await records.save(context, record, {
    ...prepared.presentation,
    agentSettings: settings,
    assistantSelection,
    messageId: input.messageId,
    status: steering ? previous.status : "starting",
    runId: steering ? previous.runId : "",
    error: ""
  });
  const { onEvent: forwardEvent = ignoreScopedEvent } = context;
  try {
    const result = requireSuccess(await operations.startConversationTurn(sessionId,
      records.input(record, { ...input, ...prepared.input, steer: steering }), { ...context, attachmentsPrepared: true,
        onEvent(event) { streamMessage(options, context, record, event); return forwardEvent(event); }
      }));
    if (receipts.afterAdmission(input)) await writeReceipt();
    await records.bind(context, record, { runId: result.runId, status: result.status || "inProgress", draft: "", attachments: [] },
      { ...record, runId: result.runId });
    if (authoredTurn) await publishTranscript(options, context, record, [authoredTurn], { admitted: true });
    return { ...result, delivered: true, turnId: result.runId, conversationId: record.conversationId };
  } catch (error) {
    const notSent = error.delivery === "not-sent";
    // A rejected follow-up does not own the prior request's late answer. Retain
    // its authored row, but restore the admitted identity before reconciliation.
    if (notSent) {
      record = await records.save(context, record, priorInput);
      const { onPromptRejected = ignorePromptRejection } = input;
      await onPromptRejected();
    }
    // A failure's answer shows the chat as the caller reads it.
    const observed = await readPersistentConversation({ ...options, context, record });
    if (!notSent && observed.admitted) {
      if (receipts.afterAdmission(input)) await writeReceipt();
      return { ...observed, delivered: true, turnId: observed.runId };
    }
    if (!notSent && observed.readError && !receipts.afterAdmission(input)) return {
      ...observed, ok: false, delivered: false, status: "uncertain", messageId: input.messageId, error: error.message
    };
    await records.save(context, record, { error: error.message, status: "failed" });
    throw error;
  }
}

export async function inspectPersistentConversationAdmission(options) {
  const { sessionId, record, input, operations, inputFor } = options;
  if (input.threadId && input.threadId !== record.providerConversationId) return { admission: "unknown", turnId: "" };
  if (!record.providerConversationId) return { admission: "unknown", turnId: "" };
  const state = requireSuccess(await operations.readConversation(sessionId,
    inputFor(record, { messageId: input.messageId }), options.context));
  return { admission: state.admitted ? "accepted" : state.notAdmitted ? "not-admitted" : "unknown", turnId: state.runId };
}

export async function preparePersistentConversationChangeover(options) {
  const { sessionId, operations, records, prepare, context, changeoverContext } = options;
  let { record } = options;
  const observed = await readPersistentConversation({ ...options, messageWindow: NO_MESSAGES });
  if (observed.readError) throw new Error(observed.error);
  const current = await records.read(context, record.conversationId);
  const native = current.providerConversationId ? requireSuccess(await operations.readConversation(sessionId,
    records.input(current, persistentConversationReadAfter(current)), context)) : { status: "ready" };
  if (["starting", "inProgress"].includes(native.status)) throw Object.assign(new Error("Stop this temporary conversation before changing its AI."), {
    messageCode: "assistant.conversation.stopTemporaryBeforeChange", messageParams: {}
  });
  record = await records.read(context, record.conversationId);
  if (record.providerConversationId) {
    requireSuccess(await operations.stopConversation(sessionId, records.input(record, { runId: record.runId }), context));
    record = await records.bind(changeoverContext, record, {}, record);
  }
  const { engineId, messages, history, ...continuity } = await prepare.continuity(sessionId, changeoverContext, { remember: true });
  await createConversationChangeover(continuity).remember({ engineId, messages, history });
}

// The receipt of a message proven never to have reached its conversation.
export function notSentDeliveryReceipt(messageId) {
  return { status: "not-sent", messageId, error: "This message was not sent. Review it before sending a new message.",
    messageCode: "assistant.conversation.messageNotSent", messageParams: {} };
}

export async function inspectPersistentConversationDelivery(options) {
  const { sessionId, input, context, store, operations, prepare, receipts } = options;
  // The temporary conversation's own transcript, as its sibling operations read it.
  const scope = options.record ? { sessionId, conversationId: options.record.conversationId } : sessionId;
  let accepted = options.delivered === true;
  const pending = receipts.pending(context);
  if (pending?.messageId === input.messageId && pending.attempted) {
    const inspectMessageAdmission = operations.inspectMessageAdmission;
    const { engineId, messages, history, turnMetadata, ...continuity } = await prepare.continuity(sessionId, context);
    const result = await createConversationChangeover({ ...continuity, agent: {
      inspectMessageAdmission: request => inspectMessageAdmission(sessionId, request, context),
      sendMessage() { throw new Error("Receipt inspection cannot submit another native prompt."); }
    } }).send({ engineId, messages, history, input: { messageId: input.messageId }, turnMetadata, inspectOnly: true });
    if (result?.notSent) return notSentDeliveryReceipt(input.messageId);
    accepted = result?.delivered === true;
  } else if (!accepted) {
    const row = await requestTurn(store, scope, input.messageId);
    if (row && row.user?.receipt !== false) return { status: "accepted", messageId: input.messageId, turnId: row.turnId, duplicate: true };
    const receipt = await operations.inspectMessageAdmission(sessionId, { messageId: input.messageId }, context).catch(() => null);
    accepted = receipt?.admission === "accepted";
  }
  if (!accepted) return { status: "unknown", messageId: input.messageId };
  const row = await requestTurn(store, scope, input.messageId);
  return { status: "accepted", messageId: input.messageId, ...(row ? { turnId: row.turnId } : {}), duplicate: true };
}

export async function stopPersistentConversation({ sessionId, record, context, operations, records, projection }) {
  if (record.providerConversationId) requireSuccess(await operations.stopConversation(sessionId,
    records.input(record, { runId: record.runId }), projection.context(context, record)));
  await records.save(context, record, { status: "interrupted", error: "" });
  return { ok: true, status: "interrupted", conversationId: record.conversationId };
}

export async function deletePersistentConversation({ sessionId, record, context, operations, records, projection }) {
  record = await records.save(context, record, { state: "closing", error: "" });
  context = projection.context(context, record);
  try {
    for (const [key, binding] of records.retained(record)) {
      const retained = records.select(record, binding);
      const selected = projection.context(context, retained);
      requireSuccess(await operations.stopConversation(sessionId, records.input(retained, { runId: retained.runId }), selected));
      requireSuccess(await operations.deleteConversation(sessionId, records.input(retained), selected));
      record = await records.release(context, record, key, binding);
    }
    await records.delete(context, record, sessionId);
    return { ok: true, deleted: true, conversationId: record.conversationId };
  } catch (error) {
    await records.save(context, record, { error: error.message });
    throw error;
  }
}
