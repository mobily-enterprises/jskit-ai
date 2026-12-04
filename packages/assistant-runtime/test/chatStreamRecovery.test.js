import assert from "node:assert/strict";
import test from "node:test";
import { answer, assistantServer, callsTool, eventually, slowDraftTool } from "./support/chatStreamServer.js";

// A browser whose chat stream dropped reads its turn by sending the same request again.
test("a turn's request sent again says while the turn runs that it still runs, then replays its tools, answer and saved messages, running nothing again", async t => {
  const tool = slowDraftTool(t);
  let draftTool = "";
  const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Draft 143 is saved.")],
    { actions: [tool.action] });
  draftTool = f.toolName("drafts.write");
  const request = { messageId: "draft", input: "Draft a reply to the vessel's agent" };

  const first = f.stream(request);
  await tool.started.promise;
  const running = await f.stream(request).ended;
  assert.deepEqual(running.map(event => event.type), ["meta", "error", "done"], JSON.stringify(running));
  assert.equal(running[1].code, "assistant_request_unconfirmed");
  assert.equal(running[2].status, "unconfirmed");

  tool.finish.resolve();
  const original = await first.ended;
  const replayed = await f.stream(request).ended;
  assert.deepEqual(replayed.map(event => event.type), ["meta", "tool_call", "tool_result", "assistant_message", "done"], JSON.stringify(replayed));
  const toolCall = original.find(event => event.type === "tool_call");
  assert.deepEqual(replayed[1], { type: "tool_call", toolCallId: toolCall.toolCallId, name: draftTool, arguments: "" });
  assert.deepEqual(replayed[2], { type: "tool_result", toolCallId: toolCall.toolCallId, name: draftTool, ok: true },
    "A replayed tool says how it ended, never its arguments or result");
  assert.equal(replayed[3].text, "Draft 143 is saved.");
  assert.deepEqual(replayed[4], original.at(-1), "The replay names the turn's saved messages, as its own stream did");
  assert.equal(replayed[4].status, "completed");
  assert.deepEqual([f.model.requests.length, tool.calls], [2, 1], "Neither the model nor the tool runs again");
});

test("a message whose browser leaves while it waits for the running turn still runs once that turn has ended, and its replay shows its answer", async t => {
  const tool = slowDraftTool(t);
  let draftTool = "";
  const f = await assistantServer(t, [() => callsTool(draftTool, { text: "Dear agent" }), () => answer("Draft 143 is saved."),
    () => answer("Sent to the agent.")], { actions: [tool.action], whileAnswering: "wait" });
  draftTool = f.toolName("drafts.write");
  const first = f.stream({ messageId: "draft", input: "Draft a reply to the vessel's agent" });
  await tool.started.promise;
  const conversationId = await f.conversationOf(first);

  const request = { messageId: "send", conversationId, input: "Send it" };
  const leaving = new AbortController();
  const waiting = f.stream(request, { signal: leaving.signal });
  await eventually(() => waiting.events.length > 0, "The waiting message's stream starts at once");
  const open = await f.connections();
  leaving.abort();
  await waiting.ended;
  await eventually(async () => (await f.connections()) < open, "The server sees the browser leave");

  tool.finish.resolve();
  assert.equal((await first.ended).at(-1).status, "completed", "The running turn goes on");
  await eventually(async () => (await f.turnRequests())[1]?.status === "completed", "The waiting message runs once that turn has ended");
  const replayed = await f.stream(request).ended;
  assert.deepEqual(replayed.map(event => event.type), ["meta", "assistant_message", "done"], JSON.stringify(replayed));
  assert.deepEqual([replayed[1].text, replayed[2].status], ["Sent to the agent.", "completed"]);
  assert.equal(f.model.requests.length, 3);
});
