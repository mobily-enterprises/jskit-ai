/**
 * The failure of a prompt Claude has not acknowledged within its window. A steer's carries `steerOnly`: it is that
 * message's alone, so its sender neither stops Claude's process nor fails the turn the steer was for.
 */
function uncertainDelivery(steer) {
  return Object.assign(new Error("Claude has not acknowledged this prompt. Its delivery is uncertain."),
    { code: "assistant_claude_admission_unknown", delivery: "uncertain", ...(steer ? { steerOnly: true } : {}) });
}

/**
 * The prompt a frame acknowledges, or "": its queued lifecycle or its user echo, the only frames that settle its
 * admission (a started or completed lifecycle always follows one of them).
 * @param {Record<string, any>} frame
 */
export function acknowledgedPrompt(frame) {
  if (frame?.type === "user") return frame.uuid || "";
  return frame?.type === "command_lifecycle" && frame.state === "queued" ? frame.command_uuid || "" : "";
}

/**
 * Claude's window to acknowledge each prompt a native turn sends. The window measures Claude, not the host:
 * - it opens once the prompt is written (a slow write is the host's), and an acknowledgement (see acknowledgedPrompt)
 *   counts when its frame arrives (notice), not once the frames before it have been stored;
 * - an unanswered window fails a first prompt as uncertain;
 * - a steer it only marks uncertain: the running turn and its tools go on, a late acknowledgement still delivers it
 *   (reclaim), and it is retired as uncertain only when the turn settles without one (retireUncertain). Ending the
 *   turn instead would fail a steer Claude has queued and will answer, whenever the host is slow to process frames.
 * @param {object} turn The native turn's own records.
 * @param {Map<string, Record<string, any>>} turn.admissions Each unsettled prompt's admission, by its native id.
 * @param {Set<string>} turn.inFlight The prompts Claude has not finished.
 * @param {Set<string>} turn.waitingSteers The steers Claude has not begun reading.
 * @param {(event: Record<string, any>) => unknown} turn.publish
 */
export function createClaudeAdmissionWindows({ admissions, inFlight, waitingSteers, publish }) {
  /**
   * Records a prompt's admission, unsettled until Claude acknowledges it (or its window passes).
   * @param {string} uuid
   * @param {{ accept: () => Promise<unknown>, receiptOwner: object | null }} admission
   */
  function register(uuid, { accept, receiptOwner }) {
    const admitted = Promise.withResolvers();
    void admitted.promise.catch(() => {});
    const pending = { ...admitted, accept, timer: null, receiptOwner, acknowledged: false, uncertain: null };
    admissions.set(uuid, pending);
    return pending;
  }

  /** @param {Record<string, any>} pending */
  function acknowledge(pending) {
    pending.acknowledged = true;
    clearTimeout(pending.timer);
  }

  /**
   * Opens a written prompt's window.
   * @param {string} uuid
   * @param {Record<string, any>} pending
   * @param {{ steer: boolean, timeoutMs: number }} options
   */
  function open(uuid, pending, { steer, timeoutMs }) {
    if (pending.acknowledged || admissions.get(uuid) !== pending) return;
    pending.timer = setTimeout(() => {
      if (admissions.get(uuid) !== pending || pending.acknowledged) return;
      if (!steer) {
        admissions.delete(uuid);
        pending.reject(uncertainDelivery());
        return;
      }
      pending.uncertain = uncertainDelivery(true);
      inFlight.delete(uuid);
      waitingSteers.delete(uuid);
      void Promise.resolve(publish({ type: "diagnostic", stage: "steering_uncertain", messageId: uuid,
        pendingCommands: inFlight.size })).catch(() => {});
    }, timeoutMs);
  }

  /**
   * A frame as the process reads it, ahead of its turn to be processed (claudeClient's onFrameRead). A late
   * acknowledgement reclaims its steer at once, so no settling frame read before it retires the steer as uncertain.
   * @param {Record<string, any>} frame
   */
  function notice(frame) {
    const uuid = acknowledgedPrompt(frame);
    const pending = uuid && admissions.get(uuid);
    if (!pending) return;
    acknowledge(pending);
    reclaim(uuid);
  }

  /**
   * A steer whose window passed is Claude's again once Claude answers for it.
   * @param {string} uuid
   */
  function reclaim(uuid) {
    const late = admissions.get(uuid);
    if (!late?.uncertain) return;
    late.uncertain = null;
    inFlight.add(uuid);
  }

  /** Retires the steers Claude never acknowledged as uncertain, on their own, as their turn settles. */
  function retireUncertain() {
    for (const [uuid, pending] of admissions) {
      if (!pending.uncertain) continue;
      admissions.delete(uuid);
      pending.reject(pending.uncertain);
    }
  }

  return Object.freeze({
    register,
    acknowledge,
    open,
    notice,
    reclaim,
    retireUncertain
  });
}
