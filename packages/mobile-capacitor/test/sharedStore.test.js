import assert from "node:assert/strict";
import test from "node:test";
import { createAppShortcuts } from "../src/client/native/appShortcuts.js";
import { createLiveActivities } from "../src/client/native/liveActivities.js";
import { MAX_VALUE_BYTES, createSharedStore } from "../src/client/native/sharedStore.js";

/** capacitor-widget-bridge as the bridge gives it: a group's key-value store, recording each call. */
function fakeWidgetBridge() {
  const groups = new Map();
  const calls = [];
  return {
    calls,
    async setItem({ key, group, value }) { calls.push(["setItem", group, key]); groups.set(`${group}/${key}`, value); return { results: true }; },
    async getItem({ key, group }) { return { results: groups.get(`${group}/${key}`) ?? null }; },
    async removeItem({ key, group }) { calls.push(["removeItem", group, key]); groups.delete(`${group}/${key}`); return { results: true }; },
    async reloadAllTimelines() { calls.push(["reloadAllTimelines"]); return { results: true }; },
    async setRegisteredWidgets({ widgets }) { calls.push(["setRegisteredWidgets", widgets]); return { results: true }; }
  };
}

const SETTINGS = { group: "group.com.example.app", androidWidgets: ["com.example.app.SummaryWidget"] };

test("the shared store writes JSON to the app's group, reloads the widgets, and refuses a value over 64 KB", async () => {
  const plugin = fakeWidgetBridge();
  const store = createSharedStore({ plugin, platform: "android", settings: SETTINGS });
  await store.set("summary", { unread: 3, title: "Inbox" });
  assert.deepEqual(await store.get("summary"), { unread: 3, title: "Inbox" });
  assert.deepEqual(plugin.calls, [
    ["setItem", "group.com.example.app", "summary"],
    ["setRegisteredWidgets", ["com.example.app.SummaryWidget"]],
    ["reloadAllTimelines"]
  ], "Android's widget providers are registered once, before the first reload");
  await assert.rejects(store.set("big", "x".repeat(MAX_VALUE_BYTES)), { messageCode: "mobile.sharedStore.tooLarge" });
  assert.equal(await store.get("big"), null, "nothing written");
  await store.remove("summary");
  assert.equal(await store.get("summary"), null);
  assert.equal(createSharedStore({ plugin, platform: "ios", settings: { group: "", androidWidgets: [] } }).available, false, "no group, no store");
  assert.equal(createSharedStore({ plugin: null, platform: "ios", settings: SETTINGS }).available, false);
});

test("Live Activities start, update and end on iOS, and answer the push tokens ActivityKit has given", async () => {
  const calls = [];
  const plugin = {
    async areActivitiesSupported() { return { supported: true }; },
    async startActivity(options) { calls.push(["start", options.data]); return { activityId: "a1" }; },
    async updateActivity(options) { calls.push(["update", options]); },
    async endActivity(options) { calls.push(["end", options]); },
    async getAllActivities() { return { activities: [{ id: "a1", pushToken: "80f2" }, { id: "a2" }] }; }
  };
  const activities = createLiveActivities({ plugin, platform: "ios" });
  assert.equal(await activities.supported(), true);
  assert.equal(await activities.start({ layout: {}, dynamicIslandLayout: {}, data: { eta: 5 } }), "a1");
  await activities.update("a1", { eta: 2 });
  await activities.end("a1");
  assert.deepEqual(calls, [["start", { eta: 5 }], ["update", { activityId: "a1", data: { eta: 2 } }], ["end", { activityId: "a1" }]]);
  assert.deepEqual(await activities.pushTokens(), [{ id: "a1", pushToken: "80f2" }]);
  assert.equal(createLiveActivities({ plugin, platform: "android" }).available, false, "iOS only");
});

test("an app shortcut names one of the app's own paths, which a tap answers", async () => {
  let click = null;
  const set = [];
  const shortcuts = createAppShortcuts({
    plugin: {
      async set(options) { set.push(options); },
      async addListener(event, handler) { click = handler; return { remove: async () => {} }; }
    }
  });
  await shortcuts.set([{ id: "new", title: "New message", path: "/messages/new" }, { id: "evil", title: "Elsewhere", path: "//evil.example" }]);
  assert.deepEqual(set[0].shortcuts, [{ id: "new", title: "New message" }, { id: "evil", title: "Elsewhere" }]);
  const tapped = [];
  shortcuts.onShortcut((shortcut) => tapped.push(shortcut));
  await Promise.resolve();
  click({ shortcutId: "new" });
  click({ shortcutId: "evil" });
  assert.deepEqual(tapped, [{ id: "new", path: "/messages/new" }, { id: "evil", path: "" }], "another site is never a shortcut's page");
});

test("a shortcut tapped while the app was closed opens its path: the paths outlive the page that set them", async () => {
  const kept = new Map();
  const storage = {
    getItem: (key) => (kept.has(key) ? kept.get(key) : null),
    setItem: (key, value) => kept.set(key, String(value))
  };
  const fakePlugin = () => {
    const plugin = {
      click: null,
      async set() {},
      async addListener(event, handler) { plugin.click = handler; return { remove: async () => {} }; }
    };
    return plugin;
  };
  await createAppShortcuts({ plugin: fakePlugin(), storage }).set([{ id: "new", title: "New message", path: "/messages/new" }]);

  // A cold launch: a fresh page, whose screens have not set the shortcuts again when the tap arrives.
  const plugin = fakePlugin();
  const tapped = [];
  createAppShortcuts({ plugin, storage }).onShortcut((shortcut) => tapped.push(shortcut));
  await Promise.resolve();
  plugin.click({ shortcutId: "new" });
  plugin.click({ shortcutId: "gone" });
  assert.deepEqual(tapped, [{ id: "new", path: "/messages/new" }, { id: "gone", path: "" }]);

  // What storage holds is read as untrusted: another site is never a shortcut's page.
  kept.set([...kept.keys()][0], JSON.stringify({ new: "//evil.example" }));
  const later = fakePlugin();
  const laterTaps = [];
  createAppShortcuts({ plugin: later, storage }).onShortcut((shortcut) => laterTaps.push(shortcut));
  await Promise.resolve();
  later.click({ shortcutId: "new" });
  assert.deepEqual(laterTaps, [{ id: "new", path: "" }]);
});
