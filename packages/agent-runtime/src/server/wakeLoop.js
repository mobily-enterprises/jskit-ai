// How the goals' and summaries' loops wait for work: they look when the notice their work's writer sends wakes them,
// and otherwise sleep until the time their last look named, the earliest due time or lease end they know of, or at
// most FALLBACK_MS, the slow look that finds a lease a stopped server left. A loop with nothing to wait for sends its
// database nothing between its looks (polling every few seconds sent a claim each time, on every server).

/** The longest a loop sleeps: a stopped server's lease is taken over at most this long after it ends. */
export const FALLBACK_MS = 60_000;
/** After a look that failed (the database unreachable), the next one. */
export const RETRY_MS = 5_000;
/** A due time already past when the look ended (held by another server's lock right now): looked at again this soon. */
export const PAST_DUE_MS = 1_000;

/**
 * The first of some times (Dates, ISO strings or milliseconds; missing ones left out), as a Date, or null.
 * @param {...(Date | string | number | null | undefined)} times
 */
export function earliest(...times) {
  const known = times.filter((time) => time != null).map((time) => new Date(time).getTime()).filter(Number.isFinite);
  return known.length ? new Date(Math.min(...known)) : null;
}

/**
 * Starts a loop that looks at once, then whenever it's woken and whenever its sleep ends. `look` does the work it finds
 * and answers when to look again (a Date or milliseconds), or nothing for FALLBACK_MS. A wake while a look runs has it
 * look again as soon as it ends.
 * @param {{ look: () => Promise<Date | number | null | undefined> }} settings
 * @returns {{ wake: () => void, stop: () => Promise<void> }}
 */
export function startWakeLoop({ look }) {
  let stopped = false;
  let running = null;
  let again = false;
  let timer = null;

  function nextLook(next) {
    const now = Date.now();
    const due = next instanceof Date ? next.getTime() : Number(next);
    if (next == null || !Number.isFinite(due)) return now + FALLBACK_MS;
    return due <= now ? now + PAST_DUE_MS : Math.min(due, now + FALLBACK_MS);
  }

  function wake() {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    clearTimeout(timer);
    timer = null;
    running = (async () => {
      for (;;) {
        again = false;
        let next;
        try {
          next = nextLook(await look());
        } catch {
          next = Date.now() + RETRY_MS;
        }
        if (!again || stopped) return next;
      }
    })().then((next) => {
      running = null;
      if (stopped) return;
      timer = setTimeout(wake, Math.max(0, next - Date.now()));
      timer.unref();
    });
  }

  async function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
    await running;
  }

  wake();
  return Object.freeze({
    wake,
    stop
  });
}
