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

test("the overview, registering, forgetting and settings routes take their body and answer what the person sees", async (t) => {
  const { app, push } = await servePush(t);

  const registered = await app.inject({ method: "POST", url: "/api/push/devices", payload: { kind: "fcm", token: "ada-phone", label: "Ada's phone" } });
  assert.equal(registered.statusCode, 200, registered.body);
  assert.deepEqual(registered.json(), { id: registered.json().id, kind: "fcm", label: "Ada's phone", environment: "" });

  const saved = await app.inject({ method: "PUT", url: "/api/push/settings", payload: { kindsOff: ["mention"], showText: false, quietFrom: "22:00", quietTo: "07:00", timeZone: "Europe/Rome" } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json(), { kindsOff: ["mention"], showText: false, quietFrom: "22:00", quietTo: "07:00", timeZone: "Europe/Rome" });

  const overview = await app.inject({ method: "GET", url: "/api/push" });
  assert.equal(overview.statusCode, 200, overview.body);
  const shown = overview.json();
  assert.equal(shown.publicKey, "");
  assert.deepEqual(shown.configured, { webpush: false, apns: false, fcm: false });
  assert.deepEqual(shown.devices.map(({ id, kind, label }) => ({ id, kind, label })), [{ id: registered.json().id, kind: "fcm", label: "Ada's phone" }]);
  assert.deepEqual(shown.settings, saved.json());

  const forgotten = await app.inject({ method: "POST", url: "/api/push/devices/forget", payload: { kind: "fcm", token: "ada-phone" } });
  assert.equal(forgotten.statusCode, 200, forgotten.body);
  assert.deepEqual(forgotten.json(), { ok: true });
  assert.deepEqual((await push.readOverview(as(1))).devices, []);
});

test("a body the route's schema refuses answers 400 naming the field, and nothing is registered", async (t) => {
  const { app, push } = await servePush(t);

  const response = await app.inject({ method: "POST", url: "/api/push/devices", payload: { kind: "carrier-pigeon", token: "coo" } });

  assert.equal(response.statusCode, 400, response.body);
  assert.deepEqual(response.json().fieldErrors, { kind: "Value must match one of the allowed enum values." });
  assert.deepEqual(response.json().details.fieldErrorCodes, { kind: { code: "kernel.validation.field.enumValue", params: { allowed: ["webpush", "apns", "fcm"] } } });
  assert.deepEqual((await push.readOverview(as(1))).devices, []);
});
