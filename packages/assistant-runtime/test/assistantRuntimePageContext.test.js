import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mountAssistantRuntime } from "./support/mountAssistantRuntime.js";

// One mounted assistant runtime over an API that records each chat request and answers it at once.
function mountRuntime(t, options = {}) {
  const requests = [];
  const api = {
    async listConversations() { return { items: [], nextCursor: null }; },
    async streamChat(request, { onEvent }) {
      requests.push(JSON.parse(JSON.stringify(request)));
      onEvent({ type: "meta", messageId: request.messageId, conversationId: "5" });
      onEvent({ type: "assistant_message", text: "Answer." });
      onEvent({ type: "done", messageId: request.messageId, status: "completed" });
    }
  };
  return { runtime: mountAssistantRuntime(t, api, options), requests };
}

async function send(runtime, text) {
  runtime.state.input.value = text;
  assert.equal(await runtime.actions.sendMessage(), true, `"${text}" is sent`);
  for (let attempt = 0; attempt < 200 && runtime.state.isStreaming.value; attempt += 1) await delay(1);
  assert.equal(runtime.state.isStreaming.value, false, `"${text}" is answered`);
}

test("a page context function is read as each message is sent, so each message carries the page open at that moment", async t => {
  let page = { path: "/jobs/42", title: "Job 42", records: [{ type: "job", id: "42", label: "Job 42" }] };
  const reads = [];
  const { runtime, requests } = mountRuntime(t, { pageContext: () => { reads.push(page.path); return page; } });
  assert.deepEqual(reads, [], "Nothing reads the page before a message is sent");

  await send(runtime, "What's this job's vessel?");
  page = { path: "/jobs/7", title: "Job 7" };
  await send(runtime, "And this one?");

  assert.deepEqual(reads, ["/jobs/42", "/jobs/7"], "One read a message, as it is sent");
  assert.deepEqual(requests.map(request => request.pageContext), [
    { path: "/jobs/42", title: "Job 42", records: [{ type: "job", id: "42", label: "Job 42" }] },
    { path: "/jobs/7", title: "Job 7" }
  ]);
});

test("two assistants on two pages each send their own page, and one given none sends no page context", async t => {
  const left = mountRuntime(t, { pageContext: { path: "/jobs/1", title: "Job 1" } });
  const right = mountRuntime(t, { pageContext: () => ({ path: "/jobs/2", title: "Job 2" }) });
  const plain = mountRuntime(t);
  await send(left.runtime, "Left question");
  await send(right.runtime, "Right question");
  await send(plain.runtime, "Plain question");
  assert.deepEqual(left.requests.map(request => request.pageContext), [{ path: "/jobs/1", title: "Job 1" }]);
  assert.deepEqual(right.requests.map(request => request.pageContext), [{ path: "/jobs/2", title: "Job 2" }]);
  assert.equal(Object.hasOwn(plain.requests[0], "pageContext"), false, "Without the option a message is sent as before");
});
