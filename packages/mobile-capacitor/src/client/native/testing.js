// Fakes of the native interfaces' Capacitor bridge, for tests: no test loads a real plugin.

/**
 * A Capacitor bridge for `platform` whose installed plugins are `plugins`, keyed by native name.
 * @param {{ platform?: string, plugins?: Record<string, object> }} [options]
 * @returns {import("./pluginInterface.js").CapacitorBridge}
 */
function createFakeCapacitorBridge({ platform = "ios", plugins = {} } = {}) {
  function getPlatform() {
    return platform;
  }
  function isPluginAvailable(name) {
    return Object.hasOwn(plugins, name);
  }
  function registerPlugin(name) {
    return plugins[name];
  }
  return Object.freeze({
    getPlatform,
    isPluginAvailable,
    registerPlugin
  });
}

/**
 * A plugin whose `addListener` records its handlers, so a test can `emit(eventName, event)`.
 * @param {Record<string, Function>} [methods] The plugin's other methods.
 */
function createFakeListenerPlugin(methods = {}) {
  const handlers = new Map();
  async function addListener(eventName, handler) {
    handlers.set(eventName, handler);
    return { remove: async () => handlers.delete(eventName) };
  }
  function emit(eventName, event = {}) {
    handlers.get(eventName)?.(event);
  }
  function listens(eventName) {
    return handlers.has(eventName);
  }
  return Object.freeze({
    ...methods,
    addListener,
    emit,
    listens
  });
}

export { createFakeCapacitorBridge, createFakeListenerPlugin };
