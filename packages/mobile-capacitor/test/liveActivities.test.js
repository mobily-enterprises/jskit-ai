import assert from "node:assert/strict";
import test from "node:test";
import { createLiveActivities } from "../src/client/native/liveActivities.js";

/** @capgo/capacitor-live-activities as the bridge gives it: activities live in the app, not the page, across reloads. */
function fakeLiveActivities() {
  const running = new Map();
  let next = 1;
  return {
    async startActivity({ data }) {
      const activityId = `activity-${next++}`;
      running.set(activityId, { activityId, state: "active", startDate: 1_700_000_000_000 + next, data });
      return { activityId };
    },
    async endActivity({ activityId }) { running.delete(activityId); },
    async getAllActivities() { return { activities: [...running.values()] }; }
  };
}

test("after the page reloads, list answers every activity the app has running, push token or not, so it can end its stale ones", async () => {
  const plugin = fakeLiveActivities();
  const before = createLiveActivities({ plugin, platform: "ios" });
  await before.start({ layout: {}, dynamicIslandLayout: {}, data: { chat: 7 } });
  await before.start({ layout: {}, dynamicIslandLayout: {}, data: { chat: 8 } });

  // A reload (an app restart, a live update of the web bundle) makes the interface afresh over the same plugin.
  const after = createLiveActivities({ plugin, platform: "ios" });
  const listed = await after.list();
  assert.deepEqual(listed.map(({ id, state, data }) => ({ id, state, data })), [
    { id: "activity-1", state: "active", data: { chat: 7 } },
    { id: "activity-2", state: "active", data: { chat: 8 } }
  ]);
  assert.deepEqual(listed.map(({ startedAt, pushToken }) => [startedAt, pushToken]), [[1_700_000_000_002, ""], [1_700_000_000_003, ""]],
    "each started when ActivityKit says, with no push token yet");
  assert.deepEqual(await after.pushTokens(), [], "neither has a push token yet");

  for (const { id } of listed) await after.end(id);
  assert.deepEqual(await after.list(), []);
});

test("without the plugin, or off iOS, list answers none", async () => {
  assert.deepEqual(await createLiveActivities({ plugin: null, platform: "ios" }).list(), []);
  assert.deepEqual(await createLiveActivities({ plugin: fakeLiveActivities(), platform: "android" }).list(), []);
});

test("end takes a dismissal: immediate removes the Lock Screen card at once (a sign-out), after a time keeps it until then", async () => {
  const ended = [];
  const plugin = { ...fakeLiveActivities(), async endActivity(options) { ended.push(options); } };
  const activities = createLiveActivities({ plugin, platform: "ios" });
  await activities.end("a1");
  await activities.end("a2", { score: 3 }, { dismissal: "immediate" });
  await activities.end("a3", undefined, { dismissAt: 1_700_000_060_000 });
  assert.deepEqual(ended, [
    { activityId: "a1" },
    { activityId: "a2", data: { score: 3 }, dismissalPolicy: "immediate" },
    { activityId: "a3", dismissalPolicy: "after", dismissAfter: 1_700_000_060_000 }
  ]);
  await assert.rejects(activities.end("a4", undefined, { dismissal: "later" }), /dismissal is "immediate" or "default"/u);
});
