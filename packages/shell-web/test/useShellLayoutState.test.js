import assert from "node:assert/strict";
import test from "node:test";
import { reactive } from "vue";
import { createPinia } from "pinia";
import { routeLocationKey } from "vue-router";
import { useShellLayoutState } from "../src/client/composables/useShellLayoutState.js";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "../src/client/placement/inject.js";
import { mountComposable } from "./support/mountComposable.js";
import {
  SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY,
  readDrawerDefaultOpenPreference,
  writeDrawerDefaultOpenPreference
} from "../src/client/composables/shellLayoutDrawerPreference.js";
import { useShellLayoutStore } from "../src/client/stores/useShellLayoutStore.js";

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    }
  };
}

test("readDrawerDefaultOpenPreference defaults to true when storage is missing or empty", () => {
  assert.equal(readDrawerDefaultOpenPreference({ storage: null }), true);
  assert.equal(readDrawerDefaultOpenPreference({ storage: createStorage() }), true);
});

test("readDrawerDefaultOpenPreference reads explicit stored booleans", () => {
  assert.equal(
    readDrawerDefaultOpenPreference({
      storage: createStorage({ [SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY]: "false" })
    }),
    false
  );

  assert.equal(
    readDrawerDefaultOpenPreference({
      storage: createStorage({ [SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY]: "true" })
    }),
    true
  );
});

test("writeDrawerDefaultOpenPreference persists normalized boolean strings", () => {
  const storage = createStorage();

  writeDrawerDefaultOpenPreference(false, { storage });
  assert.equal(storage.getItem(SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY), "false");

  writeDrawerDefaultOpenPreference(true, { storage });
  assert.equal(storage.getItem(SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY), "true");
});

test("shell layout store keeps drawer state and default preference in sync", () => {
  const pinia = createPinia();
  const store = useShellLayoutStore(pinia);

  store.setDrawerDefaultOpen(false);
  assert.equal(store.drawerDefaultOpen, false);
  assert.equal(store.drawerOpen, false);

  store.toggleDrawer();
  assert.equal(store.drawerOpen, true);

  store.setDrawerOpen(false);
  assert.equal(store.drawerOpen, false);
});

test("shell layout store keeps supporting content closed until explicitly opened", () => {
  const pinia = createPinia();
  const store = useShellLayoutStore(pinia);

  assert.equal(store.supportingContentOpen, false);
  assert.equal(store.supportingContentTitle, "");

  store.openSupportingContent({ title: "Customer details" });
  assert.equal(store.supportingContentOpen, true);
  assert.equal(store.supportingContentTitle, "Customer details");

  store.setSupportingContentOpen(false);
  assert.equal(store.supportingContentOpen, false);
  assert.equal(store.supportingContentTitle, "Customer details");

  store.closeSupportingContent();
  assert.equal(store.supportingContentOpen, false);
});

// Issue #519: an app can start with the rail (the drawer closed) on wider windows; the person's own stored choice, which
// the settings toggle writes, still wins.
test("shell layout store opens with the app's drawer default until the person chooses, whose choice wins", () => {
  const store = useShellLayoutStore(createPinia());
  store.useAppDrawerDefault(false, { storage: createStorage() });
  assert.equal(store.drawerDefaultOpen, false);
  assert.equal(store.drawerOpen, false);

  const chose = useShellLayoutStore(createPinia());
  chose.useAppDrawerDefault(false, { storage: createStorage({ [SHELL_LAYOUT_DRAWER_DEFAULT_OPEN_STORAGE_KEY]: "true" }) });
  assert.equal(chose.drawerDefaultOpen, true);
  assert.equal(chose.drawerOpen, true);

  // Unchanged without one: the drawer starts open.
  const plain = useShellLayoutStore(createPinia());
  plain.useAppDrawerDefault(true, { storage: createStorage() });
  assert.equal(plain.drawerOpen, true);
});

function mountLayoutState(props, { path = "/", surfaceConfig = null } = {}) {
  const placementRuntime = {
    getContext: () => (surfaceConfig ? { surfaceConfig } : {}),
    subscribe: () => () => {}
  };
  return mountComposable(() => useShellLayoutState(props), {
    plugins: [createPinia()],
    provide: [
      [routeLocationKey, reactive({ path })],
      [SHELL_WEB_PLACEMENT_RUNTIME_KEY, placementRuntime]
    ]
  });
}

test("the shell layout's surface is the explicit one, else the pathname's, else the default, else \"surface\"", () => {
  const surfaceConfig = {
    defaultSurfaceId: "home",
    surfacesById: {
      home: { id: "home", pagesRoot: "home", routeBase: "/home" },
      app: { id: "app", pagesRoot: "w/[workspaceSlug]", routeBase: "/w/:workspaceSlug", label: "Workspace" }
    }
  };
  const cases = [
    [{ surface: " App " }, { path: "/home", surfaceConfig }, ["app", "Workspace"]],
    [{ surface: "app", surfaceLabel: " Back office " }, { path: "/home", surfaceConfig }, ["app", "Back office"]],
    [{}, { path: "/w/acme/contacts", surfaceConfig }, ["app", "Workspace"]],
    [{}, { path: "/somewhere/else", surfaceConfig }, ["home", "Home"]],
    [{ surface: "admin-console" }, { path: "/home", surfaceConfig }, ["admin-console", "Admin Console"]],
    [{}, { path: "/home" }, ["surface", "Surface"]]
  ];
  for (const [props, options, expected] of cases) {
    const { app, result } = mountLayoutState(props, options);
    assert.deepEqual(
      [result.resolvedSurface.value, result.resolvedSurfaceLabel.value],
      expected,
      `${JSON.stringify(props)} on ${options.path}`
    );
    app.unmount();
  }
});
