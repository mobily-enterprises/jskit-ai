/**
 * Codex's own turn outcome for a turn's ending (see turnEnding), which a host's checkpoint shows: only a person's Stop
 * is a user's cancel; the application's shutdown is a restart; the application's own Stop, its time limit and a
 * failure (an ending with no `stopped`) interrupt the turn. No ending given (an owner's caller that passes none) stays
 * a user's cancel.
 * @param {{ stopped?: { by: string } } | null | undefined} ending
 * @param {import("./codexTurn.js").CodexTurnOutcomes} turnOutcomes
 * @returns {string}
 */
export function codexStopOutcome(ending, turnOutcomes) {
  if (!ending || ending.stopped?.by === "person") return turnOutcomes.USER_CANCELLED;
  return ending.stopped?.by === "shutdown" ? turnOutcomes.SERVICE_RESTART : turnOutcomes.INTERRUPTED;
}
