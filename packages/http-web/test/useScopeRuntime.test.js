import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createSSRApp, effectScope, h, ref } from "vue";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "@jskit-ai/shell-web/client/placement";

// The route context and paths come from the test, so it can move the page from one surface to another after setup.
const STUBS = {
  "@jskit-ai/shell-web/client/navigation/useSurfaceRouteContext":
    "export const useSurfaceRouteContext = () => globalThis.scopeRuntimeTestRouteContext;",
  "@jskit-ai/shell-web/client/navigation/usePaths":
    "export const usePaths = () => globalThis.scopeRuntimeTestPaths;"
};
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!Object.hasOwn(STUBS, specifier)) {
      return nextResolve(specifier, context);
    }
    return {
      url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`,
      shortCircuit: true
    };
  }
});
const { useScopeRuntime } = await import("../src/client/composables/useScopeRuntime.js");
hooks.deregister();

const surfaceConfig = {
  defaultSurfaceId: "home",
  enabledSurfaceIds: ["home", "admin"],
  surfacesById: {
    home: { id: "home", enabled: true, routeBase: "/", pagesRoot: "", requiresWorkspace: false },
    admin: { id: "admin", enabled: true, routeBase: "/w/:workspaceSlug/admin", pagesRoot: "w/[workspaceSlug]/admin" }
  }
};

test("useScopeRuntime's requiresScopedRouteParams follows a move from an unscoped surface to a scoped one", () => {
  const currentSurfaceId = ref("home");
  globalThis.scopeRuntimeTestRouteContext = {
    currentSurfaceId,
    placementContext: ref({ surfaceConfig })
  };
  globalThis.scopeRuntimeTestPaths = {
    routeParams: ref({}),
    api: (suffix) => suffix
  };
  const app = createSSRApp({ render: () => h("div") });
  app.provide(SHELL_WEB_PLACEMENT_RUNTIME_KEY, {
    getContext: () => ({ surfaceConfig }),
    getPlacements: () => [],
    setContext: () => ({ surfaceConfig }),
    subscribe: () => () => {},
    getRevision: () => 0
  });
  const scope = effectScope();
  let runtime = null;
  app.runWithContext(() => {
    scope.run(() => {
      runtime = useScopeRuntime({ accessMode: "never" });
    });
  });

  try {
    assert.equal(runtime.requiresScopedRouteParams.value, false);
    currentSurfaceId.value = "admin";
    assert.equal(runtime.requiresScopedRouteParams.value, true);
  } finally {
    scope.stop();
    delete globalThis.scopeRuntimeTestRouteContext;
    delete globalThis.scopeRuntimeTestPaths;
  }
});
