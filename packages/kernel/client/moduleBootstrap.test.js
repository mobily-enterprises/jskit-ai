import assert from "node:assert/strict";
import test from "node:test";
import { defineProvider } from "../shared/capabilities/index.js";
import { createSurfaceRuntime } from "../shared/surface/runtime.js";
import { bootClientModules } from "./moduleBootstrap.js";
import { silentLogger } from "../shared/support/silentLogger.js";

function createRouterStub() {
  const routes = [];
  return {
    routes,
    addRoute(route) {
      routes.push(route);
    },
    getRoutes() {
      return [...routes];
    }
  };
}

function createSurfaceRuntimeFixture() {
  return createSurfaceRuntime({
    allMode: "all",
    surfaces: {
      app: { id: "app", pagesRoot: "app", enabled: true },
      admin: { id: "admin", pagesRoot: "admin", enabled: true }
    },
    defaultSurfaceId: "app"
  });
}

test("bootClientModules registers global routes regardless of surface mode", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();

  const result = await bootClientModules({
    clientModules: [
      {
        packageId: "@example/auth",
        packageMetadataUiRoutes: [
          {
            id: "auth.login",
            path: "/auth/login",
            scope: "global",
            autoRegister: false
          }
        ],
        module: {
          clientRoutes: [
            {
              id: "auth.login",
              name: "auth-login",
              path: "/auth/login",
              scope: "global",
              component: {}
            }
          ]
        }
      }
    ],
    router,
    surfaceRuntime,
    surfaceMode: "admin",
    logger: silentLogger
  });

  assert.equal(result.routeResults.length, 1);
  assert.equal(result.routeResults[0].declaredCount, 1);
  assert.equal(result.routeResults[0].registeredCount, 1);
  assert.equal(router.routes.length, 1);
  assert.equal(router.routes[0].path, "/auth/login");
});

test("bootClientModules filters surface routes by mode", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();

  const result = await bootClientModules({
    clientModules: [
      {
        packageId: "@example/admin",
        module: {
          clientRoutes: [
            {
              id: "admin.dashboard",
              name: "admin-dashboard",
              path: "/admin/dashboard",
              scope: "surface",
              component: {}
            },
            {
              id: "app.dashboard",
              name: "app-dashboard",
              path: "/app/dashboard",
              scope: "surface",
              component: {}
            }
          ]
        }
      }
    ],
    router,
    surfaceRuntime,
    surfaceMode: "admin",
    logger: silentLogger
  });

  assert.equal(result.routeResults.length, 1);
  assert.equal(result.routeResults[0].declaredCount, 2);
  assert.equal(result.routeResults[0].registeredCount, 1);
  assert.equal(router.routes.length, 1);
  assert.equal(router.routes[0].path, "/admin/dashboard");
});

// A package's route is one record at the top level: its declared surface chooses whether it registers, and stays out
// of meta.jskit, where `surface` marks a surface root (where the shell's Up stops), so its declared parent is read.
test("bootClientModules keeps a package route's surface out of its meta, beside its declared parent", async () => {
  const router = createRouterStub();
  const page = {};
  await bootClientModules({
    clientModules: [
      {
        packageId: "@example/manage",
        packageMetadataUiRoutes: [
          { id: "manage.view", path: "/admin/manage/:view", scope: "surface", surface: "admin", componentKey: "view", meta: { jskit: { parent: "/manage" } } },
          { id: "manage.app", path: "/app/manage", scope: "surface", surface: "app", componentKey: "view" }
        ],
        module: { routeComponents: { view: page } }
      }
    ],
    router,
    surfaceRuntime: createSurfaceRuntimeFixture(),
    surfaceMode: "admin",
    logger: silentLogger
  });

  assert.deepEqual(router.routes.map((route) => route.path), ["/admin/manage/:view"]);
  assert.equal(router.routes[0].component, page);
  assert.deepEqual(router.routes[0].meta.jskit, {
    parent: "/manage",
    packageId: "@example/manage",
    routeId: "manage.view",
    scope: "surface",
    componentKey: "view",
    source: "packageMetadata.ui.routes"
  });
});

test("bootClientModules registers packageMetadata and clientRoutes with providers only", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const events = [];
  const loginComponent = {};
  const pinia = { id: "pinia-instance" };
  const queryClient = { id: "query-client-instance" };
  const implicitPinia = { id: "implicit-vue-global-pinia" };
  let receivedPinia = null;
  let receivedQueryClient = null;
  const ExampleClientProvider = defineProvider({
    id: "example.client",
    requires: {
      components: "client.components",
      pinia: "client.pinia",
      queryClient: "client.query"
    },
    setup({ components, pinia: runtimePinia, queryClient: runtimeQueryClient }) {
      events.push("setup");
      components.register("example.login", loginComponent);
      receivedPinia = runtimePinia;
      receivedQueryClient = runtimeQueryClient;
    },
    boot() {
      events.push("boot");
    }
  });

  const result = await bootClientModules({
    clientModules: [
      {
        packageId: "@example/alpha",
        packageMetadataClientProviders: [
          {
            entrypoint: "src/client/providers/ExampleClientProvider.js",
            export: "ExampleClientProvider"
          }
        ],
        module: {
          ExampleClientProvider
        }
      },
      {
        packageId: "@example/zeta",
        packageMetadataUiRoutes: [
          {
            id: "auth.default-login-2",
            name: "auth-default-login-2",
            path: "/auth/default-login-2",
            scope: "global",
            componentKey: "auth-login",
            autoRegister: true
          },
          {
            id: "auth.skipped",
            path: "/auth/skipped",
            scope: "global",
            componentKey: "auth-login",
            autoRegister: false
          },
          {
            id: "auth.login",
            path: "/auth/login",
            scope: "global",
            autoRegister: false
          },
          {
            id: "auth.callback",
            path: "/auth/callback",
            scope: "global",
            autoRegister: false
          }
        ],
        module: {
          routeComponents: {
            "auth-login": loginComponent
          },
          clientRoutes: [
            {
              id: "auth.login",
              name: "auth-login",
              path: "/auth/login",
              scope: "global",
              component: loginComponent
            }
          ]
        }
      }
    ],
    app: {
      config: {
        globalProperties: {
          $pinia: implicitPinia
        }
      }
    },
    pinia,
    queryClient,
    router,
    surfaceRuntime,
    surfaceMode: "all",
    logger: silentLogger
  });

  assert.deepEqual(events, ["setup", "boot"]);
  assert.equal(result.providerCount, 1);
  assert.equal(result.routeCount, 2);
  assert.equal(router.routes.length, 2);
  assert.equal(router.routes[0].path, "/auth/default-login-2");
  assert.equal(router.routes[0].component, loginComponent);
  assert.equal(router.routes[1].path, "/auth/login");
  assert.equal(router.routes[1].component, loginComponent);
  assert.equal(result.components.get("example.login"), loginComponent);
  assert.equal(receivedPinia, pinia);
  assert.equal(receivedQueryClient, queryClient);
  assert.notEqual(receivedPinia, implicitPinia);
  assert.equal(result.runtime.diagnostics().lifecycleState, "started");
});

test("bootClientModules does not auto-discover providers from module exports", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const events = [];

  const ExampleClientProvider = defineProvider({
    id: "example.client",
    setup() {
      events.push("setup");
    },
    boot() {
      events.push("boot");
    }
  });

  const result = await bootClientModules({
    clientModules: [
      {
        packageId: "@example/no-provider-declaration",
        module: {
          ExampleClientProvider
        }
      }
    ],
    router,
    surfaceRuntime,
    surfaceMode: "all",
    logger: silentLogger
  });

  assert.equal(result.providerCount, 0);
  assert.deepEqual(events, []);
});

test("bootClientModules rejects clientRoutes without components", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();

  await assert.rejects(
    bootClientModules({
      clientModules: [
        {
          packageId: "@example/missing",
          module: {
            clientRoutes: [
              {
                id: "auth.login",
                path: "/auth/login",
                scope: "global",
                component: null
              }
            ]
          }
        }
      ],
      router,
      surfaceRuntime,
      surfaceMode: "all",
      logger: silentLogger
    }),
    /Client route "auth.login" from @example\/missing requires component\./
  );
});

test("bootClientModules rejects non-declared global clientRoutes", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const loginComponent = {};

  await assert.rejects(
    bootClientModules({
      clientModules: [
        {
          packageId: "@example/strict",
          packageMetadataUiRoutes: [
            {
              id: "auth.default-login-2",
              path: "/auth/default-login-2",
              scope: "global",
              componentKey: "auth-login",
              autoRegister: true
            }
          ],
          module: {
            routeComponents: {
              "auth-login": loginComponent
            },
            clientRoutes: [
              {
                id: "auth.callback",
                name: "auth-callback",
                path: "/auth/callback",
                scope: "global",
                component: loginComponent
              }
            ]
          }
        }
      ],
      router,
      surfaceRuntime,
      surfaceMode: "all",
      logger: silentLogger
    }),
    /must be declared in metadata\.ui\.routes/
  );
});

test("bootClientModules allows non-declared surface clientRoutes", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const dashboardComponent = {};

  const result = await bootClientModules({
    clientModules: [
      {
        packageId: "@example/surface-programmatic",
        packageMetadataUiRoutes: [],
        module: {
          clientRoutes: [
            {
              id: "admin.projects",
              name: "admin-projects",
              path: "/admin/projects",
              scope: "surface",
              component: dashboardComponent
            }
          ]
        }
      }
    ],
    router,
    surfaceRuntime,
    surfaceMode: "admin",
    logger: silentLogger
  });

  assert.equal(result.routeCount, 1);
  assert.equal(router.routes.length, 1);
  assert.equal(router.routes[0].path, "/admin/projects");
});

test("bootClientModules loads client providers declared in packageMetadataClientProviders", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const events = [];
  const ExampleProvider = defineProvider({
    id: "example.packageMetadata.provider",
    setup() {
      events.push("setup");
    },
    boot() {
      events.push("boot");
    }
  });

  await bootClientModules({
    clientModules: [
      {
        packageId: "@example/packageMetadata-providers",
        packageMetadataClientProviders: [
          {
            entrypoint: "src/client/providers/ExampleProvider.js",
            export: "ExampleProvider"
          }
        ],
        module: {
          ExampleProvider
        }
      }
    ],
    router,
    surfaceRuntime,
    surfaceMode: "all",
    logger: silentLogger
  });

  assert.deepEqual(events, ["setup", "boot"]);
});

test("bootClientModules throws when packageMetadataClientProviders export is missing", async () => {
  const router = createRouterStub();
  const surfaceRuntime = createSurfaceRuntimeFixture();

  await assert.rejects(
    bootClientModules({
      clientModules: [
        {
          packageId: "@example/missing-provider-export",
          packageMetadataClientProviders: [
            {
              entrypoint: "src/client/providers/MissingProvider.js",
              export: "MissingProvider"
            }
          ],
          module: {}
        }
      ],
      router,
      surfaceRuntime,
      surfaceMode: "all",
      logger: silentLogger
    }),
    /packageMetadata provider export "MissingProvider" must be a capability provider/
  );
});

test("bootClientModules builds route debug payloads only when the logger's debug is enabled", async () => {
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const clientModules = [
    {
      packageId: "@example/auth",
      packageMetadataUiRoutes: [{ id: "auth.login", path: "/auth/login", scope: "global", autoRegister: false }],
      module: {
        clientRoutes: [{ id: "auth.login", name: "auth-login", path: "/auth/login", scope: "global", component: {} }]
      }
    }
  ];

  for (const isDebugEnabled of [false, true]) {
    const router = createRouterStub();
    let routeTableReads = 0;
    router.getRoutes = () => {
      routeTableReads += 1;
      return [...router.routes];
    };
    const messages = [];
    await bootClientModules({
      clientModules,
      router,
      surfaceRuntime,
      surfaceMode: "all",
      logger: { info() {}, warn() {}, error() {}, debug: (_payload, message) => messages.push(message), isDebugEnabled }
    });

    assert.equal(router.routes.length, 1);
    // Boot reads the route table once without debug, for the routes the application already holds.
    assert.equal(routeTableReads > 1, isDebugEnabled);
    assert.equal(messages.includes("Added client route to router."), isDebugEnabled);
    assert.equal(messages.includes("JSKIT client bootstrap final route table."), isDebugEnabled);
  }
});

// A package route that took a path or a name another route holds would replace it (vue-router's addRoute drops a route
// of the same name first) or never be reached (the first of two routes at one path wins): boot refuses it instead.
function globalAuthModule(packageId, route) {
  return {
    packageId,
    packageMetadataUiRoutes: [{ id: route.id, path: route.path, scope: "global", autoRegister: false }],
    module: { clientRoutes: [{ scope: "global", component: {}, ...route }] }
  };
}

function bootModules(clientModules, router = createRouterStub()) {
  return bootClientModules({
    clientModules,
    router,
    surfaceRuntime: createSurfaceRuntimeFixture(),
    surfaceMode: "all",
    logger: silentLogger
  });
}

test("bootClientModules refuses a package route at a path or with a name another package's route took", async () => {
  await assert.rejects(
    bootModules([
      globalAuthModule("@example/one", { id: "one.login", name: "one-login", path: "/auth/login" }),
      globalAuthModule("@example/two", { id: "two.login", name: "two-login", path: "/auth/login" })
    ]),
    { message: 'Client route path "/auth/login" is duplicated (package @example/two).' }
  );
  await assert.rejects(
    bootModules([
      globalAuthModule("@example/one", { id: "one.login", name: "auth-login", path: "/auth/one" }),
      globalAuthModule("@example/two", { id: "two.login", name: "auth-login", path: "/auth/two" })
    ]),
    { message: 'Client route name "auth-login" is duplicated (package @example/two).' }
  );
});

test("bootClientModules refuses a package route at a path or with a name an application route holds", async () => {
  // vue-router's addRoute replaces a route of the same name.
  function routerWithApplicationRoutes(...applicationRoutes) {
    const router = createRouterStub();
    router.routes.push(...applicationRoutes);
    router.addRoute = (route) => {
      const sameName = router.routes.findIndex((existing) => route.name && existing.name === route.name);
      if (sameName >= 0) {
        router.routes.splice(sameName, 1);
      }
      router.routes.push(route);
    };
    return router;
  }
  const applicationLogin = { name: "auth-login", path: "/auth/login", component: {} };
  const named = routerWithApplicationRoutes(applicationLogin);
  await assert.rejects(
    bootModules([globalAuthModule("@example/auth", { id: "auth.login", name: "auth-login", path: "/auth/sign-in" })], named),
    { message: /^Client route name "auth-login" is duplicated \(package @example\/auth\)/u }
  );
  assert.deepEqual(named.routes, [applicationLogin], "the application's route is kept");

  const atPath = routerWithApplicationRoutes(applicationLogin);
  await assert.rejects(
    bootModules([globalAuthModule("@example/auth", { id: "auth.login", name: "package-login", path: "/auth/login" })], atPath),
    { message: /^Client route path "\/auth\/login" is duplicated \(package @example\/auth\)/u }
  );

  const beside = routerWithApplicationRoutes(applicationLogin);
  await bootModules([globalAuthModule("@example/auth", { id: "auth.signout", name: "auth-signout", path: "/auth/signout" })], beside);
  assert.deepEqual(beside.routes.map((route) => route.name), ["auth-login", "auth-signout"]);
});

test("bootClientModules refuses two packages' client providers with one id", async () => {
  const provider = defineProvider({ id: "example.shared", setup() {} });
  const withProvider = (packageId) => ({
    packageId,
    packageMetadataClientProviders: [{ entrypoint: "src/client/providers/Shared.js", export: "Shared" }],
    module: { Shared: provider }
  });
  await assert.rejects(
    bootModules([withProvider("@example/one"), withProvider("@example/two")]),
    { message: 'Client provider id "example.shared" is duplicated.' }
  );
});

test("bootClientModules refuses a package's route declarations that contradict each other", async () => {
  await assert.rejects(
    bootModules([{
      packageId: "@example/auth",
      packageMetadataUiRoutes: [
        { id: "auth.login", path: "/auth/login", scope: "global", autoRegister: false },
        { id: "auth.login", path: "/auth/sign-in", scope: "global", autoRegister: false }
      ],
      module: {}
    }]),
    { message: 'PackageMetadata ui routes for @example/auth define duplicate id "auth.login" with conflicting declarations.' }
  );
  await assert.rejects(
    bootModules([{
      packageId: "@example/auth",
      packageMetadataUiRoutes: [{ id: "auth.login", path: "/auth/login", scope: "global", autoRegister: false }],
      module: { clientRoutes: [{ id: "auth.login", name: "auth-login", path: "/auth/sign-in", scope: "global", component: {} }] }
    }]),
    {
      message: 'Global client route "auth.login" from @example/auth (clientRoutes) path "/auth/sign-in" does not match ' +
        'packageMetadata metadata.ui.routes path "/auth/login".'
    }
  );
  await assert.rejects(
    bootModules([{
      packageId: "@example/auth",
      packageMetadataUiRoutes: [{ id: "auth.login", path: "/auth/login", scope: "surface", autoRegister: false }],
      module: { clientRoutes: [{ id: "auth.login", name: "auth-login", path: "/auth/login", scope: "global", component: {} }] }
    }]),
    {
      message: 'Global client route "auth.login" from @example/auth (clientRoutes) must be declared with scope:"global" in ' +
        "metadata.ui.routes."
    }
  );

  const metadataRoute = { id: "auth.login", path: "/auth/login", scope: "global", componentKey: "auth-login" };
  const refusals = [
    [
      { routeComponents: [] },
      [metadataRoute],
      "Client module @example/auth declares packageMetadata ui routes but does not export a routeComponents map."
    ],
    [
      { routeComponents: {} },
      [{ ...metadataRoute, id: "" }],
      "PackageMetadata ui route from @example/auth requires id and path when autoRegister is enabled."
    ],
    [
      { routeComponents: {} },
      [{ ...metadataRoute, path: "" }],
      "PackageMetadata ui route from @example/auth requires id and path when autoRegister is enabled."
    ],
    [
      { routeComponents: {} },
      [{ ...metadataRoute, componentKey: "" }],
      'PackageMetadata ui route "auth.login" from @example/auth requires componentKey when autoRegister is enabled.'
    ],
    [
      { routeComponents: { "other-page": {} } },
      [metadataRoute],
      'PackageMetadata ui route "auth.login" from @example/auth references unknown routeComponents key "auth-login".'
    ]
  ];
  for (const [module, packageMetadataUiRoutes, message] of refusals) {
    await assert.rejects(
      bootModules([{ packageId: "@example/auth", packageMetadataUiRoutes, module }]),
      { message },
      message
    );
  }
});

test("bootClientModules refuses a malformed client route with its own message", async () => {
  const cases = [
    ["not a route", "Client route #1 from @example/bad must be an object."],
    [{ path: "/bad", component: {} }, "Client route #1 from @example/bad requires id."],
    [{ id: "bad.page", path: "", component: {} }, 'Client route "bad.page" from @example/bad must use an absolute path.'],
    [{ id: "bad.page", path: "bad", component: {} }, 'Client route "bad.page" from @example/bad must use an absolute path.'],
    [{ id: "bad.page", path: "//bad", component: {} }, 'Client route "bad.page" from @example/bad must use an absolute path.'],
    [
      { id: "bad.page", path: "/bad", scope: "Local", component: {} },
      'Client route "bad.page" from @example/bad has invalid scope "local".'
    ]
  ];
  for (const [route, message] of cases) {
    await assert.rejects(
      bootModules([{ packageId: "@example/bad", module: { clientRoutes: [route] } }]),
      { message },
      message
    );
  }
});

test("bootClientModules skips package metadata entries it cannot read", async () => {
  const circular = { id: "loop.page", path: "/loop", componentKey: "page" };
  circular.self = circular;
  const router = createRouterStub();
  const result = await bootModules([{
    packageId: "@example/lenient",
    packageMetadataUiRoutes: [null, "a route", ["a", "route"], circular, { id: "kept.page", path: "/kept", componentKey: "page" }],
    packageMetadataClientProviders: [null, "Provider", { entrypoint: "src/client/providers/Unnamed.js" }, { export: "  " }],
    module: { routeComponents: { page: {} } }
  }], router);

  assert.equal(result.routeCount, 1);
  assert.equal(result.providerCount, 0);
  assert.deepEqual(router.routes.map((route) => route.path), ["/kept"]);
});
