// The `mobile.liveUpdate` interface: the app's live bundles on the phone, over @capawesome/capacitor-live-update
// ("LiveUpdate"), used self-hosted: the app's own server answers which bundle to run (mobile-live-updates-core), the
// plugin downloads it, checks its SHA-256 and starts it on the next launch, and goes back to the last good bundle when
// one does not call ready() within capacitor.config.json's readyTimeout. On the web, and in an app without the
// plugin, it is unavailable and does nothing.

const LIVE_UPDATE = "LiveUpdate";

/**
 * @typedef {{ previousBundleId: string | null, currentBundleId: string | null, rollback: boolean }} LiveUpdateReady
 * @typedef {object} LiveUpdate
 * @property {boolean} available
 * @property {() => Promise<LiveUpdateReady>} ready Tells the plugin the running bundle started well.
 * @property {(id: string) => Promise<boolean>} has Whether the bundle is already downloaded.
 * @property {(bundle: { id: string, url: string, sha256: string }) => Promise<void>} download Downloads a bundle's zip
 *   from an absolute URL; the plugin refuses one whose SHA-256 differs.
 * @property {(id: string | null) => Promise<void>} setNext The bundle the next launch starts; null for the built-in one.
 * @property {() => Promise<void>} reload Starts the next bundle now.
 */

/** @type {LiveUpdate} */
const NO_LIVE_UPDATE = Object.freeze({
  available: false,
  ready: async () => ({ previousBundleId: null, currentBundleId: null, rollback: false }),
  has: async () => false,
  download: async () => {},
  setNext: async () => {},
  reload: async () => {}
});

/**
 * @param {{ plugin: object | null }} options
 * @returns {LiveUpdate}
 */
function createLiveUpdate({ plugin }) {
  if (plugin === null) return NO_LIVE_UPDATE;

  function ready() {
    return plugin.ready();
  }

  async function has(id) {
    return (await plugin.getBundles()).bundleIds.includes(id);
  }

  function download({ id, url, sha256 }) {
    return plugin.downloadBundle({ bundleId: id, url, checksum: sha256 });
  }

  function setNext(id) {
    return plugin.setNextBundle({ bundleId: id });
  }

  function reload() {
    return plugin.reload();
  }

  return Object.freeze({
    available: true,
    ready,
    has,
    download,
    setNext,
    reload
  });
}

export { LIVE_UPDATE, NO_LIVE_UPDATE, createLiveUpdate };
