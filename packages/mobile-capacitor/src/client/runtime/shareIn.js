// What arrives from the share sheet waits here until the app's screen takes it: the app opens its own "upload shared
// files" page (config.mobile.shareIn.path), whose upload field calls takeShared().

/**
 * @param {object} options
 * @param {import("../native/shareIn.js").ShareIn} options.shareIn
 * @param {{ push: (path: string) => unknown }} options.router
 * @param {string} options.path The app's page for shared content; "" leaves it waiting for the app to ask.
 */
function createShareInbox({ shareIn, router, path }) {
  let pending = null;
  const listeners = new Set();

  function receive(shared) {
    pending = shared;
    for (const listener of [...listeners]) listener(shared);
    if (path) void router.push(path);
  }

  /** The waiting share, once: null when there is none. */
  function takeShared() {
    const shared = pending;
    pending = null;
    return shared;
  }

  /** Tells `listener` of each share as it arrives; returns the function that stops. */
  function onShare(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  const stop = shareIn.onShare(receive);
  return Object.freeze({
    available: shareIn.available,
    takeShared,
    onShare,
    stop
  });
}

export { createShareInbox };
