import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { createSchema } from "json-rest-schema";
import { useCrudList } from "../src/client/composables/records/useCrudList.js";
import { mountNodes, waitFor } from "./support/componentHarness.js";

// A contact's notes: each note's contactId is a lookup of the contact, which the route /contacts/:contactId/notes names.
const NOTE_RESOURCE = Object.freeze({
  contract: { lookup: { containerKey: "lookups" } },
  operations: {
    view: {
      output: {
        schema: createSchema({
          contactId: { type: "integer", relation: { kind: "lookup", namespace: "contacts", valueKey: "id" } },
          title: { type: "string" }
        })
      }
    }
  }
});
const CONTACT_NOTES_ROUTE = Object.freeze({
  path: "/contacts/538779/notes",
  matched: [{ path: "/contacts/:contactId/notes" }],
  params: { contactId: "538779" },
  query: {}
});

// The query of the one list request a list of the route's notes sends, with `options`.
async function listRequestQuery(t, options = {}) {
  const requests = [];
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/contacts/:contactId/notes", component: { render: () => h("div") } }]
  });
  await router.push(CONTACT_NOTES_ROUTE.path);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => queryClient.clear());
  mountNodes(t, {
    setup() {
      useCrudList({
        resource: NOTE_RESOURCE,
        route: CONTACT_NOTES_ROUTE,
        recordIdParam: "noteId",
        apiSuffix: "/notes",
        ownershipFilter: "public",
        queryKeyFactory: () => ["notes"],
        client: {
          async request(path, requestOptions) {
            requests.push(requestOptions.query);
            return { items: [], nextCursor: null };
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
  await waitFor(() => requests.length >= 1, "The list sends one request.");
  assert.equal(requests.length, 1, "The list sends one request.");
  return requests[0];
}

test("a list nested under a lookup's route asks only for its parent's records", async (t) => {
  assert.deepEqual(await listRequestQuery(t), { contactId: "538779", limit: 20 });
});

test("a list's parentBinding merges its own values over the parent's, replaces them, or sends none", async (t) => {
  // The page's own query parameter, which the request sends as "1".
  const pinned = { requestQueryParams: { pinned: true } };
  assert.deepEqual(
    await listRequestQuery(t, { ...pinned, parentBinding: { mode: "merge", values: { authorId: "4" } } }),
    { pinned: "1", contactId: "538779", authorId: "4", limit: 20 }
  );
  assert.deepEqual(
    await listRequestQuery(t, { parentBinding: { mode: "explicit", values: ({ route }) => ({ contactId: `${route.params.contactId}0` }) } }),
    { contactId: "5387790", limit: 20 }
  );
  assert.deepEqual(await listRequestQuery(t, { ...pinned, parentBinding: { mode: "none" } }), { pinned: "1", limit: 20 });
});
