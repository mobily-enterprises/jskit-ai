import { createTextError } from "../i18n.js";

// JSKIT reaches a device plugin through Capacitor's bridge, by the name the plugin registers natively, and never
// imports the plugin's own JavaScript. So an app installs (and its binary links) only the plugins its features use,
// and an app without one still builds; the interface in front of each plugin decides what the web and a missing
// plugin do.

/**
 * The part of Capacitor's runtime the interfaces read.
 * @typedef {object} CapacitorBridge
 * @property {() => string} getPlatform "web", "ios" or "android".
 * @property {(name: string) => boolean} isPluginAvailable
 * @property {<T>(name: string) => T} registerPlugin
 * @property {(path: string) => string} convertFileSrc A native file path as a URL the page can read.
 * @property {{ setStyle: (options: { style: string }) => Promise<void> }} [systemBars] Capacitor's System Bars
 *   plugin, inside a native app only.
 */

/**
 * The bridge on the web: no native plugin, and a file path is already a URL the page reads, as Capacitor's own web
 * runtime has it.
 * @type {CapacitorBridge}
 */
const WEB_BRIDGE = Object.freeze({
  getPlatform: () => "web",
  isPluginAvailable: () => false,
  registerPlugin: () => null,
  convertFileSrc: (path) => path
});

/**
 * Whether the page runs inside a native Capacitor app: the app's shell puts Capacitor's native bridge on the page,
 * whose isNativePlatform() is true, before any of the page's scripts runs.
 * @param {{ Capacitor?: { isNativePlatform?: unknown } }} globalObject
 */
function insideNativeApp(globalObject) {
  const capacitor = globalObject.Capacitor;
  // readable-check: allow method-probe - platform object: the native shell injects the global Capacitor bridge; on the web there is none, or Capacitor's web runtime
  return typeof capacitor?.isNativePlatform === "function" && capacitor.isNativePlatform() === true;
}

/**
 * Capacitor's bridge for this page. Inside a native app it is Capacitor's runtime, `@capacitor/core`, loaded only
 * there; on the web it is WEB_BRIDGE, so a web page never loads Capacitor's runtime for it.
 * @param {{ globalObject?: object }} [options]
 * @returns {Promise<CapacitorBridge>}
 */
async function loadCapacitorBridge({ globalObject = globalThis } = {}) {
  if (!insideNativeApp(globalObject)) {
    return WEB_BRIDGE;
  }
  const { Capacitor, SystemBars, registerPlugin } = await import("@capacitor/core");
  return Object.freeze({
    getPlatform: () => Capacitor.getPlatform(),
    isPluginAvailable: (name) => Capacitor.isPluginAvailable(name),
    registerPlugin: (name) => registerPlugin(name),
    convertFileSrc: (path) => Capacitor.convertFileSrc(path),
    systemBars: SystemBars
  });
}

/**
 * The native plugin registered under `name`, or null on the web and when the app has not installed it.
 * @template T
 * @param {CapacitorBridge} bridge
 * @param {string} name The plugin's native name, such as "Keyboard".
 * @returns {T | null}
 */
function nativePlugin(bridge, name) {
  if (bridge.getPlatform() === "web" || !bridge.isPluginAvailable(name)) {
    return null;
  }
  return bridge.registerPlugin(name);
}

/**
 * The error an interface throws when the app calls a feature whose plugin it has not installed.
 * @param {string} packageName The npm package the app installs, such as "@capacitor/share".
 */
function pluginNotInstalled(packageName) {
  return createTextError("jskit.mobile.native.pluginNotInstalled", { packageName });
}

export { WEB_BRIDGE, loadCapacitorBridge, nativePlugin, pluginNotInstalled };
