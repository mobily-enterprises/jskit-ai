import { ref, readonly } from "vue";
import { verifyBundleSignature } from "../../shared/bundleManifest.js";

// The app's live updates on the phone. On launch, and when the app comes back to the foreground, it asks the server
// which bundle to run (GET /api/mobile/bundles/current). A newer one (or an older one, after a withdrawal or a pin) is
// checked against the bundle key built into the app, downloaded in the background and set as the next bundle: it never
// replaces the screens mid-session. The next cold launch starts it, or a resume after the app was away for
// `resumeAfterMinutes`, and never while a form holds unsaved edits. Once the first screen is up, ready() tells the
// plugin the bundle started well; one that does not is rolled back by the plugin, and the runtime reports either
// outcome. Below the server's bundle floor (a 426 naming "bundle") it updates at once behind the "Updating…" screen,
// or, with no bundle this app can run, shows "please update". A phone that can't reach the server then stays on
// "Updating…", which says so and offers Try again: the store has nothing newer for it.

const CURRENT_PATH = "/api/mobile/bundles/current";
const REPORT_PATH = "/api/mobile/bundles/report";
const MINUTE_MS = 60_000;

function ignore() {}

/**
 * @param {object} options
 * @param {import("../native/liveUpdate.js").LiveUpdate} options.liveUpdate
 * @param {{ onActiveChange: (handler: (active: boolean) => void) => () => void }} options.appShell
 * @param {{ channel: string, publicKey: string, resumeAfterMinutes: number }} options.settings config.mobile.liveUpdate.
 * @param {string} options.platform "ios" or "android".
 * @param {string} options.nativeVersion The app's own native version.
 * @param {() => Promise<string>} options.readRunningVersion The version of the bundle running now.
 * @param {(path: string, init?: RequestInit) => Promise<Response>} options.fetchServer Sends a request to a server path.
 * @param {(path: string) => string} options.serverAddress A server path as the absolute URL the plugin downloads.
 * @param {() => boolean} options.hasUnsavedEdits Whether a form on the page holds unsaved edits.
 * @param {() => void} options.onNativeUpdateRequired Shows "please update".
 * @param {() => number} options.now
 * @param {{ warn: (...args: unknown[]) => void }} options.logger
 */
function createLiveUpdateRuntime({
  liveUpdate,
  appShell,
  settings,
  platform,
  nativeVersion,
  readRunningVersion,
  fetchServer,
  serverAddress,
  hasUnsavedEdits,
  onNativeUpdateRequired,
  now,
  logger
}) {
  const updating = ref(false);
  const updateFailed = ref(false);
  let forcing = false;
  let runningVersion = "";
  let nextSet = false;
  let awaySince = 0;
  let checking = null;
  let stopListening = ignore;
  const enabled = liveUpdate.available && Boolean(settings.publicKey);

  /** Whether the offered bundle is the one the bundle key signed. */
  async function trusted(bundle) {
    const { manifest } = bundle;
    return manifest?.version === bundle.version && manifest.sha256 === bundle.sha256 && manifest.size === bundle.size &&
      verifyBundleSignature({ manifest, signature: bundle.signature, publicKey: settings.publicKey });
  }

  /** Downloads a trusted bundle when needed and makes it the next one; null makes the built-in one next. */
  async function prepare(bundle) {
    if (bundle === null) {
      await liveUpdate.setNext(null);
      nextSet = true;
      return;
    }
    if (!(await trusted(bundle))) {
      logger.warn(`Live bundle ${bundle.version} is not signed with this app's bundle key; it is not applied.`);
      return;
    }
    if (!(await liveUpdate.has(bundle.id))) {
      await liveUpdate.download({ id: bundle.id, url: serverAddress(bundle.url), sha256: bundle.sha256 });
    }
    await liveUpdate.setNext(bundle.id);
    nextSet = true;
  }

  async function askServer() {
    const query = new URLSearchParams({ platform, nativeVersion, bundleVersion: runningVersion, channel: settings.channel });
    const response = await fetchServer(`${CURRENT_PATH}?${query}`, { headers: { accept: "application/json" } });
    if (!response.ok) {
      throw new Error(`The live update check answered ${response.status}.`);
    }
    const answer = await response.json();
    if (answer.status === "update" || answer.status === "revert") {
      await prepare(answer.bundle ?? null);
    } else if (answer.status === "updateRequired") {
      onNativeUpdateRequired();
    }
    return answer.status;
  }

  /** One check at a time; a failed one waits for the next launch or resume. */
  function check() {
    if (!enabled) {
      return Promise.resolve("disabled");
    }
    checking ||= askServer().catch((error) => {
      logger.warn("The live update check failed.", error);
      return "failed";
    }).finally(() => {
      checking = null;
    });
    return checking;
  }

  function onActiveChange(active) {
    if (!active) {
      awaySince = now();
      return;
    }
    const away = awaySince ? now() - awaySince : 0;
    awaySince = 0;
    if (nextSet && away >= settings.resumeAfterMinutes * MINUTE_MS && !hasUnsavedEdits()) {
      void liveUpdate.reload();
      return;
    }
    void check();
  }

  /** Reads the running bundle's version, starts following the app's foreground, and checks once. */
  async function start() {
    if (!enabled) {
      return;
    }
    runningVersion = await readRunningVersion().catch(() => "");
    stopListening = appShell.onActiveChange(onActiveChange);
    await check();
  }

  function report(id, outcome) {
    return fetchServer(REPORT_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, outcome })
    }).catch(ignore);
  }

  /** The first screen is up: the bundle started well. Reports a bundle applied, or one the plugin rolled back. */
  async function markReady() {
    if (!liveUpdate.available) {
      return;
    }
    const { previousBundleId, currentBundleId, rollback } = await liveUpdate.ready();
    if (rollback && previousBundleId) {
      await report(previousBundleId, "failed");
    } else if (currentBundleId && currentBundleId !== previousBundleId) {
      await report(currentBundleId, "applied");
    }
  }

  /**
   * Below the server's bundle floor: fetch the current bundle and start it now, or ask for a store update. When the
   * server can't be reached or the bundle can't be fetched, `updateFailed` turns true and the next call tries again.
   */
  async function forceUpdate() {
    if (forcing) {
      return;
    }
    forcing = true;
    updating.value = true;
    updateFailed.value = false;
    try {
      const status = await check();
      if (nextSet) {
        await liveUpdate.reload();
      } else if (status === "failed") {
        updateFailed.value = true;
      } else {
        updating.value = false;
        // The server's "updateRequired" answer has already asked for it (askServer).
        if (status !== "updateRequired") onNativeUpdateRequired();
      }
    } catch (error) {
      logger.warn("The live update could not start the current bundle.", error);
      updateFailed.value = true;
    } finally {
      forcing = false;
    }
  }

  function stop() {
    stopListening();
    stopListening = ignore;
  }

  // Not frozen: updating is Vue state, which reactive() and proxyRefs() need extensible.
  return {
    updating: readonly(updating),
    updateFailed: readonly(updateFailed),
    start,
    check,
    markReady,
    forceUpdate,
    stop
  };
}

export { createLiveUpdateRuntime };
