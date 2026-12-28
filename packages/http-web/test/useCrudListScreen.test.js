import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, effectScope, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { useCrudListScreen } from "../src/client/composables/useCrudListScreen.js";
import { mountNodes, waitFor } from "./support/componentHarness.js";

async function renderListScreen(options) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/books", component: { render: () => h("div") } }] });
  await router.push("/books");
  const queryClient = new QueryClient();
  let screen;
  const app = createSSRApp({
    setup() {
      screen = useCrudListScreen({
        resourceNamespace: "books",
        apiSuffix: "/books",
        readEnabled: false,
        client: { async request() { return { items: [], nextCursor: null }; } },
        ...options
      });
      return () => h("div");
    }
  });
  app.use(router);
  app.use(VueQueryPlugin, { queryClient });
  await renderToString(app);
  queryClient.clear();
  return screen;
}

test("list screen link availability is the list runtime's single answer", async () => {
  const blank = await renderListScreen({ viewUrlTemplate: "   ", editUrlTemplate: "" });
  assert.equal(blank.hasViewUrl, false);
  assert.equal(blank.hasEditUrl, false);
  assert.equal(blank.hasViewUrl, blank.records.hasViewUrl);

  const linked = await renderListScreen({ viewUrlTemplate: "/books/:recordId", editUrlTemplate: "/books/:recordId/edit" });
  assert.equal(linked.hasViewUrl, true);
  assert.equal(linked.hasEditUrl, true);
  assert.equal(Object.hasOwn(linked.records, "actionColumnCount"), false);
  // Application templates read field and title display from the list runtime.
  assert.equal(linked.records.resolveFieldDisplay({ title: "Dune" }, "title"), "Dune");
  assert.equal(linked.records.resolveRecordTitle({}, { fallbackKey: "title", defaultValue: "Book" }), "Book");
  assert.equal(linked.resolveRecordTitle({ name: "Dune" }), "Dune");
});

// A list screen mounted for real, reading two books, with the options a page passes.
async function mountListScreen(t, options = {}) {
  const requests = [];
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/books", component: { render: () => h("div") } }] });
  await router.push("/books");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => queryClient.clear());
  let screen;
  mountNodes(t, {
    setup() {
      screen = useCrudListScreen({
        resourceNamespace: "books",
        apiSuffix: "/books",
        client: {
          async request(path, requestOptions) {
            requests.push({ path, query: requestOptions.query });
            return { items: [{ id: "1", title: "Kindred" }, { id: "2", title: "Dune" }], nextCursor: null };
          }
        },
        ...options
      });
      return () => h("div");
    }
  }, (app) => {
    app.use(router);
    app.use(VueQueryPlugin, { queryClient });
  });
  return { screen, requests };
}

test("synthetic rows sit before and after the records read, keyed apart from them, and are selectable only when they say so", async (t) => {
  const { screen } = await mountListScreen(t, {
    syntheticRows: {
      prepend: [{ id: "draft", title: "Draft" }, null, ["not a row"]],
      append: { key: "total", record: { title: "Total" }, selectable: true, index: 2 }
    }
  });
  await waitFor(() => screen.records.items.length === 2, "The list reads its two books.");

  assert.deepEqual(screen.displayRows.value.map((row) => [row.key, row.recordKey, row.placement, row.synthetic, row.selectable, row.index]), [
    ["synthetic:prepend:draft", "draft", "prepend", true, false, -1],
    ["record:1", "1", "records", false, true, 0],
    ["record:2", "2", "records", false, true, 1],
    ["synthetic:append:total", "total", "append", true, true, 2]
  ]);
  assert.deepEqual(screen.selectableRows.value.map((row) => row.key), ["record:1", "record:2", "synthetic:append:total"]);
});

test("a bare list of synthetic rows comes before the records, keyed by place when a row has no id", async () => {
  const screen = await renderListScreen({ syntheticRows: [{ title: "Unsaved" }, { record: { title: "Pinned" } }] });

  assert.deepEqual(screen.displayRows.value.map((row) => [row.key, row.placement, row.selectable]), [
    ["synthetic:prepend:synthetic-prepend-1", "prepend", false],
    ["synthetic:prepend:synthetic-prepend-2", "prepend", false]
  ]);
  assert.deepEqual(screen.selectableRows.value, []);
});

test("a list screen reads nothing while readEnabled is false, and has no row actions or synthetic rows unless given", async (t) => {
  const idle = await mountListScreen(t, { readEnabled: false });
  const reading = await mountListScreen(t);
  await waitFor(() => reading.screen.records.items.length === 2, "A list with readEnabled true reads its two books.");

  assert.deepEqual(idle.requests, []);
  assert.equal(reading.screen.rowActions.hasActions.value, false);
  assert.deepEqual(reading.screen.displayRows.value.map((row) => row.key), ["record:1", "record:2"]);

  const withActions = await mountListScreen(t, { readEnabled: false, listRowActions: [{ key: "archive", label: "Archive", run() {} }] });
  assert.equal(withActions.screen.rowActions.hasActions.value, true);
});

test("a list screen passes requestRecoveryLabel to its list, which refuses it: the screen shows its own load error", async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/books", component: { render: () => h("div") } }] });
  await router.push("/books");
  const app = createSSRApp({ render: () => h("div") });
  app.use(router);
  app.use(VueQueryPlugin, { queryClient: new QueryClient() });
  const scope = effectScope();
  try {
    assert.throws(
      () => app.runWithContext(() => scope.run(() => useCrudListScreen({
        resourceNamespace: "books",
        apiSuffix: "/books",
        client: { async request() { return { items: [], nextCursor: null }; } },
        requestRecoveryLabel: "Books"
      }))),
      { name: "TypeError", message: /^useList\(\) was given requestRecoveryLabel/u }
    );
  } finally {
    scope.stop();
  }
});
