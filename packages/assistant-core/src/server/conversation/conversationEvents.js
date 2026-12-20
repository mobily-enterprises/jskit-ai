import { resolveActor } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { loggableError, resolveApiErrorStatus } from "@jskit-ai/kernel/server/runtime/errors";
import { isCompletedEnvelopeTurn } from "./transcript.js";
import { failure } from "./conversationRefusals.js";
import { submittedMessage } from "./conversationReads.js";

/** @typedef {import("./conversationEntries.js").ConversationEntry} ConversationEntry */

// How long a subscriber's authorization covers the streamed deltas that follow it.
const STREAMED_DELTA_AUTHORIZATION_MS = 1000;

/**
 * Runs one conversation entry's operations in order: each waits for the one before it.
 * @param {ConversationEntry} entry
 * @param {() => unknown} callback
 */
function serial(entry, callback) {
  const operation = entry.pending.then(callback);
  entry.pending = operation.catch(() => {});
  return operation;
}

/**
 * Who may use an open conversation, and what its subscribers hear: authorization for each
 * operation, events, the phase, and the publications of a provider or host.
 * @param {object} dependencies
 * @param {import("../types.js").ConversationAuthorize} dependencies.authorize
 * @param {() => boolean} dependencies.isClosed Whether the runtime has closed.
 * @param {import("../types.js").ReentrantConversationStorage | null} dependencies.storage
 * @param {import("../types.js").ConversationStreams} dependencies.streams
 * @param {boolean} dependencies.completedEnvelope
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [dependencies.logger]
 */
function createConversationEvents({ authorize, isClosed, storage, streams, completedEnvelope, logger = silentLogger }) {
  // Each entry's last saved turn whose completed-envelope marker was read. A turn's marker is written with its authored
  // message and never changes, so the hundreds of deltas of one reply read it once, not once each.
  const envelopeMarks = new WeakMap();

  /**
   * Whether the saved turn carries the completed-envelope marker; false while it is not saved.
   * @param {ConversationEntry} entry
   * @param {string} turnId
   */
  async function savedEnvelopeMark(entry, turnId) {
    const known = envelopeMarks.get(entry);
    if (known?.turnId === turnId) return known.marked;
    const turn = await storage.read(entry.id, transaction => transaction.readTurn(turnId));
    if (!turn) return false;
    const marked = isCompletedEnvelopeTurn(turn);
    envelopeMarks.set(entry, { turnId, marked });
    return marked;
  }

  /**
   * Send and its immediate admission share one authorization. Dispatch, receipt admission and
   * every other operation authorize again.
   * @param {object} context
   * @param {string} id
   * @param {string} operation
   * @param {ConversationEntry} [entry]
   * @param {Set<string>} [grant] The operations this call already authorized.
   */
  async function access(context, id, operation, entry, grant) {
    assertOpen(entry);
    if (!grant?.has(operation)) {
      if (!await authorize({ context, conversationId: id, operation })) {
        throw failure("This conversation is not available to this identity.", "conversation_forbidden", 403);
      }
      grant?.add(operation);
    }
    assertOpen(entry);
  }

  /** @param {ConversationEntry} [entry] */
  function assertOpen(entry) {
    if (isClosed() || entry?.disposed) throw failure("This conversation handle is closed.", "conversation_handle_closed", 409, { messageCode: "assistant.conversation.handleClosed" });
  }

  /**
   * A subscriber hears an event once it is authorized again. A streamed delta (an in-progress
   * message) uses the subscriber's last authorization while it is under a second old: a reply
   * streams hundreds of deltas, each authorization is a read the stream waits for, and a
   * revoked subscriber still stops hearing the turn within a second. Every other event (an
   * admission, a phase, a saved message, a settlement) authorizes again.
   * @param {ConversationEntry} entry
   * @param {{ context: object, authorizedAt?: number }} subscription
   * @param {boolean} streamed
   */
  async function admitSubscriber(entry, subscription, streamed) {
    if (streamed && Date.now() - subscription.authorizedAt < STREAMED_DELTA_AUTHORIZATION_MS) {
      assertOpen(entry);
      return;
    }
    await access(subscription.context, entry.id, "subscribe", entry);
    subscription.authorizedAt = Date.now();
  }

  /**
   * Hands one event to a subscriber. Presentation failures cannot interrupt persistence or provider work.
   * @param {{ listener: (event: object) => unknown }} subscription
   * @param {object} event
   */
  function hear(subscription, event) {
    try { Promise.resolve(subscription.listener(event)).catch(() => {}); }
    catch { /* A failed observer does not own the conversation. */ }
  }

  /**
   * A subscription whose check failed ends, once and never silently: the server logs who, which conversation and why,
   * and the subscriber hears a last event, `subscription-ended` with the refusal's code and status (403 when the
   * identity may no longer see the conversation, 409 when the conversation closed, 500 for a check that failed), so its
   * page subscribes again or shows the refusal. A conversation that closed (the runtime closing, or its entry retired)
   * is a normal shutdown, logged as information; anything else is a warning.
   * @param {ConversationEntry} entry
   * @param {{ context: object, listener: (event: object) => unknown, ended?: boolean }} subscription
   * @param {any} error
   */
  function endSubscription(entry, subscription, error) {
    // Two events checked at once can both fail for one subscription; it ends once.
    if (subscription.ended) return;
    subscription.ended = true;
    entry.listeners.delete(subscription);
    const status = resolveApiErrorStatus(error);
    const code = status < 500 && error?.code ? String(error.code) : "assistant_subscription_check_failed";
    const closed = code === "conversation_handle_closed";
    try {
      logger[closed ? "info" : "warn"]({ event: "assistant.conversation.subscription.ended", conversationId: entry.id,
        actorId: resolveActor(subscription.context)?.id ?? null, code, status, err: loggableError(error) },
      closed ? "A conversation subscription ended: its conversation closed." : "A conversation subscription ended: its subscriber's check failed.");
    } catch { /* Logging never changes delivery. */ }
    hear(subscription, { conversationId: entry.id, type: "subscription-ended", code, status });
  }

  /**
   * @param {ConversationEntry} entry
   * @param {object} event
   * @param {() => boolean} [isCurrent] Whether the event still belongs to the current turn.
   */
  async function emit(entry, event, isCurrent) {
    const { completedEnvelope: _untrustedMarker, ...payload } = event;
    if (payload.type === "message" && ["assistant", "commentary", "thinking"].includes(payload.role) && payload.text?.trim()) {
      // Bound live streams deliberately omit private native turn identities.
      // Their current admitted request owns them; historical rows retain IDs.
      let request;
      if (payload.turnId) {
        request = [...(entry.active?.requests.values() || [])].find(request =>
          !request.sealed && (request.turnId === payload.turnId || request.nativeTurnId === payload.turnId));
      } else if (entry.conversation) {
        const current = entry.active?.request;
        if (current?.accepted && !current.sealed) request = current;
      }
      request?.deliveryTiming("first-response");
    }
    if (completedEnvelope && !entry.conversation) {
      const request = payload.messageId && entry.active?.requests.get(payload.messageId) ||
        payload.turnId && [...(entry.active?.requests.values() || [])].find(request => request.turnId === payload.turnId);
      let marked = isCompletedEnvelopeTurn(payload.patch?.turn) ||
        request?.completedEnvelope === true && request.input.origin === "application";
      if (!marked && payload.turnId) {
        try { marked = await savedEnvelopeMark(entry, payload.turnId); }
        catch { /* An unavailable receipt cannot establish presentation custody. */ }
      }
      if (!marked && payload.type === "message") marked =
        [...(payload.streaming?.messages || []), ...(payload.streaming?.completedMessages || [])]
          .some(message => message.messageId === payload.messageId && message.completedEnvelope === true && message.origin === "application");
      if (marked) payload.completedEnvelope = true;
    }
    const streamed = payload.type === "message" && payload.status === "inProgress";
    await Promise.all([...entry.listeners].map(async subscription => {
      try { await admitSubscriber(entry, subscription, streamed); }
      catch (error) {
        endSubscription(entry, subscription, error);
        return;
      }
      if (isCurrent && !isCurrent()) return;
      hear(subscription, structuredClone({ conversationId: entry.id, ...payload }));
    }));
  }

  /**
   * @param {ConversationEntry} entry
   * @param {string} phase
   * @param {string} [turnId]
   */
  async function setPhase(entry, phase, turnId) {
    if (!["", "preparing", "working", "compacting", "retrying", "background"].includes(phase)) throw new Error("Invalid conversation phase from the engine adapter.");
    if ((entry.phase || "") === phase) return;
    entry.phase = phase;
    await emit(entry, { type: "phase", phase, turnId });
  }

  /**
   * A publication of the entry's provider or host.
   * @param {ConversationEntry} entry
   * @param {object} event
   */
  async function publish(entry, event) {
    if (entry.disposed) return;
    const publicationOwner = entry.bindingOwner;
    const publicationSegment = entry.segmentId;
    const publicationActive = entry.active;
    // A native-backed bound conversation also uses configuration as a browser
    // invalidation. It has no command facade, but owns the same subscriptions.
    if (entry.conversation && (event.type === "configuration" || entry.conversation.commands && event.type === "phase")) {
      return emit(entry, event);
    }
    const payload = event.payload || {};
    if (Object.hasOwn(payload, "goal")) {
      entry.goal = payload.goal;
      await emit(entry, { type: "goal", goal: entry.goal });
    } else if (event.goalChanged) {
      await emit(entry, { type: "goal" });
    }
    const turn = payload.conversationLogPatch?.turn;
    if (turn) {
      await emit(entry, { type: "transcript", patch: payload.conversationLogPatch,
        ...(payload.conversationStream ? { streaming: payload.conversationStream } : {}) });
      const authored = submittedMessage(turn);
      const request = authored && entry.active?.requests.get(authored.messageId);
      // The original receipt already owns this row. Common admission is
      // still resolved by the dispatch continuation outside its queue.
      if (request) request.turnId = turn.turnId;
      for (const message of turn.messages || []) {
        if (!["assistant", "commentary", "thinking"].includes(message.role)) continue;
        await emit(entry, { type: "message", turnId: turn.turnId, messageId: message.messageId,
          ...(message.outputId ? { outputId: message.outputId } : {}),
          ...(["user", "application"].includes(turn.metadata?.runtime?.origin) ? { origin: turn.metadata.runtime.origin } : {}),
          role: message.role, text: message.text, at: message.at, status: "complete", persisted: true,
          streaming: payload.conversationStream || streams.read(entry.id) });
      }
    }
    if (payload.conversationStream) {
      const snapshot = payload.conversationStream;
      for (const message of snapshot.completedMessages || []) {
        if (turn?.messages?.some(saved => saved.messageId === message.messageId ||
          (message.outputId && saved.outputId === message.outputId))) continue;
        const request = publicationActive && [...publicationActive.requests.values()].find(request => request.turnId === message.turnId);
        const isCurrent = () => !entry.disposed && !request?.sealed && entry.active === publicationActive &&
          entry.bindingOwner === publicationOwner && entry.segmentId === publicationSegment;
        if (!request || !isCurrent()) continue;
        if (!request.admissionPublished) {
          request.progress.set(message.messageId, message);
          continue;
        }
        await emit(entry, { type: "message", ...message, streaming: snapshot }, isCurrent);
      }
      for (const message of snapshot.messages) {
        await emit(entry, { type: "message", ...message, streaming: snapshot });
      }
      if (!snapshot.messages.length) await emit(entry, { type: "message-complete", streaming: snapshot });
    }
    const nativeTurn = payload.agentSession?.turn;
    if (nativeTurn) {
      entry.nativePhase = nativeTurn.active
        ? ["preparing", "compacting", "retrying", "background"].includes(nativeTurn.phase) ? nativeTurn.phase : "working"
        : "";
      const request = entry.active?.request;
      if (!entry.active || request.accepted) {
        if (request?.deliveryCommitted) {
          try { await request.deliveryCommitted; }
          catch { return; } // Admission owns this failure; native cleanup must still settle.
        }
        await setPhase(entry, entry.nativePhase, request?.turnId);
      }
    }
  }

  return Object.freeze({
    access,
    emit,
    // readable-check: allow setter-seam - not a slot: setPhase records and announces a conversation's current phase
    setPhase,
    publish
  });
}

/** @typedef {ReturnType<typeof createConversationEvents>} ConversationEvents */

export { createConversationEvents, serial };
