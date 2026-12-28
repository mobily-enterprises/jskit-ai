import assert from "node:assert/strict";
import test from "node:test";
import { claudeApplicationToolResponse } from "../src/server/conversation/claudeTools.js";

const exchange = (message, fields = {}) => ({ subtype: "mcp_message", server_name: "application", message: { jsonrpc: "2.0", id: 7, ...message }, ...fields });
const respond = (request) => claudeApplicationToolResponse(request, { schemas: [], signal: new AbortController().signal });

test("Claude's application tool server answers only its own MCP exchange and the methods it knows", async () => {
  assert.deepEqual(await respond(exchange({ method: "ping" })), { mcp_response: { jsonrpc: "2.0", id: 7, result: {} } });
  const notApplication = "This Claude control request is not an application tool exchange.";
  for (const request of [
    exchange({ method: "ping" }, { subtype: "can_use_tool" }),
    exchange({ method: "ping" }, { server_name: "filesystem" }),
    exchange({ method: "ping", jsonrpc: "1.0" }),
    null
  ]) {
    await assert.rejects(respond(request), { message: notApplication }, JSON.stringify(request));
  }
  for (const method of ["resources/list", "prompts/get", undefined]) {
    await assert.rejects(respond(exchange({ method })), { message: "Unsupported Claude application tool protocol method." }, String(method));
  }
});
