import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createMemoryHistory, createRouter } from "vue-router";
import { REALTIME_SOCKET_KEY } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "@jskit-ai/shell-web/client/placement";
import { mountComposable } from "../../shell-web/test/support/mountComposable.js";

// The composable's packages also export Vue components, which render nothing here.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".vue")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default { render: () => null };" };
  }
});
let useAssistantMemory;
try {
  ({ useAssistantMemory } = await import("../src/client/composables/useAssistantMemory.js"));
} finally {
  hooks.deregister();
}

// The memory dialog's state: it reads the note, saves the draft against the revision read, and when someone else
// saved first keeps the person's draft, says so, and lets Save replace theirs or Discard show theirs.

const APP_CONFIG_KEY = "__JSKIT_CLIENT_APP_CONFIG__";
const placementRuntime = Object.freeze({
  getContext: () => ({ user: { id: "1" } }), setContext: () => ({ user: { id: "1" } }), subscribe: () => () => {},
  getPlacements: () => [], getRevision: () => 0, replacePlacements() {}, replacePlacementTopology() {}
});

function staleRefusal() {
  return Object.assign(new Error("The assistant memory changed since it was read. Read it again and rewrite it from there."),
    { status: 409, code: "assistant.memory.stale", params: { revision: 2 } });
}

/**
 * The composable on the "assistant" surface of the workspace "team", over a server the test answers: `answers` in
 * order. `workspace: false` puts it on a surface without a workspace; `socket` is the realtime socket the
 * application provides, and `open` whether the dialog is open. `answered()` resolves once every request the composable
 * sent is answered and the composable has applied the answers.
 */
function mountMemory(t, answers, { workspace = true, socket = null, open = true } = {}) {
  globalThis[APP_CONFIG_KEY] = workspace ? {
    surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: true } },
    assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "workspace" } }
  } : {
    surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: false } },
    assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "global" } }
  };
  t.after(() => { delete globalThis[APP_CONFIG_KEY]; });
  const calls = [];
  const replies = [];
  async function answer(url, options) {
    calls.push({ url, method: options.method, body: options.body });
    const next = answers.shift();
    assert.ok(next, `An answer for ${options.method} ${url}`);
    if (next instanceof Error) throw next;
    return next;
  }
  function request(url, options) {
    const reply = answer(url, options);
    replies.push(reply);
    return reply;
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  const { app, result } = mountComposable(() => useAssistantMemory({ surfaceId: "assistant", request, open: () => open }), {
    plugins: [router],
    provide: [[SHELL_WEB_PLACEMENT_RUNTIME_KEY, placementRuntime],
      ["jskit.workspaces.web.scope-support", { available: workspace, readRouteScope: () => ({ workspaceSlug: workspace ? "team" : "" }) }],
      ...(socket ? [[REALTIME_SOCKET_KEY, socket]] : [])]
  });
  t.after(() => app.unmount());
  async function answered() {
    await Promise.allSettled(replies);
    // What the composable does with an answer runs as promises, all settled by the event loop's next turn.
    await new Promise(resolve => setImmediate(resolve));
  }
  return { memory: result, calls, answered };
}

const note = (revision, text, updatedByName) => ({ revision, text, updatedAt: "2026-12-07T10:00:00.000Z", updatedByUserId: "2", updatedByName });

test("a save names the revision read; when someone saved first the draft stays, and Save then replaces their note", async t => {
  const { memory, calls } = mountMemory(t, [
    note(1, "Ship on Fridays.", "Ava Moretti"),
    staleRefusal(),
    note(2, "Ship on Mondays.", "Ben Okafor"),
    note(3, "Ship on Thursdays.", "Ava Moretti")
  ]);
  assert.equal(memory.available.value, true);
  await memory.load();
  assert.equal(calls[0].url, "/api/w/team/assistant/assistant/memory");
  assert.equal(memory.draft.value, "Ship on Fridays.");

  memory.draft.value = "Ship on Thursdays.";
  assert.equal(await memory.save(), false, "Ben saved first");
  assert.deepEqual(calls[1].body, { expectedRevision: 1, text: "Ship on Thursdays." });
  assert.equal(memory.draft.value, "Ship on Thursdays.", "The person's edit is kept");
  assert.equal(memory.conflict.value.updatedByName, "Ben Okafor", "The dialog says who saved first");
  assert.equal(memory.error.value, "");

  assert.equal(await memory.save(), true);
  assert.deepEqual(calls[3].body, { expectedRevision: 2, text: "Ship on Thursdays." }, "Save replaces Ben's note");
  assert.equal(memory.conflict.value, null);
  assert.equal(memory.memory.value.revision, 3);
});

test("Discard shows the note someone else saved, and a save sent again after it was written counts as saved", async t => {
  const { memory } = mountMemory(t, [
    note(1, "First.", "Ava Moretti"),
    staleRefusal(),
    note(2, "Ben's.", "Ben Okafor"),
    staleRefusal(),
    note(3, "Mine.", "Ava Moretti")
  ]);
  await memory.load();
  memory.draft.value = "Mine.";
  assert.equal(await memory.save(), false);
  memory.discard();
  assert.equal(memory.draft.value, "Ben's.");
  assert.equal(memory.conflict.value, null);

  memory.draft.value = "Mine.";
  assert.equal(await memory.save(), true, "The note already is the draft: the earlier save was written");
  assert.equal(memory.conflict.value, null);
});

test("any other refusal is shown, and the draft is kept", async t => {
  const { memory } = mountMemory(t, [
    note(1, "First.", "Ava Moretti"),
    Object.assign(new Error("Workspace not found."), { status: 404, code: "workspaces.workspace.notFound" })
  ]);
  await memory.load();
  memory.draft.value = "Changed.";
  assert.equal(await memory.save(), false);
  assert.equal(memory.error.value, "Workspace not found.");
  assert.equal(memory.draft.value, "Changed.");
});

/** A realtime socket the test sends events through, as the realtime runtime's: it hands each event to its listener. */
function createSocket() {
  const handlers = new Map();
  return {
    active: true, connected: true, connect() {}, disconnect() {}, emit() {}, timeout() { return this; }, onAny() {}, offAny() {},
    on(event, handler) { handlers.set(event, handler); },
    off(event) { handlers.delete(event); },
    send(event, payload) { handlers.get(event)?.(payload); }
  };
}

test("while the dialog is open, a change notice reads the note again: an untouched draft shows it, an edited one keeps the edit", async t => {
  const socket = createSocket();
  const { memory, calls, answered } = mountMemory(t, [
    note(1, "First.", "Ava Moretti"),
    note(2, "Ben's.", "Ben Okafor"),
    note(3, "Cleo's.", "Cleo Park")
  ], { socket });
  await memory.load();
  socket.send("assistant.memory.changed", { revision: 1 });
  await answered();
  assert.equal(calls.length, 1, "A notice of the revision already read reads nothing");

  socket.send("assistant.memory.changed", { revision: 2 });
  await answered();
  assert.equal(calls.length, 2, "A newer revision is read");
  assert.equal(memory.draft.value, "Ben's.", "An untouched draft shows the new note");
  assert.equal(memory.memory.value.revision, 2);
  assert.equal(memory.conflict.value, null);

  memory.draft.value = "Mine.";
  socket.send("assistant.memory.changed", { revision: 3 });
  await answered();
  assert.equal(memory.draft.value, "Mine.", "The person's edit is kept");
  assert.equal(memory.conflict.value.updatedByName, "Cleo Park", "and the dialog says someone else saved");
  assert.equal(memory.memory.value.revision, 3, "Save then replaces the newest note");
});

test("a closed dialog follows no change notices", async t => {
  const socket = createSocket();
  const { calls, answered } = mountMemory(t, [], { socket, open: false });
  socket.send("assistant.memory.changed", { revision: 4 });
  await answered();
  assert.deepEqual(calls, []);
});

test("on a surface without a workspace the memory sends nothing and says it needs a workspace", async t => {
  const { memory, calls } = mountMemory(t, [], { workspace: false });
  assert.equal(memory.available.value, false);
  await memory.load();
  memory.draft.value = "Anything.";
  assert.equal(await memory.save(), false);
  assert.deepEqual(calls, [], "No request goes to an empty URL");
  assert.equal(memory.error.value, "The assistant memory belongs to a workspace. Open this assistant in a workspace to use it.");
});
