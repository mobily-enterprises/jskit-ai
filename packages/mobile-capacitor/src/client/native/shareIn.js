// The `mobile.shareIn` interface: what another app shares into this one through the system share sheet, over
// @capgo/capacitor-share-target, which JSKIT reaches through Capacitor's bridge as "CapacitorShareTarget". On Android
// the plugin receives the share intent; on iOS it reads what the app's share extension (the ios-share-extension
// pattern) wrote to the App Group. Either way a share arrives as its title, its texts and its files as File objects.

const SHARE_TARGET = "CapacitorShareTarget";

/**
 * @typedef {{ title: string, texts: ReadonlyArray<string>, files: ReadonlyArray<File> }} SharedContent
 * @typedef {object} ShareIn
 * @property {boolean} available
 * @property {(handler: (shared: SharedContent) => void) => () => void} onShare
 */

/** @type {ShareIn} */
const NO_SHARE_IN = Object.freeze({
  available: false,
  onShare: () => () => {}
});

/**
 * @param {object} options
 * @param {{ addListener: (event: string, listener: (event: any) => void) => Promise<{ remove: () => Promise<void> }> } | null} options.plugin
 * @param {(path: string) => string} options.fileUrl
 * @param {typeof fetch} options.fetchImpl
 * @param {{ warn: (details: object, message: string) => void }} options.logger
 * @returns {ShareIn}
 */
function createShareIn({ plugin, fileUrl, fetchImpl, logger }) {
  if (plugin === null) return NO_SHARE_IN;

  async function fileOf(shared) {
    const uri = String(shared.uri || "");
    const readable = /^(?:https?|blob|data|capacitor):/iu.test(uri) ? uri : fileUrl(uri);
    const blob = await (await fetchImpl(readable)).blob();
    return new File([blob], String(shared.name || "shared-file"), { type: String(shared.mimeType || blob.type || "") });
  }

  function onShare(handler) {
    const listener = Promise.resolve(plugin.addListener("shareReceived", (event) => {
      Promise.all((event.files || []).map(fileOf))
        .then((files) => handler(Object.freeze({
          title: String(event.title || ""),
          texts: Object.freeze((event.texts || []).map(String)),
          files: Object.freeze(files)
        })))
        .catch((error) => logger.warn({ error: String(error?.message || error) }, "A shared file could not be read."));
    }));
    return () => {
      void listener.then((handle) => handle.remove());
    };
  }

  return Object.freeze({
    available: true,
    onShare
  });
}

export { NO_SHARE_IN, SHARE_TARGET, createShareIn };
