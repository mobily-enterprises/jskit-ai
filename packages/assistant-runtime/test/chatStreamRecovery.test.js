import assert from "node:assert/strict";
import test from "node:test";
import { answer, assistantServer, callsTool, slowDraftTool } from "./support/chatStreamServer.js";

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
