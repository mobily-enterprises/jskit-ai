import assert from "node:assert/strict";
import test from "node:test";
import { deviceTokenHash } from "../src/server/deviceRegistry.js";
import { createPushSettings } from "../src/server/pushSettings.js";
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
  await assert.rejects(push.removeDevice({ id: ada.id }, as(2)), { code: "REST_API_RESOURCE", subtype: "not_found" },
    "Grace cannot see, so cannot remove, Ada's device");
  assert.equal((await push.readOverview(as(1))).devices.length, 1, "Ada's device stays");
  await push.forgetDevice({ kind: "fcm", token: "ada" }, as(1));
  assert.equal((await push.readOverview(as(1))).devices.length, 0);

  for (let index = 0; index < 22; index += 1) await push.registerDevice({ kind: "fcm", token: `t${index}` }, as(3));
  const kept = (await push.readOverview(as(3))).devices;
  assert.equal(kept.length, 20);
  const keptHashes = kept.map((device) => device.tokenHash);
  assert.ok(!keptHashes.includes(deviceTokenHash("fcm", "t0")), "the oldest device goes");
  assert.ok(!keptHashes.includes(deviceTokenHash("fcm", "t1")), "then the next oldest");
  assert.ok(keptHashes.includes(deviceTokenHash("fcm", "t21")), "the newest stays");
});

test("a device that moves to a person who already has 20 still leaves them 20, the moved one kept", async (t) => {
  const { push } = await startPush(t);
  await push.registerDevice({ kind: "fcm", token: "shared-phone" }, as(2));
  for (let index = 0; index < 20; index += 1) await push.registerDevice({ kind: "fcm", token: `t${index}` }, as(1));
  await push.registerDevice({ kind: "fcm", token: "shared-phone" }, as(1));
  const kept = (await push.readOverview(as(1))).devices.map((device) => device.tokenHash);
  assert.equal(kept.length, 20);
  assert.ok(kept.includes(deviceTokenHash("fcm", "shared-phone")), "the moved device is kept");
  assert.ok(!kept.includes(deviceTokenHash("fcm", "t0")), "the oldest device goes");
  assert.equal((await push.readOverview(as(2))).devices.length, 0);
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

test("turned-off kinds longer together than the column holds are refused on the field, never a failed write", async (t) => {
  const { push } = await startPush(t);
  const kindsOff = Array.from({ length: 50 }, (_, index) => `k${String(index).padStart(2, "0")}${"x".repeat(37)}`);
  await assert.rejects(push.updateSettings({ kindsOff, showText: true }, as(1)), {
    statusCode: 400,
    code: "push.settings.kindsOffTooLong",
    details: {
      fieldErrors: { kindsOff: "Too many notification kinds are turned off to save. Turn some back on." },
      fieldErrorCodes: { kindsOff: { code: "push.settings.kindsOffTooLong", params: {} } }
    }
  });
  const saved = await push.updateSettings({ kindsOff: kindsOff.slice(0, 48), showText: true }, as(1));
  assert.equal(saved.kindsOff.length, 48, "48 kinds of 40 characters fit");
});

test("a first settings save whose insert loses to another server's runs again and patches the winner's row", async () => {
  // PostgreSQL's answer to the losing insert: its own transaction rolled back on the unique key.
  const lostRace = Object.assign(new Error("duplicate key"), {
    transactionOutcome: "rolledBack",
    cause: Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" })
  });
  let stored = null;
  const patched = [];
  const settings = createPushSettings({
    pushSettings: {
      withTransaction: (_options, work) => work({ trx: {} }),
      async lockWhere() {
        return stored ? [stored] : [];
      },
      async create() {
        stored = { id: 7, kindsOff: "digest", showText: false };
        throw lostRace;
      },
      async patch(id, row) {
        patched.push(id);
        return { id, ...row };
      }
    }
  });
  const saved = await settings.saveMine({ kindsOff: ["mention"], showText: true, quietFrom: null, quietTo: null, timeZone: null }, {});
  assert.deepEqual(patched, [7], "the second run patches the row the other save inserted");
  assert.deepEqual(saved.kindsOff, ["mention"]);
  assert.equal(saved.showText, true);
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

test("users-core's account.deleting event forgets that person's devices and settings, and no other event does", async (t) => {
  const { push, events } = await startPush(t, { people: 2 });
  for (const userId of [1, 2]) {
    await push.registerDevice({ kind: "fcm", token: `phone-${userId}` }, as(userId));
    await push.updateSettings({ kindsOff: ["mention"], showText: false }, as(userId));
  }

  await events.publish({ type: "account.deleted", userId: "1" });
  assert.equal((await push.readOverview(as(1))).devices.length, 1, "another event type leaves the devices");

  await events.publish({ type: "account.deleting", userId: "1", email: "ada@example.com" });
  const ada = await push.readOverview(as(1));
  assert.deepEqual(ada.devices, []);
  assert.deepEqual(ada.settings, { kindsOff: [], showText: true, quietFrom: null, quietTo: null, timeZone: null });
  const grace = await push.readOverview(as(2));
  assert.equal(grace.devices.length, 1, "another account keeps its device");
  assert.deepEqual(grace.settings.kindsOff, ["mention"], "and its settings");
});
