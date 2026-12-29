import { serial } from "./conversationEvents.js";
import { conversationStop, stopReason } from "./conversationRefusals.js";
import { dropConversationRuntimeRequest } from "./runtimeStateUpgrade.js";

/** @typedef {import("./conversationEntries.js").ConversationEntry} ConversationEntry */

// The newest messages cancelled in one conversation, refused if sent again.
const MAX_CANCELLED_MESSAGES = 100;

/**
 * Stopping work in an open conversation: stopping its turn, cancelling one message, retrying
 * a failed save, and disposing of its entry.
 * @param {object} dependencies
 * @param {import("../types.js").ReentrantConversationStorage | null} dependencies.storage
 * @param {import("./conversationEntries.js").ConversationEntries} dependencies.entries
 * @param {import("./conversationEvents.js").ConversationEvents} dependencies.events
 * @param {import("./conversationDelivery.js").ConversationDelivery} dependencies.delivery
 * @param {import("./conversationTurnLeases.js").ConversationTurnLeases} dependencies.turnLeases
 */
function createConversationStopping({ storage, entries, events, delivery, turnLeases }) {
  /**
   * Stops the conversation's running turn on whichever server runs it: a stored conversation's turn that another
   * server runs is stopped through its lease (conversationTurnLeases), and this Stop waits for it to end; one whose
   * server stopped renewing its lease is failed here, as its lease is taken over.
   * @param {ConversationEntry} entry
   * @param {object} [context]
   * @param {object} [input]
   * @param {string} [representation]
   * @param {{ timeLimit?: boolean, stop?: ReturnType<typeof conversationStop> }} [options]
   */
  async function stop(entry, context, input, representation, options) {
    const why = options?.stop ?? conversationStop(context, options);
    if (representation !== "native" && !entry.conversation && !entry.active && !entry.executionFailure) {
      const elsewhere = await turnLeases.stopElsewhere(entry.id, why);
      if (elsewhere.abandoned) await entries.interruptAbandoned(entry);
      if (elsewhere.stopped) return { stopped: true };
    }
    return stopHere(entry, context, input, representation, { ...options, stop: why });
  }

  /**
   * Stops the turn this server runs, if any.
   * @param {ConversationEntry} entry
   * @param {object} [context] The Stop request's context, whose signed-in person the stopped turn names; none when
   *   the runtime closes.
   * @param {object} [input]
   * @param {string} [representation]
   * @param {{ timeLimit?: boolean, stop?: ReturnType<typeof conversationStop> }} [options] timeLimit: the application's
   *   time limit stops the turn; stop: the stop to record, made for someone other than the context's person.
   */
  async function stopHere(entry, context, input, representation, options) {
    // Every engine's stopped turn says the same, on every path: who or what stopped it, and when. An engine's own stop
    // (the native representation's, or one with no turn this runtime runs) records the same stop.
    const why = options?.stop ?? conversationStop(context, options);
    if (representation === "native") return entry.provider.cancel({ context, input, representation, stop: why });
    const active = entry.active;
    if (!active && entry.executionFailure) {
      // The engine's turn may still run after a cleanup that was not confirmed: its record says this Stop too.
      await entry.provider.cancel({ context, stop: why });
      await retrySave(entry);
      if (entry.cleanupTurnId && !entry.conversation) await storage.write(entry.id, async transaction => {
        const turn = await transaction.readTurn(entry.cleanupTurnId);
        await transaction.updateTurnMetadata(entry.cleanupTurnId,
          { runtime: { ...turn.metadata.runtime, status: "cancelled", error: why.message, stopped: why.stopped } });
      });
      entry.executionFailure = null;
      entry.cleanupTurnId = null;
      entry.error = why.message;
      entry.stopped = why.stopped;
      return { stopped: true };
    }
    if (!active) {
      if (!entry.conversation && !entry.driver.canonicalTranscript) return { stopped: false };
      const metadata = { runtime: await entries.readState(entry) };
      const result = await entry.provider.cancel({ configuration: metadata.runtime.configuration, context, stop: why });
      return { stopped: result?.interrupted === true || result?.operationOutcome === "interrupted" };
    }
    active.controller.abort(stopReason(why));
    await active.done;
    if (entry.executionFailure) throw entry.executionFailure;
    return { stopped: true };
  }

  /**
   * Cancel of one message in a runtime-owned conversation never waits for the conversation queue.
   * The message is recorded as cancelled at once, so a send of it still queued, or arriving later,
   * is refused as not sent; its own submission stops, ending any turn it started. A conversation the
   * runtime stores also saves it with its runtime state (cancelledMessageIds, the newest
   * MAX_CANCELLED_MESSAGES), so a send through another server sharing that storage is refused too.
   * Its unconfirmed request or pending native attempt is discarded afterwards, in queue order. A
   * message already accepted stays history.
   * @param {ConversationEntry} entry
   * @param {object} context
   * @param {string} messageId
   * @param {string} representation
   */
  async function cancelDelivery(entry, context, messageId, representation) {
    entry.cancelledMessages.delete(messageId);
    entry.cancelledMessages.add(messageId);
    if (entry.cancelledMessages.size > MAX_CANCELLED_MESSAGES) entry.cancelledMessages.delete(entry.cancelledMessages.values().next().value);
    if (!entry.conversation) await storage.write(entry.id, async transaction => {
      const metadata = await transaction.readMetadata();
      const earlier = (metadata.runtime.cancelledMessageIds || []).filter(id => id !== messageId);
      metadata.runtime.cancelledMessageIds = [...earlier, messageId].slice(-MAX_CANCELLED_MESSAGES);
      await transaction.writeMetadata(metadata);
    });
    const interrupted = Boolean(entry.active?.requests.has(messageId)) ||
      !entry.conversation && await turnLeases.answersElsewhere(entry.id, messageId);
    if (interrupted) await stop(entry, context, undefined, representation);
    void serial(entry, async () => {
      await events.access(context, entry.id, "cancel", entry);
      if (entry.conversation) {
        await delivery.nativeChangeover(entry, context, null, () => { throw new Error("Cancel never sends a message."); }).discard({ messageId });
        return;
      }
      await storage.write(entry.id, async transaction => {
        const metadata = await transaction.readMetadata();
        if (metadata.runtime.request?.messageId !== messageId) return;
        dropConversationRuntimeRequest(metadata.runtime);
        await transaction.writeMetadata(metadata);
      });
    }).catch(() => {});
    return { ok: true, cancelled: true, messageId, interrupted };
  }

  /** @param {ConversationEntry} entry */
  async function retrySave(entry) {
    if (!entry.storageFailure || !entry.saveProgress) return { saved: false };
    const event = await entry.saveProgress();
    await events.emit(entry, event);
    return { saved: true };
  }

  /**
   * @param {ConversationEntry} entry
   * @param {object} [context]
   * @param {object} [options]
   * @param {string} [representation]
   */
  async function disposeEntry(entry, context, options, representation) {
    if (entry.conversation?.commands) { entries.retire(entry); return; }
    // Disposing of a conversation here stops only the turn this server runs.
    if (!entry.conversation) await stopHere(entry, context);
    await retrySave(entry);
    const result = await entry.provider.dispose(entry.conversation?.native?.scoped && representation === "native"
      ? { input: options, context } : representation === "native" ? options : undefined);
    if (result?.ok === false) return result;
    if (entry.conversation) await entry.active?.done;
    entries.retire(entry);
    return result;
  }

  return Object.freeze({
    stop,
    cancelDelivery,
    retrySave,
    disposeEntry
  });
}

/** @typedef {ReturnType<typeof createConversationStopping>} ConversationStopping */

export { createConversationStopping };
