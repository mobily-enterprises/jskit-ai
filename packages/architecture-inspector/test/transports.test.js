import assert from "node:assert/strict";
import test from "node:test";
import { inspectVueArchitecture } from "../src/inspectVueArchitecture.js";
import { inspectCallsOf, project } from "./support/inspection.js";

const ROUTER = { id: "app", adapter: "vue-registered-router", surface: "app", mode: "registered", registrations: ["src/routes.js"], pageRoots: [] };
const ALIAS = [{ client: "/api/notes", route: "/api/app/:slug/notes" }];
const RESOURCE = "import { useEndpointResource } from \"@jskit-ai/http-web/client/composables/useEndpointResource\";";
const CLIENT = "import { getHttpWebClient } from \"@jskit-ai/http-web/client/lib/httpClient\";";

const NOTES = {
  "packages/notes/src/server/routes.js": [
    "import { createActionRouteScope } from \"@jskit-ai/kernel/server/http\";",
    "export function registerRoutes(http) {",
    "  const routes = createActionRouteScope(http, { routeBase: \"/app/:slug\", relativePath: \"notes\" });",
    "  routes.actionRoute(\"GET\", \"/items\", { actionId: \"notes.list\" });",
    "  routes.actionRoute(\"POST\", \"/items\", { actionId: \"notes.create\" });",
    "  routes.actionRoute(\"GET\", \"/items/:itemId\", { actionId: \"notes.read\" });",
    "  routes.actionRoute(\"GET\", \"/archive/:itemId\", { actionId: \"notes.archive.read\" });",
    "}",
    ""
  ].join("\n"),
  "src/composables/useNotes.js": [
    RESOURCE,
    CLIENT,
    "export function useNotes() {",
    "  return useEndpointResource({ path: \"/api/notes/items\" });",
    "}",
    "export function readNote(id) {",
    "  return getHttpWebClient().request(`/api/notes/items/${encodeURIComponent(id)}`);",
    "}",
    "export function readAny(kind, id) {",
    "  return getHttpWebClient().request(`/api/notes/${kind}/${id}`);",
    "}",
    "export function readSomewhere(target) {",
    "  return getHttpWebClient().request(target);",
    "}",
    ""
  ].join("\n"),
  "src/routes.js": "import { createRouter } from \"vue-router\";\nimport Notes from \"./views/Notes.vue\";\ncreateRouter({ routes: [{ path: \"/notes\", component: Notes }] });\n",
  "src/views/Notes.vue": [
    "<template><button @click=\"create\">New</button></template>",
    "<script setup>",
    "import { useCommand } from \"@jskit-ai/http-web/client/composables/useCommand\";",
    "const command = useCommand({ apiSuffix: \"/notes/items\" });",
    "async function create() { await fetch(\"/api/notes/items\", { method: \"POST\" }); }",
    "</script>",
    ""
  ].join("\n")
};

function uses(result) {
  return result.operationUses.map((use) => ({
    id: use.id,
    parentId: use.parentId,
    fromFunctionId: use.fromFunctionId,
    resolution: use.resolution,
    key: use.key && `${use.key.method} ${use.key.operation}`,
    keyCertainty: use.keyCertainty
  }));
}

test("client transports become operation uses from their calling function, with exact and probable keys", async (t) => {
  const { root, input, result } = await inspectCallsOf(t, NOTES, { discovery: ROUTER, httpScope: "demo", apiPrefixAliases: ALIAS });
  const page = result.pages.find((entry) => entry.file === "src/views/Notes.vue").id;
  assert.deepEqual(uses(result).sort((left, right) => left.id.localeCompare(right.id)), [
    { id: "operation-use:src/composables/useNotes.js#10:10:GET:1", parentId: undefined, fromFunctionId: "fn:src/composables/useNotes.js#9:8", resolution: "resolved", key: "GET /api/app/:slug/notes/archive/:itemId", keyCertainty: "probable" },
    { id: "operation-use:src/composables/useNotes.js#10:10:GET:2", parentId: undefined, fromFunctionId: "fn:src/composables/useNotes.js#9:8", resolution: "resolved", key: "GET /api/app/:slug/notes/items/:itemId", keyCertainty: "probable" },
    { id: "operation-use:src/composables/useNotes.js#13:10", parentId: undefined, fromFunctionId: "fn:src/composables/useNotes.js#12:8", resolution: "unresolved", key: undefined, keyCertainty: undefined },
    { id: "operation-use:src/composables/useNotes.js#4:10", parentId: undefined, fromFunctionId: "fn:src/composables/useNotes.js#3:8", resolution: "resolved", key: "GET /api/app/:slug/notes/items", keyCertainty: "exact" },
    { id: "operation-use:src/composables/useNotes.js#7:10", parentId: undefined, fromFunctionId: "fn:src/composables/useNotes.js#6:8", resolution: "resolved", key: "GET /api/app/:slug/notes/items/:itemId", keyCertainty: "exact" },
    { id: "operation-use:src/views/Notes.vue#4:17", parentId: page, fromFunctionId: "fn:src/views/Notes.vue#module", resolution: "resolved", key: "POST /api/app/:slug/notes/items", keyCertainty: "exact" },
    { id: "operation-use:src/views/Notes.vue#5:33", parentId: page, fromFunctionId: "fn:src/views/Notes.vue#5:1", resolution: "resolved", key: "POST /api/app/:slug/notes/items", keyCertainty: "exact" }
  ]);
  for (const use of result.operationUses) {
    assert.equal(use.evidence[0].path, use.id.slice("operation-use:".length).split("#")[0]);
  }
  assert.equal(result.capabilities.operationUses, "partial");
  // The well-formed alias above is accepted; a relative prefix or a trailing slash is refused.
  const refusal = { name: "TypeError", message: /without a trailing slash/u };
  await assert.rejects(inspectVueArchitecture({ projectRoot: root, input, httpScope: "demo", calls: true, apiPrefixAliases: [{ client: "api/notes", route: "/api" }] }), refusal);
  await assert.rejects(inspectVueArchitecture({ projectRoot: root, input, httpScope: "demo", calls: true, apiPrefixAliases: [{ client: "/api/notes/", route: "/api" }] }), refusal);
});

test("without the prefix alias the client paths do not reach the scoped routes", async (t) => {
  const { result } = await inspectCallsOf(t, NOTES, { discovery: ROUTER, httpScope: "demo" });
  const page = result.pages.find((entry) => entry.file === "src/views/Notes.vue").id;
  assert.deepEqual(uses(result).map(({ id, parentId, resolution, key }) => [id, parentId, resolution, key]).sort(), [
    ["operation-use:src/composables/useNotes.js#10:10", undefined, "unresolved", undefined],
    ["operation-use:src/composables/useNotes.js#13:10", undefined, "unresolved", undefined],
    ["operation-use:src/composables/useNotes.js#4:10", undefined, "unresolved", undefined],
    ["operation-use:src/composables/useNotes.js#7:10", undefined, "unresolved", undefined],
    ["operation-use:src/views/Notes.vue#4:17", page, "unresolved", undefined],
    ["operation-use:src/views/Notes.vue#5:33", page, "unresolved", undefined]
  ]);
});

test("without --calls operation uses keep their page and component form", async (t) => {
  const { root, input } = await project(t, NOTES, { discovery: ROUTER });
  const result = await inspectVueArchitecture({ projectRoot: root, input, httpScope: "demo", apiPrefixAliases: ALIAS });
  // Only the page's own fetch, from its event handler, is a use in this form.
  assert.deepEqual(result.operationUses.map(({ id, parentId, resolution, key }) => ({ id, parentId, resolution, key })), [{
    id: "operation-use:page:app:src/views/Notes.vue:243",
    parentId: "page:app:src/views/Notes.vue",
    resolution: "resolved",
    key: { protocol: "http", scope: "demo", method: "POST", operation: "/api/notes/items" }
  }]);
  for (const use of result.operationUses) {
    assert.equal("fromFunctionId" in use, false);
    assert.equal("keyCertainty" in use, false);
  }
});

// usePaths().api(suffix), whether called on the result or destructured, and
// the string methods a client path is built with, are evaluated.
const BUILT = {
  "packages/notes/src/server/routes.js": NOTES["packages/notes/src/server/routes.js"],
  "src/composables/build.js": [
    CLIENT,
    "import { usePaths } from \"@jskit-ai/shell-web/client/navigation/usePaths\";",
    "const KIND = \"Items\";",
    "export function viaPaths() {",
    "  const paths = usePaths();",
    "  return getHttpWebClient().request(paths.api(\"/notes/items\"));",
    "}",
    "export function viaApi() {",
    "  const { api } = usePaths();",
    "  return getHttpWebClient().request(api(\"notes/items\"));",
    "}",
    "export function viaLowerCase() {",
    "  return getHttpWebClient().request(`/api/notes/${KIND.toLowerCase()}`);",
    "}",
    "export function viaReplace() {",
    "  return getHttpWebClient().request(\"/api/notes/drafts\".replace(/drafts$/u, \"items\"));",
    "}",
    ""
  ].join("\n")
};

test("usePaths().api, toLowerCase and a regular-expression replace build client paths that match their routes", async (t) => {
  const { result } = await inspectCallsOf(t, BUILT, { httpScope: "demo", apiPrefixAliases: ALIAS });
  assert.deepEqual(uses(result).map(({ fromFunctionId, resolution, key, keyCertainty }) => [fromFunctionId, resolution, key, keyCertainty]), [
    ["fn:src/composables/build.js#4:8", "resolved", "GET /api/app/:slug/notes/items", "exact"],
    ["fn:src/composables/build.js#8:8", "resolved", "GET /api/app/:slug/notes/items", "exact"],
    ["fn:src/composables/build.js#12:8", "resolved", "GET /api/app/:slug/notes/items", "exact"],
    ["fn:src/composables/build.js#15:8", "resolved", "GET /api/app/:slug/notes/items", "exact"]
  ]);
});

const COMMANDS = {
  "packages/x/src/server/routes.js": [
    "import { createActionRouteScope } from \"@jskit-ai/kernel/server/http\";",
    "export function registerRoutes(http) {",
    "  const routes = createActionRouteScope(http, { routeBase: \"/app/:slug\", relativePath: \"x\" });",
    "  routes.actionRoute(\"GET\", \"/items\", { actionId: \"x.list\" });",
    "  routes.actionRoute(\"PATCH\", \"/items\", { actionId: \"x.update\" });",
    "}",
    ""
  ].join("\n"),
  "src/composables/useSave.js": [
    "import { useCommand } from \"@jskit-ai/http-web/client/composables/useCommand\";",
    "export function useSave(method) {",
    "  return useCommand({ buildCommandOptions: () => ({ path: \"/api/app/acme/x/items\", method }) });",
    "}",
    "export function usePatch() {",
    "  return useCommand({ writeMethod: \"GET\", buildCommandOptions: () => ({ path: \"/api/app/acme/x/items\", method: \"PATCH\" }) });",
    "}",
    ""
  ].join("\n")
};

// At runtime the method buildCommandOptions returns overrides writeMethod and
// the POST default, so a method it builds dynamically can be any method.
test("a useCommand whose built method is dynamic matches any method, and a literal built method wins", async (t) => {
  const { result } = await inspectCallsOf(t, COMMANDS, { httpScope: "demo" });
  const keys = (fromLine) => uses(result).filter((use) => use.fromFunctionId === `fn:src/composables/useSave.js#${fromLine}:8`)
    .map((use) => [use.resolution, use.key, use.keyCertainty]).sort((left, right) => String(left[1]).localeCompare(String(right[1])));
  assert.deepEqual(keys(2), [
    ["resolved", "GET /api/app/:slug/x/items", "exact"],
    ["resolved", "PATCH /api/app/:slug/x/items", "exact"]
  ]);
  assert.deepEqual(keys(5), [["resolved", "PATCH /api/app/:slug/x/items", "exact"]]);
});

// Three candidate routes give one probable use each; a fourth gives one
// unresolved use instead of a guess.
function candidates(count) {
  const kinds = ["a", "b", "c", "d"].slice(0, count);
  return {
    "packages/r/src/server/routes.js": [
      "import { createActionRouteScope } from \"@jskit-ai/kernel/server/http\";",
      "export function registerRoutes(http) {",
      "  const routes = createActionRouteScope(http, { routeBase: \"/app/:slug\", relativePath: \"r\" });",
      ...kinds.map((kind) => `  routes.actionRoute("GET", "/${kind}/:id", { actionId: "r.${kind}" });`),
      "}",
      ""
    ].join("\n"),
    "src/read.js": [
      CLIENT,
      "export function readAny(slug, kind, id) {",
      "  return getHttpWebClient().request(`/api/app/${slug}/r/${kind}/${id}`);",
      "}",
      ""
    ].join("\n")
  };
}

test("at most three candidate routes give probable uses; four give one unresolved use", async (t) => {
  const three = (await inspectCallsOf(t, candidates(3), { httpScope: "demo" })).result;
  assert.deepEqual(uses(three).map((use) => [use.resolution, use.key, use.keyCertainty]).sort((left, right) => left[1].localeCompare(right[1])), [
    ["resolved", "GET /api/app/:slug/r/a/:id", "probable"],
    ["resolved", "GET /api/app/:slug/r/b/:id", "probable"],
    ["resolved", "GET /api/app/:slug/r/c/:id", "probable"]
  ]);
  const four = (await inspectCallsOf(t, candidates(4), { httpScope: "demo" })).result;
  assert.deepEqual(uses(four).map((use) => [use.id, use.resolution, use.key, use.keyCertainty]), [
    ["operation-use:src/read.js#3:10", "unresolved", undefined, undefined]
  ]);
});
