import { watch } from "vue";
import { normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { ASSISTANT_CONVERSATION_CHANGED } from "../../shared/conversationRealtime.js";

/**
 * What a browser does with a shared conversation's change notices (`assistant.conversation.changed`, ids only): a
 * notice for its surface refreshes the conversation list, and one for the conversation open here reads it again,
 * unless this browser is busy with it (its own answer streams, or a read is under way): then the read waits, and
 * every notice meanwhile gives one read once it is idle. A notice this reader's own message caused (`actorId`) reads
 * nothing again: this browser streamed that turn itself.
 * @param {object} dependencies
 * @param {() => string} dependencies.surfaceId The surface open here.
 * @param {() => string | null} dependencies.readerId The signed-in person here.
 * @param {() => string} dependencies.activeConversationId The conversation open here, or "".
 * @param {() => boolean} dependencies.busy Whether this browser's own answer streams or a read is under way.
 * @param {() => Promise<void>} dependencies.refreshList
 * @param {(conversationId: string) => Promise<void>} dependencies.readConversation
 */
function createConversationChangeFollower({ surfaceId, readerId, activeConversationId, busy, refreshList, readConversation }) {
  let due = false;
  // A change read under way: notices meanwhile give one more read once it ends.
  let reading = false;

  async function readOpenConversation() {
    const conversationId = activeConversationId();
    if (!conversationId) return;
    if (busy() || reading) {
      due = true;
      return;
    }
    due = false;
    reading = true;
    try {
      await readConversation(conversationId);
    } finally {
      reading = false;
    }
    if (due && !busy()) await readOpenConversation();
  }

  /**
   * A change notice arrived.
   * @param {{ surfaceId?: unknown, conversationId?: unknown, actorId?: unknown } | null | undefined} payload
   */
  async function notice(payload) {
    if (normalizeText(payload?.surfaceId).toLowerCase() !== surfaceId()) return;
    await refreshList();
    const actorId = normalizeRecordId(payload?.actorId, { fallback: "" });
    if (actorId && actorId === normalizeRecordId(readerId(), { fallback: "" })) return;
    if (normalizeRecordId(payload?.conversationId, { fallback: "" }) === activeConversationId()) await readOpenConversation();
  }

  /** This browser is no longer busy: a read a notice deferred runs now. */
  async function idle() {
    if (due) await readOpenConversation();
  }

  return Object.freeze({
    notice,
    idle
  });
}

/**
 * Follows a shared conversation's change notices in a component's scope: what createConversationChangeFollower does,
 * fed by the realtime runtime's `assistant.conversation.changed` events, with its deferred read run once `busy` ends.
 * Without the realtime runtime nothing arrives.
 * @param {Parameters<typeof createConversationChangeFollower>[0] & { enabled: import("vue").Ref<boolean> }} options
 */
function useConversationChanges({ enabled, ...follower }) {
  const changes = createConversationChangeFollower(follower);
  useRealtimeEvent({ event: ASSISTANT_CONVERSATION_CHANGED, enabled, onEvent: ({ payload }) => changes.notice(payload) });
  watch(follower.busy, busy => {
    if (!busy) changes.idle();
  });
}

export { createConversationChangeFollower, useConversationChanges };
