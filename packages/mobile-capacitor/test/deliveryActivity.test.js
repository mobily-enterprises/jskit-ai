import assert from "node:assert/strict";
import test from "node:test";
import { startDeliveryActivity } from "../patterns/ios-live-activity/example/src/deliveryActivity.js";

// The ios-live-activity pattern's example, as an app built from it runs: the activity starts, its push token reaches
// the app's route as soon as ActivityKit gives it, again from a resume only when it changed, and a send that failed is
// tried again on the next resume.

/** The phone (liveActivities, its resumes) and the app's server route, faked. `token` is what ActivityKit holds now. */
function app({ supported = true, token = "" } = {}) {
  const started = [];
  const sent = [];
  const stopped = [];
  let resume = null;
  let failing = false;
  const mobile = {
    liveActivities: {
      supported: async () => supported,
      start: async (options) => { started.push(options.data); return "activity-1"; },
      pushTokens: async () => (state.token ? [{ id: "activity-2", pushToken: "other" }, { id: "activity-1", pushToken: state.token }] : [])
    }
  };
  const mobileRuntime = { onResume: (handler) => { resume = handler; return () => { stopped.push(true); resume = null; }; } };
  const http = {
    request: async (path, options) => {
      if (failing) throw new Error("offline");
      sent.push([path, options.method, options.body.pushToken]);
    }
  };
  const state = {
    token,
    started,
    sent,
    stopped,
    fail: (value) => { failing = value; },
    start: () => startDeliveryActivity(mobile, mobileRuntime, http, { id: "order 7", title: "Your order", minutes: 12 }),
    // The app comes back to the foreground; its resume handler's send is not awaited, so the test lets it finish.
    resume: async () => {
      resume();
      await new Promise((resolve) => setImmediate(resolve));
    },
    listening: () => resume !== null
  };
  return state;
}

const route = "/api/deliveries/order%207/activity";

test("a token ActivityKit already has is sent at start, and again on resume only when it changed", async () => {
  const phone = app({ token: "token-a" });
  const { id, stop } = await phone.start();
  assert.equal(id, "activity-1");
  assert.deepEqual(phone.started, [{ title: "Your order", minutes: 12 }]);
  assert.deepEqual(phone.sent, [[route, "PUT", "token-a"]]);
  await phone.resume();
  assert.equal(phone.sent.length, 1, "the same token is not sent again");
  phone.token = "token-b";
  await phone.resume();
  assert.deepEqual(phone.sent.at(-1), [route, "PUT", "token-b"]);
  await phone.resume();
  assert.equal(phone.sent.length, 2);
  stop();
  assert.deepEqual([phone.stopped, phone.listening()], [[true], false], "stop ends the resume listening");
});

test("a token ActivityKit gives after start is sent on the next resume", async () => {
  const phone = app();
  await phone.start();
  assert.deepEqual(phone.sent, [], "no token yet, nothing sent");
  phone.token = "token-late";
  await phone.resume();
  assert.deepEqual(phone.sent, [[route, "PUT", "token-late"]]);
});

test("a send that failed, at start or on a resume, is tried again on the next resume", async () => {
  const phone = app({ token: "token-a" });
  phone.fail(true);
  const { id } = await phone.start();
  assert.equal(id, "activity-1", "a failed send does not stop the activity starting");
  await phone.resume();
  assert.deepEqual(phone.sent, []);
  phone.fail(false);
  await phone.resume();
  assert.deepEqual(phone.sent, [[route, "PUT", "token-a"]]);
});

test("where Live Activities are not supported nothing starts, and stop does nothing", async () => {
  const phone = app({ supported: false, token: "token-a" });
  const { id, stop } = await phone.start();
  assert.equal(id, "");
  stop();
  assert.deepEqual([phone.started, phone.sent, phone.listening()], [[], [], false]);
});
