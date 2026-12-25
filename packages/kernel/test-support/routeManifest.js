import assert from "node:assert/strict";
import { createCapabilityRuntime } from "../shared/capabilities/index.js";
import { silentLogger } from "../shared/support/silentLogger.js";

/**
 * A recorder of the routes a package's server feature registers, each as "METHOD path": `http` stands in for
 * runtime.http (its router records each register call), and `watch(fastify)` records the routes a feature mounts on
 * runtime.fastify itself. HEAD is left out, because Fastify adds it to every GET route.
 */
function createRouteRecorder() {
  const routes = [];
  const record = (method, path) => {
    for (const each of [method].flat()) {
      const upper = String(each).toUpperCase();
      if (upper !== "HEAD") routes.push(`${upper} ${path}`);
    }
  };
  return {
    routes,
    http: {
      router: {
        register(method, path) {
          record(method, path);
        }
      },
      registerVisibilityResolver() {}
    },
    watch(fastify) {
      fastify.addHook("onRoute", ({ method, url }) => record(method, url));
    }
  };
}

/**
 * Starts `providers` with `inputs` and the recorder's runtime.http, and returns the routes they registered. The
 * runtime is shut down when the test `t` ends.
 * @param {{ after: (fn: () => unknown) => void }} t
 * @param {{ providers: object[], inputs?: Record<string, unknown> }} options
 */
async function recordFeatureRoutes(t, { providers, inputs = {} }) {
  const recorder = createRouteRecorder();
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger, ...inputs, "runtime.http": recorder.http },
    providers
  });
  await runtime.start();
  t.after(() => runtime.shutdown());
  return recorder.routes;
}

/**
 * Asserts that `jskit.metadata.server.routes` in `packageJson`, which the catalog and the agent docs publish as the
 * package's HTTP surface, names exactly the routes in `registered`, each once and with a summary. The failure names
 * each route registered but not listed, and each listed but not registered.
 * @param {{ name?: string, jskit?: { metadata?: { server?: { routes?: { method: string, path: string, summary?: string }[] } } } }} packageJson
 * @param {string[]} registered "METHOD path" of each route the package's feature registered.
 */
function assertRoutesMatchManifest(packageJson, registered) {
  const name = packageJson?.name || "the package";
  const listedRoutes = packageJson?.jskit?.metadata?.server?.routes;
  assert.ok(Array.isArray(listedRoutes), `${name}: package.json has no jskit.metadata.server.routes list.`);
  const listed = listedRoutes.map(({ method, path }) => `${method} ${path}`);
  const duplicates = listed.filter((route, index) => listed.indexOf(route) !== index);
  assert.deepEqual(duplicates, [], `${name}: jskit.metadata.server.routes lists these routes more than once.`);
  const registeredSet = new Set(registered);
  const missing = [...registeredSet].filter((route) => !listed.includes(route)).sort();
  const extra = listed.filter((route) => !registeredSet.has(route)).sort();
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    `${name}: jskit.metadata.server.routes must name exactly the routes the feature registers. ` +
      `Add the "missing" routes to it and remove the "extra" ones.`
  );
  for (const { method, path, summary } of listedRoutes) {
    assert.ok(String(summary || "").trim(), `${name}: ${method} ${path} in jskit.metadata.server.routes has no summary.`);
  }
}

export { assertRoutesMatchManifest, createRouteRecorder, recordFeatureRoutes };
