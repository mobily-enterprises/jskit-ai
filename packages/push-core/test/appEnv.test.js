import assert from "node:assert/strict";
import test from "node:test";
import { testCredentials } from "./support/credentials.js";
import { as, startPush } from "./support/pushHarness.js";

const { serviceAccount } = testCredentials();

for (const environment of ["development", "test", "staging"]) {
  test(`in ${environment} a send is logged, never sent`, async (t) => {
    const fetchCalls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      fetchCalls.push(url);
      throw new Error("nothing is sent outside production");
    });
    const { push, logger } = await startPush(t, {
      env: { APP_ENV: environment, PUSH_FCM_SERVICE_ACCOUNT: JSON.stringify(serviceAccount) },
      people: 1
    });
    await push.registerDevice({ kind: "fcm", token: "ada-phone" }, as(1));
    const result = await push.send({ userIds: ["1"], kind: "message", title: "Ada", body: "Lunch?" });
    assert.deepEqual(result, { devices: 1, sent: 0, gone: 0, failed: 0, skipped: 0, logged: 1 });
    assert.deepEqual(fetchCalls, []);
    const logged = logger.lines.find((line) => line.fields?.kind === "push notification");
    assert.match(logged.message, /the "message" notification "Ada" to 1 device\(s\) was logged, not sent/u);
  });
}

test("a sender's settings are all set or none, and startup names the missing ones", async (t) => {
  await assert.rejects(startPush(t, { env: { APP_ENV: "test", PUSH_VAPID_PUBLIC_KEY: "x" } }),
    /PUSH_VAPID_PRIVATE_KEY and PUSH_VAPID_SUBJECT/u);
});

test("outside production a Live Activity update is logged, never sent", async (t) => {
  const { push, logger } = await startPush(t, { env: { APP_ENV: "staging" }, people: 1 });
  assert.deepEqual(await push.updateLiveActivity({ token: "80f2", event: "update", data: { eta: 3 } }), { status: "logged" });
  assert.ok(logger.lines.some((line) => line.fields?.kind === "push notification" && /Live Activity update/u.test(line.message)));
  await assert.rejects(push.updateLiveActivity({ token: "", event: "update", data: {} }), /needs the activity's token/u);
});
