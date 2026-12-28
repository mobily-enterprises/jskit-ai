import assert from "node:assert/strict";
import test from "node:test";
import { answer, assistantServer, callsTool, eventually, slowDraftTool } from "./support/chatStreamServer.js";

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

// A person's Stop: its stream error keeps the code clients branch on, says who stopped the turn, and carries who and
// when as fields (the signed-in person of the Stop request, and the stop's UTC moment, which the browser shows in its
// own time zone). Its sentence holds no time.
function stoppedByAva(error, before) {
  assert.equal(error.code, "assistant_stream_aborted");
  assert.deepEqual([error.message, error.messageCode, error.messageParams], ["Stopped by Ava Moretti.", "assistant.conversation.stoppedBy",
    { name: "Ava Moretti" }]);
  const { by, name, at } = error.stopped || {};
  assert.deepEqual([by, name], ["person", "Ava Moretti"]);
  assert.ok(Date.parse(at) >= before && Date.parse(at) <= Date.now(), at);
}

// Closes a stream's request in its browser, as a closed tab or a dropped connection does, and waits until the
// server has seen it close.
async function leaves(f, leaving, opened) {
  const open = await f.connections();
  leaving.abort();
  await opened.ended;
  await eventually(async () => (await f.connections()) < open, "The server sees the browser leave");
}

test("a browser that leaves a chat stream leaves its turn running to its end, and its answer is saved for its replay", async t => {
  const tool = slowDraftTool(t);
  let draftTool = "";
  const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Draft 143 is saved.")],
    { actions: [tool.action] });
  draftTool = f.toolName("drafts.write");
  const request = { messageId: "draft", input: "Draft a reply to the vessel's agent" };
  const leaving = new AbortController();
  const first = f.stream(request, { signal: leaving.signal });
  await tool.started.promise;
  await leaves(f, leaving, first);

  tool.finish.resolve();
  await eventually(async () => (await f.turnRequests())[0]?.status === "completed", "The turn runs to its end and is saved");
  const replayed = await f.stream(request).ended;
  assert.deepEqual(replayed.map(event => event.type), ["meta", "tool_call", "tool_result", "assistant_message", "done"],
    JSON.stringify(replayed));
  assert.deepEqual([replayed[3].text, replayed[4].status], ["Draft 143 is saved.", "completed"]);
  assert.deepEqual([f.model.requests.length, tool.calls], [2, 1]);
});

test("Stop after its stream has closed still stops the server's turn, and its replay says it was stopped", async t => {
  const f = await assistantServer(t, [runsUntilStopped]);
  const request = { messageId: "first", input: "Plan my week" };
  const leaving = new AbortController();
  const first = f.stream(request, { signal: leaving.signal });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);
  await leaves(f, leaving, first);

  const before = Date.now();
  assert.equal((await f.stop(conversationId)).body.cancelled, true, "The closed stream's turn still runs until Stop");
  await f.model.stopped.promise;
  assert.deepEqual((await f.turnRequests()).map(row => row.status), ["aborted"]);
  const replayed = await f.stream(request).ended;
  assert.deepEqual([replayed.at(-2).code, replayed.at(-1).status], ["assistant_stream_aborted", "aborted"], JSON.stringify(replayed));
  stoppedByAva(replayed.at(-2), before);
  assert.deepEqual(await f.savedTurnErrors(), ["Stopped by Ava Moretti."], "The conversation's saved turn says the same");
});

test("Stop also stops a message waiting for its conversation's running turn: it never runs, and its replay says it was stopped", async t => {
  const f = await assistantServer(t, [runsUntilStopped, () => answer("Rest on Sunday.")], { whileAnswering: "wait" });
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);
  const request = { messageId: "second", conversationId, input: "And Sunday?" };
  const second = f.stream(request);
  await eventually(() => second.events.length > 0, "The second message's stream starts while it waits");

  assert.equal((await f.stop(conversationId)).body.cancelled, true);
  await first.ended;
  const events = await second.ended;
  assert.deepEqual(events.map(event => event.type), ["meta", "error", "done"], JSON.stringify(events));
  assert.deepEqual([events[1].code, events[2].status], ["assistant_stream_aborted", "aborted"]);
  assert.deepEqual((await f.turnRequests()).map(row => row.status), ["aborted", "aborted"]);
  const replayed = await f.stream(request).ended;
  assert.deepEqual(replayed.map(event => event.type), ["meta", "error", "done"], JSON.stringify(replayed));
  assert.equal(replayed[2].status, "aborted");
  assert.equal(f.model.requests.length, 1, "The model never hears the stopped message");
});

// A step that answers `text` once `released` settles, as a long turn does when it ends on its own, or the test ends.
function answersOnceReleased(released, text) {
  return async function* (_body, _signal, model) {
    model.started.resolve();
    await Promise.race([released, new Promise(resolve => model.ending.signal.addEventListener("abort", resolve, { once: true }))]);
    yield* answer(text);
  };
}

test("a turn whose stream closed during a slow tool is stopped at its time limit, and its replay says so", async t => {
  // The turn's time limit is the test's to end: its timer, and only its, is held here and run when the test says.
  const TIME_LIMIT_MS = 654_321;
  const timeLimits = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms !== TIME_LIMIT_MS) return realSetTimeout(callback, ms, ...args);
    timeLimits.push(callback);
    return realSetTimeout(() => {}, 2 ** 31 - 1).unref();
  });
  const tool = slowDraftTool(t);
  let draftTool = "";
  const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Draft 143 is saved.")],
    { actions: [tool.action], turnTimeoutMs: TIME_LIMIT_MS });
  draftTool = f.toolName("drafts.write");
  const request = { messageId: "draft", input: "Draft a reply to the vessel's agent" };
  const leaving = new AbortController();
  const first = f.stream(request, { signal: leaving.signal });
  await tool.started.promise;
  await leaves(f, leaving, first);

  assert.equal(tool.heardStop, false, "Nothing stops the turn before its time limit");
  assert.equal(timeLimits.length, 1, "The turn set its time limit");
  timeLimits[0]();
  await eventually(() => tool.heardStop, "The turn's time limit stops it, its browser gone");
  tool.finish.resolve();
  await eventually(async () => (await f.turnRequests())[0]?.status === "aborted", "The turn is saved as stopped");
  const replayed = await f.stream(request).ended;
  assert.deepEqual(replayed.slice(-2).map(event => event.type), ["error", "done"], JSON.stringify(replayed));
  assert.deepEqual([replayed.at(-2).code, replayed.at(-2).messageCode, replayed.at(-1).status],
    ["assistant_turn_time_limit", "assistant.runtime.request.timeLimit", "aborted"]);
  assert.deepEqual(await f.savedTurnErrors(), ["The conversation request exceeded its time limit."],
    "The conversation's saved turn says its time limit stopped it, naming no one");
  assert.equal(f.model.requests.length, 1, "The model never hears the stopped tool's result");
});

test("a message sent once Stop has reached the server is answered when the stopped turn ends", async t => {
  const tool = slowDraftTool(t);
  let draftTool = "";
  const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Rest on Sunday.")],
    { actions: [tool.action] });
  draftTool = f.toolName("drafts.write");
  const first = f.stream({ messageId: "first", input: "Draft a reply to the vessel's agent" });
  await tool.started.promise;
  const conversationId = await f.conversationOf(first);

  // Stop has reached the server once the running tool hears it; the tool holds the turn until it answers.
  const stopped = f.stop(conversationId);
  await eventually(() => tool.heardStop, "Stop reaches the turn's tool");
  const second = f.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await eventually(() => second.events.length > 0, "The second message's stream starts while it waits");
  assert.deepEqual(second.events.map(event => event.type), ["meta"]);
  assert.equal(f.model.requests.length, 1);

  tool.finish.resolve();
  assert.equal((await stopped).body.cancelled, true);
  assert.equal((await first.ended).at(-1).status, "aborted");
  const events = await second.ended;
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");
  assert.deepEqual((await f.turnRequests()).map(row => row.status), ["aborted", "completed"]);
});

test("Stop asks the server to stop the turn while its stream stays open, and the stream ends as stopped", async t => {
  const f = await assistantServer(t, [runsUntilStopped]);
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);

  const before = Date.now();
  const stopped = await f.stop(conversationId);
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(stopped.body, { conversationId: String(conversationId), cancelled: true });
  const events = await first.ended;
  assert.deepEqual(events.filter(event => ["error", "done"].includes(event.type)).map(event => event.code || event.status),
    ["assistant_stream_aborted", "aborted"], "The open stream ends on its own as stopped");
  stoppedByAva(events.find(event => event.type === "error"), before);
  assert.deepEqual((await f.turnRequests()).map(row => row.status), ["aborted"]);
});

test("a message sent while its conversation's turn runs waits for that turn to end, then is answered", async t => {
  const release = Promise.withResolvers();
  const f = await assistantServer(t, [answersOnceReleased(release.promise, "Your week is planned."), () => answer("Rest on Sunday.")],
    { whileAnswering: "wait" });
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);

  // Another tab sends the next message while the turn still runs.
  const second = f.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await eventually(() => second.events.length > 0, "The second message's stream starts while it waits");
  assert.deepEqual(second.events.map(event => [event.type, event.conversationId]), [["meta", conversationId]],
    "The second message waits for the running turn, unrefused");
  assert.equal(f.model.requests.length, 1, "The model hears nothing of it yet");

  release.resolve();
  assert.equal((await first.ended).at(-1).status, "completed");
  const events = await second.ended;
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");
  assert.equal(events.some(event => event.type === "error"), false, JSON.stringify(events));
});
