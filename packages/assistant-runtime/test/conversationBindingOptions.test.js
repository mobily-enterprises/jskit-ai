import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "@jskit-ai/shell-web/client/placement";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "@jskit-ai/shell-web/client/error";
import { mountComposable } from "../../shell-web/test/support/mountComposable.js";

// What an application hands the conversation binding, and what the binding refuses: its defaults, its options, a
// bounded task, and a factory used outside the application's setup. Also the warning an accepted message's attachments
// give when their owner cannot clear them from the composer.

// The composable's packages also export Vue components, which render nothing here.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".vue")) return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: "export default { render: () => null };" };
  }
});
let configureAssistantConversations;
let useAssistantConversationFactory;
try {
  ({ configureAssistantConversations, useAssistantConversationFactory } =
    await import("../src/client/composables/useAssistantConversation.js"));
} finally {
  hooks.deregister();
}

const APP_CONFIG_KEY = "__JSKIT_CLIENT_APP_CONFIG__";
const placementRuntime = Object.freeze({
  getContext: () => ({ user: { id: "7" } }), setContext: () => ({ user: { id: "7" } }), subscribe: () => () => {},
  getPlacements: () => [], getRevision: () => 0, replacePlacements() {}, replacePlacementTopology() {}
});

/** Polls `check` until it holds, failing with `message` after two seconds. */
async function until(check, message) {
  for (const deadline = Date.now() + 2_000; !check();) {
    assert.ok(Date.now() < deadline, message);
    await delay(1);
  }
}

/** A socket whose subscriptions answer with `state`. */
function answeringSocket(state) {
  const socket = {
    connected: true,
    on() {},
    off() {},
    timeout() { return socket; },
    emit(name, _input, acknowledge) {
      if (name === "assistant.conversation.subscribe") acknowledge(null, { ok: true, streamEpoch: "epoch", state });
    }
  };
  return socket;
}

/**
 * The conversation factory of a mounted application of the home surface, for the signed-in user "7", given `options`.
 * `reports` holds what the shell's error runtime was asked to show.
 */
function mountFactory(t, options = {}, { placement = placementRuntime } = {}) {
  globalThis[APP_CONFIG_KEY] = {
    surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
    assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } }
  };
  t.after(() => { delete globalThis[APP_CONFIG_KEY]; });
  const reports = [];
  const errors = { report(report) { reports.push(report); return {}; }, dismiss() {} };
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  const provide = [[SHELL_WEB_ERROR_RUNTIME_KEY, errors], ...placement ? [[SHELL_WEB_PLACEMENT_RUNTIME_KEY, placement]] : []];
  // A refusal in setup is the test's to assert, not Vue's to log.
  const { app, result } = mountComposable(() => {
    try { return { acquire: useAssistantConversationFactory({ surfaceId: "home", ...options }) }; }
    catch (failure) { return { failure }; }
  }, { plugins: [router], provide });
  let mounted = true;
  t.after(() => { if (mounted) app.unmount(); });
  return { ...result, reports, unmount() { mounted = false; app.unmount(); } };
}

test("conversation defaults need a Vue application, a request function and a known clearDraftOn", () => {
  const app = { provide() {} };
  assert.throws(() => configureAssistantConversations({}), { name: "TypeError", message: "Conversation defaults require a Vue application." });
  assert.throws(() => configureAssistantConversations(app, { request: "/api" }),
    { name: "TypeError", message: "Conversation request must be a function." });
  assert.throws(() => configureAssistantConversations(app, { clearDraftOn: "sent" }),
    { name: "TypeError", message: "clearDraftOn must be dispatch or accepted." });
});

test("a binding refuses options of the wrong kind", t => {
  const { acquire } = mountFactory(t, { socket: answeringSocket({}) });
  for (const [options, message] of [
    [{ clearDraftOn: "sent" }, "clearDraftOn must be dispatch or accepted."],
    [{ queueWhileSending: "yes" }, "queueWhileSending must be a boolean."],
    [{ deferWhileWorking: "yes" }, "deferWhileWorking must be a boolean."],
    [{ admitWhileWorking: 1 }, "admitWhileWorking must be a boolean."],
    [{ admitWhileWorking: () => "yes" }, "admitWhileWorking must return a boolean."],
    [{ deferWhileWorking: true, admitWhileWorking: true }, "Choose either admitWhileWorking or deferWhileWorking."],
    [{ draftWhileLoading: "yes" }, "draftWhileLoading must be a boolean."],
    [{ application: { name: "tasks" } }, "application must be a factory."]
  ]) {
    assert.throws(() => acquire(options), { name: "TypeError", message }, JSON.stringify(Object.keys(options)));
  }
});

test("a conversation factory is acquired in the application's setup, with its placement runtime, and ends with it", t => {
  const { acquire, unmount } = mountFactory(t, { socket: answeringSocket({}) });
  unmount();
  assert.throws(() => acquire({ conversationId: "chat:1" }), { message: "The conversation factory's application scope has ended." });
  assert.throws(() => useAssistantConversationFactory({ socket: answeringSocket({}) }),
    { message: "Conversation binding must be acquired from the application setup." });
  assert.equal(mountFactory(t, { socket: answeringSocket({}) }, { placement: null }).failure?.message,
    "Conversation binding requires the application's placement runtime.");
});

/** A bounded task whose command answers each run when the test resolves it. */
function boundedTask(overrides = {}) {
  const runs = [];
  const results = [];
  const scope = ref("vessel-1");
  const running = ref(false);
  return {
    runs, results, scope,
    task: {
      command: { isRunning: running, run(request) {
        const answer = Promise.withResolvers();
        runs.push({ request, answer });
        return answer.promise;
      } },
      endpoint: "/api/tasks/summary",
      scope,
      input: messages => ({ messages: messages.map(message => message.content) }),
      result: response => ({ role: "assistant", content: response.summary }),
      onResult: (response, submitted) => results.push({ response, submitted }),
      ...overrides
    }
  };
}

test("a bounded task needs its command, mappings, endpoint, scope and onResult", t => {
  const { acquire } = mountFactory(t, { socket: answeringSocket({}) });
  const { task } = boundedTask();
  for (const [overrides, message] of [
    [{ command: { run() {} } }, "boundedTask requires its command and input/result mappings."],
    [{ input: null }, "boundedTask requires its command and input/result mappings."],
    [{ result: "summary" }, "boundedTask requires its command and input/result mappings."],
    [{ endpoint: undefined }, "boundedTask requires its endpoint and application scope."],
    [{ scope: undefined }, "boundedTask requires its endpoint and application scope."],
    [{ onResult: "show" }, "boundedTask.onResult must be a function."]
  ]) {
    assert.throws(() => acquire({ boundedTask: { ...task, ...overrides } }), { name: "TypeError", message });
  }
});

test("a bounded task sends its history to its command, shows the result, and drops one whose scope changed", async t => {
  const { acquire } = mountFactory(t, { socket: answeringSocket({}) });
  const { task, runs, results, scope } = boundedTask();
  const binding = acquire({ boundedTask: task, data: { vessel: "vessel-1" } });
  const runtime = binding.runtime.value;

  runtime.draft.value = "  Summarise the voyage  ";
  const first = runtime.submit();
  assert.equal(runtime.draft.value, "", "Send clears the draft");
  assert.deepEqual(runs[0].request, { path: "/api/tasks/summary", payload: { messages: ["Summarise the voyage"] } });
  runs[0].answer.resolve({ summary: "Three ports in five days." });
  await first;
  assert.deepEqual(runtime.messages.value, [
    { vessel: "vessel-1", content: "Summarise the voyage", role: "user" },
    { role: "assistant", content: "Three ports in five days." }
  ]);
  assert.deepEqual(results, [{ response: { summary: "Three ports in five days." },
    submitted: { message: runtime.messages.value[0], scope: "vessel-1" } }]);
  assert.deepEqual(binding.adapter.value.conversation.turns.map(turn => [turn.user?.text, turn.assistant?.text]),
    [["Summarise the voyage", "Three ports in five days."]]);

  runtime.draft.value = "And the cargo?";
  const second = runtime.submit();
  scope.value = "vessel-2";
  runs[1].answer.resolve({ summary: "Grain for vessel 1." });
  await second;
  assert.equal(runtime.messages.value.length, 3, "the answer for the earlier scope is dropped");
  assert.equal(results.length, 1, "onResult hears only results of the current scope");
});

test("an accepted message's attachments its owner cannot clear give a warning, never a conversation error", async t => {
  const state = { id: "chat:1", segmentId: "segment-1", status: "ready", conversationLog: [],
    capabilities: { steering: false, attachments: true } };
  const sent = [];
  const api = {
    async readConversation() { return state; },
    async sendConversationMessage(_id, request) {
      sent.push(request);
      return { status: "accepted", messageId: request.messageId, turnId: request.messageId };
    }
  };
  const owner = { attachments: [{ attachmentId: "file-1" }], canSubmit: true,
    clearAttachments() { throw new Error(""); } };
  const { acquire, reports } = mountFactory(t, { socket: answeringSocket(state), api, actorKey: "7" });
  const binding = acquire({ conversationId: "chat:1", attachments: owner });
  await until(() => binding.runtime.value?.available.value, "the conversation never loaded");

  binding.runtime.value.draft.value = "Here is the manifest";
  const result = await binding.adapter.value.actions.submit({ attachments: [{ attachmentId: "file-1", name: "manifest.pdf" }] });
  assert.equal(result.status, "accepted");
  assert.deepEqual(sent.map(request => request.attachmentIds), [["file-1"]]);
  assert.deepEqual(reports.map(report => [report.severity, report.message]),
    [["warning", "Accepted attachments could not be cleared from the composer."]]);
  assert.equal(binding.error.value, "", "the conversation shows no error");
});
