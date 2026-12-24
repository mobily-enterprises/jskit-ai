import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createClaudeConversationOwner } from "../src/server/conversation/claudeTurn.js";
import { createClaudeConversationDriver } from "../src/server/conversation/providers/claudeDriver.js";

const MAIN_IDS = {
  a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  c: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
};
const TEMPORARY_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const IDLE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

// A host with Vibe64's storage rules: every save writes the session record, an
// archived session refuses writes, saved conversations are re-read from storage
// and a session whose workspace is gone cannot prepare a conversation context.
// A running turn's end first runs the host's checkpoint, a Git snapshot there.
async function lifecycleFixture(t, { turnEndCheckpoint = async () => {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-lifecycle-"));
  const sessions = new Map();
  const calls = { saves: [], reads: 0, stops: [], checkpoints: [] };
  const processes = [];
  const session = sessionId => {
    if (!sessions.has(sessionId)) {
      mkdirSync(path.join(root, sessionId));
      sessions.set(sessionId, { records: new Map(), archived: false, workspace: true });
    }
    return sessions.get(sessionId);
  };
  const contextFor = sessionId => ({ key: `${root}\0${sessionId}`, sessionId, workdir: path.join(root, sessionId), projectRoot: root });
  const store = {
    select() {},
    read: (ctx, id) => session(ctx.sessionId).records.get(id),
    async save(entry) {
      const { sessionId } = entry.context;
      calls.saves.push(sessionId);
      if (session(sessionId).archived) {
        throw Object.assign(new Error(`Vibe64 session is already archived: ${sessionId}`), { code: "vibe64_session_archived" });
      }
      session(sessionId).records.set(entry.id, JSON.stringify({ executionId: entry.process?.executionId || entry.executionId || "",
        state: entry.turn?.state || "ready", turnId: entry.turn?.id || "", main: entry.main }));
    },
    async hasMessage() { return false; },
    readSessionConversations(ctx) {
      calls.reads++;
      return { context: ctx, ids: [...session(ctx.sessionId).records.keys()] };
    },
    projectContextRoot: entry => entry.context.projectRoot,
    modelProviderId: () => "anthropic"
  };
  let owner;
  const create = () => createClaudeConversationOwner({ configRoot: root, store,
    preparation: {
      async context(context) {
        if (!session(context.sessionId).workspace) throw new Error("Claude requires a prepared session workspace.");
        return contextFor(context.sessionId);
      },
      entry: (ctx, _context, conversationId, { create }) => ({
        options: { conversationId, mainId: MAIN_IDS[ctx.sessionId], create }, check() {} }),
      check() {}, account: () => ({ identity: "account-a", providerId: "anthropic" }),
      async configuration() { return { systemPrompt: "Host instructions", settings: {}, model: "sonnet" }; },
      async message(_entry, _input, { message }) { return message; }
    },
    process: {
      configure() { return {}; },
      async stopExecution(executionId) { calls.stops.push(executionId); return { exited: true, scopeEmpty: true }; },
      async create(options) {
        const native = { executionId: `execution-${processes.length}`, options, proof: { exited: true, scopeEmpty: true },
          async stop() {
            calls.stops.push(native.executionId);
            await native.beforeStop?.();
            return native.proof;
          },
          client: { async request() { return {}; },
            async send(_message, input) { await options.onEvent({ type: "user", uuid: input.messageId, session_id: options.sessionId }); },
            async interrupt() {} } };
        processes.push(native);
        await options.onStarted(native.executionId, () => native.stop());
        return native;
      }
    },
    // As in Vibe64, the native turn's own checkpoints write the session record.
    async onEvent(entry, event) {
      if (event.type === "before-state" && !event.active && entry.turn?.active) {
        calls.checkpoints.push(`${entry.context.sessionId}:${event.state}`);
        await turnEndCheckpoint();
      }
      if (event.type === "save") await store.save(entry);
    }
  });
  owner = create();
  const terminals = [];
  // The host's original cleanup reader still needs the session's workspace.
  const application = {
    async readContext(context) {
      if (!session(context.sessionId).workspace) throw new Error("Claude requires a prepared session workspace.");
      return contextFor(context.sessionId);
    },
    terminals: { async close(sessionId) { terminals.push(sessionId); return { ok: true, closed: 0 }; } }
  };
  const account = { queries: { invalidate: async () => {} }, failure: error => { throw error; } };
  async function running(sessionId) {
    const entry = await owner.acquire({ sessionId });
    await owner.send(entry, { message: "Work", messageId: `${sessionId}-work` });
    assert.ok(entry.process && entry.turn.active);
    return entry;
  }
  async function idle(sessionId) {
    return owner.acquire({ sessionId });
  }
  // A session closed without forgetting (changeover, renewal) and then archived.
  function archive(sessionId) {
    Object.assign(session(sessionId), { archived: true, workspace: false });
  }
  t.after(async () => {
    for (const entry of owner.entries.values()) if (entry.process) await entry.nativeTurn.stopProcess().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  return { root, calls, processes, session, contextFor, application, account, terminals, running, idle, archive,
    get owner() { return owner; }, restart() { owner = create(); return owner; } };
}

// Claude's session file for a conversation: below the owner's configuration
// root, in the folder named for the session's working directory.
function writeClaudeHistory(root, sessionId, conversationId, frames) {
  const directory = path.join(root, "projects", realpathSync(path.join(root, sessionId)).replace(/[^a-zA-Z0-9]/gu, "-"));
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${conversationId}.jsonl`);
  writeFileSync(file, frames.map(frame => `${JSON.stringify(frame)}\n`).join(""));
  return file;
}

// Frames as Claude Code 2.1.331 saves a stream-json turn, with the fields the
// owner reads: the prompt under the uuid the owner sent it with, each later
// frame naming its parent, every frame of an answer with that answer's
// stop_reason, and no result frame. Claude saves the turn's last answer
// (stop_reason end_turn) before it reports the turn's result.
const frame = {
  prompt: (uuid, parentUuid = null, content = "Work") => ({ type: "user", uuid, parentUuid, message: { role: "user", content } }),
  attachment: (uuid, parentUuid, attachment = { type: "date" }) => ({ type: "attachment", uuid, parentUuid, attachment }),
  answer: (uuid, parentUuid, content, stopReason = "end_turn", fields = {}) => ({ type: "assistant", uuid, parentUuid,
    message: { id: `msg_${uuid}`, role: "assistant", model: "claude-sonnet", stop_reason: stopReason, content }, ...fields }),
  toolResult: (uuid, parentUuid, toolUseId, toolUseResult = {}) => ({ type: "user", uuid, parentUuid, toolUseResult,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "ok" }] } }),
  // Claude's own message when a background task ends, which continues the turn.
  taskNotification: (uuid, parentUuid, taskId, toolUseId) => ({ type: "user", uuid, parentUuid,
    origin: { kind: "task-notification" }, message: { role: "user",
      content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>` } })
};
const text = value => ({ type: "text", text: value });
const toolUse = (id, input = { command: "npm test" }) => ({ type: "tool_use", id, name: "Bash", input });

// A turn Claude finished: a tool call, its result, then the answer.
function answeredTurn(promptId) {
  return [frame.prompt(promptId), frame.attachment("t1", promptId),
    frame.answer("t2", "t1", [toolUse("toolu_1")], "tool_use"), frame.toolResult("t3", "t2", "toolu_1"),
    frame.answer("t4", "t3", [{ type: "thinking", thinking: "Checked." }]), frame.answer("t5", "t4", [text("Done.")]),
    { type: "last-prompt", leafUuid: "t5" }];
}

test("Claude shutdown stops every session's work although a stale archived session refuses writes", async t => {
  const f = await lifecycleFixture(t);
  await f.idle("a");
  f.archive("a");
  const b = await f.running("b");
  const c = await f.running("c");
  const before = f.calls.saves.length;
  const result = await f.owner.invalidateRuntimes({ provider: "claude", reason: "server-shutdown" }, f.application, f.account);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(b.process, null);
  assert.equal(c.process, null);
  assert.ok(f.calls.stops.includes("execution-0") && f.calls.stops.includes("execution-1"));
  assert.deepEqual(f.calls.saves.slice(before).filter(id => id === "a"), [], "an idle chat has nothing to stop or save");
  assert.deepEqual(f.terminals.sort(), ["a", "b", "c"]);
});

test("a Claude session whose stop fails is reported by ID while every other session still stops", async t => {
  const f = await lifecycleFixture(t);
  const a = await f.running("a");
  a.process.proof = { exited: false, scopeEmpty: false };
  const b = await f.running("b");
  const result = await f.owner.invalidateRuntimes({ provider: "claude", reason: "server-shutdown" }, f.application, f.account);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed.map(failure => failure.sessionId), ["a"]);
  assert.match(result.error, /Claude session a:/);
  assert.equal(b.process, null, "the healthy session's process stopped");
  a.process.proof = { exited: true, scopeEmpty: true };
});

test("a Claude provider connection change stops the matching live work past a stale archived chat", async t => {
  const f = await lifecycleFixture(t);
  await f.idle("a");
  f.archive("a");
  const b = await f.running("b");
  const result = await f.owner.invalidateRuntimes({ provider: "claude", modelProviderId: "anthropic", reason: "provider-key-change" },
    f.application, f.account);
  assert.deepEqual(result, { ok: true, closed: 1, failed: [] });
  assert.equal(b.process, null);
});

test("a Claude provider connection change reports a conversation whose stop fails while the others still stop", async t => {
  const f = await lifecycleFixture(t);
  const a = await f.running("a");
  a.process.proof = { exited: false, scopeEmpty: false };
  const b = await f.running("b");
  const result = await f.owner.invalidateRuntimes({ provider: "claude", modelProviderId: "anthropic", reason: "provider-key-change" },
    f.application, f.account);
  assert.equal(result.ok, false);
  assert.equal(result.closed, 1);
  assert.deepEqual(result.failed.map(({ sessionId, conversationId }) => [sessionId, conversationId]), [["a", MAIN_IDS.a]]);
  assert.equal(b.process, null, "the healthy conversation's process stopped");
  a.process.proof = { exited: true, scopeEmpty: true };
});

test("a failed Claude account query cleanup at shutdown still stops the sessions' processes", async t => {
  const f = await lifecycleFixture(t);
  const b = await f.running("b");
  const queries = { invalidate: async () => { throw Object.assign(new Error("Account query cleanup failed."), { code: "claude_account_query_failed" }); } };
  await assert.rejects(f.owner.invalidateRuntimes({ provider: "claude", reason: "server-shutdown" }, f.application,
    { ...f.account, queries }), /Account query cleanup failed/);
  assert.equal(b.process, null, "the session's process stopped anyway");
});

test("Claude shutdown stops sessions together and never rewrites an idle chat", { timeout: 5_000 }, async t => {
  const f = await lifecycleFixture(t);
  const running = [await f.running("a"), await f.running("b"), await f.running("c")];
  // Each stop finishes only once every session's stop has started.
  const started = [];
  const all = Promise.withResolvers();
  for (const entry of running) entry.process.beforeStop = async () => {
    started.push(entry.context.sessionId);
    if (started.length === running.length) all.resolve();
    await all.promise;
  };
  let timer;
  const result = await Promise.race([
    f.owner.invalidateRuntimes({ reason: "server-shutdown" }, f.application, f.account),
    new Promise((_, reject) => { timer = setTimeout(() => { all.resolve(); reject(new Error("Sessions stopped one at a time")); }, 1_000); })
  ]).finally(() => clearTimeout(timer));
  assert.equal(result.ok, true);
  assert.deepEqual(running.map(entry => entry.process), [null, null, null]);
  const before = f.calls.saves.length;
  // Shutdown invalidates more than once; nothing is left to stop or write.
  assert.equal((await f.owner.invalidateRuntimes({ reason: "server-shutdown" }, f.application, f.account)).ok, true);
  assert.equal(f.calls.saves.length, before, "the chats were not written again");
});

test("Claude shutdown leaves a running turn's end and its checkpoint to the next server", { timeout: 5_000 }, async t => {
  // The host's checkpoint can take longer than the server has to stop.
  const checkpoint = Promise.withResolvers();
  let checkpointWaits = true;
  const f = await lifecycleFixture(t, { turnEndCheckpoint: () => checkpointWaits ? checkpoint.promise : undefined });
  const a = await f.running("a");
  const saved = f.session("a").records.get(MAIN_IDS.a);
  let timer;
  const result = await Promise.race([
    f.owner.invalidateRuntimes({ reason: "server-shutdown" }, f.application, f.account),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Shutdown waited for the turn's checkpoint")), 1_000); })
  ]).finally(() => {
    clearTimeout(timer);
    checkpoint.resolve();
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(a.process, null, "the process stopped");
  assert.deepEqual(f.calls.checkpoints, [], "shutdown ran no checkpoint");
  assert.equal(f.session("a").records.get(MAIN_IDS.a), saved, "the saved record was not rewritten");
  const custody = ({ executionId, state }) => ({ executionId, state });
  assert.deepEqual(custody(JSON.parse(saved)), { executionId: "execution-0", state: "active" });
  // The next server's close proves that exit, then interrupts the turn through its checkpoint.
  checkpointWaits = false;
  f.restart();
  const stops = f.calls.stops.length;
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.deepEqual(f.calls.stops.slice(stops), ["execution-0"]);
  assert.deepEqual(f.calls.checkpoints, ["a:interrupted"]);
  assert.deepEqual(custody(JSON.parse(f.session("a").records.get(MAIN_IDS.a))), { executionId: "", state: "interrupted" });
});

test("once Claude's shutdown has begun, a turn that ends on its own is left to the next server, which runs its one checkpoint", { timeout: 5_000 }, async t => {
  const f = await lifecycleFixture(t);
  const a = await f.running("a");
  const saved = f.session("a").records.get(MAIN_IDS.a);
  f.owner.beginShutdown();
  assert.deepEqual(f.calls.stops, [], "beginning the shutdown stopped nothing");
  // The turn ends on its own.
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done." });
  assert.deepEqual(f.calls.checkpoints, [], "the turn's end ran no checkpoint");
  assert.equal(f.session("a").records.get(MAIN_IDS.a), saved, "the saved record keeps the active turn");
  assert.equal((await f.owner.invalidateRuntimes({ reason: "server-shutdown" }, f.application, f.account)).ok, true);
  assert.equal(a.process, null, "the full stop still stopped the process");
  assert.deepEqual(f.calls.checkpoints, []);
  // The next server's close proves that exit, then interrupts the turn through its checkpoint, once.
  f.restart();
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.deepEqual(f.calls.checkpoints, ["a:interrupted"]);
});

test("a Claude turn whose answer arrives once shutdown has begun is recorded completed by the next server, through its one completed checkpoint", { timeout: 5_000 }, async t => {
  const f = await lifecycleFixture(t);
  const a = await f.running("a");
  f.owner.beginShutdown();
  // Claude saves the turn's answer, then reports its result.
  writeClaudeHistory(f.root, "a", MAIN_IDS.a, answeredTurn(a.turn.id));
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done." });
  assert.equal((await f.owner.invalidateRuntimes({ reason: "server-shutdown" }, f.application, f.account)).ok, true);
  assert.deepEqual(f.calls.checkpoints, [], "shutdown ran no checkpoint");
  assert.equal(JSON.parse(f.session("a").records.get(MAIN_IDS.a)).state, "active", "the turn is left to the next server");
  f.restart();
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.deepEqual(f.calls.checkpoints, ["a:completed"], "the next server ran the completed checkpoint, once");
  const { executionId, state } = JSON.parse(f.session("a").records.get(MAIN_IDS.a));
  assert.deepEqual({ executionId, state }, { executionId: "", state: "completed" });
});

test("the next Claude server records a left turn completed only when Claude's history holds that turn's last answer", async t => {
  const f = await lifecycleFixture(t);
  const records = f.session("a").records;
  const prompt = "11111111-1111-4111-8111-111111111111";
  const steer = "22222222-2222-4222-8222-222222222222";
  const background = toolUse("toolu_bg", { command: "npm run build", run_in_background: true });
  const startedInBackground = [frame.prompt(prompt), frame.answer("b1", prompt, [background], "tool_use"),
    frame.toolResult("b2", "b1", "toolu_bg", { backgroundTaskId: "task_1" }), frame.answer("b3", "b2", [text("Started the build.")])];
  const cases = [
    ["completed", "completed", answeredTurn(prompt)],
    ["completed", "completed after its background task reported", [...startedInBackground,
      frame.taskNotification("b4", "b3", "task_1", "toolu_bg"), frame.answer("b5", "b4", [text("The build passed.")])]],
    ["completed", "completed after a steer the record names", [frame.prompt(prompt), frame.answer("s1", prompt, [toolUse("toolu_2")], "tool_use"),
      frame.toolResult("s2", "s1", "toolu_2"), frame.prompt(steer, "s2", "Also check the docs"), frame.answer("s3", steer, [text("Both done.")])],
    { lastMessageId: steer }],
    ["interrupted", "no history", null],
    ["interrupted", "an unfinished last frame", answeredTurn(prompt), {}, '{"type":"assistant","uuid":"t6"'],
    ["interrupted", "its last message a tool call", [frame.prompt(prompt), frame.answer("c1", prompt, [toolUse("toolu_3")], "tool_use")]],
    ["interrupted", "its answer waiting on a background task", startedInBackground],
    ["interrupted", "a later prompt answered", [...answeredTurn(prompt), frame.prompt(steer, "t5", "Next"), frame.answer("d1", steer, [text("Next done.")])]],
    ["interrupted", "input queued after the answer", [...answeredTurn(prompt), { type: "queue-operation", operation: "enqueue", content: "More" }]],
    ["interrupted", "Claude's API error", [frame.prompt(prompt),
      frame.answer("e1", prompt, [text("API Error: overloaded")], "end_turn", { isApiErrorMessage: true })]],
    ["interrupted", "an unfinished goal still judging the answer", [frame.prompt(prompt),
      frame.attachment("g1", prompt, { type: "goal_status", condition: "Ship it", met: false }), frame.answer("g2", "g1", [text("Shipped.")])]],
    ["interrupted", "only another turn's answer", [frame.prompt(steer), frame.answer("h1", steer, [text("Done.")])]]
  ];
  const ids = cases.map((_, index) => `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`);
  cases.forEach(([, , frames, saved = {}, tail], index) => {
    records.set(ids[index], JSON.stringify({ executionId: `execution-${index}`, state: "active", turnId: prompt, main: false, ...saved }));
    if (!frames) return;
    const file = writeClaudeHistory(f.root, "a", ids[index], frames);
    if (tail) appendFileSync(file, tail);
  });
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.deepEqual(cases.map(([, name], index) => [name, JSON.parse(records.get(ids[index])).state]),
    cases.map(([state, name]) => [name, state]));
  assert.equal(f.calls.stops.length, cases.length, "each left execution's exit was proven first");
});

test("outside shutdown a Claude turn that ends on its own still runs its checkpoint at once", { timeout: 5_000 }, async t => {
  const f = await lifecycleFixture(t);
  await f.running("a");
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done." });
  assert.deepEqual(f.calls.checkpoints, ["a:completed"]);
  assert.equal(JSON.parse(f.session("a").records.get(MAIN_IDS.a)).state, "completed");
});

test("Claude project close releases its sessions from memory without reopening saved conversations", async t => {
  const f = await lifecycleFixture(t);
  await f.idle("a");
  f.session("a").records.set(IDLE_ID, JSON.stringify({ state: "completed", main: false }));
  f.archive("a");
  const b = await f.running("b");
  const saves = f.calls.saves.length;
  const result = await f.owner.closeProject({ projectContextRoot: f.root }, f.application);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(b.process, null);
  assert.equal(f.calls.reads, 0, "no saved conversation was re-read");
  assert.deepEqual(f.calls.saves.slice(saves).filter(id => id === "a"), []);
  assert.equal(f.owner.entries.size, 0, "the closed project's conversations are forgotten");
  assert.equal(b.disposed, true, "a forgotten entry can never start a process again");
});

test("releasing an archived Claude renewal predecessor neither reopens nor rewrites it, also after a restart", async t => {
  const f = await lifecycleFixture(t);
  const driver = createClaudeConversationDriver({ host: { workdir: f.root, env: { HOME: f.root } } });
  await f.idle("a");
  f.archive("a");
  const release = () => driver.releaseRenewalPredecessorProcessExitProof({ native: { owner: f.owner, application: f.application },
    context: { sessionId: "a", renewalCleanup: { kind: "predecessor" } } });
  // The renewal transaction's own context still resolves its archived predecessor.
  f.session("a").workspace = true;
  const saves = f.calls.saves.length;
  const released = await release();
  assert.equal(released.ok, true);
  assert.equal(released.processExitProof.scopeEmpty, true);
  assert.equal(f.calls.saves.length, saves, "the archived record was not written");
  assert.equal(f.calls.reads, 0, "its saved conversations were not re-read");
  assert.equal(f.owner.entries.size, 0, "the released predecessor is forgotten");
  f.restart();
  assert.equal((await release()).ok, true, "a fresh server releases it too");
  assert.equal(f.calls.reads, 0);
  assert.equal(f.owner.entries.size, 0);
});

test("Claude temporary activity is the work this server runs, never a reopened saved chat", async t => {
  const f = await lifecycleFixture(t);
  const driver = createClaudeConversationDriver({ host: { workdir: f.root, env: { HOME: f.root } } });
  const records = f.session("a").records;
  records.set(TEMPORARY_ID, JSON.stringify({ executionId: "execution-before-restart", state: "active", turnId: "turn", main: false }));
  records.set(IDLE_ID, "{");
  const inspect = () => driver.inspectTemporaryActivity({ native: { owner: f.owner }, context: f.contextFor("a") });
  assert.equal(await inspect(), false, "a turn saved active by an earlier server ended with it");
  assert.equal(f.owner.entries.size, 0);
  assert.equal(f.calls.reads, 0);
  assert.deepEqual(f.calls.saves, []);
  records.delete(IDLE_ID);
  records.set(TEMPORARY_ID, JSON.stringify({ state: "completed", main: false }));
  const temporary = await f.owner.acquire({ sessionId: "a" }, TEMPORARY_ID);
  await f.owner.send(temporary, { message: "Look this up", messageId: "temporary-work" });
  assert.equal(await inspect(), true);
});

test("closing a Claude session reopens only the saved custody an earlier server left", async t => {
  const f = await lifecycleFixture(t);
  const records = f.session("a").records;
  records.set(MAIN_IDS.a, JSON.stringify({ state: "completed", turnId: "done", main: true }));
  records.set(IDLE_ID, JSON.stringify({ state: "completed", main: false }));
  records.set(TEMPORARY_ID, JSON.stringify({ executionId: "execution-before-restart", state: "active", turnId: "turn", main: false }));
  const closed = await f.owner.closeSession({ sessionId: "a" }, f.application);
  assert.equal(closed.ok, true);
  assert.deepEqual(f.calls.stops, ["execution-before-restart"], "the saved execution's exit was proven");
  assert.equal(JSON.parse(records.get(TEMPORARY_ID)).executionId, "");
  assert.equal(JSON.parse(records.get(TEMPORARY_ID)).state, "interrupted");
  assert.deepEqual([...f.owner.entries.values()].map(entry => entry.id), [TEMPORARY_ID], "idle saved chats stayed closed");
  assert.deepEqual([...new Set(f.calls.saves)], ["a"]);
  records.set(IDLE_ID, "{");
  f.restart();
  records.set(TEMPORARY_ID, JSON.stringify({ executionId: "execution-again", state: "active", main: false }));
  await assert.rejects(f.owner.closeSession({ sessionId: "a" }, f.application),
    new RegExp(`saved Claude conversation ${IDLE_ID} is unreadable`));
});

test("reconciling a Claude session reopens only the saved custody an earlier server left", async t => {
  const f = await lifecycleFixture(t);
  const records = f.session("a").records;
  const idle = JSON.stringify({ state: "completed", main: false });
  records.set(MAIN_IDS.a, JSON.stringify({ state: "completed", turnId: "done", main: true }));
  records.set(IDLE_ID, idle);
  records.set(TEMPORARY_ID, JSON.stringify({ executionId: "execution-before-restart", state: "active", turnId: "turn", main: false }));
  const result = await f.owner.reconcileSessions([{ sessionId: "a" }], {}, f.application);
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map(({ ok, sessionId }) => [sessionId, ok]), [["a", true]]);
  assert.deepEqual(f.calls.stops, ["execution-before-restart"], "the saved execution's exit was proven");
  assert.equal(JSON.parse(records.get(TEMPORARY_ID)).executionId, "");
  assert.equal(JSON.parse(records.get(TEMPORARY_ID)).state, "interrupted");
  assert.deepEqual([...f.owner.entries.values()].map(entry => entry.id), [TEMPORARY_ID], "idle saved chats stayed closed");
  assert.equal(records.get(IDLE_ID), idle, "an idle saved chat was not rewritten");
});

test("reconciling Claude sessions goes on past a session that fails, and reports which one failed", async t => {
  const f = await lifecycleFixture(t);
  // Session a's saved record cannot be read; session b holds an execution an earlier server left.
  f.session("a").records.set(IDLE_ID, "{");
  const records = f.session("b").records;
  records.set(MAIN_IDS.b, JSON.stringify({ state: "completed", turnId: "done", main: true }));
  records.set(TEMPORARY_ID, JSON.stringify({ executionId: "execution-before-restart", state: "active", turnId: "turn", main: false }));
  const result = await f.owner.reconcileSessions([{ sessionId: "a" }, { sessionId: "b" }], {}, f.application);
  assert.equal(result.ok, false);
  assert.equal(result.sessionCount, 2);
  assert.deepEqual(result.results.map(({ ok, sessionId }) => [sessionId, ok]), [["a", false], ["b", true]]);
  assert.deepEqual(result.failed.map(({ sessionId }) => sessionId), ["a"]);
  assert.match(result.failed[0].error, new RegExp(`saved Claude conversation ${IDLE_ID} is unreadable`));
  assert.deepEqual(f.calls.stops, ["execution-before-restart"], "the later session's saved execution was still stopped");
  assert.equal(JSON.parse(records.get(TEMPORARY_ID)).state, "interrupted");
});

test("after shutdown invalidation a Claude session close reopens nothing", async t => {
  const f = await lifecycleFixture(t);
  await f.idle("a");
  f.session("a").records.set(TEMPORARY_ID, JSON.stringify({ executionId: "execution-before-restart", state: "active", main: false }));
  assert.equal((await f.owner.invalidateRuntimes({ reason: "server-shutdown" }, f.application, f.account)).ok, true);
  const saves = f.calls.saves.length;
  // The runtime's own close() disposes each retained Main handle through this close.
  assert.equal((await f.owner.closeSession({ sessionId: "a" }, f.application)).ok, true);
  assert.equal(f.calls.reads, 0, "no session was re-read");
  assert.equal(f.calls.saves.length, saves, "no record was written");
});
