import assert from "node:assert/strict";
import test from "node:test";
import { markRaw, nextTick, reactive, ref, shallowRef } from "vue";
import { createPinia } from "pinia";
import { useShellErrorHost } from "../src/client/composables/useShellErrorHost.js";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "../src/client/error/inject.js";
import { createErrorPresentationStore } from "../src/client/error/store.js";
import { useShellErrorPresentationStore } from "../src/client/stores/useShellErrorPresentationStore.js";
import { mountComposable } from "./support/mountComposable.js";

function mountHost(t, { top = 0, width = 1280 } = {}) {
  const heights = new Map();
  // The open modal surfaces the page holds: the selector the host looks each up with, or an element carrying it.
  const openSurfaces = [];
  globalThis.document = {
    documentElement: {
      style: {
        setProperty: (name, value) => heights.set(name, value),
        removeProperty: (name) => heights.delete(name)
      }
    },
    querySelector: (selector) => openSurfaces.find((surface) => selector.split(", ").includes(surface.selector ?? surface)) || null
  };
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }

    observe(element) {
      this.element = element;
    }

    disconnect() {
      this.element = null;
    }
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.ResizeObserver;
  });

  const pinia = createPinia();
  const store = createErrorPresentationStore();
  useShellErrorPresentationStore(pinia).attachRuntimeStore(store);
  const reports = [];
  const layoutRect = shallowRef({ top, left: 0, right: 0, bottom: 0 });
  // The layout items Vuetify has placed, by name, each with the rect it starts at.
  const layoutItems = reactive(new Map());
  const windowWidth = ref(width);
  const { app, result } = mountComposable(useShellErrorHost, {
    plugins: [pinia],
    provide: [
      [SHELL_WEB_ERROR_RUNTIME_KEY, { report: (event) => reports.push(event) }],
      [Symbol.for("vuetify:layout"), { mainRect: layoutRect, getLayoutItem: (name) => layoutItems.get(name) }],
      [Symbol.for("vuetify:display"), { width: windowWidth, mobile: ref(false) }]
    ]
  });
  return { app, heights, host: result, layoutItems, layoutRect, observers, openSurfaces, reports, store, windowWidth };
}

test("snackbars show one at a time and the next opens after the last one leaves", async (t) => {
  const { app, host, store } = mountHost(t);
  const first = store.present("snackbar", { message: "First" });
  store.present("snackbar", { message: "Second" });
  await nextTick();

  assert.equal(host.displayedSnackbarEntry.value.id, first);
  assert.equal(host.snackbarOpen.value, true);

  host.onSnackbarModelValue(false);
  await nextTick();
  assert.equal(host.snackbarOpen.value, false);
  assert.equal(host.displayedSnackbarEntry.value.id, first);

  host.onSnackbarAfterLeave();
  assert.equal(host.displayedSnackbarEntry.value.message, "Second");
  assert.equal(host.snackbarOpen.value, true);

  host.onSnackbarModelValue(false);
  await nextTick();
  host.onSnackbarAfterLeave();
  assert.equal(host.displayedSnackbarEntry.value, null);
  assert.equal(host.snackbarOpen.value, false);
  app.unmount();
});

test("a message that shows over an open dialog sits at the top, on a phone and at desktop widths", async (t) => {
  const { app, host, openSurfaces, store, windowWidth } = mountHost(t, { width: 390 });
  store.present("snackbar", { message: "Shown over the page" });
  await nextTick();
  assert.equal(host.snackbarLocation.value, "bottom start");
  host.onSnackbarModelValue(false);
  await nextTick();
  host.onSnackbarAfterLeave();

  for (const surface of [".v-dialog.v-overlay--active"]) {
    openSurfaces.splice(0, openSurfaces.length, surface);
    store.present("snackbar", { message: "Shown over a modal surface" });
    await nextTick();
    assert.equal(host.snackbarLocation.value, "top", surface);
    // Wider windows put it at the top too: a tall dialog, as a scrollable form, keeps its actions at the window's
    // bottom there, where a message at the bottom start would lie over them.
    for (const width of [1024, 1280, 1920]) {
      windowWidth.value = width;
      assert.equal(host.snackbarLocation.value, "top", `${surface} at ${width}px`);
    }
    windowWidth.value = 390;
    // It keeps its place while it shows, though the surface closes under it.
    openSurfaces.length = 0;
    await nextTick();
    assert.equal(host.snackbarLocation.value, "top", surface);
    host.onSnackbarModelValue(false);
    await nextTick();
    host.onSnackbarAfterLeave();
  }
  app.unmount();
});

test("a message that shows over an open dialog in a desktop window sits at the top, and the next one with none at the bottom start", async (t) => {
  const { app, host, openSurfaces, store } = mountHost(t, { width: 1280 });
  openSurfaces.push(".v-dialog.v-overlay--active");
  store.present("snackbar", { message: "Integration settings saved." });
  await nextTick();
  assert.equal(host.snackbarLocation.value, "top");
  assert.equal(host.snackbarStyle.value, null);
  openSurfaces.length = 0;
  host.onSnackbarModelValue(false);
  await nextTick();
  host.onSnackbarAfterLeave();

  store.present("snackbar", { message: "Saved." });
  await nextTick();
  assert.equal(host.snackbarLocation.value, "bottom start");
  app.unmount();
});

// A side drawer, as an assistant's, keeps controls at both edges: Minimise and Close in its header, a composer at its
// bottom. A message that shows while one is open sits just below the header's row of controls, at every width.
test("a message that shows over an open side drawer sits just below the drawer's header, at every width", async (t) => {
  const { app, host, openSurfaces, store, windowWidth } = mountHost(t, { width: 390 });
  const rect = (top, bottom) => ({ top, bottom, left: 30, right: 390, width: 360, height: bottom - top });
  const control = (top, bottom) => ({ getBoundingClientRect: () => rect(top, bottom) });
  // Below a 64px app bar: Minimise and Close in the header row, Decline in the conversation, the composer at the bottom.
  const drawer = {
    selector: ".v-navigation-drawer--temporary.v-navigation-drawer--active",
    getBoundingClientRect: () => rect(64, 844),
    querySelectorAll: () => [control(72, 112), control(76, 116), control(140, 176), control(780, 830)]
  };
  openSurfaces.push(drawer);
  store.present("snackbar", { message: "Declined." });
  await nextTick();
  assert.equal(host.snackbarLocation.value, "top");
  assert.deepEqual(host.snackbarStyle.value, { "--v-layout-top": "116px" });
  windowWidth.value = 1024;
  assert.equal(host.snackbarLocation.value, "top");
  // It keeps its place while it shows, though the drawer closes under it.
  openSurfaces.length = 0;
  await nextTick();
  assert.deepEqual(host.snackbarStyle.value, { "--v-layout-top": "116px" });
  host.onSnackbarModelValue(false);
  await nextTick();
  host.onSnackbarAfterLeave();

  // With no surface open, the next message shows where messages do.
  store.present("snackbar", { message: "Saved." });
  await nextTick();
  assert.equal(host.snackbarLocation.value, "bottom start");
  assert.equal(host.snackbarStyle.value, null);
  app.unmount();
});

test("a dialog closes on request unless it persists", async (t) => {
  const { app, host, store } = mountHost(t);
  store.present("dialog", { message: "Closable" });
  await nextTick();
  host.onDialogModelValue(false);
  await nextTick();
  assert.equal(host.dialogEntry.value, null);

  store.present("dialog", { message: "Stays", persist: true });
  await nextTick();
  host.onDialogModelValue(false);
  await nextTick();
  assert.equal(host.dialogEntry.value.message, "Stays");
  app.unmount();
});

test("a failed action reports through the shell and still dismisses its entry", async (t) => {
  const { app, host, reports, store } = mountHost(t);
  store.present("snackbar", { message: "Saved" });
  await nextTick();
  const failure = new Error("Undo failed");

  await host.runAction(host.displayedSnackbarEntry.value, {
    async handler() {
      throw failure;
    }
  });

  assert.equal(reports[0].cause, failure);
  assert.equal(reports[0].intent, "blocking");
  assert.equal(store.getState().channels.snackbar.length, 0);
  app.unmount();
});

test("an action can keep its entry open", async (t) => {
  const { app, host, store } = mountHost(t);
  store.present("snackbar", { message: "Saved" });
  await nextTick();

  await host.runAction(host.displayedSnackbarEntry.value, { handler() {}, dismissOnRun: false });

  assert.equal(store.getState().channels.snackbar.length, 1);
  app.unmount();
});

test("inline banners publish their height and withdraw it when they float or go", async (t) => {
  const { app, heights, host, layoutRect, observers } = mountHost(t);
  const element = markRaw({ getBoundingClientRect: () => ({ height: 40.2 }) });
  assert.equal(host.bannerPlacement.value.inline, true);

  host.bannersElement.value = element;
  await nextTick();
  assert.equal(heights.get("--shell-error-banners-inline-height"), "41px");
  assert.equal(observers[0].element, element);

  layoutRect.value = { top: 64, left: 0, right: 0, bottom: 0 };
  await nextTick();
  assert.equal(host.bannerPlacement.value.inline, false);
  assert.equal(heights.size, 0);
  assert.equal(observers[0].element, null);

  layoutRect.value = { top: 0, left: 0, right: 0, bottom: 0 };
  await nextTick();
  assert.equal(heights.size, 1);

  app.unmount();
  assert.equal(heights.size, 0);
});

test("below an app bar the banners take a top layout item of their own height, so the content starts below them", async (t) => {
  const { app, heights, host, layoutItems, layoutRect } = mountHost(t, { top: 64 });
  const element = markRaw({ getBoundingClientRect: () => ({ height: 40.2 }) });
  assert.equal(host.bannerPlacement.value.inline, false);

  host.bannersElement.value = element;
  await nextTick();
  assert.deepEqual(host.bannerLayoutItemProps.value, {
    name: "shell-error-host-banners",
    order: 1,
    position: "top",
    size: 41,
    modelValue: true,
    style: { zIndex: 2600 }
  });
  assert.equal(heights.size, 0, "Only inline banners publish their height.");

  // Vuetify places the item under the app bar and starts the content below both: the banners still float.
  layoutItems.set("shell-error-host-banners", { top: 64, left: 0, right: 0, bottom: 0, size: 41, position: "top" });
  layoutRect.value = { top: 105, left: 0, right: 0, bottom: 0 };
  await nextTick();
  assert.equal(host.bannerPlacement.value.inline, false);
  assert.equal(host.bannerLayoutItemProps.value.size, 41);

  // Without the app bar they start at the top: they join the page flow and give the layout their room back.
  layoutItems.set("shell-error-host-banners", { top: 0, left: 0, right: 0, bottom: 0, size: 41, position: "top" });
  await nextTick();
  assert.equal(host.bannerPlacement.value.inline, true);
  assert.equal(host.bannerLayoutItemProps.value.size, 0);
  assert.equal(heights.get("--shell-error-banners-inline-height"), "41px");

  layoutItems.delete("shell-error-host-banners");
  layoutRect.value = { top: 64, left: 0, right: 0, bottom: 0 };
  await nextTick();
  assert.equal(host.bannerLayoutItemProps.value.size, 41);
  host.bannersElement.value = null;
  await nextTick();
  assert.equal(host.bannerLayoutItemProps.value.size, 0, "Banners that go give their room back.");
  assert.equal(heights.size, 0);
  app.unmount();
});
