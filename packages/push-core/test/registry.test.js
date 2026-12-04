import assert from "node:assert/strict";
import test from "node:test";
import { deviceTokenHash } from "../src/server/deviceRegistry.js";
import { expectFlatQueries } from "@jskit-ai/resource-runtime/test";
import { as, startPush } from "./support/pushHarness.js";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc123";
const KEYS = { p256dh: "BPk-public-key", auth: "auth-secret" };

test("a person registers each device once, again by the same token, and sees only their own", async (t) => {
  const { push } = await startPush(t);
  const first = await push.registerDevice({ kind: "apns", token: "a1", environment: "sandbox", label: "Ada's iPhone" }, as(1));
  const again = await push.registerDevice({ kind: "apns", token: "a1", environment: "sandbox", label: "Ada's iPhone" }, as(1));
  assert.equal(again.id, first.id, "registration is idempotent by token");
  await push.registerDevice({ kind: "webpush", token: ENDPOINT, ...KEYS }, as(1));
  await push.registerDevice({ kind: "fcm", token: "f1" }, as(2));

  const ada = await push.readOverview(as(1));
  assert.deepEqual(ada.devices.map((device) => device.kind).sort(), ["apns", "webpush"]);
  assert.equal(ada.devices.find((device) => device.kind === "apns").environment, "sandbox");
  assert.deepEqual((await push.readOverview(as(2))).devices.map((device) => device.kind), ["fcm"]);
  assert.deepEqual(ada.configured, { webpush: false, apns: false, fcm: false });
});

test("the overview lists each device with the hash push_devices keys it by, never its token", async (t) => {
  const { push } = await startPush(t, { people: 1 });
  await push.registerDevice({ kind: "fcm", token: "ada-phone" }, as(1));
  const [listed] = (await push.readOverview(as(1))).devices;
  assert.equal(listed.tokenHash, deviceTokenHash("fcm", "ada-phone"));
  assert.equal(listed.token, undefined);
});

test("a phone token another person registered moves to the person now signed in on it", async (t) => {
  const { push } = await startPush(t);
  await push.registerDevice({ kind: "fcm", token: "shared-phone" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "shared-phone" }, as(2));
  assert.equal((await push.readOverview(as(1))).devices.length, 0);
  assert.equal((await push.readOverview(as(2))).devices.length, 1);
});

test("a browser subscription moves only with its own keys, and only a push service's endpoint is taken", async (t) => {
  const { push } = await startPush(t);
  await push.registerDevice({ kind: "webpush", token: ENDPOINT, ...KEYS }, as(1));
  await assert.rejects(push.registerDevice({ kind: "webpush", token: ENDPOINT, p256dh: "other", auth: "other" }, as(2)),
    { statusCode: 409, code: "push.device.taken" });
  await push.registerDevice({ kind: "webpush", token: ENDPOINT, ...KEYS }, as(2));
  assert.equal((await push.readOverview(as(2))).devices.length, 1, "the same browser, its own keys");

  for (const endpoint of ["http://fcm.googleapis.com/x", "https://169.254.169.254/latest", "https://localhost/push",
    "https://fcm.googleapis.com:8443/x", "https://user:pw@fcm.googleapis.com/x", "https://evil.example/fcm.googleapis.com"]) {
    await assert.rejects(push.registerDevice({ kind: "webpush", token: endpoint, ...KEYS }, as(1)),
      { statusCode: 400, code: "push.device.endpointRefused" }, endpoint);
  }
  await assert.rejects(push.registerDevice({ kind: "webpush", token: "https://updates.push.services.mozilla.com/wpush/v2/x" }, as(1)),
    { statusCode: 400, code: "push.device.keysRequired" });
});

test("forgetting and removing reach the caller's own devices only, and a person keeps at most 20", async (t) => {
  const { push } = await startPush(t);
  const ada = await push.registerDevice({ kind: "fcm", token: "ada" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "grace" }, as(2));
  await push.forgetDevice({ kind: "fcm", token: "grace" }, as(1));
  assert.equal((await push.readOverview(as(2))).devices.length, 1, "Ada cannot forget Grace's device");
  await assert.rejects(push.removeDevice({ id: ada.id }, as(2)));
  await push.forgetDevice({ kind: "fcm", token: "ada" }, as(1));
  assert.equal((await push.readOverview(as(1))).devices.length, 0);

  for (let index = 0; index < 22; index += 1) await push.registerDevice({ kind: "fcm", token: `t${index}` }, as(3));
  const kept = (await push.readOverview(as(3))).devices;
  assert.equal(kept.length, 20);
  assert.ok(!kept.some((device) => device.label === "t0"));
});

test("settings save once per person, check quiet hours and time zone, and default to everything on", async (t) => {
  const { push } = await startPush(t);
  assert.deepEqual((await push.readOverview(as(1))).settings, { kindsOff: [], showText: true, quietFrom: null, quietTo: null, timeZone: null });
  const saved = await push.updateSettings({ kindsOff: ["mention", "mention"], showText: false, quietFrom: "22:00", quietTo: "07:00", timeZone: "Europe/Rome" }, as(1));
  assert.deepEqual(saved, { kindsOff: ["mention"], showText: false, quietFrom: "22:00", quietTo: "07:00", timeZone: "Europe/Rome" });
  await push.updateSettings({ kindsOff: [], showText: true }, as(1));
  assert.deepEqual((await push.readOverview(as(1))).settings.quietFrom, null);
  // The refusal names the empty end, so the person sees it beside that field.
  await assert.rejects(push.updateSettings({ kindsOff: [], showText: true, quietFrom: "22:00" }, as(1)), {
    code: "push.settings.quietHoursIncomplete",
    details: { fieldErrors: { quietTo: "Choose when quiet hours end." }, fieldErrorCodes: { quietTo: { code: "push.settings.quietToRequired", params: {} } } }
  });
  await assert.rejects(push.updateSettings({ kindsOff: [], showText: true, quietTo: "07:00" }, as(1)), {
    details: { fieldErrors: { quietFrom: "Choose when quiet hours start." }, fieldErrorCodes: { quietFrom: { code: "push.settings.quietFromRequired", params: {} } } }
  });
  await assert.rejects(push.updateSettings({ kindsOff: [], showText: true, timeZone: "Mars/Olympus" }, as(1)), { code: "push.settings.timeZoneInvalid" });
});

test("a deleted account's devices and settings go with it, in the same statements from 2 devices to 20", async (t) => {
  const { push, knex } = await startPush(t, { people: 12 });
  await push.registerDevice({ kind: "fcm", token: "kept" }, as(12));
  let next = 1;
  await expectFlatQueries({
    sizes: [2, 20],
    environment: process.env,
    knex,
    async seed(size) {
      const userId = next++;
      for (let index = 0; index < size; index += 1) await push.registerDevice({ kind: "fcm", token: `u${userId}-${index}` }, as(userId));
      await push.updateSettings({ kindsOff: ["mention"], showText: true }, as(userId));
      return String(userId);
    },
    run: (userId) => push.forgetAccount({ userId })
  });
  assert.equal((await push.readOverview(as(1))).devices.length, 0);
  assert.deepEqual((await push.readOverview(as(1))).settings.kindsOff, []);
  assert.equal((await push.readOverview(as(12))).devices.length, 1, "another account keeps its device");
});
