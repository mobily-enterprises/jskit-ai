import assert from "node:assert/strict";
import test from "node:test";
import { answer, assistantServer, callsTool, eventually, slowDraftTool } from "./support/chatStreamServer.js";

// The route's heartbeat interval.
const HEARTBEAT_MS = 15_000;

test("a chat stream sends a heartbeat every 15 s while a slow tool runs, and none once its turn has ended", async t => {
  // The heartbeat's clock is the test's; every other timer runs as it does.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const intervals = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  try {
    const tool = slowDraftTool(t);
    let draftTool = "";
    const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Draft 143 is saved.")],
      { actions: [tool.action] });
    draftTool = f.toolName("drafts.write");

    const opened = f.stream({ messageId: "draft", input: "Draft a reply to the vessel's agent" });
    await tool.started.promise;
    // The tool's 71 s, during which nothing else is streamed: a proxy's 60 s idle timeout never passes without a line.
    for (const beat of [1, 2, 3, 4]) {
      t.mock.timers.tick(HEARTBEAT_MS);
      await eventually(() => opened.heartbeats() === beat, `Heartbeat ${beat} reaches the browser ${beat * 15} s into the tool`);
    }
    t.mock.timers.tick(11_000);
    tool.finish.resolve();

    const events = await opened.ended;
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
    assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Draft 143 is saved.");
    assert.equal(events.some(event => event.type === "heartbeat"), false, "A heartbeat is no event: every NDJSON reader skips it");
    assert.equal(opened.heartbeats(), 4);
    assert.equal(tool.calls, 1);

    const heartbeats = intervals.mock.calls.filter(call => call.arguments[1] === HEARTBEAT_MS);
    assert.equal(heartbeats.length, 1, "One heartbeat per stream");
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === heartbeats[0].result), "The stream's end clears its heartbeat");
  } finally {
    intervals.mock.restore();
    cleared.mock.restore();
  }
});

test("a turn that fails stops its stream's heartbeat too", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const intervals = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  try {
    const f = await assistantServer(t, [async function* fails() {
      yield { choices: [{ delta: { content: "Drafting" } }] };
      throw new Error("The model's service is down.");
    }]);
    const events = await f.stream({ messageId: "draft", input: "Draft a reply" }).ended;
    assert.deepEqual(events.filter(event => event.type === "done").map(event => event.status), ["failed"], JSON.stringify(events));

    const heartbeats = intervals.mock.calls.filter(call => call.arguments[1] === HEARTBEAT_MS);
    assert.equal(heartbeats.length, 1);
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === heartbeats[0].result), "The failed stream's end clears its heartbeat");
  } finally {
    intervals.mock.restore();
    cleared.mock.restore();
  }
});

test("a message waiting for its conversation's running turn starts its stream at once, gets a heartbeat every 15 s, and a replay meanwhile says it still runs", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const intervals = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  try {
    const tool = slowDraftTool(t);
    let draftTool = "";
    const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Draft 143 is saved."),
      () => answer("Sent to the agent.")], { actions: [tool.action], whileAnswering: "wait" });
    draftTool = f.toolName("drafts.write");
    const first = f.stream({ messageId: "draft", input: "Draft a reply to the vessel's agent" });
    await tool.started.promise;
    const conversationId = await f.conversationOf(first);

    // Another tab sends the next message while the draft's tool runs: it waits for that turn with its stream open.
    const request = { messageId: "send", conversationId, input: "Send it" };
    const waiting = f.stream(request);
    await eventually(() => waiting.events.length > 0, "The waiting message's stream starts at once");
    assert.deepEqual(waiting.events.map(event => [event.type, event.conversationId]), [["meta", conversationId]]);
    assert.equal(f.model.requests.length, 1, "The model hears nothing of it yet");

    // A browser that lost the waiting message's stream reads it again: the turn is known, and still to end.
    const replayed = await f.stream(request).ended;
    assert.deepEqual(replayed.map(event => event.type), ["meta", "error", "done"], JSON.stringify(replayed));
    assert.deepEqual([replayed[0].conversationId, replayed[1].code, replayed[2].status],
      [conversationId, "assistant_request_unconfirmed", "unconfirmed"]);

    for (const beat of [1, 2, 3, 4]) {
      t.mock.timers.tick(HEARTBEAT_MS);
      await eventually(() => waiting.heartbeats() === beat && first.heartbeats() === beat,
        `Heartbeat ${beat} reaches both browsers ${beat * 15} s into the first turn's tool`);
    }
    tool.finish.resolve();
    assert.equal((await first.ended).at(-1).status, "completed");
    const events = await waiting.ended;
    assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
    assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Sent to the agent.");
    assert.equal(waiting.heartbeats(), 4);

    const heartbeats = intervals.mock.calls.filter(call => call.arguments[1] === HEARTBEAT_MS);
    assert.equal(heartbeats.length, 3, "One heartbeat per stream: the running turn's, the waiting message's and the replay's");
    for (const heartbeat of heartbeats) {
      assert.ok(cleared.mock.calls.some(call => call.arguments[0] === heartbeat.result), "Each stream's end clears its heartbeat");
    }
  } finally {
    intervals.mock.restore();
    cleared.mock.restore();
  }
});
