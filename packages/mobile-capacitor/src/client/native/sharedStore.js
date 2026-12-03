import { createTextError } from "../i18n.js";

// The `mobile.sharedStore` interface: small values the screens write for the app's widgets and intents to read, over
// capacitor-widget-bridge ("WidgetBridgePlugin"): an App Group's UserDefaults on iOS, SharedPreferences of the same name
// on Android. Each write asks the widgets to reload. Values are JSON, at most 64 KB each.

const WIDGET_BRIDGE = "WidgetBridgePlugin";
const MAX_VALUE_BYTES = 64 * 1024;

/**
 * @typedef {object} SharedStore
 * @property {boolean} available
 * @property {(key: string, value: unknown) => Promise<void>} set
 * @property {(key: string) => Promise<unknown>} get The stored value, or null.
 * @property {(key: string) => Promise<void>} remove
 */

/** @type {SharedStore} */
const NO_SHARED_STORE = Object.freeze({
  available: false,
  set: async () => {},
  get: async () => null,
  remove: async () => {}
});

/**
 * @param {object} options
 * @param {{ setItem: Function, getItem: Function, removeItem: Function, reloadAllTimelines: Function, setRegisteredWidgets: Function } | null} options.plugin
 * @param {"ios" | "android"} options.platform
 * @param {{ group: string, androidWidgets: ReadonlyArray<string> }} options.settings `config.mobile.sharedStore`: the App
 *   Group (and SharedPreferences name), and the Android widget providers' class names.
 * @returns {SharedStore}
 */
function createSharedStore({ plugin, platform, settings }) {
  if (plugin === null || !settings.group) return NO_SHARED_STORE;
  const { group } = settings;
  let registered = platform !== "android" || settings.androidWidgets.length === 0;

  async function reloadWidgets() {
    if (!registered) {
      await plugin.setRegisteredWidgets({ widgets: [...settings.androidWidgets] });
      registered = true;
    }
    await plugin.reloadAllTimelines();
  }

  /** Writes one value (JSON, at most 64 KB) and reloads the widgets. */
  async function set(key, value) {
    const text = JSON.stringify(value ?? null);
    if (new TextEncoder().encode(text).length > MAX_VALUE_BYTES) {
      throw createTextError("jskit.mobile.sharedStore.tooLarge", { key, maxKb: MAX_VALUE_BYTES / 1024 });
    }
    await plugin.setItem({ key, group, value: text });
    await reloadWidgets();
  }

  async function get(key) {
    const { results } = await plugin.getItem({ key, group });
    if (results === null || results === undefined || results === "") return null;
    try {
      return JSON.parse(results);
    } catch {
      return null;
    }
  }

  async function remove(key) {
    await plugin.removeItem({ key, group });
    await reloadWidgets();
  }

  return Object.freeze({
    available: true,
    set,
    get,
    remove
  });
}

export { MAX_VALUE_BYTES, NO_SHARED_STORE, WIDGET_BRIDGE, createSharedStore };
