import assert from "node:assert/strict";
import test from "node:test";
import knexLib from "knex";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { createBootstrapRuntime, EventProvider } from "@jskit-ai/kernel/server/runtime";
import { assertRoutesMatchManifest, recordFeatureRoutes } from "../../kernel/test-support/routeManifest.js";
import { UsersExtensionsProvider } from "../src/server/UsersExtensionsProvider.js";
import { UsersFeature } from "../src/server/UsersFeature.js";
import { UsersIdentityProvider } from "../src/server/UsersIdentityProvider.js";
import packageJson from "../package.json" with { type: "json" };

// The routes UsersFeature registers, started on an empty SQLite database.
async function usersFeatureRoutes(t) {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  return recordFeatureRoutes(t, {
    providers: [EventProvider, ActionProvider, UsersExtensionsProvider, UsersIdentityProvider, UsersFeature],
    inputs: {
      "auth.service": {},
      "runtime.bootstrap": createBootstrapRuntime(),
      "runtime.config": {},
      "runtime.resources": await createTestResourceRuntime({ knex }),
      "runtime.storage": {
        async getItemRaw() { return null; },
        async setItemRaw() {},
        async removeItem() {}
      },
      "runtime.uploads": { readSingleMultipartFile() {} }
    }
  });
}

test("users-core's published server routes are exactly the routes UsersFeature registers", async (t) => {
  assertRoutesMatchManifest(packageJson, await usersFeatureRoutes(t));
});

// A manifest that leaves out DELETE /api/account and lists a route nothing registers: the check fails naming both.
test("the route manifest check names a registered route the manifest leaves out and a listed route nothing registers", async (t) => {
  const routes = await usersFeatureRoutes(t);
  const server = packageJson.jskit.metadata.server;
  const drifted = {
    ...packageJson,
    jskit: {
      ...packageJson.jskit,
      metadata: {
        ...packageJson.jskit.metadata,
        server: {
          ...server,
          routes: [
            ...server.routes.filter(({ method, path }) => `${method} ${path}` !== "DELETE /api/account"),
            { method: "GET", path: "/api/nowhere", summary: "Not registered." }
          ]
        }
      }
    }
  };

  let failure = null;
  try {
    assertRoutesMatchManifest(drifted, routes);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof assert.AssertionError, "the drifted manifest is refused");
  assert.match(failure.message, /@jskit-ai\/users-core: jskit\.metadata\.server\.routes must name exactly the routes the feature registers/);
  assert.deepEqual(failure.actual, { missing: ["DELETE /api/account"], extra: ["GET /api/nowhere"] });
});
