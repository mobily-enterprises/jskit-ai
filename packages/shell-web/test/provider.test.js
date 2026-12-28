import assert from "node:assert/strict";
import test from "node:test";
import { createPinia } from "pinia";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createClientComponentRegistry } from "../../kernel/client/componentRegistry.js";
import { createSurfaceRuntime } from "@jskit-ai/kernel/shared/surface/runtime";
import {
  ShellWebClientProvider,
  resolveAppPlacementTopologyExport
} from "../src/client/providers/ShellWebClientProvider.js";

const CLIENT_APP_CONFIG_GLOBAL_KEY = "__JSKIT_CLIENT_APP_CONFIG__";

function response(payload = {}, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      return payload;
    }
  };
}

async function withGlobal(name, value, callback) {
  const hadPrevious = Object.hasOwn(globalThis, name);
  const previous = globalThis[name];
  globalThis[name] = value;
  try {
    return await callback();
  } finally {
    if (hadPrevious) {
      globalThis[name] = previous;
    } else {
      delete globalThis[name];
    }
  }
}

function createVueApp() {
  const provided = new Map();
  return {
    config: {},
    provided,
    provide(key, value) {
      provided.set(key, value);
    },
    use() {
      return this;
    }
  };
}

function createRouter() {
  const errorHandlers = [];
  return {
    errorHandlers,
    currentRoute: { value: { path: "/" } },
    onError(handler) {
      errorHandlers.push(handler);
      return () => {};
    },
    // The shell's navigation trail hooks every navigation.
    beforeEach() {
      return () => {};
    },
    afterEach() {
      return () => {};
    }
  };
}

function createQueryClient() {
  return {
    getQueryCache() {
      return {
        getAll() {
          return [];
        },
        subscribe() {
          return () => {};
        }
      };
    },
    async refetchQueries() {}
  };
}

function createSurfaceRuntimeFixture() {
  return createSurfaceRuntime({
    allMode: "all",
    surfaces: {
      app: { id: "app", pagesRoot: "app", enabled: true }
    },
    defaultSurfaceId: "app"
  });
}

async function startShell({
  bootstrapPayload = {},
  bootstrapResponse = null,
  queryClient = createQueryClient(),
  fetchImplementation = async () => bootstrapResponse || response(bootstrapPayload)
} = {}) {
  let shell = null;
  const Probe = defineProvider({
    id: "test.shell.probe",
    requires: { value: "client.shell" },
    setup({ value }) {
      shell = value;
    }
  });
  const vueApp = createVueApp();
  const pinia = createPinia();
  const router = createRouter();
  const components = createClientComponentRegistry();
  const surfaceRuntime = createSurfaceRuntimeFixture();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };

  return withGlobal("fetch", fetchImplementation, async () =>
    withGlobal(CLIENT_APP_CONFIG_GLOBAL_KEY, Object.freeze({}), async () => {
      const runtime = createCapabilityRuntime({
        profile: "test",
        providers: [ShellWebClientProvider, Probe],
        inputs: {
          "client.components": components,
          "client.logger": logger,
          "client.pinia": pinia,
          "client.query": queryClient,
          "client.router": router,
          "client.surface": surfaceRuntime,
          "client.vue": vueApp
        }
      });
      await runtime.start();
      return { components, fetchImplementation, pinia, router, runtime, shell, vueApp };
    })
  );
}

test("shell capability owns placement, navigation, bootstrap, refresh, errors, and recovery without a container", async () => {
  const fixture = await startShell({
    bootstrapPayload: {
      surfaceAccess: {
        app: { allowed: true }
      }
    }
  });

  assert.equal(fixture.runtime.diagnostics().lifecycleState, "started");
  assert.deepEqual(Object.keys(fixture.shell).sort(), [
    "appEnvironmentBanner",
    "asyncModuleRecovery",
    "bootstrap",
    "bootstrapHandlers",
    "clientUpdate",
    "error",
    "errorPresentationStore",
    "navigation",
    "placement",
    "refresh",
    "requestRecovery"
  ]);
  assert.deepEqual(fixture.shell.placement.getContext().surfaceAccess, {
    app: { allowed: true }
  });
  assert.equal(
    fixture.vueApp.provided.get("jskit.shell-web.runtime.web-placement.client"),
    fixture.shell.placement
  );
  assert.equal(
    fixture.vueApp.provided.get("jskit.shell-web.runtime.web-error.client"),
    fixture.shell.error
  );

  await fixture.runtime.shutdown();
  assert.equal(fixture.runtime.diagnostics().lifecycleState, "stopped");
});

test("shell refresh updates bootstrap state and active pull queries", async () => {
  let refetchCount = 0;
  const fixture = await startShell({
    queryClient: {
      ...createQueryClient(),
      async refetchQueries() {
        refetchCount += 1;
      }
    }
  });

  const result = await withGlobal("fetch", fixture.fetchImplementation, () => fixture.shell.refresh.refresh("test"));
  assert.equal(result.bootstrapRefreshed, true);
  assert.equal(result.queriesRefetched, true);
  assert.equal(refetchCount, 1);
  await fixture.runtime.shutdown();
});

test("a pull-to-refresh whose bootstrap read fails says so and offers Retry, never reporting success", async () => {
  const fixture = await startShell({
    bootstrapResponse: response({}, { ok: false, status: 500 })
  });
  const banners = () => fixture.shell.errorPresentationStore.getState().channels.banner;

  const result = await withGlobal("fetch", fixture.fetchImplementation, () =>
    fixture.shell.refresh.refresh("pull-to-refresh"));

  assert.equal(result.bootstrapRefreshed, false);
  assert.equal(result.queriesRefetched, true);
  assert.equal(banners().length, 1);
  assert.equal(banners()[0].message, "Unable to refresh. Check the connection and try again.");
  assert.equal(banners()[0].action?.label, "Retry");
  await fixture.runtime.shutdown();
});

test("a refresh answered 401 applies the signed-out state without a refresh-failed banner", async () => {
  const fixture = await startShell({
    bootstrapResponse: response({}, { ok: false, status: 401 })
  });

  const result = await withGlobal("fetch", fixture.fetchImplementation, () =>
    fixture.shell.refresh.refresh("pull-to-refresh"));

  assert.equal(result.bootstrapRefreshed, false);
  assert.deepEqual(fixture.shell.errorPresentationStore.getState().channels.banner, []);
  await fixture.runtime.shutdown();
});

test("shell bootstrap clears surface access after an unauthenticated response", async () => {
  const fixture = await startShell({
    bootstrapResponse: response({}, { ok: false, status: 401 })
  });
  assert.deepEqual(fixture.shell.placement.getContext().surfaceAccess, {});
  await fixture.runtime.shutdown();
});

test("shell placement topology export accepts append-only objects and arrays", () => {
  const logger = { warn() {} };
  const topology = { mode: "append", placements: [] };
  assert.equal(resolveAppPlacementTopologyExport(topology, logger), topology);
  assert.deepEqual(resolveAppPlacementTopologyExport([], logger), []);
});

test("a component whose lazily loaded code fails to download offers the Reload banner, never a blocking error; any other error stays blocking", async () => {
  const fixture = await startShell();
  const dialogs = () => fixture.shell.errorPresentationStore.getState().channels.dialog.length;
  const chunkFailed = new TypeError("Failed to fetch dynamically imported module: https://app.example/assets/SettingsSection-1a2b.js");

  fixture.vueApp.config.errorHandler(chunkFailed, null, "setup function");
  assert.equal(fixture.shell.asyncModuleRecovery.state.error, chunkFailed, "the Reload banner's notice");
  assert.equal(dialogs(), 0, "no blocking error");

  fixture.vueApp.config.errorHandler(new Error("Cannot read properties of undefined"), null, "render function");
  assert.equal(dialogs(), 1, "an error of the screen's own is still blocking");
  await fixture.runtime.shutdown();
});

// What the error runtime was asked to present, by source and message, deduplicated reports included.
function recordReports(errorRuntime) {
  const reports = [];
  errorRuntime.subscribe(({ type, result }) => reports.push([type, result.event.source, result.event.message]));
  return reports;
}

test("a refresh whose bootstrap read request recovery already showed adds no refresh-failed banner of its own", async () => {
  const fixture = await startShell({
    fetchImplementation: async () => {
      throw new TypeError("Failed to fetch");
    }
  });
  const reports = recordReports(fixture.shell.error);

  const result = await withGlobal("fetch", fixture.fetchImplementation, () =>
    fixture.shell.refresh.refresh("pull-to-refresh"));

  assert.equal(result.bootstrapRefreshed, false);
  assert.deepEqual(reports, [[
    "reported",
    "shell-web.bootstrap",
    "App data could not reach the server or network. Check the connection and try again."
  ]]);
  const banners = fixture.shell.errorPresentationStore.getState().channels.banner;
  assert.deepEqual(banners.map((banner) => [banner.message, banner.action?.label]), [[
    "App data could not reach the server or network. Check the connection and try again.",
    "Retry"
  ]]);
  await fixture.runtime.shutdown();
});

test("a pull-to-refresh refetches the active queries that refresh on pull, and not those that opt out", async () => {
  const refetched = [];
  const fixture = await startShell({
    queryClient: {
      ...createQueryClient(),
      async refetchQueries(filters, options) {
        refetched.push({ filters, options });
      }
    }
  });
  await withGlobal("fetch", fixture.fetchImplementation, () => fixture.shell.refresh.refresh("pull-to-refresh"));

  assert.equal(refetched.length, 1);
  const [{ filters, options }] = refetched;
  assert.equal(filters.type, "active");
  assert.deepEqual(options, { throwOnError: false });
  const refreshes = (meta) => filters.predicate({ meta });
  assert.equal(refreshes(undefined), true, "a query that says nothing refreshes");
  assert.equal(refreshes({ jskit: {} }), true);
  assert.equal(refreshes({ jskitRefresh: "pull" }), true);
  assert.equal(refreshes({ jskitRefresh: "pull", jskit: { refreshOnPull: false } }), true, "jskitRefresh: \"pull\" wins");
  assert.equal(refreshes({ jskitRefresh: false }), false);
  assert.equal(refreshes({ jskit: { refreshOnPull: false } }), false);
  await fixture.runtime.shutdown();
});

test("a router error is an app-recoverable banner shown once in its two seconds; a page that fails to download is the Reload banner's", async () => {
  const fixture = await startShell();
  const reports = recordReports(fixture.shell.error);
  const routerError = (error) => {
    for (const handler of fixture.router.errorHandlers) {
      handler(error, { fullPath: "/app/settings" });
    }
  };
  const banners = () => fixture.shell.errorPresentationStore.getState().channels.banner;

  routerError(new Error("Navigation guard failed."));
  routerError(new Error("Navigation guard failed."));
  assert.deepEqual(reports, [
    ["reported", "shell-web.router.on-error", "Navigation guard failed."],
    ["reported.deduped", "shell-web.router.on-error", "Navigation guard failed."]
  ]);
  assert.deepEqual(banners().map((banner) => [banner.message, banner.severity]), [["Navigation guard failed.", "error"]]);

  reports.length = 0;
  routerError(new TypeError("Failed to fetch dynamically imported module: https://app.example/assets/Settings-1a2b.js"));
  assert.deepEqual(reports, [[
    "reported",
    "shell-web.async-module-recovery",
    "Page did not download. The app may have been updated, or the network request failed."
  ]], "the router's own bridge leaves it to async module recovery");
  assert.deepEqual(banners().map((banner) => banner.action?.label), ["Reload"]);
  await fixture.runtime.shutdown();
});
