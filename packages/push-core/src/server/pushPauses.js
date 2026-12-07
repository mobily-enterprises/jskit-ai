// When each kind's sender may send again after its service answered "slow down" (429 or 503) with a wait. Apple and
// Google count an app's sends by its key or project, whichever server sends them, so the wait one server hears holds
// every server: it is kept in push_pauses, which every server reads before it sends.

/**
 * @param {{ pushPauses: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} handles
 */
function createPushPauses({ pushPauses }) {
  /** Each paused kind's end, in milliseconds since the epoch: one statement, one row per kind at most. */
  async function read(options) {
    const rows = await pushPauses.queryAll({}, options);
    return new Map(rows.map((row) => [row.kind, new Date(row.pausedUntil).getTime()]));
  }

  /**
   * Holds every server's sends of these kinds until each one's end: one statement per kind, three kinds at most.
   * @param {Map<string, number>} untilByKind
   */
  async function pause(untilByKind, options) {
    for (const [kind, until] of untilByKind) {
      await pushPauses.createMany([{ kind, pausedUntil: new Date(until).toISOString() }], {
        ...options,
        onConflict: { keys: ["kind"], action: "merge", merge: ["pausedUntil"] }
      });
    }
  }

  return Object.freeze({ read, pause });
}

export { createPushPauses };
