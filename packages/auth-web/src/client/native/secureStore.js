import { createTextError } from "@jskit-ai/kernel/client/i18n";
import "../i18n.js";

// The app's refresh token, kept in the Keychain (iOS) or the Keystore (Android) through
// @capgo/capacitor-native-biometric, which JSKIT reaches through Capacitor's bridge as "NativeBiometric". With
// biometric unlock, the item itself is stored behind Face ID, Touch ID or the Android biometric prompt, so reading it
// asks for them; a failed or cancelled prompt reads as locked, and the stored session stays.

const NATIVE_BIOMETRIC = "NativeBiometric";
// @capgo/capacitor-native-biometric's AccessControl.BIOMETRY_ANY and AccessControl.NONE.
const BIOMETRY_ANY = 2;
const ACCESS_NONE = 0;

/**
 * The part of @capgo/capacitor-native-biometric the store calls.
 * @typedef {object} NativeBiometricPlugin
 * @property {(options: { server: string }) => Promise<{ isSaved: boolean }>} isCredentialsSaved
 * @property {(options: { username: string, password: string, server: string, accessControl: number }) => Promise<void>} setCredentials
 * @property {(options: { server: string }) => Promise<{ password: string }>} getCredentials
 * @property {(options: { server: string, reason: string, title: string }) => Promise<{ password: string }>} getSecureCredentials
 * @property {(options: { server: string }) => Promise<void>} deleteCredentials
 */

/**
 * @param {{ plugin: NativeBiometricPlugin | null, server: string, biometric: boolean }} options `plugin` is the
 *   app's NativeBiometric, or null when it has not installed it; `server` names the app's item (its app id).
 */
function createSecureStore({ plugin, server, biometric }) {
  function installed() {
    if (plugin === null) {
      throw createTextError("jskit.auth.app.secureStoreMissing", { packageName: "@capgo/capacitor-native-biometric" });
    }
    return plugin;
  }

  /**
   * The stored refresh token: "" when there is none; `locked` when biometric unlock was refused or cancelled.
   * @returns {Promise<{ token: string, locked: boolean }>}
   */
  async function read() {
    const store = installed();
    if (!(await store.isCredentialsSaved({ server })).isSaved) {
      return { token: "", locked: false };
    }
    if (!biometric) {
      return { token: String((await store.getCredentials({ server })).password || ""), locked: false };
    }
    try {
      const credentials = await store.getSecureCredentials({ server, reason: "Unlock your account", title: "Unlock your account" });
      return { token: String(credentials.password || ""), locked: false };
    } catch {
      return { token: "", locked: true };
    }
  }

  /** @param {string} token */
  async function write(token) {
    await installed().setCredentials({ username: "session", password: token, server, accessControl: biometric ? BIOMETRY_ANY : ACCESS_NONE });
  }

  async function clear() {
    await installed().deleteCredentials({ server });
  }

  return Object.freeze({
    read,
    write,
    clear
  });
}

export { NATIVE_BIOMETRIC, createSecureStore };
