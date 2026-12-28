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

/** Sends one message to `api` through the mounted runtime, with the runtime's pauses and time on the test's clock. */
async function sendsOnTheTestClock(t, api) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const runtime = mountAssistantRuntime(t, api);
  runtime.state.input.value = "Plan my week";
  assert.equal(await runtime.actions.sendMessage(), true);
  return runtime;
}

test("Stop asks the server to stop the conversation's turn, and Send stays off until the server has stopped it", async t => {
  const stopped = Promise.withResolvers();
  const { api, cancels } = workingApi(() => stopped.promise);
  const runtime = mountAssistantRuntime(t, api);
  runtime.state.input.value = "Plan my week";
  assert.equal(await runtime.actions.sendMessage(), true);

  runtime.actions.cancelStream();
  assert.deepEqual(cancels, ["5"], "Stop reaches the server, which a proxy may never tell that the stream was aborted");
  // jskit-test: fixed-wait - the window in which the turn must keep counting as running, the server not yet stopped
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

test("a stop request that fails is sent again until the server answers, and the turn shows Stopping… until then", async t => {
  let failures = 2;
  const { api, cancels } = workingApi(() => (failures-- > 0 ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve({ cancelled: true })));
  const runtime = await sendsOnTheTestClock(t, api);

  runtime.actions.cancelStream();
  await settle();
  assert.deepEqual(cancels, ["5"]);
  for (const pauseMs of [250, 500]) {
    assert.equal(runtime.state.isCanceling.value, true, "Stopping… until the server answers");
    assert.equal(runtime.state.messages.value.at(-1).status, "streaming", "Not stopped until the server answers");
    t.mock.timers.tick(pauseMs);
    await settle();
  }
  await until(() => !runtime.state.isStreaming.value, "The server's answer ends the turn");
  assert.deepEqual(cancels, ["5", "5", "5"], "Sent again after a short pause, a little longer each time");
  assert.equal(runtime.state.messages.value.at(-1).status, "canceled");
  assert.equal(runtime.state.error.value, "");
});

test("a Stop that never reaches the server shows Stopping… until the turn's time limit, then says so", async t => {
  const { api, cancels } = workingApi(() => Promise.reject(new TypeError("Failed to fetch")));
  const runtime = await sendsOnTheTestClock(t, api);

  runtime.actions.cancelStream();
  for (let second = 0; second < 120 && runtime.state.isStreaming.value; second += 1) {
    await settle();
    assert.equal(runtime.state.isCanceling.value, runtime.state.isStreaming.value, "Stopping… while the turn lasts");
    t.mock.timers.tick(1000);
  }
  await until(() => !runtime.state.isStreaming.value, "The turn's time limit ends it");
  // On the test's one-second ticks: at once, after 250 ms, 500 ms and 1 s (each on the next tick), then every 2 s
  // until a pause would pass the turn's time limit: seconds 0, 1, 2, 3 and 5 to 119.
  assert.equal(cancels.length, 62, "stop requests in the turn's 120 s");
  assert.equal(runtime.state.messages.value.at(-1).status, "error");
  assert.equal(runtime.state.error.value, "The assistant could not be stopped on the server, so it stops at its time limit.");
});

test("a stop request the server refuses is not sent again, and says so", async t => {
  const refused = Object.assign(new Error("Authentication required."), { status: 401 });
  const { api, cancels } = workingApi(() => Promise.reject(refused));
  const runtime = await sendsOnTheTestClock(t, api);

  runtime.actions.cancelStream();
  await until(() => !runtime.state.isStreaming.value, "The refusal ends the turn on the client");
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(cancels, ["5"]);
  assert.match(runtime.state.error.value, /could not be stopped on the server/u);
});
