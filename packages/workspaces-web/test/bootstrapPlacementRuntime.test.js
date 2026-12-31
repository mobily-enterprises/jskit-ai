import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorkspaceThemePalette } from "@jskit-ai/workspaces-core/shared/settings";
import { ThemeSymbol } from "vuetify/lib/composables/theme.js";
import { createMemoryHistory, createRouter } from "vue-router";
import { createShellRouter, isNotFoundRoute } from "@jskit-ai/kernel/client";
import { createSurfaceRuntime } from "@jskit-ai/kernel/shared/surface/runtime";
import { createVuetifyThemeController } from "./support/vuetifyThemeController.js";
import {
  WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN,
  WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND,
  WORKSPACE_BOOTSTRAP_STATUS_RESOLVED,
  WORKSPACE_BOOTSTRAP_STATUS_UNAUTHENTICATED,
  createBootstrapPlacementRuntime
} from "../src/client/runtime/bootstrapPlacementRuntime.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";

const SHELL_GUARD_EVALUATOR_KEY = "__JSKIT_WEB_SHELL_GUARD_EVALUATOR__";

function flushTasks() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

test.afterEach(() => {
  try {
    delete globalThis[SHELL_GUARD_EVALUATOR_KEY];
  } catch {}
});

function createPlacementRuntimeStub() {
  const listeners = new Set();
  const setCalls = [];
  let context = Object.freeze({
    surfaceConfig: {
      tenancyMode: "workspaces",
      defaultSurfaceId: "app",
      enabledSurfaceIds: ["app", "admin", "home"],
      surfacesById: {
        home: {
          id: "home",
          enabled: true,
          pagesRoot: "",
          routeBase: "/",
          requiresWorkspace: false
        },
        app: {
          id: "app",
          enabled: true,
          pagesRoot: "w/[workspaceSlug]",
          routeBase: "/w/:workspaceSlug",
          requiresWorkspace: true
        },
        admin: {
          id: "admin",
          enabled: true,
          pagesRoot: "w/[workspaceSlug]/admin",
          routeBase: "/w/:workspaceSlug/admin",
          requiresWorkspace: true
        }
      }
    }
  });

  return {
    getContext() {
      return context;
    },
    setContext(patch = {}, { replace = false, source = "" } = {}) {
      context = Object.freeze(
        replace
          ? {
              ...patch
            }
          : {
              ...context,
              ...patch
            }
      );
      setCalls.push({
        patch,
        source
      });
      for (const listener of listeners) {
        listener({
          type: "context.updated",
          source
        });
      }
      return context;
    },
    subscribe(listener) {
      if (typeof listener !== "function") {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setCalls
  };
}

function resolvePathFromFullPath(fullPath = "/") {
  const normalizedFullPath = String(fullPath || "").trim() || "/";
  const queryStart = normalizedFullPath.indexOf("?");
  const hashStart = normalizedFullPath.indexOf("#");
  const stopIndex = [queryStart, hashStart]
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0];
  if (typeof stopIndex !== "number") {
    return normalizedFullPath;
  }
  return normalizedFullPath.slice(0, stopIndex) || "/";
}

function createRouterStub(initialPath = "/w/acme/dashboard") {
  const afterEachListeners = [];
  const replaceCalls = [];
  const normalizedInitialPath = String(initialPath || "").trim() || "/";
  const router = {
    currentRoute: {
      value: {
        path: resolvePathFromFullPath(normalizedInitialPath),
        fullPath: normalizedInitialPath
      }
    },
    afterEach(listener) {
      afterEachListeners.push(listener);
      return () => {
        const index = afterEachListeners.indexOf(listener);
        if (index >= 0) {
          afterEachListeners.splice(index, 1);
        }
      };
    },
    replace(target) {
      // A forced reopen of the current address, for the shell guard to answer; the stub has no guard, so it stays.
      if (target && typeof target === "object") {
        replaceCalls.push(`reopen ${target.path}`);
        return Promise.resolve();
      }
      const fullPath = String(target || "").trim() || "/";
      router.currentRoute.value.path = resolvePathFromFullPath(fullPath);
      router.currentRoute.value.fullPath = fullPath;
      replaceCalls.push(fullPath);
      for (const listener of [...afterEachListeners]) {
        listener();
      }
      return Promise.resolve();
    },
    push(target) {
      return router.replace(target);
    },
    emitAfterEach() {
      for (const listener of [...afterEachListeners]) {
        listener();
      }
    },
    replaceCalls
  };

  return router;
}

function createSocketStub() {
  const listeners = new Map();
  return {
    on(eventName, handler) {
      listeners.set(eventName, handler);
    },
    off(eventName, handler) {
      if (listeners.get(eventName) === handler) {
        listeners.delete(eventName);
      }
    },
    emit(eventName, payload) {
      listeners.get(eventName)?.(payload);
    }
  };
}

function createBootstrapRuntimeStub() {
  const calls = [];
  return {
    async refresh(reason) {
      calls.push(String(reason || ""));
      return null;
    },
    calls
  };
}

function createTestRuntime({
  placementRuntime,
  router,
  bootstrapRuntime = createBootstrapRuntimeStub(),
  socket = null,
  vueApp = createVueAppWithThemeController(undefined)
} = {}) {
  return createBootstrapPlacementRuntime({
    placementRuntime,
    bootstrapRuntime,
    realtime: socket ? { socket } : null,
    router,
    vueApp,
    logger: silentLogger
  });
}

function createVueAppWithThemeController(themeController) {
  return {
    _context: {
      provides: {
        [ThemeSymbol]: themeController
      }
    }
  };
}

function createBootstrapRequest(path = "/w/acme/dashboard", workspaceSlug = "") {
  const normalizedPath = resolvePathFromFullPath(path);
  const normalizedWorkspaceSlug = String(workspaceSlug || "").trim().toLowerCase();
  return Object.freeze({
    path: "/api/bootstrap",
    query: Object.freeze(normalizedWorkspaceSlug ? { workspaceSlug: normalizedWorkspaceSlug } : {}),
    meta: Object.freeze({
      path: normalizedPath,
      workspaceSlug: normalizedWorkspaceSlug
    })
  });
}

function createErrorWithStatus(status, message = "") {
  const error = new Error(message || `HTTP ${status}`);
  error.status = status;
  return error;
}

/**
 * The application's router as createShellRouter builds it, the shell guard and its Not found page included, on the
 * surfaces createPlacementRuntimeStub describes. `opening` is the address the tab opened on, where the router's
 * history stands before its opening navigation. Every navigation that ends is counted, so a loop shows.
 */
function createWorkspaceShellRouter(opening = "/") {
  const page = { render: () => null };
  const history = createMemoryHistory();
  history.replace(opening);
  const { router } = createShellRouter({
    createRouter,
    history,
    routes: ["/home", "/w/:workspaceSlug", "/w/:workspaceSlug/projects", "/w/:workspaceSlug/admin",
      "/w/:workspaceSlug/admin/workspace/settings"].map((path) => ({ path, component: page })),
    surfaceRuntime: createSurfaceRuntime({
      defaultSurfaceId: "home",
      surfaces: {
        home: { pagesRoot: "home" },
        app: { pagesRoot: "w/[workspaceSlug]", requiresAuth: true, requiresWorkspace: true },
        admin: { pagesRoot: "w/[workspaceSlug]/admin", requiresAuth: true, requiresWorkspace: true }
      }
    }),
    surfaceMode: "all",
    notFoundComponent: page,
    guard: {}
  });
  const navigations = [];
  router.afterEach((to, _from, failure) => {
    if (!failure) {
      navigations.push(`${isNotFoundRoute(to) ? "not found at " : ""}${to.fullPath}`);
    }
  });
  return { router: trackNavigations(router), navigations };
}

/**
 * Counts each push and replace the router starts while it runs, so `settle(router)` waits for the navigations the
 * runtime starts on its own (it never returns them) to end, and for those they start in turn.
 */
function trackNavigations(router) {
  const pending = new Set();
  for (const method of ["push", "replace"]) {
    const navigate = router[method].bind(router);
    router[method] = (...args) => {
      const navigation = navigate(...args);
      pending.add(navigation);
      navigation.then(() => pending.delete(navigation), () => pending.delete(navigation));
      return navigation;
    };
  }
  router.pendingNavigations = pending;
  return router;
}

async function settle(router) {
  while (router.pendingNavigations.size > 0) {
    await Promise.allSettled([...router.pendingNavigations]);
  }
}

function refusalPayload(slug, status) {
  return {
    session: { authenticated: true, userId: "1" },
    workspaces: [{ id: "1", slug: "acme", name: "Acme Workspace" }],
    requestedWorkspace: { slug, status },
    permissions: []
  };
}

test("bootstrap placement runtime contributes workspace slug to shared bootstrap request and writes payload into placement context", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  const request = runtime.resolveBootstrapRequest();
  assert.deepEqual(request, {
    query: {
      workspaceSlug: "acme"
    },
    meta: {
      workspaceSlug: "acme"
    }
  });

  await runtime.applyBootstrapPayload({
    request,
    payload: {
      session: {
        authenticated: true,
        userId: "7"
      },
      profile: {
        displayName: "Ada Lovelace",
        email: "ADA@EXAMPLE.COM",
        avatar: {
          effectiveUrl: "https://cdn.example.com/ada.png"
        }
      },
      app: {
        features: {
          workspaceInvites: true
        }
      },
      pendingInvites: [
        { id: "1", workspaceId: "1", token: "a" },
        { id: "2", workspaceId: "2", token: "b" }
      ],
      workspaces: [{ id: "1", slug: "acme", name: "Acme Workspace" }],
      permissions: ["workspace.settings.view"]
    },
    source: "test.bootstrap"
  });

  const context = placementRuntime.getContext();
  assert.equal(context.workspace?.slug, "acme");
  assert.equal(Array.isArray(context.workspaces), true);
  assert.equal(context.workspaces.length, 1);
  assert.deepEqual(context.permissions, ["workspace.settings.view"]);
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_RESOLVED);
  assert.equal(context.workspaceBootstrapStatuses?.acme, WORKSPACE_BOOTSTRAP_STATUS_RESOLVED);
  assert.equal(context.workspaceInvitesEnabled, true);
  assert.equal(context.pendingInvitesCount, 2);
});

test("bootstrap placement runtime remembers the last workspace each user opened in this browser", async (context) => {
  const stored = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value))
    }
  };
  context.after(() => {
    delete globalThis.window;
  });
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme");
  const runtime = createTestRuntime({ placementRuntime, router });
  const session = { authenticated: true, userId: "7" };
  const workspaces = [{ id: "1", slug: "acme", name: "Acme Workspace" }];

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme", "acme"),
    payload: { session, workspaces, requestedWorkspace: { slug: "acme", status: "resolved" }, permissions: [] }
  });
  await router.push("/w/missing");
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/missing", "missing"),
    payload: { session, workspaces, requestedWorkspace: { slug: "missing", status: "not_found" }, permissions: [] }
  });

  assert.equal(stored.get("jskit.workspaces-web.last-workspace.7"), "acme");
});

test("bootstrap placement runtime resolves workspace slug from pathname when surface config is missing", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  placementRuntime.setContext({}, { replace: true, source: "test.clear" });
  const router = createRouterStub("/w/acme/admin");
  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  const request = runtime.resolveBootstrapRequest();
  assert.deepEqual(request.query, {
    workspaceSlug: "acme"
  });

  await runtime.applyBootstrapPayload({
    request,
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      profile: {
        displayName: "User",
        email: "user@example.com",
        avatar: {
          effectiveUrl: ""
        }
      },
      workspaces: [{ id: "1", slug: "acme", name: "Acme Workspace" }],
      permissions: ["workspace.settings.view"]
    }
  });

  assert.deepEqual(placementRuntime.getContext().permissions, ["workspace.settings.view"]);
});

test("bootstrap placement runtime does not mutate placement auth context", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  placementRuntime.setContext(
    {
      auth: {
        authenticated: true,
        oauthDefaultProvider: "github",
        oauthProviders: [{ id: "github", label: "GitHub" }]
      }
    },
    { source: "test.seed" }
  );
  const router = createRouterStub("/w/acme/dashboard");
  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: {
      session: {
        authenticated: true,
        userId: "9"
      },
      profile: {
        displayName: "User",
        email: "user@example.com",
        avatar: {
          effectiveUrl: ""
        }
      },
      workspaces: [{ id: "1", slug: "acme", name: "Workspace" }],
      permissions: []
    }
  });

  assert.deepEqual(placementRuntime.getContext().auth, {
    authenticated: true,
    oauthDefaultProvider: "github",
    oauthProviders: [{ id: "github", label: "GitHub" }]
  });
});

test("bootstrap placement runtime delegates route and realtime refreshes to the shared bootstrap runtime", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const socket = createSocketStub();
  const bootstrapRuntime = createBootstrapRuntimeStub();
  const runtime = createTestRuntime({ placementRuntime, bootstrapRuntime, router, socket });

  await runtime.initialize();
  assert.deepEqual(bootstrapRuntime.calls, []);

  router.currentRoute.value.path = "/w/acme/customers";
  router.currentRoute.value.fullPath = "/w/acme/customers";
  router.emitAfterEach();
  await flushTasks();
  assert.deepEqual(bootstrapRuntime.calls, []);

  router.currentRoute.value.path = "/w/zen/dashboard";
  router.currentRoute.value.fullPath = "/w/zen/dashboard";
  router.emitAfterEach();
  await flushTasks();
  assert.deepEqual(bootstrapRuntime.calls, ["route"]);

  socket.emit("users.bootstrap.changed", {});
  await flushTasks();
  assert.deepEqual(bootstrapRuntime.calls, ["route", "realtime"]);
});

test("bootstrap placement runtime applies theme changes from bootstrap payloads", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const themeController = createVuetifyThemeController("light");
  const runtime = createTestRuntime({
    placementRuntime,
    router,
    vueApp: createVueAppWithThemeController(themeController)
  });

  await runtime.initialize();
  const request = createBootstrapRequest("/w/acme/dashboard", "acme");
  await runtime.applyBootstrapPayload({
    request,
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      userSettings: {
        theme: "dark"
      },
      workspaces: [{ id: "1", slug: "acme", name: "Workspace" }],
      permissions: []
    }
  });
  assert.equal(themeController.global.name.value, "workspace-dark");

  await runtime.applyBootstrapPayload({
    request,
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      userSettings: {
        theme: "light"
      },
      workspaces: [{ id: "1", slug: "acme", name: "Workspace" }],
      permissions: []
    }
  });
  assert.equal(themeController.global.name.value, "workspace-light");
});

test("bootstrap placement runtime follows a system colour scheme change after load until shutdown", async (context) => {
  const listeners = new Set();
  let prefersDark = false;
  const media = {
    get matches() {
      return prefersDark;
    },
    addEventListener: (type, listener) => listeners.add(listener),
    removeEventListener: (type, listener) => listeners.delete(listener)
  };
  const stored = new Map([["jskit.themePreference", "system"]]);
  globalThis.window = {
    localStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value))
    },
    matchMedia: (query) => {
      assert.equal(query, "(prefers-color-scheme: dark)");
      return media;
    }
  };
  context.after(() => {
    delete globalThis.window;
  });
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const themeController = createVuetifyThemeController("light");
  const runtime = createTestRuntime({
    placementRuntime,
    router,
    vueApp: createVueAppWithThemeController(themeController)
  });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: {
      session: { authenticated: true, userId: "1" },
      userSettings: { theme: "system" },
      workspaces: [{ id: "1", slug: "acme", name: "Workspace" }],
      permissions: []
    }
  });
  assert.equal(themeController.global.name.value, "workspace-light");

  prefersDark = true;
  for (const listener of [...listeners]) {
    listener({ matches: true });
  }
  assert.equal(themeController.global.name.value, "workspace-dark");

  runtime.shutdown();
  assert.equal(listeners.size, 0);
});

// Where the browser refuses local storage (site data blocked), the preference the server sent is the one followed: a
// person who chose dark keeps it when the system scheme turns light.
test("bootstrap placement runtime keeps a chosen dark theme through a scheme change where local storage is refused", async (context) => {
  const listeners = new Set();
  let prefersDark = true;
  const media = {
    get matches() {
      return prefersDark;
    },
    addEventListener: (type, listener) => listeners.add(listener),
    removeEventListener: (type, listener) => listeners.delete(listener)
  };
  globalThis.window = {
    get localStorage() {
      throw new Error("The operation is insecure.");
    },
    matchMedia: () => media
  };
  context.after(() => {
    delete globalThis.window;
  });
  const themeController = createVuetifyThemeController("light");
  const runtime = createTestRuntime({
    placementRuntime: createPlacementRuntimeStub(),
    router: createRouterStub("/w/acme/dashboard"),
    vueApp: createVueAppWithThemeController(themeController)
  });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: {
      session: { authenticated: true, userId: "1" },
      userSettings: { theme: "dark" },
      workspaces: [{ id: "1", slug: "acme", name: "Workspace" }],
      permissions: []
    }
  });
  assert.equal(themeController.global.name.value, "workspace-dark");

  prefersDark = false;
  for (const listener of [...listeners]) {
    listener({ matches: false });
  }
  assert.equal(themeController.global.name.value, "workspace-dark", "the chosen dark theme stays");
  runtime.shutdown();
});

test("bootstrap placement runtime applies workspace palette and clears it when leaving workspace routes", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const themeController = createVuetifyThemeController("light");
  const runtime = createTestRuntime({
    placementRuntime,
    router,
    vueApp: createVueAppWithThemeController(themeController)
  });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      workspaceSettings: {
        lightPrimaryColor: "#CC3344",
        lightSecondaryColor: "#884455",
        lightSurfaceColor: "#F4F4F4",
        lightSurfaceVariantColor: "#444444",
        darkPrimaryColor: "#BB2233",
        darkSecondaryColor: "#557799",
        darkSurfaceColor: "#202020",
        darkSurfaceVariantColor: "#A0A0A0"
      },
      workspaces: [
        {
          id: "1",
          slug: "acme",
          name: "Acme Workspace"
        }
      ],
      permissions: []
    }
  });

  const palette = resolveWorkspaceThemePalette({
    lightPrimaryColor: "#CC3344",
    lightSecondaryColor: "#884455",
    lightSurfaceColor: "#F4F4F4",
    lightSurfaceVariantColor: "#444444"
  }, {
    mode: "light"
  });
  assert.equal(themeController.global.name.value, "workspace-light");
  assert.equal(themeController.themes.value["workspace-light"].colors.primary, palette.color);
  assert.equal(themeController.themes.value["workspace-light"].colors.secondary, palette.secondaryColor);
  assert.equal(themeController.themes.value["workspace-light"].colors.surface, palette.surfaceColor);
  assert.equal(
    themeController.themes.value["workspace-light"].colors["surface-variant"],
    palette.surfaceVariantColor
  );

  router.currentRoute.value.path = "/home";
  router.currentRoute.value.fullPath = "/home";
  router.emitAfterEach();
  await flushTasks();

  assert.equal(themeController.global.name.value, "light");
});

test("bootstrap placement runtime marks workspace slug as not_found and clears workspace context on 404", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  placementRuntime.setContext(
    {
      workspace: { id: "1", slug: "acme", name: "Acme Workspace" },
      workspaces: [{ id: "1", slug: "acme", name: "Acme Workspace" }],
      permissions: ["workspace.settings.view"],
      surfaceAccess: {
        consoleowner: true
      }
    },
    { source: "test.seed" }
  );
  const runtime = createTestRuntime({
    placementRuntime,
    router: createRouterStub("/w/acme/dashboard")
  });

  await runtime.initialize();
  await runtime.handleBootstrapError({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    error: createErrorWithStatus(404, "Workspace not found.")
  });

  const context = placementRuntime.getContext();
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND);
  assert.equal(context.workspaceBootstrapStatuses?.acme, WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND);
  assert.equal(context.workspace, null);
  assert.deepEqual(context.workspaces, []);
  assert.deepEqual(context.permissions, []);
  assert.equal(context.pendingInvitesCount, 0);
  assert.equal(context.workspaceInvitesEnabled, false);
  assert.deepEqual(context.surfaceAccess, {
    consoleowner: true
  });
});

test("bootstrap placement runtime tracks status per workspace slug across route changes", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const bootstrapRuntime = createBootstrapRuntimeStub();
  const runtime = createTestRuntime({ placementRuntime, bootstrapRuntime, router });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      workspaces: [{ id: "1", slug: "acme", name: "Workspace" }],
      permissions: []
    }
  });

  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_RESOLVED);

  router.currentRoute.value.path = "/w/zen/dashboard";
  router.currentRoute.value.fullPath = "/w/zen/dashboard";
  router.emitAfterEach();
  await flushTasks();
  assert.deepEqual(bootstrapRuntime.calls, ["route"]);

  await runtime.handleBootstrapError({
    request: createBootstrapRequest("/w/zen/dashboard", "zen"),
    error: createErrorWithStatus(404, "Workspace not found.")
  });

  const context = placementRuntime.getContext();
  // The 404 cleared the context, acme's permissions with it, so acme is no longer "resolved" (issue #517).
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), "");
  assert.equal(runtime.getWorkspaceBootstrapStatus("zen"), WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND);
  assert.equal(context.workspaceBootstrapStatuses?.acme, undefined);
  assert.equal(context.workspaceBootstrapStatuses?.zen, WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND);
  // The page of zen the route is on opens again, for the shell guard to show the Not found page there.
  assert.deepEqual(router.replaceCalls, ["reopen /w/zen/dashboard"]);
});

// Issue #517: an administrator left a workspace for the account pages and came back. The account pages' bootstrap
// emptied the workspace and its permissions, yet the workspace's status stayed "resolved", so until its own bootstrap
// answered, a page saw "resolved" with no permissions and chose the restricted view.
test("bootstrap placement runtime forgets a workspace's resolved status once the context no longer holds it", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const runtime = createTestRuntime({ placementRuntime, router });
  const session = { authenticated: true, userId: "1" };
  const workspaces = [{ id: "1", slug: "acme", name: "Workspace" }];

  await runtime.initialize();
  // Opening the workspace, the context carries no permissions yet: that already reads as awaiting them.
  assert.equal(Boolean(placementRuntime.getContext().permissionsPending), false);
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: { session, workspaces, permissions: ["workspace.settings.view"] }
  });
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_RESOLVED);
  assert.equal(Boolean(placementRuntime.getContext().permissionsPending), false);

  router.currentRoute.value.path = "/account/preferences";
  router.currentRoute.value.fullPath = "/account/preferences";
  router.emitAfterEach();
  await flushTasks();
  await runtime.applyBootstrapPayload({ request: createBootstrapRequest("/account/preferences"), payload: { session, workspaces, permissions: [] } });

  // Back in the workspace, until its bootstrap answers: no workspace, no permissions, and no status claiming them known.
  router.currentRoute.value.path = "/w/acme/dashboard";
  router.currentRoute.value.fullPath = "/w/acme/dashboard";
  router.emitAfterEach();
  await flushTasks();
  const waiting = placementRuntime.getContext();
  assert.equal(waiting.workspace, null);
  assert.deepEqual(waiting.permissions, []);
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), "");
  assert.equal(waiting.workspaceBootstrapStatuses?.acme, undefined);
  // The permissions it holds are the account page's, so the context says they are pending: useAccess awaits acme's.
  assert.equal(Boolean(placementRuntime.getContext().permissionsPending), true);

  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: { session, workspaces, permissions: ["workspace.settings.view"] }
  });
  const answered = placementRuntime.getContext();
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_RESOLVED);
  assert.deepEqual(answered.permissions, ["workspace.settings.view"]);
  assert.equal(Boolean(placementRuntime.getContext().permissionsPending), false);
});

test("bootstrap placement runtime stops waiting for a workspace's permissions once its bootstrap fails", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const runtime = createTestRuntime({ placementRuntime, router });
  const session = { authenticated: true, userId: "1" };
  const workspaces = [{ id: "1", slug: "acme", name: "Workspace" }, { id: "2", slug: "zen", name: "Zen" }];

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: { session, workspaces, permissions: ["workspace.settings.view"] }
  });
  // A move to another workspace: the context holds acme's permissions, not zen's.
  router.currentRoute.value.path = "/w/zen/dashboard";
  router.currentRoute.value.fullPath = "/w/zen/dashboard";
  router.emitAfterEach();
  await flushTasks();
  assert.equal(Boolean(placementRuntime.getContext().permissionsPending), true);

  await runtime.handleBootstrapError({
    request: createBootstrapRequest("/w/zen/dashboard", "zen"),
    error: createErrorWithStatus(500, "Unavailable.")
  });
  // An answer that never brings zen's permissions ends the wait, so nothing waits forever.
  assert.equal(Boolean(placementRuntime.getContext().permissionsPending), false);
});

// The person taps another page of the workspace before its bootstrap answer arrives. Before, the answer was dropped
// because the page had changed, and the move asked nothing again, so the person kept no permissions until a reload.
test("bootstrap placement runtime applies an answer that arrives after a move to another page of the same workspace", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const bootstrapRuntime = createBootstrapRuntimeStub();
  const runtime = createTestRuntime({ placementRuntime, bootstrapRuntime, router });
  const workspaces = [{ id: "1", slug: "acme", name: "Acme Workspace" }];

  await runtime.initialize();
  const request = runtime.resolveBootstrapRequest();
  await router.push("/w/acme/members");
  await flushTasks();
  assert.deepEqual(bootstrapRuntime.calls, [], "A move within the workspace asks nothing again.");

  await runtime.applyBootstrapPayload({
    request,
    payload: {
      session: { authenticated: true, userId: "7" },
      workspaces,
      permissions: ["workspace.members.view", "workspace.members.invite"]
    }
  });

  const context = placementRuntime.getContext();
  assert.deepEqual(context.permissions, ["workspace.members.view", "workspace.members.invite"]);
  assert.equal(context.workspace?.slug, "acme");
  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_RESOLVED);

  // An answer for a workspace the route has left is still dropped: the move there asked again.
  await router.push("/w/zen/dashboard");
  await flushTasks();
  await runtime.applyBootstrapPayload({
    request,
    payload: { session: { authenticated: true, userId: "7" }, workspaces, permissions: ["workspace.settings.view"] }
  });
  assert.deepEqual(bootstrapRuntime.calls, ["route"]);
  assert.deepEqual(placementRuntime.getContext().permissions, ["workspace.members.view", "workspace.members.invite"]);
});

test("bootstrap placement runtime applies a refusal that arrives after a move to another page of the same workspace", async () => {
  for (const [statusCode, status] of [[403, WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN], [404, WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND]]) {
    const placementRuntime = createPlacementRuntimeStub();
    placementRuntime.setContext({ permissions: ["workspace.members.view"] }, { source: "test.seed" });
    const router = createRouterStub("/w/acme/dashboard");
    const runtime = createTestRuntime({ placementRuntime, router });

    await runtime.initialize();
    const request = runtime.resolveBootstrapRequest();
    await router.push("/w/acme/members");
    await runtime.handleBootstrapError({ request, error: createErrorWithStatus(statusCode) });

    assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), status, `HTTP ${statusCode}`);
    assert.deepEqual(placementRuntime.getContext().permissions, [], `HTTP ${statusCode}`);
  }
});

test("bootstrap placement runtime uses requestedWorkspace status and keeps global workspace list on inaccessible slug", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/tony");
  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/tony", "tony"),
    payload: {
      session: {
        authenticated: true,
        userId: "4"
      },
      profile: {
        displayName: "Chiara",
        email: "chiara@example.com",
        avatar: {
          effectiveUrl: ""
        }
      },
      workspaces: [{ id: "3", slug: "chiara", name: "Chiara Workspace" }],
      requestedWorkspace: {
        slug: "tony",
        status: "forbidden"
      },
      permissions: []
    }
  });

  const context = placementRuntime.getContext();
  assert.equal(runtime.getWorkspaceBootstrapStatus("tony"), WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN);
  assert.equal(context.workspaceBootstrapStatuses?.tony, WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN);
  assert.equal(context.workspace, null);
  assert.equal(Array.isArray(context.workspaces), true);
  assert.equal(context.workspaces.length, 1);
  assert.equal(context.workspaces[0]?.slug, "chiara");
});

test("bootstrap placement runtime uses requestedWorkspace=not_found without forcing forbidden fallback", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/missing");
  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/missing", "missing"),
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      profile: {
        displayName: "User",
        email: "user@example.com",
        avatar: {
          effectiveUrl: ""
        }
      },
      workspaces: [{ id: "1", slug: "acme", name: "Acme Workspace" }],
      requestedWorkspace: {
        slug: "missing",
        status: "not_found"
      },
      permissions: []
    }
  });

  const context = placementRuntime.getContext();
  assert.equal(runtime.getWorkspaceBootstrapStatus("missing"), WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND);
  assert.equal(context.workspaceBootstrapStatuses?.missing, WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND);
  assert.equal(Array.isArray(context.workspaces), true);
  assert.equal(context.workspaces.length, 1);
  assert.equal(context.workspaces[0]?.slug, "acme");
});

test("bootstrap placement runtime opens a workspace the server refuses as the Not found page at the address the tab opened on", async () => {
  for (const status of [WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND, WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN]) {
    for (const opening of ["/w/missing", "/w/missing/projects?tab=open#top", "/w/missing/admin/workspace/settings"]) {
      const placementRuntime = createPlacementRuntimeStub();
      const { router, navigations } = createWorkspaceShellRouter(opening);
      const bootstrapRuntime = createBootstrapRuntimeStub();
      const runtime = createTestRuntime({ placementRuntime, router, bootstrapRuntime });
      const label = `${status} ${opening}`;

      // The shell asks for its first bootstrap while the client modules boot, before the router's opening navigation:
      // it names the workspace the tab opened on.
      const request = runtime.resolveBootstrapRequest();
      assert.deepEqual(request.query, { workspaceSlug: "missing" }, label);
      await runtime.initialize();
      await runtime.applyBootstrapPayload({ request, payload: refusalPayload("missing", status) });
      await router.push(opening);
      await router.isReady();
      await settle(router);

      assert.equal(isNotFoundRoute(router.currentRoute.value), true, label);
      assert.deepEqual(navigations, [`not found at ${opening}`], label);
      assert.deepEqual(bootstrapRuntime.calls, [], `${label}: one bootstrap`);
      runtime.shutdown();
    }
  }
});

test("bootstrap placement runtime shows the Not found page at a workspace address once a refusal arrives after a move there", async () => {
  for (const status of [WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND, WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN]) {
    const placementRuntime = createPlacementRuntimeStub();
    const { router, navigations } = createWorkspaceShellRouter("/w/acme");
    const bootstrapRuntime = createBootstrapRuntimeStub();
    const runtime = createTestRuntime({ placementRuntime, router, bootstrapRuntime });
    const session = { authenticated: true, userId: "1" };
    const workspaces = [{ id: "1", slug: "acme", name: "Acme Workspace" }];

    await runtime.applyBootstrapPayload({
      request: runtime.resolveBootstrapRequest(),
      payload: { session, workspaces, permissions: [] }
    });
    await runtime.initialize();
    await router.push("/w/acme");
    await router.isReady();

    // A move to a workspace the person isn't listed in opens while its bootstrap is on its way.
    await router.push("/w/missing/projects");
    assert.deepEqual(bootstrapRuntime.calls, ["route"], status);
    await runtime.applyBootstrapPayload({ request: runtime.resolveBootstrapRequest(), payload: refusalPayload("missing", status) });
    await settle(router);

    assert.equal(isNotFoundRoute(router.currentRoute.value), true, status);
    assert.deepEqual(navigations, ["/w/acme", "/w/missing/projects", "not found at /w/missing/projects"], status);

    // The way out works: another page, and the person's own workspace, open as before.
    await router.push("/home");
    await router.push("/w/acme/projects");
    assert.equal(router.currentRoute.value.fullPath, "/w/acme/projects", status);
    assert.equal(isNotFoundRoute(router.currentRoute.value), false, status);
    runtime.shutdown();
  }
});

test("bootstrap placement runtime opens a workspace it refused once the person joins it in the same tab", async () => {
  for (const status of [WORKSPACE_BOOTSTRAP_STATUS_NOT_FOUND, WORKSPACE_BOOTSTRAP_STATUS_FORBIDDEN]) {
    const placementRuntime = createPlacementRuntimeStub();
    const { router, navigations } = createWorkspaceShellRouter("/w/missing");
    const bootstrapRuntime = createBootstrapRuntimeStub();
    const runtime = createTestRuntime({ placementRuntime, router, bootstrapRuntime });
    const session = { authenticated: true, userId: "1" };

    await runtime.initialize();
    await runtime.applyBootstrapPayload({
      request: runtime.resolveBootstrapRequest(),
      payload: refusalPayload("missing", status)
    });
    await router.push("/w/missing");
    await router.isReady();
    await settle(router);
    assert.equal(isNotFoundRoute(router.currentRoute.value), true, status);

    // The person accepts an invitation to the workspace on another page, and the workspaces page opens it.
    await router.push("/home");
    await router.push("/w/missing");
    await settle(router);
    assert.equal(isNotFoundRoute(router.currentRoute.value), true, `${status}: the refusal answers until the bootstrap does`);
    await runtime.applyBootstrapPayload({
      request: runtime.resolveBootstrapRequest(),
      payload: {
        session,
        workspaces: [{ id: "1", slug: "acme", name: "Acme Workspace" }, { id: "2", slug: "missing", name: "Missing" }],
        permissions: []
      }
    });
    await settle(router);

    assert.equal(runtime.getWorkspaceBootstrapStatus("missing"), WORKSPACE_BOOTSTRAP_STATUS_RESOLVED, status);
    assert.equal(isNotFoundRoute(router.currentRoute.value), false, `${status}: the workspace opens`);
    assert.equal(router.currentRoute.value.fullPath, "/w/missing", status);
    assert.equal(navigations.at(-1), "/w/missing", status);
    runtime.shutdown();
  }
});

test("bootstrap placement runtime guard wrapper preserves delegated deny outcomes", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const router = createRouterStub("/w/acme/dashboard");
  const delegatedOutcome = Object.freeze({
    allow: false,
    redirectTo: "/auth/login?returnTo=%2Fw%2Facme%2Fdashboard",
    reason: "auth-required"
  });
  globalThis[SHELL_GUARD_EVALUATOR_KEY] = () => delegatedOutcome;

  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      workspaces: [{ id: "1", slug: "acme", name: "Acme" }],
      permissions: []
    }
  });

  const evaluator = globalThis[SHELL_GUARD_EVALUATOR_KEY];
  const outcome = evaluator({
    guard: {
      policy: "authenticated"
    },
    context: {
      to: {
        path: "/w/acme/dashboard",
        fullPath: "/w/acme/dashboard"
      },
      location: {
        pathname: "/w/acme/dashboard",
        search: ""
      }
    }
  });

  assert.deepEqual(outcome, delegatedOutcome);
});

test("bootstrap placement runtime guard wrapper treats anything but a function in the shell slot as no guard", async () => {
  globalThis[SHELL_GUARD_EVALUATOR_KEY] = "not a function";

  const runtime = createTestRuntime({
    placementRuntime: createPlacementRuntimeStub(),
    router: createRouterStub("/home")
  });

  await runtime.initialize();

  const evaluator = globalThis[SHELL_GUARD_EVALUATOR_KEY];
  assert.equal(typeof evaluator, "function");
  assert.equal(
    evaluator({
      guard: {},
      context: {
        to: { path: "/home", fullPath: "/home" },
        location: { pathname: "/home", search: "" }
      }
    }),
    true
  );
});

test("bootstrap placement runtime guard wrapper answers every page of a refused workspace as not found", async () => {
  for (const [statusCode, reason] of [[403, "workspace-forbidden"], [404, "workspace-not-found"]]) {
    const { router } = createWorkspaceShellRouter("/w/acme");
    const runtime = createTestRuntime({ placementRuntime: createPlacementRuntimeStub(), router });
    await runtime.initialize();
    await runtime.handleBootstrapError({ request: runtime.resolveBootstrapRequest(), error: createErrorWithStatus(statusCode) });

    const evaluator = globalThis[SHELL_GUARD_EVALUATOR_KEY];
    const evaluate = (fullPath) => {
      const [pathname, search = ""] = fullPath.split("?");
      return evaluator({
        guard: { policy: "authenticated" },
        context: { to: { path: pathname, fullPath }, location: { pathname, search: search ? `?${search}` : "" } }
      });
    };
    for (const fullPath of ["/w/acme", "/w/acme/projects", "/w/acme/admin", "/w/acme/admin/workspace/settings?tab=general"]) {
      assert.deepEqual(evaluate(fullPath), { allow: false, notFound: true, reason }, `HTTP ${statusCode} ${fullPath}`);
    }
    assert.equal(evaluate("/w/zen/projects"), true, `HTTP ${statusCode}: another workspace`);
    assert.equal(evaluate("/home"), true, `HTTP ${statusCode}: another surface`);
    runtime.shutdown();
  }
});

test("bootstrap placement runtime enforces surface access policies after bootstrap payloads", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  placementRuntime.setContext({
    auth: {
      authenticated: true
    },
    surfaceAccess: {
      opsowner: false
    },
    surfaceAccessPolicies: {
      public: {},
      ops_owner: {
        requireAuth: true,
        requireFlagsAll: ["ops_owner"]
      }
    },
    surfaceConfig: {
      tenancyMode: "workspaces",
      defaultSurfaceId: "home",
      enabledSurfaceIds: ["home", "ops"],
      surfacesById: {
        home: {
          id: "home",
          enabled: true,
          pagesRoot: "home",
          routeBase: "/home",
          requiresWorkspace: false,
          accessPolicyId: "public"
        },
        ops: {
          id: "ops",
          enabled: true,
          pagesRoot: "ops",
          routeBase: "/ops",
          requiresWorkspace: false,
          accessPolicyId: "ops_owner"
        }
      }
    }
  });
  const router = createRouterStub("/ops");
  const runtime = createTestRuntime({ placementRuntime, router });

  await runtime.initialize();
  await runtime.applyBootstrapPayload({
    request: createBootstrapRequest("/ops"),
    payload: {
      session: {
        authenticated: true,
        userId: "1"
      },
      workspaces: [],
      permissions: []
    }
  });

  assert.deepEqual(router.replaceCalls, ["/home"]);
});

test("bootstrap placement runtime handles unauthenticated errors and marks workspace status", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  const runtime = createTestRuntime({
    placementRuntime,
    router: createRouterStub("/w/acme/dashboard")
  });

  await runtime.initialize();
  await runtime.handleBootstrapError({
    request: createBootstrapRequest("/w/acme/dashboard", "acme"),
    error: createErrorWithStatus(401, "Unauthenticated")
  });

  assert.equal(runtime.getWorkspaceBootstrapStatus("acme"), WORKSPACE_BOOTSTRAP_STATUS_UNAUTHENTICATED);
  assert.equal(placementRuntime.getContext().workspace, null);
});

/**
 * A real router whose replace stops navigating after `limit` calls, so a redirect loop ends and the test can count it.
 * Its pages load like an application's lazily imported ones, so every navigation takes several microtask turns.
 */
function createLoopLimitedRouter({ limit = 20, guard = null } = {}) {
  const page = { render: () => null };
  const loadPage = () => Promise.resolve(page);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ["/", "/home", "/ops", "/auth/login"].map((path) => ({ path, component: loadPage }))
  });
  if (guard) {
    router.beforeEach(guard);
  }
  const replaceCalls = [];
  const replace = router.replace.bind(router);
  router.replace = (target) => {
    replaceCalls.push(String(target));
    return replaceCalls.length > limit ? Promise.resolve() : replace(target);
  };
  return { router: trackNavigations(router), replaceCalls };
}

function createSignInSurfaceContext({ authenticated = false, opsOwner = true } = {}) {
  return {
    auth: { authenticated },
    surfaceAccess: { opsowner: opsOwner },
    surfaceAccessPolicies: {
      public: {},
      authenticated: { requireAuth: true },
      ops_owner: { requireAuth: true, requireFlagsAll: ["ops_owner"] }
    },
    surfaceConfig: {
      tenancyMode: "workspaces",
      defaultSurfaceId: "home",
      enabledSurfaceIds: ["home", "ops", "auth"],
      surfacesById: {
        home: { id: "home", enabled: true, pagesRoot: "home", routeBase: "/home", requiresWorkspace: false, accessPolicyId: "authenticated" },
        ops: { id: "ops", enabled: true, pagesRoot: "ops", routeBase: "/ops", requiresWorkspace: false, accessPolicyId: "ops_owner" },
        auth: { id: "auth", enabled: true, pagesRoot: "auth", routeBase: "/auth", requiresWorkspace: false, accessPolicyId: "public" }
      }
    }
  };
}

test("bootstrap placement runtime leaves the opening navigation alone while the router still sits on its start location", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  placementRuntime.setContext(createSignInSurfaceContext());
  // The shell sends a signed-out person from the signed-in home to sign in.
  const { router, replaceCalls } = createLoopLimitedRouter({
    guard: (to) => (to.path === "/home" ? "/auth/login?returnTo=/home" : true)
  });
  const runtime = createTestRuntime({ placementRuntime, router });

  // Client providers boot just before app.use(router) starts the opening navigation to the page's own address,
  // so the runtime starts while router.currentRoute is still the start location "/", where nobody is.
  const initialized = runtime.initialize();
  const opening = router.push("/auth/login");
  await initialized;
  await opening;
  await router.isReady();
  await flushTasks();

  assert.deepEqual(replaceCalls, []);
  assert.equal(router.currentRoute.value.fullPath, "/auth/login");
});

test("bootstrap placement runtime does not redirect again when its own redirect is cancelled by a newer one", async () => {
  const placementRuntime = createPlacementRuntimeStub();
  placementRuntime.setContext(createSignInSurfaceContext({ authenticated: true }));
  const { router, replaceCalls } = createLoopLimitedRouter();
  const runtime = createTestRuntime({ placementRuntime, router });
  await runtime.initialize();
  await router.push("/ops");
  await router.isReady();

  // The person loses the ops flag, and two bootstrap answers arrive together: each redirects to the home surface,
  // and the second cancels the first. The cancelled one must not start another redirect from the page it left.
  placementRuntime.setContext({ surfaceAccess: { opsowner: false } });
  const payload = { session: { authenticated: true, userId: "1" }, workspaces: [], permissions: [] };
  const first = runtime.applyBootstrapPayload({ request: createBootstrapRequest("/ops"), payload });
  const second = runtime.applyBootstrapPayload({ request: createBootstrapRequest("/ops"), payload });
  await Promise.all([first, second]);
  await settle(router);

  assert.deepEqual(replaceCalls, ["/home", "/home"]);
  assert.equal(router.currentRoute.value.fullPath, "/home");
});
