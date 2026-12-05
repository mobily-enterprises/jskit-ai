import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { as, startPush } from "./support/pushHarness.js";

// push-core's routes as an application serves them: the kernel's router and route registration on Fastify, over the
// feature's actions, with person 1 signed in.
async function servePush(t) {
  const router = createRouter();
  const started = await startPush(t, { router });
  started.actions.registerContextContributor({ id: "test.person", contribute: () => as(1).context });
  const app = Fastify();
  t.after(() => app.close());
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions: started.actions });
  return { app, push: started.push };
}

test("removing one of the person's devices from the settings answers 200, and the device is gone", async (t) => {
  const { app, push } = await servePush(t);
  const device = await push.registerDevice({ kind: "fcm", token: "ada-phone" }, as(1));

  const response = await app.inject({ method: "DELETE", url: `/api/push/devices/${device.id}` });

  // Before, the route read request.input.params without declaring params, so it had no input at all: a 500.
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { ok: true });
  assert.deepEqual((await push.readOverview(as(1))).devices, []);
});
