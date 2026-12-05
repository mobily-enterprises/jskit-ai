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
  assert.ok(listed.every((activity) => typeof activity.startedAt === "number" && activity.pushToken === ""));
  assert.deepEqual(await after.pushTokens(), [], "neither has a push token yet");

  for (const { id } of listed) await after.end(id);
  assert.deepEqual(await after.list(), []);
});

test("without the plugin, or off iOS, list answers none", async () => {
  assert.deepEqual(await createLiveActivities({ plugin: null, platform: "ios" }).list(), []);
  assert.deepEqual(await createLiveActivities({ plugin: fakeLiveActivities(), platform: "android" }).list(), []);
});
