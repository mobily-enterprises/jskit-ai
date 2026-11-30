import { normalizeNullableText } from "../normalize.js";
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
  goals: false, goalBudgets: false, goalCommands: Object.freeze({}), attachments: false, tools: false, nativeTools: false });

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
 * @param {ScopedNativeCall} owner.cancel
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

  /** Stops the native conversation's turn. */
  async function cancelScoped({ input, context }) {
    return cancel(inputFor(input), context);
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

// Saved transcript projection is also used while a host's source lease is busy.
// Keep provider observation and transcript writes in readPersistentConversation.
async function projectPersistentConversation(options, context, record, response, turns) {
  const { sessionId, store, projection, receipts, includeAccess = false, transcriptQuery } = options;
  const scope = { sessionId, conversationId: record.conversationId };
  const messages = turns.flatMap((turn) => turn.messages.map((message) => ({
    ...message,
    id: message.messageId || `${turn.turnId}:${message.role}:${message.at}`,
    ...(message.role === "user" ? { attachments: turn.user?.attachments || [] } : {}),
    ...(message.role === "user" && !receipts.persisted(turn) &&
      !(response.admitted === true && message.messageId === record.messageId) ? { receipt: false } : {}),
    status: "completed",
    ...projection.messageMetadata(turn)
  })));
  for (const message of response.messages || []) {
    if (message.complete === false && !messages.some((saved) => saved.id === message.id)) {
      const projected = projection.message(message, record, "incomplete");
      if (projected) messages.push({ ...projected, status: response.status });
    }
  }
  return projection.snapshot({ context, record, response, messages, includeAccess,
    readPage: transcriptQuery ? async () => {
      const page = await store.readConversationLogPage(scope, transcriptQuery);
      return { ...page, conversationLog: qualifyTranscript(page.conversationLog, record, response, receipts) };
    } : null
  });
}

export async function projectStoredPersistentConversation(options) {
  const { sessionId, store, record, projection } = options;
  const context = projection.context(options.context, record);
  const turns = await store.readConversationLog({ sessionId, conversationId: record.conversationId });
  return projectPersistentConversation(options, context, record, {
    status: record.status, runId: record.runId, error: record.error
  }, turns);
}

// These persistent-conversation operations run inside the host's
// write lease. Their record, transcript and native operations are the
// same facilities used by its retained conversation; no state is copied here.
export async function readPersistentConversation(options) {
  const { sessionId, operations, store, records, projection, publish } = options;
  let { record } = options;
  const context = projection.context(options.context, record);
  const scope = { sessionId, conversationId: record.conversationId };
  let response = {};
  let turns = await store.readConversationLog(scope);
  const requestTurns = new Map(turns.filter(turn => turn.user?.messageId).map(turn => [turn.user.messageId, turn]));
  let requestTurn = turns.findLast((turn) => turn.user?.messageId === record.messageId);
  const savedIds = new Set(turns.flatMap(turn => turn.messages.flatMap(message => [message.messageId, message.outputId].filter(Boolean))));
  const writtenTurnIds = new Set();
  let appended = false;
  if (record.providerConversationId && record.state !== "closing") {
    try {
      response = requireSuccess(await operations.readConversation(sessionId,
        records.input(record, { requestMessageIds: [...requestTurns.keys()] }), context));
      for (const message of response.messages || []) {
        const operation = messageWriters[message.role];
        if (operation && message.text && message.complete !== false && !savedIds.has(message.id) && !savedIds.has(message.outputId)) {
          const identified = Object.hasOwn(message, "requestMessageId");
          const target = identified ? requestTurns.get(message.requestMessageId) : requestTurn;
          // An identified output must never fall through to the latest request.
          // Its authored row may not have been committed yet; retain native proof.
          if (identified && !target) continue;
          const written = await store[operation](projection.messageScope(context, scope, target), {
            ...projection.message(message, record, "stored"), messageId: message.id,
            ...(target && (identified || !target.assistant) ? { turnId: target.turnId } : {})
          });
          if (written) {
            savedIds.add(message.id);
            if (message.outputId) savedIds.add(message.outputId);
            writtenTurnIds.add(written.turnId);
            if (written.user?.messageId) requestTurns.set(written.user.messageId, written);
            if (written.turnId === requestTurn?.turnId) requestTurn = written;
          }
          appended = true;
        }
      }
      const patch = {
        status: response.status || record.status,
        runId: response.runId || record.runId,
        error: response.error || ""
      };
      if (record.status === "starting" && response.admitted) Object.assign(patch, { draft: "", attachments: [] });
      if (Object.entries(patch).some(([key, value]) => record[key] !== value)) record = await records.save(context, record, patch);
    } catch (error) {
      // A failed read cannot establish that work stopped. Keep Stop available.
      response = { error: error.message, readError: true };
    }
  }
  if (appended) turns = await store.readConversationLog(scope);
  if (writtenTurnIds.size) await publishTranscript(options, context, record, turns.filter(turn => writtenTurnIds.has(turn.turnId)), response);
  if (!response.readError && response.status && !["starting", "inProgress"].includes(response.status) &&
      store.readConversationStream(scope).messages.length) {
    await publish(context, record.conversationId, { payload: { conversationStream: store.clearConversationStream(scope) } });
  }
  return projectPersistentConversation(options, context, record, response, turns);
}

export async function startPersistentConversationTurn(options) {
  const { sessionId, input, operations, store, records, prepare, receipts } = options;
  let { record, context } = options;
  const priorInput = { messageId: record.messageId || "", runId: record.runId || "" };
  const previous = await readPersistentConversation({ ...options, record: { ...record, messageId: input.messageId } });
  if (previous.readError) throw new Error(previous.error);
  if (previous.admitted) return { ...previous, delivered: true, turnId: previous.runId };
  const steering = ["starting", "inProgress"].includes(previous.status);
  const selected = await prepare.selection(sessionId, input, record, steering, context);
  const { settings, assistantSelection } = selected;
  context = selected.context;
  if (!record.providerConversationId) {
    const created = requireSuccess(await operations.createConversation(sessionId, selected.creation, context));
    record = await records.bind(context, record, { providerConversationId: created.conversationId }, {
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
  const observed = await readPersistentConversation(options);
  if (observed.readError) throw new Error(observed.error);
  const current = await records.read(context, record.conversationId);
  const native = current.providerConversationId ? requireSuccess(await operations.readConversation(sessionId,
    records.input(current), context)) : { status: "ready" };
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

/**
 * The turn a request message started: through the transcript's message index where its storage keeps one, else from
 * its whole log.
 * @param {object} store
 * @param {string} sessionId
 * @param {string} messageId
 */
async function requestTurn(store, sessionId, messageId) {
  const indexed = await store.conversationStorage?.read(sessionId, async (transaction) => {
    // readable-check: allow method-probe - optional operation: a storage transaction may find a message's turn directly
    if (typeof transaction.findMessageTurnId !== "function") return undefined;
    const turnId = await transaction.findMessageTurnId(messageId);
    const turn = turnId ? await transaction.readTurn(turnId) : null;
    return turn?.messages?.length && turn.user?.messageId === messageId ? turn : null;
  });
  if (indexed !== undefined) return indexed;
  return (await store.readConversationLog(sessionId)).find(turn => turn.user?.messageId === messageId);
}

// The receipt of a message proven never to have reached its conversation.
export function notSentDeliveryReceipt(messageId) {
  return { status: "not-sent", messageId, error: "This message was not sent. Review it before sending a new message.",
    messageCode: "assistant.conversation.messageNotSent", messageParams: {} };
}

export async function inspectPersistentConversationDelivery(options) {
  const { sessionId, input, context, store, operations, prepare, receipts } = options;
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
    const row = await requestTurn(store, sessionId, input.messageId);
    if (row && row.user?.receipt !== false) return { status: "accepted", messageId: input.messageId, turnId: row.turnId, duplicate: true };
    const receipt = await operations.inspectMessageAdmission(sessionId, { messageId: input.messageId }, context).catch(() => null);
    accepted = receipt?.admission === "accepted";
  }
  if (!accepted) return { status: "unknown", messageId: input.messageId };
  const row = await requestTurn(store, sessionId, input.messageId);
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
