import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createMemoryHistory, createRouter } from "vue-router";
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

/** The composable on the "assistant" surface of the workspace "team", over a server the test answers: `answers` in order. */
function mountMemory(t, answers) {
  globalThis[APP_CONFIG_KEY] = {
    surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: true } },
    assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "workspace" } }
  };
  t.after(() => { delete globalThis[APP_CONFIG_KEY]; });
  const calls = [];
  async function request(url, options) {
    calls.push({ url, method: options.method, body: options.body });
    const answer = answers.shift();
    assert.ok(answer, `An answer for ${options.method} ${url}`);
    if (answer instanceof Error) throw answer;
    return answer;
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  const { app, result } = mountComposable(() => useAssistantMemory({ surfaceId: "assistant", request }), {
    plugins: [router],
    provide: [[SHELL_WEB_PLACEMENT_RUNTIME_KEY, placementRuntime],
      ["jskit.workspaces.web.scope-support", { available: true, readRouteScope: () => ({ workspaceSlug: "team" }) }]]
  });
  t.after(() => app.unmount());
  return { memory: result, calls };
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
