// The `mobile.appShortcuts` interface: the actions on the app's icon (iOS Home Screen quick actions, Android app
// shortcuts) over @capawesome/capacitor-app-shortcuts ("AppShortcuts"). Each shortcut names one of the app's own
// paths; tapping it opens that page (the runtime routes it).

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

/**
 * @param {{ plugin: object | null }} options
 * @returns {AppShortcuts}
 */
function createAppShortcuts({ plugin }) {
  if (plugin === null) return NO_APP_SHORTCUTS;
  const paths = new Map();

  async function set(shortcuts) {
    paths.clear();
    for (const shortcut of shortcuts) paths.set(shortcut.id, ownPath(shortcut.path));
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

export { APP_SHORTCUTS, NO_APP_SHORTCUTS, createAppShortcuts };
