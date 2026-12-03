import { Capacitor, registerPlugin } from "@capacitor/core";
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
 */

/** @type {CapacitorBridge} */
const CAPACITOR_BRIDGE = Object.freeze({
  getPlatform: () => Capacitor.getPlatform(),
  isPluginAvailable: (name) => Capacitor.isPluginAvailable(name),
  registerPlugin: (name) => registerPlugin(name),
  convertFileSrc: (path) => Capacitor.convertFileSrc(path)
});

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

export { CAPACITOR_BRIDGE, nativePlugin, pluginNotInstalled };
