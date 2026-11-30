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
