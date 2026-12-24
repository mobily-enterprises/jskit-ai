import assert from "node:assert/strict";
import test from "node:test";
import { createSurfaceRuntime } from "../shared/surface/runtime.js";
import {
  DEFAULT_GUARD_EVALUATOR_KEY,
  buildSurfaceAwareRoutes,
  createFallbackNotFoundRoute,
  createShellBeforeEachGuard,
  isNotFoundRoute,
  markNotFoundRoute
} from "./shellRouting.js";

test("buildSurfaceAwareRoutes keeps declared route paths and filters by surface mode", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: {
      app: { id: "app", pagesRoot: "app", enabled: true, requiresWorkspace: false },
      coffie: { id: "coffie", pagesRoot: "coffie", enabled: true, requiresWorkspace: true },
      console: { id: "console", pagesRoot: "console", enabled: true, requiresWorkspace: false }
    }
  });

  const routes = buildSurfaceAwareRoutes({
    routes: [
      {
        path: "/app/home",
        name: "app-home",
        component: {}
      },
      {
        path: "/coffie",
        name: "coffie-home",
        component: {}
      },
      {
        path: "/coffie/members",
        name: "coffie-members",
        component: {}
      },
      {
        path: "/coffie/workspaces",
        name: "coffie-workspaces",
        component: {}
      },
      {
        path: "/console/settings",
        name: "console-settings",
        component: {}
      },
      {
        path: "/auth/login",
        name: "auth-login",
        scope: "global",
        component: {}
      },
      {
        path: "/",
        name: "root-global",
        component: {},
        meta: {
          jskit: {
            scope: "global"
          }
        }
      }
    ],
    surfaceRuntime,
    surfaceMode: "all",
    fallbackRoute: createFallbackNotFoundRoute({})
  });

  const routePaths = routes.map((route) => route.path);
  assert.equal(routePaths.includes("/coffie"), true);
  assert.equal(routePaths.includes("/coffie/members"), true);
  assert.equal(routePaths.includes("/coffie/workspaces"), true);
  assert.equal(routePaths.includes("/app/home"), true);
  assert.equal(routePaths.includes("/console/settings"), true);
  assert.equal(routePaths.includes("/auth/login"), true);
  assert.equal(routePaths.includes("/"), true);
});

test("buildSurfaceAwareRoutes preserves parent path when nested descendants are global", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: {
      app: { id: "app", pagesRoot: "w/[workspaceSlug]", enabled: true, requiresWorkspace: true },
      admin: { id: "admin", pagesRoot: "w/[workspaceSlug]/admin", enabled: true, requiresWorkspace: true }
    }
  });

  const routes = buildSurfaceAwareRoutes({
    routes: [
      {
        path: "/account",
        children: [
          {
            path: "settings",
            children: [
              {
                path: "",
                component: {},
                meta: {
                  jskit: {
                    scope: "global"
                  }
                }
              }
            ]
          }
        ]
      }
    ],
    surfaceRuntime,
    surfaceMode: "all",
    fallbackRoute: createFallbackNotFoundRoute({})
  });

  const routePaths = routes.map((route) => route.path);
  assert.equal(routePaths.includes("/account"), true);
});

test("createShellBeforeEachGuard reads surfaces and the default root from the surface runtime", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: {
      home: { pagesRoot: "" },
      app: { pagesRoot: "w/app", requiresAuth: true }
    }
  });
  const evaluations = [];
  const previousEvaluator = globalThis[DEFAULT_GUARD_EVALUATOR_KEY];
  globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = ({ guard, context }) => {
    evaluations.push({ policy: guard.policy, pathname: context.location.pathname });
    return { allow: false, redirectTo: "/auth/login" };
  };

  try {
    const guard = createShellBeforeEachGuard({ surfaceRuntime, webRootAllowed: "no" });
    assert.equal(guard({ path: "/", fullPath: "/?next=1#top", hash: "#top" }), "/w/app?next=1#top");
    assert.equal(guard({ path: "/about", fullPath: "/about", matched: [] }), true);
    assert.equal(guard({ path: "/w/app/projects", fullPath: "/w/app/projects", matched: [] }), "/auth/login");
    assert.deepEqual(evaluations, [{ policy: "authenticated", pathname: "/w/app/projects" }]);

    const openGuard = createShellBeforeEachGuard({ surfaceRuntime });
    assert.equal(openGuard({ path: "/", fullPath: "/", matched: [] }), true);
  } finally {
    globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = previousEvaluator;
  }
});

test("createShellBeforeEachGuard sends an external redirect to the page's location, and stays put outside a browser", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: {
      app: { pagesRoot: "app", requiresAuth: true }
    }
  });
  const previousEvaluator = globalThis[DEFAULT_GUARD_EVALUATOR_KEY];
  const previousWindow = globalThis.window;
  globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = () => ({ allow: false, redirectTo: "https://login.example/start" });

  try {
    const guard = createShellBeforeEachGuard({ surfaceRuntime });
    const to = { path: "/app/projects", fullPath: "/app/projects", matched: [] };

    delete globalThis.window;
    assert.equal(guard(to), false);

    const assigned = [];
    globalThis.window = {
      location: {
        assign(target) {
          assigned.push(target);
        }
      }
    };
    assert.equal(guard(to), false);
    assert.deepEqual(assigned, ["https://login.example/start"]);
  } finally {
    globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = previousEvaluator;
    if (previousWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previousWindow;
    }
  }
});

test("createShellBeforeEachGuard opens the Not found page at an address the evaluator answers as not found", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: { app: { pagesRoot: "w/[workspaceSlug]", requiresAuth: true } }
  });
  const fallbackRoute = markNotFoundRoute(createFallbackNotFoundRoute({}));
  const previousEvaluator = globalThis[DEFAULT_GUARD_EVALUATOR_KEY];
  globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = () => ({ allow: false, notFound: true, redirectTo: "/elsewhere", reason: "workspace-not-found" });

  try {
    const guard = createShellBeforeEachGuard({ surfaceRuntime, fallbackRoute });
    const to = { path: "/w/no%20such/projects", fullPath: "/w/no%20such/projects?tab=open#top", query: { tab: "open" }, hash: "#top", matched: [] };
    assert.deepEqual(guard(to), {
      name: "not-found",
      params: { pathMatch: ["w", "no such", "projects"] },
      query: { tab: "open" },
      hash: "#top"
    });
    // The Not found page itself opens, though the evaluator answers its address the same way.
    const notFoundPage = { ...to, matched: [{ meta: fallbackRoute.meta }] };
    assert.equal(isNotFoundRoute(notFoundPage), true);
    assert.equal(guard(notFoundPage), true);
    // Without a fallback route, the guard follows the outcome's redirect as before.
    assert.equal(createShellBeforeEachGuard({ surfaceRuntime })(to), "/elsewhere");
  } finally {
    globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = previousEvaluator;
  }
});

// A route's own guard (`guard`, `meta.guard` or `meta.jskit.guard`, the deepest matched record's first), as a package's
// metadata.ui.routes entry declares one, sets its policy over its surface's: "public" opens a sign-in page on a
// surface that requires authentication. Any other policy, a misspelled one included, asks the guard evaluator.
test("createShellBeforeEachGuard lets a route's own guard policy decide over its surface's, failing closed", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: {
      home: { pagesRoot: "" },
      app: { pagesRoot: "app", requiresAuth: true }
    }
  });
  const evaluations = [];
  const previousEvaluator = globalThis[DEFAULT_GUARD_EVALUATOR_KEY];
  globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = ({ guard, context }) => {
    evaluations.push(`${guard.policy} ${context.location.pathname}`);
    return { allow: false, redirectTo: "/auth/login" };
  };
  const navigate = (path, ...matched) => guard({ path, fullPath: path, matched });
  const guard = createShellBeforeEachGuard({ surfaceRuntime });

  try {
    assert.equal(navigate("/app/welcome", { meta: { jskit: { guard: { policy: "public" } } } }), true);
    assert.equal(navigate("/app/welcome", { meta: { guard: { policy: " Public " } } }), true);
    assert.equal(navigate("/app/welcome", { guard: { policy: "public" } }), true);
    assert.deepEqual(evaluations, [], "a public route asks no evaluator");

    assert.equal(navigate("/about", { guard: { policy: "authenticated" } }), "/auth/login");
    assert.equal(
      navigate("/app/projects", { meta: { guard: { policy: "public" } } }, { meta: { guard: { policy: "authenticated" } } }),
      "/auth/login",
      "the deepest matched record's guard wins"
    );
    assert.equal(navigate("/about", { meta: { guard: { policy: "authenticated" } } }, { meta: { guard: { policy: "public" } } }), true);
    assert.equal(navigate("/about", { meta: { guard: { policy: "authenticate" } } }), "/auth/login", "a misspelled policy");
    assert.equal(navigate("/about", { meta: { guard: { policy: "" } } }), true, "an empty policy leaves the surface's");
    assert.deepEqual(evaluations, ["authenticated /about", "authenticated /app/projects", "authenticated /about"]);
  } finally {
    globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = previousEvaluator;
  }
});

test("createShellBeforeEachGuard refuses a route that needs authentication when the guard evaluator throws", () => {
  const surfaceRuntime = createSurfaceRuntime({
    defaultSurfaceId: "app",
    surfaces: {
      home: { pagesRoot: "" },
      app: { pagesRoot: "app", requiresAuth: true }
    }
  });
  const previousEvaluator = globalThis[DEFAULT_GUARD_EVALUATOR_KEY];
  let asked = 0;
  globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = () => {
    asked += 1;
    throw new Error("The session could not be read.");
  };

  try {
    const guard = createShellBeforeEachGuard({ surfaceRuntime });
    assert.equal(guard({ path: "/app/projects", fullPath: "/app/projects", matched: [] }), false);
    assert.equal(asked, 1);
    assert.equal(guard({ path: "/about", fullPath: "/about", matched: [] }), true);
    assert.equal(asked, 1, "a public page asks no evaluator");
  } finally {
    globalThis[DEFAULT_GUARD_EVALUATOR_KEY] = previousEvaluator;
  }
});
