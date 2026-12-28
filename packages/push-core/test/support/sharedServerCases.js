// Two servers of one application on one database, as behind a router that sends each call to either with no sticky
// routing: what one learns from Apple or Google about the devices and the senders, the other acts on.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { answer, testCredentials } from "./credentials.js";
import { as, startPushServers } from "./pushHarness.js";

const { serviceAccount } = testCredentials();
const PRODUCTION = { APP_ENV: "production", PUSH_FCM_SERVICE_ACCOUNT: JSON.stringify(serviceAccount) };

/**
 * FCM's answers by device token: "busy-*" asks to slow down for two minutes (429), "broken-*" is refused (500) once
 * `brokenTogether` sends to it have arrived, so that many sends read the device before any records its failure; the
 * rest are delivered. Records the token of every message that reached FCM.
 * @param {import("node:test").TestContext} t
 * @param {{ brokenTogether?: number }} [options]
 */
function fakeFcm(t, { brokenTogether = 1 } = {}) {
  const reached = [];
  const waiting = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === serviceAccount.token_uri) return answer(200, { access_token: "token", expires_in: 3600 });
    const { message } = JSON.parse(init.body);
    reached.push(message.token);
    if (message.token.startsWith("busy-")) return answer(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "120" });
    if (message.token.startsWith("broken-")) {
      await new Promise((resolve) => {
        waiting.push(resolve);
        if (waiting.length >= brokenTogether) waiting.splice(0).forEach((release) => release());
      });
      return answer(500, { error: { status: "INTERNAL" } });
    }
    return answer(200, {});
  });
  return reached;
}

/** @param {import("node:test").TestContext} t */
async function proveConcurrentFailuresBothCount(t) {
  fakeFcm(t, { brokenTogether: 2 });
  const { knex, first, second } = await startPushServers(t, { env: PRODUCTION });
  await first.registerDevice({ kind: "fcm", token: "broken-linus" }, as(3));

  const results = await Promise.all([
    first.send({ userIds: ["3"], kind: "message", title: "One" }),
    second.send({ userIds: ["3"], kind: "message", title: "Two" })
  ]);
  assert.deepEqual(results.map((result) => result.failed), [1, 1]);
  const [device] = await knex("push_devices").select("failures");
  assert.equal(Number(device.failures), 2, "each server's failure counts, though both read the device before either wrote");
}

/** @param {import("node:test").TestContext} t */
async function proveFifthFailureOnEitherServerForgetsTheDevice(t) {
  fakeFcm(t);
  const { knex, first, second } = await startPushServers(t, { env: PRODUCTION });
  await first.registerDevice({ kind: "fcm", token: "broken-linus" }, as(3));
  for (const server of [first, second, first, second]) {
    assert.deepEqual(await server.send({ userIds: ["3"], kind: "message", title: "Again" }),
      { devices: 1, sent: 0, gone: 0, failed: 1, skipped: 0, logged: 0 });
  }
  assert.deepEqual(await second.send({ userIds: ["3"], kind: "message", title: "Fifth" }),
    { devices: 1, sent: 0, gone: 1, failed: 0, skipped: 0, logged: 0 });
  assert.equal(Number((await knex("push_devices").count({ count: "*" }))[0].count), 0, "five failures in a row, on either server, forget it");
}

/** @param {import("node:test").TestContext} t */
async function proveSlowDownPausesEveryServer(t) {
  const reached = fakeFcm(t);
  const { first, second } = await startPushServers(t, { env: PRODUCTION });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T12:00:00Z") });
  await first.registerDevice({ kind: "fcm", token: "busy-ada" }, as(1));
  await first.registerDevice({ kind: "fcm", token: "grace-phone" }, as(2));

  assert.deepEqual(await first.send({ userIds: ["1"], kind: "message", title: "One" }),
    { devices: 1, sent: 0, gone: 0, failed: 0, skipped: 0, logged: 0 });
  assert.deepEqual(reached, ["busy-ada"]);

  t.mock.timers.tick(60_000);
  assert.deepEqual(await second.send({ userIds: ["2"], kind: "message", title: "Two" }),
    { devices: 1, sent: 0, gone: 0, failed: 0, skipped: 0, logged: 0 });
  assert.deepEqual(reached, ["busy-ada"], "the other server holds FCM back for the two minutes FCM asked for");

  t.mock.timers.tick(61_000);
  assert.deepEqual(await second.send({ userIds: ["2"], kind: "message", title: "Three" }),
    { devices: 1, sent: 1, gone: 0, failed: 0, skipped: 0, logged: 0 });
  assert.deepEqual(reached, ["busy-ada", "grace-phone"], "after the wait, sends reach FCM again");
}

/**
 * Server B reads push_pauses, then server A hears a two-minute wait and writes it, then B hears a ten-second one: the
 * two-minute end holds.
 * @param {import("node:test").TestContext} t
 */
async function proveShorterPauseNeverShortensALongerOne(t) {
  const reached = [];
  let first = null;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === serviceAccount.token_uri) return answer(200, { access_token: "token", expires_in: 3600 });
    const { message } = JSON.parse(init.body);
    reached.push(message.token);
    if (message.token.startsWith("busy-")) return answer(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "120" });
    if (message.token.startsWith("slow-")) {
      // While this server's send waits for FCM, the other server hears the two-minute wait and writes it.
      await first.send({ userIds: ["1"], kind: "message", title: "Busy" });
      return answer(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "10" });
    }
    return answer(200, {});
  });
  const servers = await startPushServers(t, { env: PRODUCTION });
  first = servers.first;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T12:00:00Z") });
  await first.registerDevice({ kind: "fcm", token: "busy-ada" }, as(1));
  await first.registerDevice({ kind: "fcm", token: "slow-grace" }, as(2));
  await first.registerDevice({ kind: "fcm", token: "linus-phone" }, as(3));

  await servers.second.send({ userIds: ["2"], kind: "message", title: "Slow" });
  assert.deepEqual(reached, ["slow-grace", "busy-ada"]);

  t.mock.timers.tick(60_000);
  await first.send({ userIds: ["3"], kind: "message", title: "After a minute" });
  assert.deepEqual(reached, ["slow-grace", "busy-ada"], "the two-minute wait holds, though a ten-second one was heard after it");
}

/**
 * A person's first settings, saved through both servers at once: both saves answer, and one row is left.
 * @param {import("node:test").TestContext} t
 */
async function proveConcurrentFirstSettingsSavesBothAnswer(t) {
  const { knex, first, second } = await startPushServers(t, { env: { APP_ENV: "test" } });
  const saved = await Promise.all([
    first.updateSettings({ kindsOff: ["mention"], showText: true }, as(1)),
    second.updateSettings({ kindsOff: ["digest"], showText: false }, as(1))
  ]);
  const mention = { kindsOff: ["mention"], showText: true, quietFrom: null, quietTo: null, timeZone: null };
  const digest = { kindsOff: ["digest"], showText: false, quietFrom: null, quietTo: null, timeZone: null };
  assert.deepEqual(saved, [mention, digest], "each save answers the settings it saved");
  assert.equal(Number((await knex("push_settings").count({ count: "*" }))[0].count), 1, "one row a person");
  const kept = (await first.readOverview(as(1))).settings;
  assert.ok(isDeepStrictEqual(kept, mention) || isDeepStrictEqual(kept, digest), `the row holds one save's settings whole: ${JSON.stringify(kept)}`);
}

export {
  proveConcurrentFailuresBothCount,
  proveConcurrentFirstSettingsSavesBothAnswer,
  proveFifthFailureOnEitherServerForgetsTheDevice,
  proveShorterPauseNeverShortensALongerOne,
  proveSlowDownPausesEveryServer
};
