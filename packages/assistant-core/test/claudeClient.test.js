import assert from "node:assert/strict";
import { Readable, Duplex, PassThrough } from "node:stream";
import { test } from "node:test";
import { CLAUDE_JSON_MAX_FRAME_BYTES, createClaudeJsonClient, readClaudeJsonFrames } from "../src/server/conversation/claudeClient.js";

async function frames(chunks, options) {
  const result = [];
  for await (const frame of readClaudeJsonFrames(Readable.from(chunks), options)) result.push(frame);
  return result;
}

test("Claude JSON frames survive every byte boundary, including Unicode and escaped newlines", async () => {
  const expected = [{ type: "assistant", text: "Hello 🌏\n世界" }, { type: "result", is_error: false }];
  const bytes = Buffer.from(`${expected.map((frame) => JSON.stringify(frame)).join("\r\n")}\n`);
  assert.deepEqual(await frames([...bytes].map((byte) => Buffer.from([byte]))), expected);
  assert.deepEqual(await frames([bytes]), expected);
});

test("Claude JSON framing bounds fragmented and complete frames and rejects malformed data without echoing it", async () => {
  await assert.rejects(frames([Buffer.from('{"type":"secret"}\n')], { maxFrameBytes: 8 }), /size limit/u);
  await assert.rejects(frames([Buffer.alloc(4, 32), Buffer.alloc(5, 32)], { maxFrameBytes: 8 }), /size limit/u);
  await assert.rejects(frames([Buffer.from("secret token\n")]), (error) => !error.message.includes("secret token"));
  await assert.rejects(frames([Buffer.from('{"type":"user","text":"'), Buffer.from([255]), Buffer.from('"}\n')]), /invalid UTF-8/u);
  await assert.rejects(frames([Buffer.from('[]\n')]), /event type/u);
  await assert.rejects(frames([Buffer.from('{"type":"result"}')]), /incomplete/u);
  assert.deepEqual(await frames([Buffer.from('{"type":"result"}')], { allowIncompleteTail: true }), []);
});

function fakeStream(onWrite) {
  return new Duplex({ read() {}, write(chunk, _encoding, callback) {
    Promise.resolve().then(() => onWrite(JSON.parse(String(chunk)), this)).then(() => callback(), callback);
  } });
}

test("Claude initialization diagnostics distinguish a held write from its matched response without affecting completion", async t => {
  for (const responseFirst of [false, true]) await t.test(`response first: ${responseFirst}`, async () => {
    const entered = Promise.withResolvers();
    let finishWrite;
    const stages = [];
    const stream = new Duplex({ read() {}, write(chunk, _encoding, callback) {
      finishWrite = () => { finishWrite = undefined; callback(); };
      entered.resolve(JSON.parse(String(chunk)));
    } });
    const client = createClaudeJsonClient({ stream });
    let settled = false;
    const initialization = client.initialize({}, { onProgress(stage) {
      stages.push(stage);
      throw new Error("Diagnostic observer failed");
    } }).then(result => { settled = true; return result; });
    try {
      const frame = await entered.promise;
      assert.deepEqual(stages, ["requested"]);
      const reply = requestId => stream.push(`${JSON.stringify({ type: "control_response", response: {
        subtype: "success", request_id: requestId, response: { privateValue: "secret" }
      } })}\n`);
      reply("unmatched");
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(stages, ["requested"]);
      if (responseFirst) reply(frame.request_id);
      else finishWrite();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(stages, ["requested", responseFirst ? "response_received" : "written"]);
      assert.equal(settled, false, "both the write and matching response remain required");
      if (responseFirst) finishWrite();
      else reply(frame.request_id);
      assert.deepEqual(await initialization, { privateValue: "secret" });
      assert.deepEqual(stages, ["requested", ...(responseFirst ? ["response_received", "written"] : ["written", "response_received"])]);
    } finally {
      finishWrite?.();
      client.close();
      await client.completion;
    }
  });
});

test("Claude controls correlate out-of-order replies and events apply backpressure", async () => {
  const requests = [];
  const observed = [];
  const stream = fakeStream((frame, socket) => {
    requests.push(frame);
    if (requests.length === 2) for (const request of [...requests].reverse()) {
      socket.push(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response: { name: request.request.subtype } } })}\n`);
    }
  });
  const client = createClaudeJsonClient({ stream, onEvent: async (frame) => {
    // jskit-test: fixed-wait - the latency of a slow event consumer this stand-in simulates, which the reader must wait for
    await new Promise((resolve) => setTimeout(resolve, 5));
    observed.push(frame.number);
  } });
  assert.deepEqual(await Promise.all([client.request({ subtype: "one" }), client.request({ subtype: "two" })]), [{ name: "one" }, { name: "two" }]);
  stream.push('{"type":"test","number":1}\n{"type":"test","number":2}\n');
  stream.push(null);
  await client.completion;
  assert.deepEqual(observed, [1, 2]);
  client.close();
});

test("Claude control replies bypass slow event persistence while events remain ordered", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const observed = [];
  const stream = fakeStream((frame, socket) => socket.push(`${JSON.stringify({
    type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} }
  })}\n`));
  const client = createClaudeJsonClient({ stream, onEvent: async (frame) => {
    if (frame.number === 1) { entered.resolve(); await release.promise; }
    observed.push(frame.number);
  } });
  stream.push('{"type":"event","number":1}\n{"type":"event","number":2}\n');
  await entered.promise;
  try {
    await client.request({ subtype: "interrupt" }, { timeoutMs: 100 });
    assert.deepEqual(observed, []);
    release.resolve();
    stream.push(null);
    await client.completion;
    assert.deepEqual(observed, [1, 2]);
  } finally {
    release.resolve();
    client.close();
  }
});

// An acknowledgement is Claude's, whenever the host gets round to storing it: each frame is reported as it is read
// (onFrameRead), while its processing (onEvent) still waits its turn behind slower store writes.
test("Claude frames are reported as they are read, ahead of slow event processing", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const read = [];
  const observed = [];
  const stream = fakeStream(() => {});
  const client = createClaudeJsonClient({ stream, onFrameRead: frame => read.push(frame.number), onEvent: async frame => {
    if (frame.number === 1) { entered.resolve(); await release.promise; }
    observed.push(frame.number);
  } });
  try {
    stream.push('{"type":"event","number":1}\n{"type":"command_lifecycle","number":2}\n');
    await entered.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(read, [1, 2], "Both frames are reported though the first is still being processed");
    assert.deepEqual(observed, []);
    release.resolve();
    stream.push(null);
    await client.completion;
    assert.deepEqual(observed, [1, 2]);
  } finally {
    release.resolve();
    client.close();
  }
});

// A person's Stop waits for the turn that was under way where Claude wrote its
// interrupt's receipt, so the receipt is read at its place among the frames.
// Claude reads no field on the interrupt about background tasks: initialize
// settles that for the process (perTaskStopAffordance).
test("Claude's interrupt is the plain control and reports its receipt between the frames around it", async () => {
  const written = [];
  const observed = [];
  const stream = fakeStream((frame, socket) => {
    written.push(frame.request);
    socket.push(`${JSON.stringify({ type: "event", number: 1 })}\n${JSON.stringify({ type: "control_response", response: {
      subtype: "success", request_id: frame.request_id, response: { still_queued: [] } } })}\n${JSON.stringify({ type: "event", number: 2 })}\n`);
  });
  const client = createClaudeJsonClient({ stream, onEvent: async frame => {
    // jskit-test: fixed-wait - the latency of a slow event consumer this stand-in simulates, which the reader must wait for
    await new Promise(resolve => setTimeout(resolve, 5));
    observed.push(frame.number);
  } });
  try {
    let atReceipt;
    const receipt = await client.interrupt({ onReceipt: value => { atReceipt = [[...observed], value]; } });
    assert.deepEqual(written, [{ subtype: "interrupt" }]);
    assert.deepEqual(receipt, { still_queued: [] });
    assert.deepEqual(atReceipt, [[1], { still_queued: [] }], "Read after the frame before the receipt, before the one after it");
    stream.push(null);
    await client.completion;
    assert.deepEqual(observed, [1, 2]);
  } finally {
    client.close();
  }
});

// Three frames just over a third of the frame limit each: more event bytes than the queue holds (twice that limit).
const burstText = "x".repeat(Math.ceil((2 * CLAUDE_JSON_MAX_FRAME_BYTES) / 3));
function pushEventBurst(stream) {
  for (const number of [1, 2, 3]) stream.push(`${JSON.stringify({ type: "event", number, text: burstText })}\n`);
}

// A slow store holds Claude back instead of ending the run: the reader stops at the queue limit and reads on as it drains.
test("Claude events beyond the queue limit wait for a slow consumer, in order and none lost", async () => {
  const release = Promise.withResolvers();
  const burstRead = Promise.withResolvers();
  const read = [];
  const observed = [];
  const failures = [];
  const stream = fakeStream(() => {});
  const client = createClaudeJsonClient({
    stream,
    onFrameRead: frame => { read.push(frame.number); if (read.length === 3) burstRead.resolve(); },
    onEvent: async frame => { await release.promise; observed.push(frame.number); },
    onFailure: error => failures.push(error)
  });
  try {
    pushEventBurst(stream);
    stream.push('{"type":"event","number":4}\n');
    await burstRead.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(read, [1, 2, 3], "The frame after the full queue waits unread");
    release.resolve();
    stream.push(null);
    await client.completion;
    assert.deepEqual(observed, [1, 2, 3, 4]);
    assert.deepEqual(failures.map(error => error.code), ["assistant_claude_observation_lost"], "Only the stream's end fails it");
  } finally {
    release.resolve();
    client.close();
  }
});

// A reply to our own control can sit behind waiting events, so the reader reads on while one is outstanding.
test("Claude control replies are read past a full event queue and incoming controls are answered after their events", async () => {
  const release = Promise.withResolvers();
  const burstRead = Promise.withResolvers();
  const answered = Promise.withResolvers();
  const read = [];
  const observed = [];
  let observedAtTool;
  const stream = fakeStream((frame, socket) => {
    if (frame.type === "control_response") answered.resolve(frame.response);
    if (frame.type === "control_request") socket.push(`{"type":"event","number":4}\n${JSON.stringify({ type: "control_response",
      response: { subtype: "success", request_id: frame.request_id, response: { still_queued: [] } } })}\n` +
      '{"type":"control_request","request_id":"tool","request":{"subtype":"mcp_message"}}\n');
  });
  const client = createClaudeJsonClient({
    stream,
    onFrameRead: frame => { read.push(frame.number); if (read.length === 3) burstRead.resolve(); },
    onEvent: async frame => { await release.promise; observed.push(frame.number); },
    onControlRequest: async () => { observedAtTool = [...observed]; return { done: true }; }
  });
  try {
    pushEventBurst(stream);
    await burstRead.promise;
    assert.deepEqual(await client.interrupt({ timeoutMs: 5_000 }), { still_queued: [] });
    assert.deepEqual(read, [1, 2, 3, 4], "The event before the reply is read and kept in order");
    assert.deepEqual(observed, []);
    release.resolve();
    assert.deepEqual(await answered.promise, { subtype: "success", request_id: "tool", response: { done: true } });
    assert.deepEqual(observedAtTool, [1, 2, 3, 4], "Claude's control is admitted after the events before it");
  } finally {
    release.resolve();
    client.close();
    await client.completion;
  }
});

test("normal Claude EOF drains held events before closing the half-open stream", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const observed = [];
  const failures = [];
  const stream = fakeStream(() => {});
  stream.once("end", ended.resolve);
  const client = createClaudeJsonClient({
    stream,
    async onEvent(frame) {
      if (frame.number === 1) {
        entered.resolve();
        await release.promise;
      }
      observed.push(frame.number);
    },
    onFailure(error) { failures.push(error); }
  });
  try {
    stream.push('{"type":"event","number":1}\n{"type":"event","number":2}\n');
    stream.push(null);
    await entered.promise;
    await ended.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stream.writableEnded, false, "EOF does not close the original writable side");
    assert.equal(stream.destroyed, false, "The stream survives while event persistence is held");
    assert.deepEqual(observed, []);
    assert.deepEqual(failures, []);
    release.resolve();
    await client.completion;
    assert.deepEqual(observed, [1, 2]);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].code, "assistant_claude_observation_lost");
    assert.equal(stream.destroyed, true, "The original client still owns final teardown");
  } finally {
    release.resolve();
    client.close();
  }
});

test("Claude interrupt uses the common 30-second control deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = createClaudeJsonClient({ stream: fakeStream(() => {}) });
  const pending = client.interrupt();
  let settled = false;
  const rejected = assert.rejects(pending, /interrupt timed out/u).then(() => { settled = true; });
  t.mock.timers.tick(29_999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await rejected;
  client.close();
  await client.completion;
});

test("Claude control timeouts and pipe closure reject pending work promptly", async () => {
  const stream = fakeStream(() => {});
  const client = createClaudeJsonClient({ stream, timeoutMs: 10 });
  await assert.rejects(client.initialize(), /timed out/u);
  const pending = client.request({ subtype: "interrupt" }, { timeoutMs: 10_000 });
  stream.push(null);
  await assert.rejects(pending, /ended unexpectedly/u);
  await client.completion;
});

test("native startup ending before initialization reports failure without an unhandled stream error", async t => {
  const writable = new PassThrough();
  t.after(() => writable.destroy());
  const stream = Duplex.from({ readable: Readable.from([]), writable });
  const observed = [];
  const client = createClaudeJsonClient({ stream, onFailure: error => observed.push(error) });
  await assert.rejects(client.initialize(), /ended unexpectedly/u);
  await client.completion;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stream.destroyed, true);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].code, "assistant_claude_observation_lost");
});

test("incoming tools wait for admission while outgoing interrupts remain responsive", async () => {
  const admitted = Promise.withResolvers();
  const invoked = Promise.withResolvers();
  const finishTool = Promise.withResolvers();
  const written = [];
  const stream = fakeStream((frame, socket) => {
    written.push(frame);
    if (frame.type === "control_request") socket.push(`${JSON.stringify({ type: "control_response",
      response: { subtype: "success", request_id: frame.request_id, response: {} } })}\n`);
  });
  const client = createClaudeJsonClient({ stream, onEvent: () => admitted.promise,
    onControlRequest: async request => { invoked.resolve(request); return finishTool.promise; } });
  stream.push('{"type":"user"}\n{"type":"control_request","request_id":"tool","request":{"subtype":"mcp_message"}}\n');
  await client.interrupt();
  assert.equal(written.filter(frame => frame.type === "control_response").length, 0);
  admitted.resolve();
  assert.equal((await invoked.promise).subtype, "mcp_message");
  await client.interrupt();
  finishTool.resolve({ mcp_response: { result: { content: [] } } });
  await client.whenRequestsIdle();
  assert.equal(written.find(frame => frame.response?.request_id === "tool").response.subtype, "success");
  client.close();
  await client.completion;
});

test("closing the native connection cancels incoming requests but drains invoked application work", async () => {
  const invoked = Promise.withResolvers();
  const finishTool = Promise.withResolvers();
  const written = [];
  const stream = fakeStream(frame => written.push(frame));
  const client = createClaudeJsonClient({ stream, onControlRequest: async (_request, { signal }) => {
    invoked.resolve(signal);
    return finishTool.promise;
  } });
  stream.push('{"type":"control_request","request_id":"tool","request":{"subtype":"mcp_message"}}\n');
  const signal = await invoked.promise;
  client.close();
  assert.equal(signal.aborted, true);
  let drained = false;
  const drain = client.whenRequestsIdle().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  finishTool.resolve({});
  await drain;
  await client.completion;
  assert.equal(written.length, 0, "A cancelled control has no late response");
});

test("unregistered headless controls are denied and repeated active control IDs fail closed", async () => {
  const response = Promise.withResolvers();
  const stream = fakeStream(frame => response.resolve(frame));
  const client = createClaudeJsonClient({ stream });
  stream.push('{"type":"control_request","request_id":"permission","request":{"subtype":"can_use_tool"}}\n');
  assert.deepEqual(await response.promise, { type: "control_response", response: { subtype: "error", request_id: "permission",
    error: "This control request requires the native Claude Code terminal." } }, "a client with no control handler answers with the reason");
  client.close();
  await client.completion;

  const failure = Promise.withResolvers();
  const other = fakeStream(() => {});
  const second = createClaudeJsonClient({ stream: other, onControlRequest: (_request, { signal }) => new Promise(resolve => {
    signal.addEventListener("abort", resolve, { once: true });
  }), onFailure: failure.resolve });
  const duplicate = '{"type":"control_request","request_id":"same","request":{"subtype":"mcp_message"}}\n';
  other.push(duplicate + duplicate);
  assert.match((await failure.promise).message, /reused an active request/);
  await second.whenRequestsIdle();
  second.close();
  await second.completion;
});

test("Claude targeted Send now writes its named input first and preserves ordinary Stop", async () => {
  const writes = [];
  const stream = fakeStream((frame, socket) => {
    writes.push(frame);
    if (frame.type === "control_request") socket.push(`${JSON.stringify({ type: "control_response", response: {
      subtype: "success", request_id: frame.request_id, response: { send_now: "delivering", still_queued: ["follow-up"] }
    } })}\n`);
  });
  const client = createClaudeJsonClient({ stream });
  try {
    assert.equal(client.supportsSendNow(), false);
    stream.push(`${JSON.stringify({ type: "system", subtype: "init", capabilities: ["interrupt_send_now_v1"] })}\n`);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.supportsSendNow(), true);
    await client.send("New instruction", { messageId: "follow-up", sessionId: "session", sendNow: true });
    assert.deepEqual(writes.map(frame => frame.type), ["user", "control_request"]);
    assert.deepEqual(writes[1].request, { subtype: "interrupt", send_now: true, message_uuid: "follow-up" });
    await client.interrupt();
    assert.deepEqual(writes.at(-1).request, { subtype: "interrupt" }, "Explicit Stop is still a Stop");
  } finally { client.close(); }
});

test("Claude never sends an unsupported Send now that an older CLI would interpret as Stop", async () => {
  const writes = [];
  const stream = fakeStream(frame => writes.push(frame));
  const client = createClaudeJsonClient({ stream });
  try {
    await assert.rejects(client.send("Keep workers", { sendNow: true }), { message: "This Claude version does not support targeted Send now.",
      messageCode: "assistant.claude.sendNowUnsupported", delivery: "not-sent" });
    assert.equal(writes.length, 0, "Capability failure precedes both input and control writes");
  } finally { client.close(); }
});
