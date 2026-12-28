import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createClaudeConversationTurn } from "../src/server/conversation/claudeNativeTurn.js";

const execute = promisify(execFile);

// Claude Code on a throwaway home and configuration, answering "ACK" from a local Messages API that records each
// request. Null, with the test skipped, when Claude Code is not installed.
async function localClaude(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-claude-instructions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Claude Code runs only on this throwaway home and configuration, never the machine's own.
  const home = { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: path.join(root, "config"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
  try { await execute("claude", ["--version"], { env: home }); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    t.skip("Claude Code is not installed on this machine; the Vibe64 test machines that run npm run verify have it and run this file.");
    return null;
  }
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.url.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 20 }));
      return;
    }
    if (!request.url.startsWith("/v1/messages")) { response.writeHead(404); response.end(); return; }
    let input = "";
    for await (const chunk of request) input += chunk;
    const body = JSON.parse(input);
    requests.push(body);
    const message = { id: "msg_local", type: "message", role: "assistant", model: body.model,
      content: [{ type: "text", text: "ACK" }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 1 } };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(message));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ACK" } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    event("message_stop", {});
    response.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const env = {
    ...home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    ANTHROPIC_AUTH_TOKEN: "local-test", ANTHROPIC_MODEL: "fixture-model",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "fixture-model", CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1"
  };
  return { root, env, requests };
}

const instructionArguments = (systemPrompt, instructionMode) => createClaudeConversationTurn({ conversationId: "instruction-arguments",
  process: { getProcess: () => null, isActive: () => false, startProcess: () => {}, stopProcess: () => {} } })
  .instructionArguments({ systemPrompt, instructionMode });

// Measured 4.8 s with Claude Code on a 2-CPU Vibe64 test machine (check cc616b73), within the runner's 10 s.
test("native Claude replaces a recorded system prompt on resume and retains ordinary history", async (t) => {
  const claude = await localClaude(t);
  if (!claude) return;
  const { root, env, requests } = claude;
  async function turn(id, instructions, text, resume) {
    const running = execute("claude", ["--bare", "--print", "--output-format", "json", "--model", "fixture-model",
      "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      resume ? "--resume" : "--session-id", id, ...instructions, "--", text], { cwd: root, env, timeout: 25_000 });
    // The request is in its arguments: an open stdin would keep Claude waiting 3 s for more input before it starts.
    running.child.stdin.end();
    const { stdout } = await running;
    const result = JSON.parse(stdout);
    assert.equal(result.is_error, false);
    assert.equal(result.session_id, id);
    return requests.at(-1);
  }
  for (const instructionMode of ["append", "replace"]) {
    const id = randomUUID();
    await turn(id, [instructionMode === "append" ? "--append-system-prompt" : "--system-prompt",
      "CALENDAR_INSTRUCTIONS_A", "--system-prompt-snapshot", "on"], "First request", false);
    const current = instructionArguments("CALENDAR_INSTRUCTIONS_B", instructionMode);
    const resumed = await turn(id, current, "Second request", true);
    assert.match(JSON.stringify(resumed.system), /CALENDAR_INSTRUCTIONS_B/);
    assert.doesNotMatch(JSON.stringify(resumed.system), /CALENDAR_INSTRUCTIONS_A/);
    const followup = await turn(id, current, "Third request", true);
    assert.equal(followup.messages.filter(message => message.role === "user").length, 3);
    assert.match(JSON.stringify(followup.messages.at(-1)), /Third request/);
    assert.doesNotMatch(JSON.stringify(followup.messages), /CALENDAR_INSTRUCTIONS_[AB]/);
  }
});

// Measured 2.2 s with Claude Code on a 2-CPU Vibe64 test machine (check cc616b73), within the runner's 10 s.
test("native Claude's next request after compacting its context, and its next process start, carry the conversation's system prompt", async (t) => {
  const claude = await localClaude(t);
  if (!claude) return;
  const { root, env, requests } = claude;
  const systemPrompt = "Application rule: always quote fees in euros.";
  const common = ["--bare", "--print", "--model", "fixture-model", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
  for (const instructionMode of ["append", "replace"]) {
    const id = randomUUID();
    const instructions = instructionArguments(systemPrompt, instructionMode);
    // One process, as a conversation runs it: a request, the native /compact, then the next request.
    const child = spawn("claude", [...common, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--session-id", id, ...instructions], { cwd: root, env, stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => child.kill());
    const frames = [];
    let pending = "";
    let settled;
    child.stdout.on("data", chunk => {
      pending += chunk;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        frames.push(frame);
        if (frame.type === "result") settled(frame);
      }
    });
    const send = text => new Promise(resolve => {
      settled = resolve;
      child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
    });
    assert.equal((await send("Quote the booking fee.")).is_error, false);
    const compacted = await send("/compact");
    assert.equal(compacted.local_command, "compact");
    assert.equal(compacted.is_error, false);
    assert.ok(frames.some(frame => frame.type === "system" && frame.subtype === "compact_boundary"), "Claude compacted its context");
    assert.equal((await send("And the cancellation fee?")).is_error, false);
    child.stdin.end();
    const afterCompaction = requests.at(-1);
    assert.match(JSON.stringify(afterCompaction.messages), /This session is being continued from a previous conversation/);
    assert.doesNotMatch(JSON.stringify(afterCompaction.messages), /Quote the booking fee\./, "The compacted request is gone");
    assert.match(JSON.stringify(afterCompaction.system), /Application rule: always quote fees in euros\./);
    // The next process start resumes the compacted session with the same arguments; its stdin ends as turn()'s does.
    const resuming = execute("claude", [...common, "--output-format", "json", "--resume", id, ...instructions,
      "--", "And the late fee?"], { cwd: root, env, timeout: 25_000 });
    resuming.child.stdin.end();
    const { stdout } = await resuming;
    assert.equal(JSON.parse(stdout).is_error, false);
    assert.match(JSON.stringify(requests.at(-1).system), /Application rule: always quote fees in euros\./);
    assert.match(JSON.stringify(requests.at(-1).messages), /This session is being continued from a previous conversation/);
  }
});
