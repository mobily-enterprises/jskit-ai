import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { configureHttpWebClient } from "../src/client/lib/httpClient.js";
import { useCrudViewScreen } from "../src/client/composables/useCrudViewScreen.js";
import { mountNodes, waitFor } from "./support/componentHarness.js";

// A view screen of book 7, mounted for real, with the options a page passes.
async function mountViewScreen(t, options = {}) {
  const requests = [];
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/books/:recordId", component: { render: () => h("div") } }]
  });
  await router.push("/books/7?tab=notes");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // A view screen reads through the package's HTTP client, which this file stands in for.
  configureHttpWebClient({
    async request(path, requestOptions) {
      requests.push({ path, query: requestOptions.query });
      return { id: "7", title: "Kindred" };
    }
  });
  t.after(() => {
    queryClient.clear();
    configureHttpWebClient({});
  });
  let screen;
  mountNodes(t, {
    setup() {
      screen = useCrudViewScreen({
        resourceNamespace: "books",
        apiUrlTemplate: "/books/:recordId",
        listUrlTemplate: "/books",
        editUrlTemplate: "/books/:recordId/edit",
        titleFallbackFieldKey: "title",
        ...options
      });
      return () => h("div");
    }
  }, (app) => {
    app.use(router);
    app.use(VueQueryPlugin, { queryClient });
  });
  return { screen, requests, queryClient };
}

test("a view screen reads its record with the page's query parameters, under the page's own cache key", async (t) => {
  const { screen, requests, queryClient } = await mountViewScreen(t, {
    requestQueryParams: { include: "author" },
    queryKeyFactory: (surfaceId) => ["shelf", "book", surfaceId]
  });
  await waitFor(() => screen.recordTitle.value === "Kindred", "The view reads book 7.");

  assert.equal(requests.length, 1);
  assert.match(requests[0].path, /\/books\/7$/u);
  assert.equal(requests[0].query.include, "author");
  assert.deepEqual(queryClient.getQueryCache().getAll().map((query) => query.queryKey[0]), ["shelf"]);
  // The list and edit locations keep the page's query.
  assert.deepEqual(screen.listLocation.value, { path: "/books", query: { tab: "notes" } });
  assert.deepEqual(screen.editLocation.value, { path: "/books/7/edit", query: { tab: "notes" } });
});

test("a view screen with readEnabled false reads nothing", async (t) => {
  const { screen, requests } = await mountViewScreen(t, { readEnabled: false });
  // jskit-test: fixed-wait - the turn in which an enabled read would have sent its request
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(requests, []);
  assert.equal(screen.recordTitle.value, "Record");
});
