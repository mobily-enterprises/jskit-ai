// A test that proves what follows a deadline the code under test arms with `delayMs` (an acknowledgement that never
// comes, a Stop Claude never answers) runs that deadline itself instead of waiting out its real time. Every timer of
// that delay is held: one the code clears is cleared as usual, and one the test does not run fires at its real time,
// as before. The timers go back to the real ones when the test ends.
//
// `expire(operation, ready)` returns `operation` (a promise) once it settles. Meanwhile, once exactly one such deadline
// is pending and `ready()` holds, it lets the code under test settle for a macrotask and runs that deadline if it is
// still the only one: its time has run out. An operation that settles first, its deadline unexpired, is returned as is.
export function holdDeadlines(t, delayMs) {
  const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout;
  const pause = () => new Promise(resolve => setTimer(resolve, 5));
  const held = new Set();
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== delayMs) return setTimer(callback, delay, ...args);
    const deadline = { run: () => callback(...args) };
    deadline.handle = setTimer(() => { held.delete(deadline); deadline.run(); }, delay);
    held.add(deadline);
    return deadline.handle;
  });
  t.mock.method(globalThis, "clearTimeout", handle => {
    for (const deadline of held) if (deadline.handle === handle) held.delete(deadline);
    return clearTimer(handle);
  });
  t.after(() => { for (const deadline of held) clearTimer(deadline.handle); held.clear(); });
  return {
    async expire(operation, ready = () => true) {
      let settled = false;
      Promise.resolve(operation).then(() => { settled = true; }, () => { settled = true; });
      while (!settled) {
        if (held.size !== 1 || !(await ready())) { await pause(); continue; }
        await pause();
        if (settled || held.size !== 1) continue;
        const [deadline] = held;
        held.delete(deadline);
        clearTimer(deadline.handle);
        deadline.run();
        break;
      }
      return operation;
    }
  };
}
