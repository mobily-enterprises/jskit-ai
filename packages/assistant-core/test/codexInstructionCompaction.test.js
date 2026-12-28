import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);

// Codex's app server on a throwaway home, as a conversation drives it: its thread carries the conversation's system
// prompt as developerInstructions. Its model is a local Responses API that answers "ACK" and reports 5,000 tokens
// used, past the automatic compaction limit, so Codex compacts its context before its next turn.
async function localCodex(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-codex-instructions-"));
  // Codex's processes end before their home is removed: a live one still writes into it, so removing it then failed
  // with ENOTEMPTY.
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? null
      : new Promise(resolve => { child.once("exit", resolve); child.kill(); })));
    await rm(root, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: path.join(root, "home"), CODEX_HOME: path.join(root, "codex"), FIXTURE_KEY: "local-test" };
  try { await execute("codex", ["--version"], { env }); }
  catch (error) { if (error.code === "ENOENT") { t.skip("Codex is not installed, so this optional probe of Codex itself did not run."); return null; } throw error; }
  const requests = [];
  const server = createServer(async (request, response) => {
    let input = "";
    for await (const chunk of request) input += chunk;
    if (!request.url.endsWith("/responses")) { response.writeHead(404); response.end(); return; }
    requests.push(JSON.parse(input));
    const id = `resp_${requests.length}`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("response.created", { response: { id } });
    event("response.output_item.done", { item: { type: "message", role: "assistant", id: `msg_${requests.length}`,
      content: [{ type: "output_text", text: "ACK" }] } });
    event("response.completed", { response: { id, usage: { input_tokens: 5000, input_tokens_details: null,
      output_tokens: 1, output_tokens_details: null, total_tokens: 5001 } } });
    response.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await mkdir(env.HOME);
  await mkdir(env.CODEX_HOME);
  await writeFile(path.join(env.CODEX_HOME, "config.toml"), [
    'model = "fixture-model"', "model_auto_compact_token_limit = 1000", 'model_provider = "fixture"',
    "[model_providers.fixture]", 'name = "fixture"', `base_url = "http://127.0.0.1:${server.address().port}/v1"`,
    'wire_api = "responses"', 'env_key = "FIXTURE_KEY"', ""].join("\n"));

  // One app-server process, with JSON-RPC requests and a wait for the current turn's end.
  function start() {
    const child = spawn("codex", ["app-server"], { cwd: root, env, stdio: ["pipe", "pipe", "ignore"] });
    children.push(child);
    const answers = new Map();
    let turnEnded = () => {};
    let pending = "";
    let next = 1;
    child.stdout.on("data", chunk => {
      pending += chunk;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const message = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (message.method === undefined) answers.get(message.id)?.(message);
        else if (message.method === "turn/completed") turnEnded(message.params);
        // A request from Codex (an approval, say) is answered empty; this thread runs no tools.
        else if (message.id !== undefined) child.stdin.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
      }
    });
    const call = (method, params) => new Promise((resolve, reject) => {
      const id = next++;
      answers.set(id, message => message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result));
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    return {
      async initialize() {
        await call("initialize", { clientInfo: { name: "jskit-test", version: "1" } });
        child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      },
      call,
      turn: (threadId, text) => new Promise((resolve, reject) => {
        turnEnded = resolve;
        call("turn/start", { threadId, input: [{ type: "text", text }] }).catch(reject);
      }),
      stop: () => child.kill()
    };
  }
  return { root, requests, start };
}

const developerText = request => JSON.stringify(request.input.filter(item => item.role === "developer"));
const conversationText = request => JSON.stringify(request.input.filter(item => item.role !== "developer"));

// An optional probe of Codex's own behaviour: it drives Codex directly, not JSKIT code, and skips where Codex is not
// installed. That JSKIT resumes a thread with the conversation's system prompt after a process restart is tested in
// codexConversationSession.test.js ("Codex shutdown and reopen retain native identity, settings and accepted messages").
// Measured 1.9 s with Codex on a 2-CPU Vibe64 test machine (check cc616b73), within the runner's 10 s.
test("Codex's next turn after compacting its context, and its next process start, carry the conversation's system prompt", async (t) => {
  const codex = await localCodex(t);
  if (!codex) return;
  const { root, requests } = codex;
  const systemPrompt = "Application rule: always quote fees in euros.";
  const settings = { developerInstructions: systemPrompt, cwd: root, approvalPolicy: "never", sandbox: "read-only" };
  const first = codex.start();
  await first.initialize();
  const { thread } = await first.call("thread/start", settings);
  assert.equal((await first.turn(thread.id, "Quote the booking fee.")).turn.status, "completed");
  assert.equal((await first.turn(thread.id, "And the cancellation fee?")).turn.status, "completed");
  assert.ok(requests.some(request => /CONTEXT CHECKPOINT COMPACTION/u.test(conversationText(request))), "Codex compacted its context");
  const afterCompaction = requests.at(-1);
  assert.match(conversationText(afterCompaction), /Another language model started to solve this problem/u);
  assert.match(conversationText(afterCompaction), /And the cancellation fee\?/u);
  assert.match(developerText(afterCompaction), /Application rule: always quote fees in euros\./u);
  first.stop();

  // The next process resumes the compacted thread with the same settings, as a conversation's recovery does.
  const second = codex.start();
  await second.initialize();
  await second.call("thread/resume", { ...settings, threadId: thread.id, excludeTurns: true });
  assert.equal((await second.turn(thread.id, "And the late fee?")).turn.status, "completed");
  const afterRestart = requests.at(-1);
  assert.match(conversationText(afterRestart), /Another language model started to solve this problem/u);
  assert.match(conversationText(afterRestart), /And the late fee\?/u);
  assert.match(developerText(afterRestart), /Application rule: always quote fees in euros\./u);
});
