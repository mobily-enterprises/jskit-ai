import { pageStorage } from "../browser.js";

const SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY = "jskit.shell-web.drawer-default-open";

/**
 * The person's stored choice of whether wider windows open the drawer, else `fallback` (the app's default, open unless
 * it says otherwise).
 * @param {object} [options]
 * @param {Pick<Storage, "getItem"> | null} [options.storage] Null outside a browser.
 * @param {boolean} [options.fallback]
 */
function readDrawerDefaultOpenPreference({ storage = pageStorage(), fallback = true } = {}) {
  if (!storage) {
    return fallback;
  }

  try {
    const storedValue = String(storage.getItem(SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY) || "").trim().toLowerCase();
    if (storedValue === "false") {
      return false;
    }
    if (storedValue === "true") {
      return true;
    }
  } catch {
    return fallback;
  }

  return fallback;
}

/**
 * @param {boolean} open
 * @param {object} [options]
 * @param {Pick<Storage, "setItem"> | null} [options.storage] Null outside a browser.
 */
function writeDrawerDefaultOpenPreference(open, { storage = pageStorage() } = {}) {
  if (!storage) {
    return;
  }

  try {
    storage.setItem(SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Ignore localStorage write failures in unsupported or locked-down environments.
  }
}

export {
  SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY,
  readDrawerDefaultOpenPreference,
  writeDrawerDefaultOpenPreference
};
