import { randomUUID } from "node:crypto";
import { runAfterCompaction } from "./afterCompaction.js";

/**
 * The host's afterCompaction option: asked once per compaction of an active turn, its non-empty text is steered into
 * that turn as a host note; empty text steers nothing.
 * @typedef {(details: { conversationId: string, turnId: string, trigger: string }) =>
 *   string | null | undefined | Promise<string | null | undefined>} ClaudeAfterCompaction
 */

/**
 * The host's afterCompaction for one native Claude turn. Once Claude has compacted the context of a turn that is
 * still active, the host's answer is steered into that same turn through the turn's own steering (prepareSteering,
 * then send) as a host note: a native input no host admits or records, so it never shows as the person's message,
 * and that owes no reply, so Claude's text after it keeps the role its own end gives it.
 * @param {{
 *   afterCompaction?: ClaudeAfterCompaction,
 *   conversationId: string,
 *   client: () => { send: Function } | null | undefined,
 *   holds: (lease: number) => boolean,
 *   prepareSteering: () => Promise<number>,
 *   send: (client: object, message: string, options: Record<string, any>) => Promise<void>,
 *   inFlight: Set<string>,
 *   admissions: Map<string, unknown>
 * }} turn The host's option and the native turn's steering: its process client, lease check, steering preparation,
 *   input send, and the inputs it awaits.
 */
export function createClaudeCompactionNotes({ afterCompaction, logger, conversationId, client, holds, prepareSteering, send, inFlight,
  admissions }) {
  const notes = new Set();

  async function steer(note, lease) {
    const native = client();
    if (!native || !holds(lease)) throw new Error("The Claude turn this host note was for has ended.");
    await prepareSteering();
    if (!holds(lease)) throw new Error("The Claude turn this host note was for has ended.");
    const uuid = randomUUID();
    notes.add(uuid);
    try {
      await send(native, note, { messageId: uuid, accept: async () => {}, steer: true });
    } catch (error) {
      // An unsent or unacknowledged note leaves the turn to the inputs it had.
      notes.delete(uuid);
      inFlight.delete(uuid);
      admissions.delete(uuid);
      throw error;
    }
  }

  /**
   * Claude's compact_boundary frame for active turn `turnId`, under the turn's lease. The host is asked without
   * holding up the frame; runAfterCompaction logs its failure, or the steer's.
   * @param {Record<string, any>} frame
   * @param {string} turnId
   * @param {number} lease
   */
  function compacted(frame, turnId, lease) {
    for (const uuid of notes) if (!inFlight.has(uuid)) notes.delete(uuid);
    const trigger = typeof frame.compact_metadata?.trigger === "string" && frame.compact_metadata.trigger || "auto";
    void runAfterCompaction({ afterCompaction, logger, conversationId, turnId, trigger, steer: note => steer(note, lease) });
  }

  // Whether input `uuid` is a host note.
  function isNote(uuid) {
    return notes.has(uuid);
  }

  return Object.freeze({
    compacted,
    isNote
  });
}
