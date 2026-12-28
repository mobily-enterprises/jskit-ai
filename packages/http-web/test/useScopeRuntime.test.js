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
const { useOperationScope } = await import("../src/client/composables/internal/useOperationScope.js");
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

// Runs `setup` in an app whose page is on `surfaceId` with `routeParams`, and whose placement context is `placement`
// (its `permissions`, once the shell has them), and answers what it returns.
function inScope(t, { surfaceId = "admin", routeParams = {}, placement = {} }, setup) {
  const context = { surfaceConfig, ...placement };
  globalThis.scopeRuntimeTestRouteContext = {
    currentSurfaceId: ref(surfaceId),
    placementContext: ref(context)
  };
  globalThis.scopeRuntimeTestPaths = {
    routeParams: ref(routeParams),
    api: (suffix, { params }) => `/api/w/${params.workspaceSlug}${suffix}`
  };
  const app = createSSRApp({ render: () => h("div") });
  app.provide(SHELL_WEB_PLACEMENT_RUNTIME_KEY, {
    getContext: () => context,
    getPlacements: () => [],
    setContext: () => context,
    subscribe: () => () => {},
    getRevision: () => 0
  });
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    delete globalThis.scopeRuntimeTestRouteContext;
    delete globalThis.scopeRuntimeTestPaths;
  });
  return app.runWithContext(() => scope.run(setup));
}

const ROUTE_SCOPE_MISSING = 'Route parameters workspaceSlug are required for surface "admin".';

test("on a scoped surface whose route lacks its scope parameter, the scope runtime says which, and builds no API path", (t) => {
  const runtime = inScope(t, {}, () => useScopeRuntime({ accessMode: "never" }));

  assert.equal(runtime.hasRequiredRouteScope.value, false);
  assert.equal(runtime.routeScopeError.value, ROUTE_SCOPE_MISSING);
  assert.equal(runtime.resolveApiPath("/books"), "");
  assert.throws(() => runtime.requireRouteScope("useList"), { message: `useList: ${ROUTE_SCOPE_MISSING}` });
});

test("with its scope parameter, the scope runtime builds the scoped API path and requires nothing more", (t) => {
  const runtime = inScope(t, { routeParams: { workspaceSlug: "acme" } }, () => useScopeRuntime({ accessMode: "never" }));

  assert.equal(runtime.routeScopeError.value, "");
  assert.equal(runtime.scopeParamValue.value, "acme");
  assert.equal(runtime.resolveApiPath("/books"), "/api/w/acme/books");
  assert.doesNotThrow(() => runtime.requireRouteScope("useList"));
});

test("useScopeRuntime refuses access never beside permission requirements", (t) => {
  assert.throws(() => inScope(t, {}, () => useScopeRuntime({ accessMode: "never", hasPermissionRequirements: true })), {
    name: "TypeError",
    message: 'useScopeRuntime cannot use access:"never" when permission requirements are configured.'
  });
});

// A read's load error says first what stops it being asked for at all: a missing scope, then permissions the shell
// has not given yet, and only then the read's own failure.
test("an operation's load error is the missing route scope first, then missing permissions, then its own error", (t) => {
  const loadErrorOn = (location) => inScope(t, location, () => useOperationScope({
    apiSuffix: "/books",
    queryKeyFactory: () => ["books"],
    permissionSets: { view: ["books.view"] }
  }).loadError(ref("Unable to load books.")).value);

  assert.equal(loadErrorOn({}), ROUTE_SCOPE_MISSING);
  assert.equal(loadErrorOn({ routeParams: { workspaceSlug: "acme" } }), "Permissions are unavailable in placement context.");
  assert.equal(
    loadErrorOn({ routeParams: { workspaceSlug: "acme" }, placement: { permissions: ["books.view"] } }),
    "Unable to load books."
  );
});
