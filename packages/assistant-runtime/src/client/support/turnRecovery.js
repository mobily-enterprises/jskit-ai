// The server's answer to a turn's request sent again while the turn still runs, on this server or another, or after
// its server stopped without saving its end.
const UNCONFIRMED_TURN_CODE = "assistant_request_unconfirmed";
// The pause before each read of a turn whose stream ended early: at once, then 1, 2 and 4 s, then every 5 s.
const RECOVERY_PAUSE_MAX_MS = 5_000;

/**
 * Whether a turn's stream ended, after the server accepted the turn, without the turn's outcome: it dropped (a
 * network failure, a proxy, a server restarting) before its done event, or the server answered that the turn is
 * still running (`unconfirmed`). A stream that ended on the turn's done event, on a failure the server reported, on
 * a refusal (4xx) or on this browser's own abort has its outcome.
 * @param {{ doneStatus: string, failed: boolean, error: any }} ending The stream's done status ("" without one),
 * whether it reported a failure, and what its request threw (null when it ended cleanly).
 */
function endedWithoutOutcome({ doneStatus, failed, error }) {
  if (failed || error?.name === "AbortError") return false;
  if (doneStatus === "unconfirmed" || error?.code === UNCONFIRMED_TURN_CODE) return true;
  if (doneStatus) return false;
  const status = Number(error?.status);
  return !(status >= 400 && status < 500);
}

/**
 * Waits before the `attempt`th read of a turn whose stream ended early (the first at once), or until `signal`
 * aborts.
 * @param {number} attempt
 * @param {AbortSignal} signal
 */
function pauseBeforeReading(attempt, signal) {
  const pauseMs = attempt === 0 ? 0 : Math.min(1000 * 2 ** (attempt - 1), RECOVERY_PAUSE_MAX_MS);
  if (!pauseMs || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const resume = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", resume);
      resolve();
    };
    const timer = setTimeout(resume, pauseMs);
    signal.addEventListener("abort", resume, { once: true });
  });
}

export { UNCONFIRMED_TURN_CODE, endedWithoutOutcome, pauseBeforeReading };
