import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mountAssistantRuntime } from "./support/mountAssistantRuntime.js";

/**
 * An assistant API whose chat stream names conversation "5", streams a few words and then runs until its request
 * is aborted, as a long turn does. `cancel(conversationId)` answers the server's stop route.
 * @param {(conversationId: string) => Promise<unknown>} cancel
 */
function workingApi(cancel) {
  const cancels = [];
  return {
    cancels,
    api: {
      async listConversations() { return { items: [], nextCursor: null }; },
      async streamChat(request, { signal, onEvent }) {
        onEvent({ type: "meta", messageId: request.messageId, conversationId: "5" });
        onEvent({ type: "assistant_delta", delta: "Looking at your week" });
        await new Promise((_resolve, reject) => signal.addEventListener("abort",
          () => reject(new DOMException("The request was aborted.", "AbortError")), { once: true }));
      },
      async cancelConversation(conversationId) {
        cancels.push(conversationId);
        return cancel(conversationId);
      }
    }
  };
}

async function settled(runtime) {
  for (let attempt = 0; attempt < 500 && runtime.state.isStreaming.value; attempt += 1) await delay(1);
  assert.equal(runtime.state.isStreaming.value, false, "The stopped turn ends on the client");
}

test("Stop asks the server to stop the conversation's turn, and Send stays off until the server has stopped it", async t => {
  const stopped = Promise.withResolvers();
  const { api, cancels } = workingApi(() => stopped.promise);
  const runtime = mountAssistantRuntime(t, api);
  runtime.state.input.value = "Plan my week";
  assert.equal(await runtime.actions.sendMessage(), true);

  runtime.actions.cancelStream();
  assert.deepEqual(cancels, ["5"], "Stop reaches the server, which a proxy may never tell that the stream was aborted");
  await delay(20);
  runtime.state.input.value = "And next week?";
  assert.equal(runtime.state.isStreaming.value, true, "The turn counts as running until the server has stopped it");
  assert.equal(runtime.state.canSend.value, false, "The next message waits in the composer instead of meeting the running turn");

  stopped.resolve({ cancelled: true });
  await settled(runtime);
  assert.equal(runtime.state.canSend.value, true);
  assert.equal(runtime.state.input.value, "And next week?", "The waiting draft is kept");
  assert.equal(runtime.state.messages.value.at(-1).status, "canceled");
  assert.equal(runtime.state.error.value, "");
  runtime.actions.cancelStream();
  assert.equal(cancels.length, 1, "Stop with nothing running asks nothing");
});

test("a Stop the server cannot be asked for still ends the turn on the client", async t => {
  const { api, cancels } = workingApi(() => Promise.reject(new TypeError("Failed to fetch")));
  const runtime = mountAssistantRuntime(t, api);
  runtime.state.input.value = "Plan my week";
  assert.equal(await runtime.actions.sendMessage(), true);

  runtime.actions.cancelStream();
  await settled(runtime);
  assert.deepEqual(cancels, ["5"]);
  assert.equal(runtime.state.messages.value.at(-1).status, "canceled");
  assert.equal(runtime.state.error.value, "");
});
