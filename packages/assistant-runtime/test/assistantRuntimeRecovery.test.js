import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantApi } from "../../assistant-core/src/client/lib/assistantApi.js";
import { mountAssistantRuntime } from "./support/mountAssistantRuntime.js";

const DRAFT_TOOL = "feature_inbox_messages_draft";
const CHECK_TOOL = "feature_inbox_drafts_check";

/**
 * The surface's assistant API over a chat stream transport that answers each request with the next of `streams`
 * (each a function of the stream's onEvent and signal), and `stillRuns` once they are spent. `requests` holds each
 * stream request's body.
 * @param {Array<(onEvent: (event: object) => void, signal: AbortSignal) => Promise<void>>} streams
 */
function scriptedApi(streams) {
  const requests = [];
  const cancels = [];
  async function requestStream(_url, options, handlers) {
    options.signal.throwIfAborted();
    requests.push(structuredClone(options.body));
    await (streams.shift() || stillRuns)(handlers.onEvent, options.signal);
  }
  async function request(url) {
    if (url.endsWith("/cancel")) cancels.push(url);
    return { items: [], nextCursor: null, cancelled: true };
  }
  return { requests, cancels, api: createAssistantApi({ request, requestStream, resolveBasePath: () => "/api/assistant/home" }) };
}

// The turn starts, its draft tool runs, and the connection drops before the turn's end, as a proxy's idle timeout
// cut it: the browser's read fails with fetch's own error.
async function dropsDuringTheTool(onEvent) {
  onEvent({ type: "meta", messageId: "m", conversationId: "5" });
  onEvent({ type: "assistant_delta", delta: "Drafting the reply" });
  onEvent({ type: "tool_call", toolCallId: "call-1", name: DRAFT_TOOL, arguments: "{}" });
  throw new TypeError("network error");
}

// The server's answer while the turn still runs.
async function stillRuns(onEvent) {
  onEvent({ type: "meta", messageId: "m", conversationId: "5" });
  onEvent({ type: "error", code: "assistant_request_unconfirmed", message: "This message was already submitted.",
    messageCode: "assistant.runtime.request.unconfirmed", messageParams: {} });
  onEvent({ type: "done", messageId: "m", status: "unconfirmed" });
}

// The server's replay of the finished turn.
async function finished(onEvent) {
  onEvent({ type: "meta", messageId: "m", conversationId: "5" });
  for (const [toolCallId, name] of [["call-1", DRAFT_TOOL], ["call-2", CHECK_TOOL]]) {
    onEvent({ type: "tool_call", toolCallId, name, arguments: "" });
    onEvent({ type: "tool_result", toolCallId, name, ok: true });
  }
  onEvent({ type: "assistant_message", text: "I drafted a reply: draft 143." });
  onEvent({ type: "done", messageId: "m", status: "completed", storedMessageIds: { user: "41", assistant: "44" } });
}

/** Settles once `signal` aborts, rejecting with its reason, as a stream's read does. */
function untilAborted(signal) {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

// A turn that streams its first words, then works on until its stream is aborted.
async function streamsUntilAborted(onEvent, signal) {
  onEvent({ type: "meta", messageId: "m", conversationId: "5" });
  onEvent({ type: "assistant_delta", delta: "Drafting the reply" });
  await untilAborted(signal);
}

/** Lets every promise chain the last step started run out, without the test's clock. */
function settle() {
  return new Promise(resolve => setImmediate(resolve));
}

/** Waits, without the test's clock, until `check()` holds. */
async function until(check, message) {
  for (let turn = 0; turn < 2000; turn += 1) {
    if (check()) return;
    await settle();
  }
  assert.fail(message);
}

/** Sends one message through the mounted runtime, with the runtime's pauses on the test's clock. */
async function sendsMessage(t, streams) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scripted = scriptedApi(streams);
  const runtime = mountAssistantRuntime(t, scripted.api);
  runtime.state.input.value = "Draft a reply to the vessel's agent";
  assert.equal(await runtime.actions.sendMessage(), true);
  return { ...scripted, runtime };
}

test("a stream that drops before its end while the server's turn finishes: the browser reads the turn again and shows its stored answer", async t => {
  const { runtime, requests } = await sendsMessage(t, [dropsDuringTheTool, stillRuns, finished]);
  await until(() => requests.length === 2, "The dropped stream's turn is read again at once");
  assert.equal(runtime.state.isStreaming.value, true, "While the turn still runs on the server it runs here too");
  assert.equal(runtime.state.error.value, "", "A dropped stream is no error");
  await settle();
  t.mock.timers.tick(1000);
  await until(() => !runtime.state.isStreaming.value, "The turn ends once the server has its outcome");

  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1], requests[0], "Each read sends the same request, which the server never runs twice");
  assert.deepEqual(requests[2], requests[0]);
  assert.equal(runtime.state.error.value, "");
  const [question, reply] = runtime.state.messages.value;
  assert.deepEqual([question.storedId, reply.storedId], ["41", "44"]);
  assert.deepEqual([reply.text, reply.status], ["I drafted a reply: draft 143.", "done"]);
  assert.deepEqual(runtime.state.pendingToolEvents.value.map(tool => [tool.name, tool.status]),
    [[DRAFT_TOOL, "done"], [CHECK_TOOL, "done"]], "The tools the stream showed, and the one it missed, end as the server says");
});

test("a failure the server reports still shows as an error, and nothing is read again", async t => {
  const { runtime, requests } = await sendsMessage(t, [async onEvent => {
    onEvent({ type: "meta", messageId: "m", conversationId: "5" });
    onEvent({ type: "error", code: "assistant_stream_failed", message: "The drafting service is unavailable.", status: 502 });
    onEvent({ type: "done", messageId: "m", status: "failed" });
  }]);
  await until(() => !runtime.state.isStreaming.value, "The failed turn ends");
  assert.equal(requests.length, 1);
  assert.equal(runtime.state.error.value, "The drafting service is unavailable.");
  assert.equal(runtime.state.messages.value.at(-1).status, "error");
});

test("a turn that completes without any assistant text fails, saying the assistant returned no output", async t => {
  const { runtime, requests } = await sendsMessage(t, [async onEvent => {
    onEvent({ type: "meta", messageId: "m", conversationId: "5" });
    onEvent({ type: "done", messageId: "m", status: "completed", storedMessageIds: { user: "41", assistant: "44" } });
  }]);
  await until(() => !runtime.state.isStreaming.value, "The empty turn ends");
  assert.equal(requests.length, 1);
  assert.equal(runtime.state.error.value, "Assistant returned no output.");
  const reply = runtime.state.messages.value.at(-1);
  assert.deepEqual([reply.status, reply.error], ["error", "Assistant returned no output."]);
});

test("a failure the server reports after the stream dropped shows as an error", async t => {
  const { runtime, requests } = await sendsMessage(t, [dropsDuringTheTool, async onEvent => {
    onEvent({ type: "meta", messageId: "m", conversationId: "5" });
    onEvent({ type: "error", code: "assistant_stream_failed", message: "The drafting service is unavailable.", status: 502 });
    onEvent({ type: "done", messageId: "m", status: "failed" });
  }]);
  await until(() => !runtime.state.isStreaming.value, "The failed turn ends");
  assert.equal(requests.length, 2);
  assert.equal(runtime.state.error.value, "The drafting service is unavailable.");
  const reply = runtime.state.messages.value.at(-1);
  assert.deepEqual([reply.status, reply.error], ["error", "The drafting service is unavailable."]);
});

test("a dropped turn the server never settles ends at the turn's time limit, which asks the server to stop it", async t => {
  const { runtime, requests, cancels } = await sendsMessage(t, [dropsDuringTheTool]);
  for (let second = 0; second < 120 && runtime.state.isStreaming.value; second += 1) {
    await settle();
    t.mock.timers.tick(1000);
  }
  await until(() => !runtime.state.isStreaming.value, "The turn's time limit ends it");
  // The dropped stream, then reads at once, after 1, 2 and 4 s, then every 5 s until the time limit: seconds 0, 0, 1,
  // 3, 7 and 12 to 117.
  assert.equal(requests.length, 27, "reads in the turn's 120 s");
  assert.match(runtime.state.error.value, /connection to the assistant dropped/u);
  assert.equal(runtime.state.messages.value.at(-1).status, "error");
  assert.equal(cancels.length, 1, "A closed stream no longer stops the server's turn: the time limit asks for it");
  assert.match(cancels[0], /\/conversations\/5\/cancel$/u);
});

test("a turn still streaming at its time limit asks the server to stop it, and ends as canceled", async t => {
  const { runtime, cancels } = await sendsMessage(t, [streamsUntilAborted]);
  await settle();
  t.mock.timers.tick(120_000);
  await until(() => !runtime.state.isStreaming.value, "The turn's time limit ends it");
  assert.equal(cancels.length, 1, "The time limit stops the server's turn as Stop does");
  assert.match(cancels[0], /\/conversations\/5\/cancel$/u);
  assert.equal(runtime.state.messages.value.at(-1).status, "canceled");
});

test("Stop before the server names the turn's conversation waits for it, then asks the server to stop the turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const accepts = Promise.withResolvers();
  const scripted = scriptedApi([async (onEvent, signal) => {
    await Promise.race([accepts.promise, untilAborted(signal)]);
    await streamsUntilAborted(onEvent, signal);
  }]);
  const runtime = mountAssistantRuntime(t, scripted.api);
  runtime.state.input.value = "Draft a reply to the vessel's agent";
  const sending = runtime.actions.sendMessage();
  await until(() => scripted.requests.length === 1, "The message is sent");
  runtime.actions.cancelStream();
  await settle();
  assert.equal(scripted.cancels.length, 0, "Until the server names the turn, a stop request could reach it before the turn");

  accepts.resolve();
  assert.equal(await sending, true, "The server accepted the message");
  await until(() => !runtime.state.isStreaming.value, "Stop ends the turn");
  assert.equal(scripted.cancels.length, 1, "Stop reaches the server once it has named the turn's conversation");
  assert.match(scripted.cancels[0], /\/conversations\/5\/cancel$/u);
  assert.equal(runtime.state.messages.value.at(-1).status, "canceled");
  assert.equal(runtime.state.error.value, "");
});

test("Stop while a dropped turn is read again stops it, and reads nothing more", async t => {
  const { runtime, requests, cancels } = await sendsMessage(t, [dropsDuringTheTool, stillRuns]);
  await until(() => requests.length === 2, "The dropped stream's turn is read again");
  await settle();
  runtime.actions.cancelStream();
  await until(() => !runtime.state.isStreaming.value, "Stop ends the turn");
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(cancels.length, 1, "Stop asks the server to stop the turn");
  assert.equal(runtime.state.messages.value.at(-1).status, "canceled");
  assert.equal(runtime.state.error.value, "");
});
