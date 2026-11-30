import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { answer, assistantServer, eventually } from "./support/chatStreamServer.js";

// A step that streams a few words, then runs until the engine aborts its model request, as a long turn does, or
// the test ends. The server's model hears when it starts and when its request is aborted.
async function* runsUntilStopped(_body, signal, model) {
  model.started.resolve();
  signal.addEventListener("abort", () => model.stopped.resolve(), { once: true });
  yield { choices: [{ delta: { content: "Looking at your week" } }] };
  const ends = AbortSignal.any([signal, model.ending.signal]);
  await new Promise((_resolve, reject) => {
    if (ends.aborted) reject(ends.reason);
    else ends.addEventListener("abort", () => reject(ends.reason), { once: true });
  });
}

test("a browser that leaves a chat stream stops its turn on the server", async t => {
  const f = await assistantServer(t, [runsUntilStopped]);
  const leaving = new AbortController();
  const first = f.stream({ messageId: "first", input: "Plan my week" }, { signal: leaving.signal });
  await f.model.started.promise;
  await f.conversationOf(first);
  leaving.abort();
  await first.ended;
  const stopped = await Promise.race([f.model.stopped.promise.then(() => true), delay(2000).then(() => false)]);
  assert.equal(stopped, true, "The connection closing stops the turn's model request");
  await eventually(async () => (await f.turnRequests())[0]?.status === "aborted", "The turn is saved as stopped");
});

test("Stop asks the server to stop the turn while its stream stays open, and the stream ends as stopped", async t => {
  const f = await assistantServer(t, [runsUntilStopped]);
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);

  const stopped = await f.stop(conversationId);
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(stopped.body, { conversationId: String(conversationId), cancelled: true });
  const events = await first.ended;
  assert.deepEqual(events.filter(event => ["error", "done"].includes(event.type)).map(event => event.code || event.status),
    ["assistant_stream_aborted", "aborted"], "The open stream ends on its own as stopped");
  assert.deepEqual((await f.turnRequests()).map(row => row.status), ["aborted"]);
});

test("a message sent while its conversation's turn runs waits for that turn to end, then is answered", async t => {
  const f = await assistantServer(t, [runsUntilStopped, () => answer("Rest on Sunday.")]);
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);

  // Another tab, or a Stop the server has not finished, sends the next message while the turn still runs.
  const second = f.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await eventually(() => second.events.length > 0, "The second message's stream starts while it waits");
  assert.deepEqual(second.events.map(event => [event.type, event.conversationId]), [["meta", conversationId]],
    "The second message waits for the running turn, unrefused");
  assert.equal(f.model.requests.length, 1, "The model hears nothing of it yet");

  assert.equal((await f.stop(conversationId)).body.cancelled, true);
  await first.ended;
  const events = await second.ended;
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");
  assert.equal(events.some(event => event.type === "error"), false, JSON.stringify(events));
});
