import assert from "node:assert/strict";
import test from "node:test";
import { expectFlatQueries } from "@jskit-ai/resource-runtime/test";
import { deviceTokenHash } from "../src/server/deviceRegistry.js";
import { answer, testCredentials } from "./support/credentials.js";
import { as, startPush } from "./support/pushHarness.js";

const { serviceAccount } = testCredentials();
const PRODUCTION = { APP_ENV: "production", PUSH_FCM_SERVICE_ACCOUNT: JSON.stringify(serviceAccount) };

/** FCM's answers by device token: "gone-*" unregistered, "broken-*" refused, the rest delivered. Records each body. */
function fakeFcm(t) {
  const delivered = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === serviceAccount.token_uri) return answer(200, { access_token: "token", expires_in: 3600 });
    const { message } = JSON.parse(init.body);
    if (message.token.startsWith("gone-")) return answer(404, { error: { details: [{ errorCode: "UNREGISTERED" }] } });
    if (message.token.startsWith("broken-")) return answer(500, { error: { status: "INTERNAL" } });
    delivered.push(message);
    return answer(200, {});
  });
  return delivered;
}

test("a send reaches every device of its people, honours their settings and forgets gone devices", async (t) => {
  const delivered = fakeFcm(t);
  const { push } = await startPush(t, { env: PRODUCTION, people: 4 });
  await push.registerDevice({ kind: "fcm", token: "ada-phone" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "gone-ada-tablet" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "grace-phone" }, as(2));
  await push.registerDevice({ kind: "fcm", token: "broken-linus" }, as(3));
  await push.registerDevice({ kind: "fcm", token: "margaret-phone" }, as(4));
  await push.updateSettings({ kindsOff: [], showText: false }, as(2));
  await push.updateSettings({ kindsOff: ["message"], showText: true }, as(4));

  const result = await push.send({ userIds: ["1", "2", "3", "4"], kind: "message", title: "Ada", body: "Lunch?", url: "/chats/7" });
  assert.deepEqual(result, { devices: 5, sent: 2, gone: 1, failed: 1, skipped: 1, logged: 0 });
  assert.deepEqual(delivered.map((message) => [message.token, message.notification]), [
    ["ada-phone", { title: "Ada", body: "Lunch?" }],
    ["grace-phone", { title: "Ada" }]
  ]);
  assert.deepEqual((await push.readOverview(as(1))).devices.map((device) => device.kind), ["fcm"], "the gone tablet is forgotten");

  for (let attempt = 0; attempt < 4; attempt += 1) await push.send({ userIds: ["3"], kind: "message", title: "Again" });
  assert.equal((await push.readOverview(as(3))).devices.length, 0, "five failures in a row forget a device");
  await assert.rejects(push.send({ userIds: ["1"], kind: "Bad Kind", title: "x" }), /push\.send needs/u);
});

test("quiet hours hold a notification back in the person's own time zone, across midnight", async (t) => {
  const delivered = fakeFcm(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T22:30:00Z") });
  const { push } = await startPush(t, { env: PRODUCTION, people: 2 });
  await push.registerDevice({ kind: "fcm", token: "rome" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "tokyo" }, as(2));
  // 23:30 in Rome, inside 22:00 to 07:00; 07:30 the next morning in Tokyo, outside it.
  await push.updateSettings({ kindsOff: [], showText: true, quietFrom: "22:00", quietTo: "07:00", timeZone: "Europe/Rome" }, as(1));
  await push.updateSettings({ kindsOff: [], showText: true, quietFrom: "22:00", quietTo: "07:00", timeZone: "Asia/Tokyo" }, as(2));
  const result = await push.send({ userIds: ["1", "2"], kind: "message", title: "Late" });
  assert.equal(result.skipped, 1);
  assert.deepEqual(delivered.map((message) => message.token), ["tokyo"]);
});

test("a send's statements stay the same from 10 devices to 1,000", async (t) => {
  fakeFcm(t);
  const { knex, push } = await startPush(t, { env: PRODUCTION, people: 1100 });
  let nextUser = 1;
  await expectFlatQueries({
    sizes: [10, 1000],
    environment: process.env,
    knex,
    async seed(size) {
      const userIds = Array.from({ length: size }, () => String(nextUser++));
      const rows = userIds.map((userId, index) => ({
        user_id: Number(userId),
        kind: "fcm",
        token: `${index % 7 === 0 ? "gone" : "device"}-${userId}`,
        token_hash: deviceTokenHash("fcm", `${index % 7 === 0 ? "gone" : "device"}-${userId}`)
      }));
      for (let start = 0; start < rows.length; start += 100) await knex("push_devices").insert(rows.slice(start, start + 100));
      return userIds;
    },
    run: (userIds) => push.send({ userIds, kind: "message", title: "Hello" })
  });
});

test("sendEach sends each notification to its own people with its own fields, and sums their outcomes", async (t) => {
  const delivered = fakeFcm(t);
  const { push } = await startPush(t, { env: PRODUCTION, people: 3 });
  await push.registerDevice({ kind: "fcm", token: "ada-phone" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "gone-ada-tablet" }, as(1));
  await push.registerDevice({ kind: "fcm", token: "grace-phone" }, as(2));
  await push.updateSettings({ kindsOff: [], showText: false }, as(2));
  await push.updateSettings({ kindsOff: ["message"], showText: true }, as(3));
  await push.registerDevice({ kind: "fcm", token: "linus-phone" }, as(3));

  const result = await push.sendEach([
    { userIds: ["1", "2"], kind: "message", title: "Chat 7", body: "Lunch?", hiddenBody: "New message", url: "/chats/7", badge: 2 },
    { userIds: ["1"], kind: "message", title: "Chat 8", body: "Done", url: "/chats/8", badge: 3 },
    { userIds: ["3"], kind: "message", title: "Chat 9" }
  ]);
  // Ada's tablet is reached twice and gone once; Linus turned messages off.
  assert.deepEqual(result, { devices: 6, sent: 3, gone: 1, failed: 0, skipped: 1, logged: 0 });
  assert.deepEqual(delivered.map((message) => [message.token, message.notification]), [
    ["ada-phone", { title: "Chat 7", body: "Lunch?" }],
    ["grace-phone", { title: "Chat 7", body: "New message" }],
    ["ada-phone", { title: "Chat 8", body: "Done" }]
  ]);
  assert.deepEqual((await push.readOverview(as(1))).devices.map((device) => device.kind), ["fcm"], "the gone tablet is forgotten once");
  await assert.rejects(push.sendEach({ userIds: ["1"], kind: "message", title: "x" }), /push\.sendEach needs an array/u);
  await assert.rejects(push.sendEach([{ userIds: ["1"], kind: "Bad Kind", title: "x" }]), /push\.sendEach needs userIds/u);
});

test("sendEach's statements stay the same from 3 notifications to 100", async (t) => {
  fakeFcm(t);
  const { knex, push } = await startPush(t, { env: PRODUCTION, people: 210 });
  let nextUser = 1;
  await expectFlatQueries({
    sizes: [3, 100],
    environment: process.env,
    knex,
    async seed(size) {
      const userIds = Array.from({ length: size }, () => String(nextUser++));
      await knex("push_devices").insert(userIds.map((userId) => ({
        user_id: Number(userId), kind: "fcm", token: `device-${userId}`, token_hash: deviceTokenHash("fcm", `device-${userId}`)
      })));
      return userIds.map((userId) => ({ userIds: [userId], kind: "message", title: `Chat ${userId}`, badge: 1 }));
    },
    run: (notifications) => push.sendEach(notifications)
  });
});
