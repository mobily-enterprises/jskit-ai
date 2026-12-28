import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createLocalAuthService, createLocalDeliveries, createLocalFileBackend } from "../src/server/lib/index.js";
import { localServiceOptions } from "../test-support/localService.js";
import { passwordlessAccount } from "../test-support/passSignInScenario.js";

// A server's one-off session for one person (a headless browser drawing the screen they see, with no request of
// theirs): it signs them in by its cookie until it ends or expires, renews nothing, and refuses a missing or disabled
// account, each attempt a sign-in event with its purpose.
async function startService(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-one-off-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const backend = createLocalFileBackend({ storeDir });
  await backend.withTransaction(async (tx) => {
    await tx.users.create(passwordlessAccount({ id: "usr_ada", email: "ada@example.com", displayName: "Ada" }));
    await tx.users.create(passwordlessAccount({ id: "usr_off", email: "off@example.com", displayName: "Off", disabled: true }));
  });
  const events = [];
  const deliveries = createLocalDeliveries({ logger: silentLogger });
  const service = createLocalAuthService({ ...localServiceOptions(), backend, deliveries, signInEvents: async (event) => { events.push(event); } });
  /** The sign-in events sent so far, once every one of them was handed over. */
  async function sentEvents() {
    await deliveries.settled();
    return events;
  }
  return { service, sentEvents };
}

const signedInAs = async (service, cookies) => {
  const answer = await service.authenticateRequest({ cookies: Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.value])) });
  return answer.authenticated ? answer.actor?.id ?? answer.user?.id : null;
};

test("a server's one-off session signs one person in by its cookie until it ends, and renews nothing", async (t) => {
  const { service, sentEvents } = await startService(t);
  const session = await service.oneOffSession({ userId: "usr_ada", purpose: "screen-picture", ttlSeconds: 60 });
  assert.deepEqual(session.cookies.map(({ name, path, httpOnly }) => [name, path, httpOnly]), [["jskit_local_access_token", "/", true]],
    "the access-token cookie alone: no refresh token, so nothing renews it");
  assert.equal(await signedInAs(service, session.cookies), "usr_ada");
  await session.end();
  assert.equal(await signedInAs(service, session.cookies), null, "ended, its cookie signs nothing in");
  assert.deepEqual((await sentEvents()).map(({ type, method, purpose, userId }) => [type, method, purpose, userId]),
    [["signedIn", "one-off", "screen-picture", "usr_ada"]]);
});

test("a one-off session expires on its own after ttlSeconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T10:00:00.000Z") });
  const { service } = await startService(t);
  const session = await service.oneOffSession({ userId: "usr_ada", purpose: "screen-picture", ttlSeconds: 30 });
  assert.equal(session.expiresAt, "2026-12-22T10:00:30.000Z");
  t.mock.timers.tick(29_000);
  assert.equal(await signedInAs(service, session.cookies), "usr_ada");
  t.mock.timers.tick(2_000);
  assert.equal(await signedInAs(service, session.cookies), null);
});

test("a one-off session is refused for a missing or disabled account, a missing purpose, or a ttl past 120 seconds", async (t) => {
  const { service, sentEvents } = await startService(t);
  await assert.rejects(service.oneOffSession({ userId: "usr_off", purpose: "screen-picture" }),
    { status: 403, code: "auth.local.login.disabled", message: "This account is disabled." });
  await assert.rejects(service.oneOffSession({ userId: "usr_nobody", purpose: "screen-picture" }), { status: 404, code: "auth.local.oneOff.userMissing" });
  await assert.rejects(service.oneOffSession({ userId: "usr_ada" }), { name: "TypeError", message: /purpose/u });
  await assert.rejects(service.oneOffSession({ userId: "usr_ada", purpose: "screen-picture", ttlSeconds: 121 }), { name: "TypeError", message: /1 to 120/u });
  assert.deepEqual((await sentEvents()).map(({ type, reason, userId }) => [type, reason, userId]), [["failed", "disabled", "usr_off"]]);
});
