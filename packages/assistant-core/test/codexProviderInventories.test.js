import assert from "node:assert/strict";
import { test } from "node:test";
import { codexAppServerModelCatalogError } from "../src/server/conversation/codexModelCatalog.js";
import { createCodexProviderInventories } from "../src/server/conversation/codexProviderInventories.js";

const PREFIX = "app_";

/**
 * Inventories over a client that answers each request with `answer(method, params, index)`, the request's index among
 * requests of that method, and records every request.
 */
function inventories(answer) {
  const requests = [];
  const counts = new Map();
  const client = {
    async request(method, params) {
      requests.push({ method, params });
      const index = counts.get(method) || 0;
      counts.set(method, index + 1);
      return answer(method, params, index);
    }
  };
  const provider = {
    errorPrefix: PREFIX,
    activeClient: async () => client,
    runRequest: (operation) => operation(),
    modelCatalogError: (message) => codexAppServerModelCatalogError(message, PREFIX)
  };
  return { inventory: createCodexProviderInventories({ provider }), requests };
}

function catalogRefusal(message) {
  return { code: `${PREFIX}codex_model_catalog_invalid`, message };
}

const model = (id, extra = {}) => ({ id, ...extra });

test("the model list follows Codex's pages and returns every entry", async () => {
  const { inventory, requests } = inventories((method, params) => (params.cursor === "p2"
    ? { data: [model("c")], nextCursor: null }
    : { data: [model("a"), model("b")], nextCursor: " p2 " }));
  assert.deepEqual(await inventory.listModels({ includeHidden: true, limit: 500 }), { data: [model("a"), model("b"), model("c")], nextCursor: null });
  assert.deepEqual(requests.map(({ params }) => params), [
    { includeHidden: true, limit: 100 },
    { cursor: "p2", includeHidden: true, limit: 100 }
  ]);
});

test("the model list refuses an entry, a total or a count past its bounds", async () => {
  const big = inventories(() => ({ data: [model("big", { description: "x".repeat(32 * 1024) })] }));
  await assert.rejects(big.inventory.listModels(), catalogRefusal("Codex model catalog exceeded its response limit."));
  // 70 entries of about 30 KiB pass the entry bound one by one and pass 2 MiB together.
  const total = inventories((method, params, index) => ({
    data: Array.from({ length: 10 }, (_, entry) => model(`m-${index}-${entry}`, { description: "x".repeat(30 * 1024) })),
    nextCursor: index < 9 ? `c${index + 1}` : null
  }));
  await assert.rejects(total.inventory.listModels(), catalogRefusal("Codex model catalog exceeded its response limit."));
  const many = inventories((method, params, index) => ({
    data: Array.from({ length: 100 }, (_, entry) => model(`m-${index}-${entry}`)),
    nextCursor: `c${index + 1}`
  }));
  await assert.rejects(many.inventory.listModels(), catalogRefusal("Codex model catalog exceeded its entry limit."));
  assert.equal(many.requests.length, 11, "the eleventh page of 100 passes the 1000-entry bound");
  const overfull = inventories(() => ({ data: [model("a"), model("b"), model("c")] }));
  await assert.rejects(overfull.inventory.listModels({ limit: 2 }), catalogRefusal("Codex model catalog exceeded its entry limit."));
});

test("the model list refuses a repeated or invalid cursor, a malformed page and more than 100 pages", async () => {
  const repeated = inventories((method, params) => ({ data: [model(params.cursor || "first")], nextCursor: params.cursor === "b" ? "a" : params.cursor ? "b" : "a" }));
  await assert.rejects(repeated.inventory.listModels(), catalogRefusal("Codex model catalog repeated a pagination cursor."));
  const invalid = inventories(() => ({ data: [], nextCursor: 7 }));
  await assert.rejects(invalid.inventory.listModels(), catalogRefusal("Codex model catalog cursor is invalid."));
  const long = inventories(() => ({ data: [], nextCursor: "c".repeat(513) }));
  await assert.rejects(long.inventory.listModels(), catalogRefusal("Codex model catalog cursor is invalid."));
  const caller = inventories(() => ({ data: [] }));
  await assert.rejects(caller.inventory.listModels({ cursor: 3 }), catalogRefusal("Codex model catalog cursor is invalid."));
  assert.deepEqual(caller.requests, [], "an invalid starting cursor is refused before Codex is asked");
  const malformed = inventories(() => ({ models: [] }));
  await assert.rejects(malformed.inventory.listModels(), catalogRefusal("Codex model catalog response did not contain a data array."));
  const entry = inventories(() => ({ data: ["gpt-5"] }));
  await assert.rejects(entry.inventory.listModels(), catalogRefusal("Codex model catalog contained an invalid entry."));
  const endless = inventories((method, params, index) => ({ data: [], nextCursor: `c${index + 1}` }));
  await assert.rejects(endless.inventory.listModels(), catalogRefusal("Codex model catalog exceeded 100 pages."));
  assert.equal(endless.requests.length, 100);
});

test("trusting a project refuses a relative path, skips a trusted worktree and writes exactly that worktree's trust", async () => {
  const untouched = inventories(() => assert.fail("no request for a relative path"));
  await assert.rejects(untouched.inventory.trustProject("worktrees/a"), {
    name: "TypeError", message: "Codex project trust requires an absolute worktree path."
  });
  const trusted = inventories(() => ({ config: { projects: { "/work/a": { trust_level: "trusted" } } } }));
  await trusted.inventory.trustProject("/work/a/");
  assert.deepEqual(trusted.requests, [{ method: "config/read", params: { cwd: "/work/a", includeLayers: false } }]);
  const fresh = inventories((method) => (method === "config/read" ? { config: { projects: { "/work/b": { trust_level: "trusted" } } } } : {}));
  await fresh.inventory.trustProject("/work/a/../a");
  assert.deepEqual(fresh.requests, [
    { method: "config/read", params: { cwd: "/work/a", includeLayers: false } },
    { method: "config/batchWrite", params: {
      edits: [{ keyPath: 'projects."/work/a".trust_level', value: "trusted", mergeStrategy: "upsert" }],
      expectedVersion: null,
      filePath: null,
      reloadUserConfig: true
    } }
  ]);
});

const thread = (id, cwd = "/source") => ({ id, cwd });

/** Thread pages served by cursor: page `n` is asked with cursor `String(n)`, archived threads are none. */
function threadPages(pages, { nextCursor = (index) => (index + 1 < pages.length ? String(index + 1) : null) } = {}) {
  return inventories((method, params) => {
    assert.equal(method, "thread/list");
    if (params.archived) return { data: [] };
    const index = params.cursor ? Number(params.cursor) : 0;
    return { data: pages[index], nextCursor: nextCursor(index) };
  });
}

const sessionRefusal = (detail) => ({ code: `${PREFIX}codex_session_thread_inventory_invalid`, message: `Codex session thread inventory ${detail}.` });
const storageRefusal = (detail) => ({ code: `${PREFIX}codex_retirement_inventory_invalid`, message: `Codex native storage thread inventory ${detail}.` });

test("a session's thread inventory lists its directory's threads sorted, and refuses a missing directory", async () => {
  const { inventory, requests } = threadPages([[thread("t-b"), thread("t-c")], [thread("t-a")]]);
  assert.deepEqual(await inventory.listAppServerThreadsForCwd({ cwd: " /source " }), { cwd: "/source", threadIds: ["t-a", "t-b", "t-c"] });
  assert.deepEqual(requests.map(({ params }) => [params.cwd, params.cursor, params.archived, params.sourceKinds]), [
    ["/source", undefined, false, ["appServer"]],
    ["/source", "1", false, ["appServer"]]
  ]);
  for (const cwd of ["", "  ", "/source\u0007"]) {
    await assert.rejects(inventory.listAppServerThreadsForCwd({ cwd }), {
      code: `${PREFIX}codex_session_thread_inventory_invalid`, message: "Codex session thread inventory requires an exact cwd."
    });
  }
  assert.equal(requests.length, 2, "a missing directory is refused before Codex is asked");
  const outside = threadPages([[thread("t-a", "/elsewhere")]]);
  await assert.rejects(outside.inventory.listAppServerThreadsForCwd({ cwd: "/source" }), sessionRefusal("listed thread t-a outside the requested directory"));
});

test("a thread inventory refuses a malformed page, more than 1000 threads, a bad or repeated cursor and more than 100 pages", async () => {
  await assert.rejects(threadPages([{ threads: [] }]).inventory.listAppServerThreadsForCwd({ cwd: "/source" }), sessionRefusal("returned a malformed page"));
  await assert.rejects(threadPages([Array.from({ length: 101 }, (_, index) => thread(`t-${index}`))]).inventory.listNativeThreadsForCwd("/source"),
    storageRefusal("returned a malformed page"));
  const pages = Array.from({ length: 11 }, (_, page) => Array.from({ length: 100 }, (_, index) => thread(`t-${page}-${index}`)));
  const full = threadPages(pages);
  await assert.rejects(full.inventory.listNativeThreadsForCwd("/source"), storageRefusal("exceeded its 1000-thread limit"));
  assert.equal(full.requests.length, 11);
  assert.deepEqual(await threadPages(pages.slice(0, 10)).inventory.listNativeThreadsForCwd("/source").then((ids) => ids.length), 1000,
    "exactly 1000 threads are listed");
  await assert.rejects(threadPages([[thread("t-a")]], { nextCursor: () => 5 }).inventory.listNativeThreadsForCwd("/source"),
    storageRefusal("returned an invalid pagination cursor"));
  await assert.rejects(threadPages([[thread("t-a")]], { nextCursor: () => "1".repeat(513) }).inventory.listNativeThreadsForCwd("/source"),
    storageRefusal("returned an invalid pagination cursor"));
  // Page 1 points back to cursor "1", which was already used.
  await assert.rejects(threadPages([[thread("t-a")], [thread("t-b")]], { nextCursor: () => "1" }).inventory.listNativeThreadsForCwd("/source"),
    storageRefusal("returned an invalid pagination cursor"));
  const endless = threadPages(Array.from({ length: 101 }, () => []), { nextCursor: (index) => String(index + 1) });
  await assert.rejects(endless.inventory.listNativeThreadsForCwd("/source"), storageRefusal("exceeded its page limit"));
  assert.equal(endless.requests.length, 100);
});
