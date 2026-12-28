import assert from "node:assert/strict";
import test from "node:test";
import { createPinia } from "pinia";
import { createStoreBackedPresenter } from "../src/client/error/presenters.js";
import { createErrorPresentationStore } from "../src/client/error/store.js";
import { useShellErrorPresentationStore } from "../src/client/stores/useShellErrorPresentationStore.js";

test("error presentation store keeps banner channel singleton", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });
  const firstId = store.present("banner", { message: "First banner" });
  const secondId = store.present("banner", { message: "Second banner" });

  const state = store.getState();
  assert.equal(state.channels.banner.length, 1);
  assert.equal(state.channels.banner[0].id, secondId);
  assert.equal(state.channels.banner[0].message, "Second banner");
  assert.notEqual(firstId, secondId);
});

test("error presentation store still queues snackbar channel entries", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });
  store.present("snackbar", { message: "One" });
  store.present("snackbar", { message: "Two" });

  const state = store.getState();
  assert.equal(state.channels.snackbar.length, 2);
  assert.equal(state.channels.snackbar[0].message, "One");
  assert.equal(state.channels.snackbar[1].message, "Two");
});

test("shell error presentation Pinia store mirrors runtime presentation state", () => {
  const pinia = createPinia();
  const runtimeStore = createErrorPresentationStore({ now: () => 1000 });
  const store = useShellErrorPresentationStore(pinia);

  store.attachRuntimeStore(runtimeStore);
  runtimeStore.present("snackbar", { message: "Hello" });

  assert.equal(store.channels.snackbar.length, 1);
  assert.equal(store.channels.snackbar[0].message, "Hello");
  assert.equal(store.getState().channels.snackbar[0].message, "Hello");
});

test("error presentation store dismisses a whole channel, clears one channel or all, and counts what it removed", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });
  store.present("snackbar", { message: "One" });
  store.present("snackbar", { message: "Two" });
  store.present("banner", { message: "Offline" });
  store.present("dialog", { message: "Fatal" });
  assert.equal(store.getState().revision, 4);

  assert.equal(store.dismiss("snackbar"), 2);
  assert.equal(store.getState().revision, 5);
  assert.equal(store.dismiss("snackbar"), 0, "an empty channel removes nothing");
  assert.equal(store.getState().revision, 5, "and changes nothing");

  store.present("snackbar", { message: "Three" });
  assert.equal(store.clear(" Banner "), 1);
  assert.equal(store.getState().revision, 7);
  assert.deepEqual(store.getState().channels.banner, []);

  assert.equal(store.clear(), 2);
  const state = store.getState();
  assert.equal(state.revision, 9, "each channel that had entries changes once");
  assert.deepEqual([state.channels.snackbar.length, state.channels.banner.length, state.channels.dialog.length], [0, 0, 0]);
});

test("error presentation store refuses a channel it does not have", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });

  assert.throws(() => store.present("toast", { message: "Hi" }), { message: 'Unknown presentation channel "toast".' });
  assert.throws(() => store.dismiss("toast"), { message: 'Unknown presentation channel "toast".' });
  assert.equal(store.getState().revision, 0);
});

test("a store-backed presenter needs an id and a channel, and matches its channel whatever its case", () => {
  const store = createErrorPresentationStore({ now: () => 1000 });
  assert.throws(() => createStoreBackedPresenter({ id: " ", channel: "banner", store }), {
    message: "createStoreBackedPresenter requires id."
  });
  assert.throws(() => createStoreBackedPresenter({ id: "app.toast", channel: " ", store }), {
    message: 'createStoreBackedPresenter("app.toast") requires channel.'
  });

  const presenter = createStoreBackedPresenter({ id: " app.banner ", channel: "Banner", store });
  assert.equal(presenter.id, "app.banner");
  assert.deepEqual([presenter.supports("BANNER"), presenter.supports(" banner "), presenter.supports("snackbar")], [true, true, false]);

  const presentationId = presenter.present({ message: "Offline", presenterId: "someone.else" });
  assert.equal(presentationId, "banner-1");
  const [entry] = store.getState().channels.banner;
  assert.deepEqual([entry.channel, entry.message, entry.presenterId], ["banner", "Offline", "app.banner"]);
  assert.equal(presenter.dismiss(presentationId), 1);
  assert.equal(presenter.dismiss(presentationId), 0);
  assert.deepEqual(store.getState().channels.banner, []);
});
