import { createConversationProviderFactory } from "./provider.js";
import { normalizeConversationDeliveryHostStages } from "./deliveryTiming.js";
import * as scopedConversations from "./providers/scoped.js";
import { createConversationTranscript } from "./transcript.js";
import { createConversationStreams } from "./streams.js";
import { createReentrantConversationStorage } from "./storage.js";
import { createServiceToolCatalog } from "../lib/serviceToolCatalog.js";
import { NO_ATTACHMENTS } from "./attachments.js";
import { failure } from "./conversationRefusals.js";
import { createConversationEvents, serial } from "./conversationEvents.js";
import { createConversationReads } from "./conversationReads.js";
import { createConversationEntries } from "./conversationEntries.js";
import { createConversationDelivery } from "./conversationDelivery.js";
import { createCompletedResponses } from "./completedResponses.js";
import { createConversationTurnDelivery } from "./conversationTurnDelivery.js";
import { createConversationTurns } from "./conversationTurns.js";
import { createConversationSending } from "./conversationSending.js";
import { createConversationStopping } from "./conversationStopping.js";
import { createConversationGoals } from "./conversationGoals.js";
import { createConversationReplacement } from "./conversationReplacement.js";
import { createNativeConversationLifecycle } from "./nativeConversationLifecycle.js";
import { createConversationHandles } from "./conversationHandles.js";
import { CONVERSATION_TURN_LEASE_TIMING, conversationTurnLeaseStore, createConversationTurnLeases, createConversationTurnRelay,
  missingTurnLeaseMethods } from "./conversationTurnLeases.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

/** The limits of an application that sets none: each takes its default. */
const DEFAULT_LIMITS = Object.freeze({});

/**
 * One application conversation API. Storage and authorization remain host facilities.
 * @param {object} options
 * @param {string} [options.engine] The engine of a new conversation; "api" when not given.
 * @param {string} [options.defaultIntegrationId] The AI connection a new API conversation uses.
 * @param {import("../types.js").ConversationStorage} [options.storage] Required unless the host supplies its conversations.
 * @param {import("../types.js").ConversationAuthorize} options.authorize
 * @param {import("../types.js").ConversationConnections} [options.connections]
 * @param {import("../types.js").ConversationApiClientFactory} [options.apiClientFactory]
 * @param {import("../types.js").ConversationApiHistory} [options.apiHistory]
 * @param {import("../types.js").ConversationApiTurnNote} [options.apiTurnNote]
 * @param {import("../types.js").ConversationMessageAuthor} [options.messageAuthor]
 * @param {object} [options.actions] Application actions offered as tools, with toolPolicy.
 * @param {(action: object, context: object) => boolean} [options.toolPolicy]
 * @param {import("../types.js").ServiceToolCatalog} [options.toolCatalog] An existing tool catalogue, instead of actions.
 * @param {import("../types.js").ConversationAttachments} [options.attachments]
 * @param {typeof fetch} [options.fetch]
 * @param {import("../types.js").ConversationHost} [options.host]
 * @param {import("../types.js").ConversationDeliveryTimingObserver} [options.onDeliveryTiming]
 * @param {readonly string[]} [options.hostDeliveryStages]
 * @param {boolean} [options.persistCommentary]
 * @param {boolean} [options.completedEnvelope]
 * @param {import("../types.js").ConversationLimits} [options.limits]
 * @param {{ heartbeatMs?: number, leaseMs?: number, pollMs?: number }} [options.turnLease] How a running turn holds its
 *   conversation's lease (conversationTurnLeases' CONVERSATION_TURN_LEASE_TIMING when left out).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [options.logger]
 */
// readable-check: allow method-probe - input validation: the facilities an application hands the runtime are checked before it is built
export function createConversationRuntime({ engine: defaultEngine = "api", defaultIntegrationId, storage: suppliedStorage, authorize, connections,
  apiClientFactory, apiHistory, apiTurnNote, messageAuthor, actions, toolPolicy, toolCatalog, attachments: suppliedAttachments, fetch, host: defaultHost, onDeliveryTiming,
  hostDeliveryStages, persistCommentary = true, completedEnvelope = false, limits = DEFAULT_LIMITS, turnLease = CONVERSATION_TURN_LEASE_TIMING,
  logger = silentLogger }) {
  if (typeof authorize !== "function") throw new TypeError("Conversation access requires an authorize function.");
  if (onDeliveryTiming !== undefined && typeof onDeliveryTiming !== "function") throw new TypeError("Delivery timing requires a server-owned observer.");
  const deliveryHostStages = normalizeConversationDeliveryHostStages(hostDeliveryStages);
  if (typeof completedEnvelope !== "boolean") throw new TypeError("Completed envelope policy requires a server-side boolean.");
  if (typeof persistCommentary !== "boolean") throw new TypeError("Conversation commentary persistence requires an explicit server-side boolean.");
  if (apiHistory !== undefined && typeof apiHistory !== "function") throw new TypeError("API request history requires a server-owned selector.");
  if (apiTurnNote !== undefined && typeof apiTurnNote !== "function") throw new TypeError("An API turn note requires a server-owned selector.");
  if (messageAuthor !== undefined && typeof messageAuthor !== "function") throw new TypeError("A message author requires a server-owned selector.");
  if (toolCatalog && (actions || toolPolicy)) throw new TypeError("Supply the existing tool catalog or actions and toolPolicy, not both.");
  // Whether the configured host prepares its own conversations, which then need no runtime storage.
  const hostPrepares = Boolean(defaultHost?.conversation);
  const storage = (suppliedStorage || !hostPrepares) ? createReentrantConversationStorage(suppliedStorage) : null;
  const transcript = storage ? createConversationTranscript({ storage, applicationTurns: true }) : null;
  const streams = createConversationStreams();
  let closed = false;
  const isClosed = () => closed;
  const providers = createConversationProviderFactory({ connections, apiClientFactory, fetch, limits, actions, toolCatalog });
  const catalog = toolCatalog || (actions ? createServiceToolCatalog(actions, { ...limits, isActionAvailable: toolPolicy }) : null);
  if (completedEnvelope && !catalog) throw new TypeError("Completed envelopes require an application tool catalogue.");
  const maximumToolCalls = limits.maxToolCalls ?? 32;
  if (!Number.isSafeInteger(maximumToolCalls) || maximumToolCalls < 1) throw new TypeError("Invalid application tool-call limit.");
  const maximumInput = limits.maxInputCharacters ?? 32_000;
  if (!Number.isSafeInteger(maximumInput) || maximumInput < 1) throw new TypeError("Invalid conversation input limit.");
  const maximumFinalReply = limits.maxFinalReplyCharacters ?? Infinity;
  if (limits.maxFinalReplyCharacters !== undefined && (!Number.isSafeInteger(maximumFinalReply) || maximumFinalReply < 1)) {
    throw new TypeError("Invalid conversation final reply limit.");
  }
  const maximumCompletedOutput = limits.maxOutputCharacters ?? 64_000;
  if (completedEnvelope && (!Number.isSafeInteger(maximumCompletedOutput) || maximumCompletedOutput < 1)) {
    throw new TypeError("Invalid completed envelope output limit.");
  }
  const maximumContinuity = limits.maxContinuityCharacters ?? 128_000;
  if (!Number.isSafeInteger(maximumContinuity) || maximumContinuity < 1) throw new TypeError("Invalid conversation continuity limit.");
  const maximumAttachmentBytes = limits.maxAttachmentBytes ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maximumAttachmentBytes) || maximumAttachmentBytes < 1) throw new TypeError("Invalid conversation attachment byte limit.");
  // readable-check: allow method-probe - input validation: an application's attachments must bring their resolve function
  if (suppliedAttachments !== undefined && typeof suppliedAttachments?.resolve !== "function") throw new TypeError("Conversation attachments require an authorized resolve function.");
  const attachments = suppliedAttachments ?? NO_ATTACHMENTS;
  if (limits.timeoutMs !== undefined && (!Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1)) {
    throw new TypeError("Invalid conversation request time limit.");
  }

  const leaseTiming = { ...CONVERSATION_TURN_LEASE_TIMING, ...turnLease };
  for (const [name, value] of Object.entries(leaseTiming)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`The turn lease's ${name} must be a positive whole number.`);
  }
  // A runtime-stored conversation's running turn, its Stop and its steers are found through the storage's turn leases,
  // on whichever server a request reaches; a storage without them shares its leases only within this process.
  const turnLeases = createConversationTurnLeases({ store: conversationTurnLeaseStore(suppliedStorage), timing: leaseTiming, logger });

  function assertRuntimeOpen() {
    if (closed) throw failure("This conversation runtime is closed.", "conversation_runtime_closed", 409, { messageCode: "assistant.conversation.runtimeClosed" });
  }

  const events = createConversationEvents({ authorize, isClosed, storage, streams, completedEnvelope, logger });
  const reads = createConversationReads({ storage, transcript, streams, turnLeases, attachmentsOffered: suppliedAttachments !== undefined, completedEnvelope });
  const relay = createConversationTurnRelay({ leases: turnLeases, events, storage, heartbeatMs: leaseTiming.heartbeatMs, logger });
  const entries = createConversationEntries({ storage, transcript, streams, providers, events, turnLeases, catalog, defaultEngine, defaultIntegrationId,
    persistCommentary, completedEnvelope });
  const delivery = createConversationDelivery({ storage, transcript, events, entries, reads, limits, persistCommentary, completedEnvelope,
    maximumFinalReply, maximumCompletedOutput });
  const completedResponses = createCompletedResponses({ storage, transcript, events, catalog, isClosed, completedEnvelope, maximumToolCalls });
  const turnDelivery = createConversationTurnDelivery({ storage, streams, events, reads, delivery, attachments, persistCommentary, maximumContinuity,
    maximumAttachmentBytes });
  const turns = createConversationTurns({ storage, streams, events, entries, reads, delivery, turnDelivery, catalog, apiHistory, apiTurnNote, isClosed,
    completedEnvelope, maximumToolCalls, maximumFinalReply, maximumCompletedOutput, timeoutMs: limits.timeoutMs });
  const sending = createConversationSending({ storage, events, entries, reads, turns, turnLeases, onDeliveryTiming, deliveryHostStages, completedEnvelope,
    maximumInput, messageAuthor, logger });
  const stopping = createConversationStopping({ storage, entries, events, delivery, turnLeases });
  const goals = createConversationGoals({ events, entries, reads, sending, stopping, catalog });
  const replacement = createConversationReplacement({ storage, providers, events, entries, reads, delivery, completedEnvelope, defaultIntegrationId,
    maximumContinuity });
  const lifecycle = createNativeConversationLifecycle({ authorize, defaultHost, hostPrepares, providers, entries, events, stopping, assertRuntimeOpen });
  const handles = createConversationHandles({ entries, storage, defaultHost, events, reads, sending, goals, delivery, stopping, replacement,
    completedResponses, relay, completedEnvelope, persistCommentary, defaultIntegrationId });

  // Persistent and scoped conversations run under the host's own admission and write lease. These
  // operations share the scoped owner and open no entry or queue here.

  async function projectStoredPersistentConversation(options) {
    assertRuntimeOpen();
    return scopedConversations.projectStoredPersistentConversation(options);
  }

  async function readPersistentConversation(options) {
    assertRuntimeOpen();
    return scopedConversations.readPersistentConversation(options);
  }

  async function startPersistentConversationTurn(options) {
    assertRuntimeOpen();
    return scopedConversations.startPersistentConversationTurn(options);
  }

  async function inspectPersistentConversationAdmission(options) {
    assertRuntimeOpen();
    return scopedConversations.inspectPersistentConversationAdmission(options);
  }

  async function preparePersistentConversationChangeover(options) {
    assertRuntimeOpen();
    return scopedConversations.preparePersistentConversationChangeover(options);
  }

  async function inspectPersistentConversationDelivery(options) {
    assertRuntimeOpen();
    return scopedConversations.inspectPersistentConversationDelivery(options);
  }

  async function stopPersistentConversation(options) {
    assertRuntimeOpen();
    return scopedConversations.stopPersistentConversation(options);
  }

  /**
   * A person's stop of one background task (a command or agent the engine runs beside its turn) in a conversation
   * open on this server: the turn keeps running. The application authorizes it as a Stop ("cancel") before anything
   * else; the engine refuses a task that is not running and answers whether it stopped.
   * @param {{ conversationId: string, namespace?: string, taskId: string, context: object }} options `namespace`: a
   *   host-prepared conversation's namespace, which its open entry is kept under.
   */
  async function stopPersistentConversationBackgroundTask({ conversationId, namespace, taskId, context } = {}) {
    assertRuntimeOpen();
    if (typeof conversationId !== "string" || !conversationId.trim()) throw new TypeError("A conversation id is required.");
    await events.access(context, conversationId, "cancel");
    const entry = entries.find(namespace || conversationId);
    if (!entry || entry.id !== conversationId || entry.disposed) {
      throw failure("This conversation is not open on this server, so its background tasks cannot be stopped here.",
        "conversation_background_task_unavailable", 409, { messageCode: "assistant.conversation.backgroundTaskUnavailable" });
    }
    await entry.initializing;
    await events.access(context, conversationId, "cancel", entry);
    if (reads.capabilities(entry).backgroundTasks !== true) {
      throw failure("This assistant cannot stop a single background task.", "conversation_background_task_unsupported", 400,
        { messageCode: "assistant.conversation.backgroundTaskUnsupported" });
    }
    return entry.provider.stopBackgroundTask({ taskId, context });
  }

  async function deletePersistentConversation(options) {
    assertRuntimeOpen();
    return scopedConversations.deletePersistentConversation(options);
  }

  async function runScopedTurn(options) {
    assertRuntimeOpen();
    if (["createEphemeralConversation", "startEphemeralConversationTurn", "waitForEphemeralConversationTurn", "stopEphemeralConversation"]
      // readable-check: allow method-probe - input validation: a scoped turn's caller passes its admitted conversation operations
      .some(name => typeof options.operations?.[name] !== "function")) {
      throw new TypeError("A scoped turn requires its existing admitted conversation operations.");
    }
    return scopedConversations.runScopedConversationTurn(options);
  }

  // Trusted server lifecycle: the application deleted or archived a logical
  // conversation that it binds through its own commands. Its open entry, if
  // any, leaves memory and its handles close. Nothing is opened; native and
  // storage-owned conversations keep their own disposal.
  async function retireOpenConversation({ namespace, sessionId }) {
    const entry = entries.find(namespace);
    if (!entry || entry.id !== sessionId) return { retired: false };
    if (!entry.conversation?.commands) {
      throw new TypeError("Only a logical conversation bound through its commands retires without disposal.");
    }
    await entry.initializing.catch(() => {});
    return serial(entry, async () => {
      if (entry.disposed || entries.find(namespace) !== entry) return { retired: false };
      entries.retire(entry);
      return { retired: true };
    });
  }

  // A host publication from the native owner of an open entry. Nothing
  // subscribes to a provider or keeps another observer registry.
  async function publishNative({ namespace, sessionId, event }) {
    const entry = entries.find(namespace);
    if (!entry || entry.id !== sessionId || entry.disposed || !entry.conversation) return;
    await entry.initializing;
    return entry.conversation.commands ? events.publish(entry, event) : entry.provider.publishNative(event);
  }

  async function close() {
    closed = true;
    const results = await Promise.allSettled(entries.list().map(entry => serial(entry, async () => {
      await entry.initializing;
      const result = await stopping.disposeEntry(entry);
      if (result?.ok === false) throw Object.assign(new Error(result.error || "Native cleanup could not be confirmed."), result);
    })));
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Some conversations could not be safely closed. Restore their storage or execution host and retry close().");
  }

  return Object.freeze({
    // The turn lease methods the storage lacks, without which its conversations' turns are shared only within this
    // process; none for a runtime whose host prepares every conversation, under its own admission.
    missingTurnLeaseMethods: storage ? missingTurnLeaseMethods(suppliedStorage) : Object.freeze([]),
    projectStoredPersistentConversation,
    readPersistentConversation,
    // A native read's input for the output after a record's cursor; it opens nothing, so it needs no open runtime.
    persistentConversationReadAfter: scopedConversations.persistentConversationReadAfter,
    startPersistentConversationTurn,
    inspectPersistentConversationAdmission,
    preparePersistentConversationChangeover,
    inspectPersistentConversationDelivery,
    stopPersistentConversation,
    stopPersistentConversationBackgroundTask,
    deletePersistentConversation,
    runScopedTurn,
    inspectNativeTemporaryActivity: lifecycle.inspectNativeTemporaryActivity,
    releaseNativeRenewalPredecessorProcessExitProof: lifecycle.releaseNativeRenewalPredecessorProcessExitProof,
    releaseNativeRenewalSuccessorProcessExitProof: lifecycle.releaseNativeRenewalSuccessorProcessExitProof,
    generateNativeRenewalHandover: lifecycle.generateNativeRenewalHandover,
    seedNativeRenewalHandover: lifecycle.seedNativeRenewalHandover,
    updateNativeConversationSettings: lifecycle.updateNativeConversationSettings,
    ensureNativeConversation: lifecycle.ensureNativeConversation,
    createNativeConversation: lifecycle.createNativeConversation,
    runNativeDetachedConversation: lifecycle.runNativeDetachedConversation,
    open: handles.open,
    closeNativeProject: lifecycle.closeNativeProject,
    beginNativeShutdown: lifecycle.beginNativeShutdown,
    invalidateNativeRuntimes: lifecycle.invalidateNativeRuntimes,
    reconcileNativeSessions: lifecycle.reconcileNativeSessions,
    unsubscribeNativeSessions: lifecycle.unsubscribeNativeSessions,
    interruptNativeDetachedConversation: lifecycle.interruptNativeDetachedConversation,
    deleteNativeDetachedConversation: lifecycle.deleteNativeDetachedConversation,
    listNativeConversationStorage: lifecycle.listNativeConversationStorage,
    retireNativeConversationHistory: lifecycle.retireNativeConversationHistory,
    disposeNative: lifecycle.disposeNative,
    retireOpenConversation,
    publishNative,
    close
  });
}
