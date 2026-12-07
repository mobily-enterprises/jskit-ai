/**
 * A lease as the turn leases read it: its holder (null when no turn runs) and counters as numbers.
 * @param {Record<string, any>} record
 */
function mapLeaseRecord(record) {
  return {
    holderToken: record.holderToken ?? null,
    messageSid: record.messageSid ?? null,
    turnRequestId: record.turnRequestId == null ? null : String(record.turnRequestId),
    expiresAt: Number(record.expiresAt),
    beat: Number(record.beat),
    stopSeq: Number(record.stopSeq),
    stopJson: record.stopJson ?? null,
    interruptToken: record.interruptToken ?? null,
    interruptJson: record.interruptJson ?? null
  };
}

/**
 * The lease of each conversation's running turn, on the assistantTurnLeases table, one row per conversation. Every
 * change is conditional: it writes only while the row still holds the values its caller read, so two servers never
 * both take a lease or both count a Stop as the same one.
 * @param {object} dependencies
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.turnLeases
 * @param {(reason: string) => import("@jskit-ai/resource-runtime/server/types").SystemContext} dependencies.systemContext
 */
function createRepository({ turnLeases, systemContext }) {
  const context = systemContext("a conversation's turn lease, reached by the conversation's id once its caller checked the conversation");

  /** The conversation's lease, or null when none of its turns has asked for one. */
  async function read(conversationId) {
    const record = await turnLeases.get(String(conversationId), {}, { context, missing: "skip" });
    return record ? mapLeaseRecord(record) : null;
  }

  /** The conversation's lease, made free when it has none. */
  async function ensure(conversationId) {
    await turnLeases.createMany([{ id: String(conversationId), expiresAt: 0, beat: 0, stopSeq: 0 }], {
      context, onConflict: { keys: ["id"], action: "ignore" }
    });
    const lease = await read(conversationId);
    if (!lease) throw new Error("The conversation's turn lease could not be recorded.");
    return lease;
  }

  /**
   * Writes `changes` to the conversation's lease while its fields still hold `expected`; false when they no longer do.
   * @param {unknown} conversationId
   * @param {Record<string, unknown>} expected
   * @param {Record<string, unknown>} changes
   */
  async function change(conversationId, expected, changes) {
    const written = await turnLeases.patch(String(conversationId), changes, {
      context, onlyIf: expected, missing: "skip", returning: "id"
    });
    return written !== null;
  }

  return Object.freeze({
    read,
    ensure,
    change
  });
}

export { createRepository };
