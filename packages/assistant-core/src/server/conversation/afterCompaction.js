// The host's afterCompaction option, shared by the Claude, Codex and OpenCode engine owners: once a running turn's
// context has been compacted, the host may hand back text that the engine steers into that same turn, as a host note
// rather than the person's message. The engine owners detect the compaction and supply their own steer and their
// logger; this holds the contract they share.

// The note's first line, so the model reads the steer as the application's, not the person's.
const HOST_NOTE_HEADING = "[Note from the application, not from the person]";

/**
 * Text steered into a turn as a host note.
 * @param {string} text
 * @returns {string}
 */
export function hostNoteText(text) {
  return `${HOST_NOTE_HEADING}\n${text}`;
}

/**
 * Calls the host's afterCompaction once for a finished compaction of a still-active turn, and steers non-empty text it
 * returns into that turn with `steer(note)`. An empty answer steers nothing; a callback (or steer) that throws is
 * logged as a warning on `logger`, and the turn goes on untouched.
 * @param {{
 *   afterCompaction?: ((details: { conversationId: string, turnId: string, trigger: string }) =>
 *     string | null | undefined | Promise<string | null | undefined>) | null,
 *   conversationId: string,
 *   turnId: string,
 *   trigger: string,
 *   steer: (note: string) => unknown,
 *   logger: import("@jskit-ai/kernel/server/types").RuntimeLogger
 * }} options
 * @returns {Promise<boolean>} Whether a note was steered.
 */
export async function runAfterCompaction({ afterCompaction, conversationId, turnId, trigger, steer, logger }) {
  if (typeof afterCompaction !== "function") return false;
  try {
    const answer = await afterCompaction({ conversationId: String(conversationId || ""), turnId: String(turnId || ""),
      trigger: String(trigger || "") });
    const text = typeof answer === "string" ? answer.trim() : "";
    if (!text) return false;
    await steer(hostNoteText(text));
    return true;
  } catch (error) {
    logger.warn({ error, conversationId, turnId, trigger }, "The host's afterCompaction failed; the turn goes on untouched.");
    return false;
  }
}
