import { normalizeNullableText } from "./normalize.js";
import { createReentrantConversationStorage } from "./storage.js";
import { isCompletedEnvelopeTurn } from "./transcript.js";
import { conversationAgentRunRecord, conversationAgentRunEvent } from "./agentRun.js";
import { keepsConversationRevisions } from "./continuity.js";
import { conversationRuntimeRequest } from "./runtimeStateUpgrade.js";

/** @typedef {import("../types.js").ConversationTranscript} ConversationTranscript */
/** @typedef {import("../types.js").ConversationStreams} ConversationStreams */

/**
 * The native run occupies its bound conversation segment. Reading a binding without a run never constructs
 * historical ownership or writes state.
 * @param {object} dependencies
 * @param {object} dependencies.storage The conversation storage the transcript uses.
 * @param {string} dependencies.scope
 * @param {string} dependencies.segmentId
 * @param {() => boolean} dependencies.isCurrent The provider ownership fence.
 * @param {() => Date} [dependencies.clock]
 */
export function createCodexConversationRunStore({ storage, scope, segmentId, isCurrent, clock = () => new Date() }) {
  storage = createReentrantConversationStorage(storage);
  const runId = "codex_app_server";

  function assertScope(sessionId, requestedRunId = runId) {
    if (sessionId !== scope) throw new Error("The native run belongs to another conversation.");
    if (normalizeNullableText(requestedRunId) !== runId) throw new TypeError("This binding stores only its Codex app-server run.");
    if (!isCurrent()) throw new Error("A retired provider cannot change a native binding.");
  }

  async function currentMetadata(transaction) {
    const metadata = await transaction.readMetadata();
    if (!isCurrent() || metadata.runtime?.segmentId !== segmentId || metadata.runtime?.engine !== "codex") {
      throw new Error("A retired native conversation cannot change the current binding.");
    }
    return metadata;
  }

  async function readAgentRun(sessionId, requestedRunId) {
    assertScope(sessionId, requestedRunId);
    return storage.read(scope, async transaction => {
      const metadata = await currentMetadata(transaction);
      return conversationAgentRunRecord(metadata.runtime.binding?.codexAppServerRun, runId);
    });
  }

  function mutateSession(sessionId, operation) {
    assertScope(sessionId);
    return storage.write(scope, async transaction => {
      await currentMetadata(transaction);
      return operation(transaction);
    });
  }

  async function getSession(sessionId) {
    const run = await readAgentRun(sessionId, runId);
    return { sessionId, agentRuns: run ? [run] : [] };
  }

  async function writeAgentRunEvent(sessionId, requestedRunId, input = {}) {
    assertScope(sessionId, requestedRunId);
    return mutateSession(sessionId, async transaction => {
      const previous = await readAgentRun(sessionId, runId) || { events: [], id: runId };
      const record = conversationAgentRunEvent(previous, runId, input, { now: clock });
      const metadata = await currentMetadata(transaction);
      metadata.runtime.binding.codexAppServerRun = record;
      await transaction.writeMetadata(metadata);
      return record;
    });
  }

  return Object.freeze({
    readAgentRun,
    mutateSession,
    getSession,
    writeAgentRunEvent
  });
}

/**
 * The turn a submitted (user or application) message started, or undefined. A store with the transcript's message
 * index (the Codex store's `findSubmittedTurn`) reads that one turn; a host's bound store without it is searched whole.
 * @param {{ findSubmittedTurn?: Function, readConversationLog: Function }} store
 * @param {string} sessionId
 * @param {string} messageId
 */
export async function submittedConversationTurn(store, sessionId, messageId) {
  // readable-check: allow method-probe - optional operation: a host's bound store may keep no message index
  if (typeof store.findSubmittedTurn === "function") return await store.findSubmittedTurn(sessionId, messageId) || undefined;
  return (await store.readConversationLog(sessionId)).find(turn => (turn.user || turn.system)?.messageId === messageId);
}

/**
 * The turn whose reply has this message id, or undefined. A store with the transcript's message index (the Codex
 * store's `findAssistantTurn`) reads that one turn; a host's bound store without it is searched whole.
 * @param {{ findAssistantTurn?: Function, readConversationLog: Function }} store
 * @param {string} sessionId
 * @param {string} messageId
 */
export async function assistantConversationTurn(store, sessionId, messageId) {
  // readable-check: allow method-probe - optional operation: a host's bound store may keep no message index
  if (typeof store.findAssistantTurn === "function") return await store.findAssistantTurn(sessionId, messageId) || undefined;
  return (await store.readConversationLog(sessionId)).find(turn => turn.assistant?.messageId === messageId);
}

/**
 * In a storage transaction, the turn holding this message that `matches`, or null: one turn read through the
 * transcript's message index where its storage keeps one, else the turns from the latest back.
 * @param {object} transaction
 * @param {string} messageId
 * @param {(turn: object | null) => boolean} matches
 */
async function messageTurn(transaction, messageId, matches) {
  // readable-check: allow method-probe - optional operation: a storage transaction may find a message's turn directly
  if (typeof transaction.findMessageTurnId === "function") {
    const turnId = await transaction.findMessageTurnId(messageId);
    const turn = turnId ? await transaction.readTurn(turnId) : null;
    return matches(turn) ? turn : null;
  }
  for (const turnId of (await transaction.listTurnIds()).reverse()) {
    const turn = await transaction.readTurn(turnId);
    if (matches(turn)) return turn;
  }
  return null;
}

/**
 * In a storage transaction, the turn whose application (system) message has this id, or null.
 * @param {object} transaction
 * @param {string} messageId
 */
export function applicationMessageTurn(transaction, messageId) {
  return messageTurn(transaction, messageId, turn => turn?.system?.messageId === messageId);
}

/**
 * In a storage transaction, the turn of this segment whose user or application message is a run's outer message, or
 * null. Each native write asks, so its cost must not grow with history.
 * @param {object} transaction
 * @param {string} messageId
 * @param {string} segmentId
 */
function segmentOuterTurn(transaction, messageId, segmentId) {
  return messageTurn(transaction, messageId, turn => turn?.metadata?.runtime?.segmentId === segmentId &&
    (turn.user?.messageId === messageId || turn.system?.messageId === messageId && turn.system.origin === "application"));
}

/**
 * The native owner uses the transcript and transient streams through the same fenced transaction as its run. Its
 * private delivery read is a projection of the one authored request, never another stored journal.
 * @param {object} dependencies
 * @param {object} dependencies.storage The conversation storage the transcript uses.
 * @param {string} dependencies.scope
 * @param {string} dependencies.segmentId
 * @param {() => boolean} dependencies.isCurrent The provider ownership fence.
 * @param {ConversationTranscript} dependencies.transcript
 * @param {ConversationStreams} dependencies.streams
 */
export function createCodexConversationStore({ storage, scope, segmentId, isCurrent, transcript, streams }) {
  const runStore = createCodexConversationRunStore({ storage, scope, segmentId, isCurrent });
  const assertCurrent = sessionId => {
    if (sessionId !== scope || !isCurrent()) throw new Error("A retired provider cannot change this conversation.");
  };
  const reader = name => (sessionId, ...args) => {
    assertCurrent(sessionId);
    return transcript[name](sessionId, ...args);
  };
  async function nativeAuthorship(transaction, identity) {
    if (!identity?.threadId || !identity.turnId) return undefined;
    const { runtime } = await transaction.readMetadata();
    const run = runtime.binding?.codexAppServerRun;
    if (runtime.segmentId !== segmentId || runtime.binding.threadId !== identity.threadId ||
        run?.providerThreadId !== identity.threadId || run.providerTurnId !== identity.turnId || !run.outerTurnId) return undefined;
    const turn = await segmentOuterTurn(transaction, run.outerTurnId, segmentId);
    if (turn?.user?.messageId === run.outerTurnId) return { origin: "user", messageId: run.outerTurnId, turnId: turn.turnId };
    if (turn) {
      return { origin: "application", messageId: run.outerTurnId, turnId: turn.turnId,
        ...(isCompletedEnvelopeTurn(turn) ? { completedEnvelope: true } : {}) };
    }
    const request = runtime.request;
    if (request?.messageId === run.outerTurnId && ["user", "application"].includes(request.origin)) {
      return { origin: request.origin, messageId: request.messageId,
        ...(request.origin === "application" && request.completedEnvelope === true ? { completedEnvelope: true } : {}) };
    }
    return undefined;
  }
  const writer = name => (sessionId, input = {}) => runStore.mutateSession(sessionId, async transaction => {
    const authorship = await nativeAuthorship(transaction, input.nativeIdentity);
    if (authorship?.completedEnvelope && !authorship.turnId) {
      throw new Error("The native output's original turn no longer exists.");
    }
    // Queued human rows do not own an already admitted private native response.
    // Corrections retain their original explicit target and message identity.
    const written = await transcript[name](sessionId, {
      ...input, ...(name !== "upsertConversationAssistantMessage" && authorship?.completedEnvelope && authorship.turnId
        ? { turnId: authorship.turnId } : {})
    });
    if (!written || written.metadata?.runtime?.segmentId) return written;
    const origin = authorship?.origin;
    await transaction.updateTurnMetadata(written.turnId, { runtime: {
      status: "complete", engine: "codex", segmentId, ...(origin ? { origin } : {}),
      ...(input.nativeIdentity?.turnId ? { nativeTurnId: input.nativeIdentity.turnId } : {})
    } });
    return transaction.readTurn(written.turnId);
  });

  async function writeConversationUserMessage(sessionId, input = {}) {
    return runStore.mutateSession(sessionId, async transaction => {
      if (input.messageId && await transaction.hasMessage(input.messageId)) return null;
      const metadata = await transaction.readMetadata();
      const request = input.authoredRequest?.messageId === input.messageId ? input.authoredRequest
        : metadata.runtime.request?.messageId === input.messageId ? metadata.runtime.request : null;
      if (!request) {
        const written = await transcript.writeConversationUserMessage(sessionId, input);
        if (!written) return null;
        await transaction.updateTurnMetadata(written.turnId, { runtime: {
          status: "running", engine: "codex", segmentId, origin: "user",
          ...(input.nativeIdentity?.turnId ? { nativeTurnId: input.nativeIdentity.turnId } : {})
        } });
        return transaction.readTurn(written.turnId);
      }
      const turnId = await transaction.nextTurnId();
      await transaction.appendMessage(turnId, {
        role: request.origin === "application" ? "system" : "user",
        messageId: request.messageId, text: request.text, origin: request.origin || "user",
        attachments: request.attachments || input.attachments || [], at: request.at || new Date().toISOString(),
        ...(request.data !== undefined ? { data: request.data } : {}), ...(request.goal ? { goal: request.goal } : {}),
        turnMetadata: { ...input.turnMetadata, runtime: { ...input.turnMetadata?.runtime,
          status: "running", engine: "codex", segmentId, origin: request.origin || "user",
          ...(metadata.runtime.request?.messageId === input.messageId && metadata.runtime.request.completedEnvelope === true
            ? { completedEnvelope: true } : {}),
          ...(input.nativeIdentity?.turnId ? { nativeTurnId: input.nativeIdentity.turnId } : {}),
          ...(request.goal ? { goalMessageId: request.messageId } : {}) } }
      });
      return transaction.readTurn(turnId);
    });
  }

  // The transcript's revision, which each change to a turn moves on; undefined for a storage that keeps none.
  function readConversationRevision(sessionId) {
    assertCurrent(sessionId);
    return storage.read(scope, transaction => keepsConversationRevisions(transaction) ? transaction.readRevision() : undefined);
  }

  function readMetadataValue(sessionId, key) {
    assertCurrent(sessionId);
    if (key !== "assistant_delivery") throw new Error("The native conversation requested unknown delivery metadata.");
    return storage.read(sessionId, async transaction => {
      const { runtime } = await transaction.readMetadata();
      if (!isCurrent() || runtime.segmentId !== segmentId || runtime.engine !== "codex") {
        throw new Error("A retired native conversation cannot read current delivery metadata.");
      }
      const request = conversationRuntimeRequest(runtime);
      return JSON.stringify({ engines: { codex: { pending: request && { ...request,
        displayMessage: request.displayMessage ?? request.text,
        displayAttachments: request.displayAttachments ?? request.attachments } } } });
    });
  }

  function updateConversationStream(sessionId, input) {
    return runStore.mutateSession(sessionId, async transaction => {
      const authorship = await nativeAuthorship(transaction, input.nativeIdentity);
      return streams.update(sessionId, { ...input, origin: authorship?.origin, authorship });
    });
  }

  function completeConversationStreamMessage(sessionId, messageId, options) {
    assertCurrent(sessionId);
    if (options?.nativeIdentity) return runStore.mutateSession(sessionId, async transaction => {
      const authorship = await nativeAuthorship(transaction, options.nativeIdentity);
      return streams.complete(sessionId, messageId, { ...options, authorship,
        ...(!authorship ? { text: undefined } : {}) });
    });
    return streams.complete(sessionId, messageId, options);
  }

  function clearConversationStream(sessionId) { assertCurrent(sessionId); return streams.clear(sessionId); }

  return Object.freeze({
    readAgentRun: runStore.readAgentRun,
    mutateSession: runStore.mutateSession,
    getSession: runStore.getSession,
    writeAgentRunEvent: runStore.writeAgentRunEvent,
    readConversationLog: reader("readConversationLog"),
    findSubmittedTurn: reader("findSubmittedTurn"),
    findAssistantTurn: reader("findAssistantTurn"),
    readConversationRevision,
    conversationMessageIdExists: reader("conversationMessageIdExists"),
    writeConversationAssistantMessage: writer("writeConversationAssistantMessage"),
    writeConversationCommentaryMessage: writer("writeConversationCommentaryMessage"),
    writeConversationThinkingMessage: writer("writeConversationThinkingMessage"),
    upsertConversationAssistantMessage: writer("upsertConversationAssistantMessage"),
    writeConversationUserMessage,
    readMetadataValue,
    updateConversationStream,
    completeConversationStreamMessage,
    clearConversationStream
  });
}
