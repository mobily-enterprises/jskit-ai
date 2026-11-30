import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { VueQueryPlugin } from "@tanstack/vue-query";
import { createMemoryHistory, createRouter } from "vue-router";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "@jskit-ai/shell-web/client/placement";
import { mountComposable } from "../../../shell-web/test/support/mountComposable.js";

// The composable's packages also export Vue components, which render nothing here.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".vue")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default { render: () => null };" };
  }
});
let useAssistantRuntime;
try {
  ({ useAssistantRuntime } = await import("../../src/client/composables/useAssistantRuntime.js"));
} finally {
  hooks.deregister();
}

const APP_CONFIG_KEY = "__JSKIT_CLIENT_APP_CONFIG__";
const APP_CONFIG = Object.freeze({
  surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
  assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } }
});

// The shell's placement runtime, with the signed-in user "7".
const placementRuntime = Object.freeze({
  getContext: () => ({ user: { id: "7" } }), setContext: () => ({ user: { id: "7" } }), subscribe: () => () => {},
  getPlacements: () => [], getRevision: () => 0, replacePlacements() {}, replacePlacementTopology() {}
});

/**
 * One mounted assistant runtime of the home surface, as a page has it, over `api` (the assistant API the test
 * answers with), for the signed-in user "7". `options` are the composable's other options.
 * @param {import("node:test").TestContext} t
 * @param {object} api
 * @param {object} [options]
 */
function mountAssistantRuntime(t, api, options = {}) {
  globalThis[APP_CONFIG_KEY] = APP_CONFIG;
  t.after(() => { delete globalThis[APP_CONFIG_KEY]; });
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  const { app, result } = mountComposable(() => useAssistantRuntime({ api, surfaceId: "home", ...options }), {
    plugins: [VueQueryPlugin, router], provide: [[SHELL_WEB_PLACEMENT_RUNTIME_KEY, placementRuntime]]
  });
  t.after(() => app.unmount());
  assert.equal(result.state.hasRuntimeScope.value, true, "The runtime is ready to send");
  return result;
}

export { mountAssistantRuntime };
