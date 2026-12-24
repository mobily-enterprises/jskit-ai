// The `mobile.appShortcuts` interface: the actions on the app's icon (iOS Home Screen quick actions, Android app
// shortcuts) over @capawesome/capacitor-app-shortcuts ("AppShortcuts"). Each shortcut names one of the app's own
// paths; tapping it opens that page (the runtime routes it). The system keeps the dynamic shortcuts across launches,
// so their paths are kept in the page's storage too: a tap that starts the app arrives before any screen sets them.

const APP_SHORTCUTS = "AppShortcuts";

/**
 * @typedef {{ id: string, title: string, description?: string, path: string }} AppShortcut
 * @typedef {object} AppShortcuts
 * @property {boolean} available
 * @property {(shortcuts: ReadonlyArray<AppShortcut>) => Promise<void>} set Replaces the app's dynamic shortcuts.
 * @property {(handler: (shortcut: { id: string, path: string }) => void) => () => void} onShortcut
 */

/** @type {AppShortcuts} */
const NO_APP_SHORTCUTS = Object.freeze({
  available: false,
  set: async () => {},
  onShortcut: () => () => {}
});

const ownPath = (path) => (typeof path === "string" && path.startsWith("/") && !path.startsWith("//") ? path : "");

// The storage key of the shortcuts' paths, by shortcut id.
const PATHS_KEY = "jskit.mobile.appShortcuts.paths";

/** The page's localStorage, or null where there is none. */
function pageStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The paths kept by the last set(), read as untrusted: anything but an object of strings is none. */
function readKeptPaths(storage) {
  try {
    const kept = JSON.parse(storage?.getItem(PATHS_KEY) || "{}");
    return kept && typeof kept === "object" && !Array.isArray(kept) ? kept : {};
  } catch {
    return {};
  }
}

/**
 * @param {{ plugin: object | null, storage?: { getItem: (key: string) => string | null, setItem: (key: string, value: string) => void } | null }} options
 *   `storage` keeps the shortcuts' paths across launches (the page's localStorage by default).
 * @returns {AppShortcuts}
 */
function createAppShortcuts({ plugin, storage = pageStorage() }) {
  if (plugin === null) return NO_APP_SHORTCUTS;
  const paths = new Map(Object.entries(readKeptPaths(storage)).map(([id, path]) => [id, ownPath(path)]));

  async function set(shortcuts) {
    paths.clear();
    for (const shortcut of shortcuts) paths.set(String(shortcut.id), ownPath(shortcut.path));
    try {
      storage?.setItem(PATHS_KEY, JSON.stringify(Object.fromEntries(paths)));
    } catch {
      // Storage full or refused: a tap still opens its path while this page runs.
    }
    await plugin.set({
      shortcuts: shortcuts.map(({ id, title, description }) => ({ id, title, ...(description ? { description } : {}) }))
    });
  }

  function onShortcut(handler) {
    const listener = Promise.resolve(plugin.addListener("click", ({ shortcutId }) => {
      handler({ id: String(shortcutId), path: paths.get(String(shortcutId)) || "" });
    }));
    return () => {
      void listener.then((handle) => handle.remove());
    };
  }

  return Object.freeze({
    available: true,
    set,
    onShortcut
  });
}

export { APP_SHORTCUTS, createAppShortcuts };
