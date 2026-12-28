import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createConversationRuntime, createFileConversationStorage, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";
import { verifyConversationStorageContract } from "../src/testing/conversationStorageContract.js";
import { createConversationTurnLeases } from "../src/server/conversation/conversationTurnLeases.js";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";

// Two copies of an application (two runtimes) share one conversation storage, as servers share their database, and
// a request reaches either copy: the running turn, its Stop, a second message, a steer and its live progress are
// found through that storage, never in the memory of the copy running the turn.

const configuration = { systemPrompt: "Plan the person's week.", integrationId: "assistant" };
const ava = { actor: { id: "ava", displayName: "Ava Moretti" }, surface: "app" };
const ben = { actor: { id: "ben", displayName: "Ben Ito" }, surface: "app" };
// Short lease timing, so a stopped server's turn is taken over in a test's time.
const turnLease = { heartbeatMs: 20, leaseMs: 400, pollMs: 10 };

/** Polls `check` until it answers truthy, failing with `message` after five seconds (counted, as a test may fake Date). */
async function until(check, message) {
  for (let look = 0; look < 500; look += 1) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  assert.fail(message);
}

/**
 * The conversation storage of an application whose own adapter keeps each conversation's turn lease beside its
 * records, as a database would in a row of its own: `readTurnLease` and `writeTurnLease`, which writes only over the
 * version it was given. Each server reaches it through its own view; a view whose server stopped reaches nothing.
 */
function sharedStorage() {
  const records = createMemoryConversationStorage();
  const leases = new Map();
  function view() {
    const server = { stopped: false, leaseReads: 0 };
    const reachable = () => {
      if (server.stopped) throw new Error("This server stopped.");
    };
    return {
      server,
      storage: {
        read: records.read,
        write: records.write,
        deleteConversation: records.deleteConversation,
        async readTurnLease(scope) {
          reachable();
          server.leaseReads += 1;
          return structuredClone(leases.get(scope) ?? null);
        },
        async writeTurnLease(scope, version, lease) {
          reachable();
          if ((leases.get(scope)?.version ?? 0) !== version) return false;
          leases.set(scope, { version: version + 1, lease: structuredClone(lease) });
          return true;
        }
      }
    };
  }
  return { view };
}

/** An API model whose answers the test releases one at a time; each request it receives is counted. */
function heldModel() {
  const requests = [];
  const started = [];
  return {
    requests,
    started: index => until(() => requests.length > index, `The model never received request ${index + 1}.`),
    answer(index, text) { requests[index].answer(text); },
    fetch(_url, init) {
      const answered = Promise.withResolvers();
      const request = { answer: answered.resolve, signal: init.signal, aborted: null };
      requests.push(request);
      started.push(request);
      init.signal.addEventListener("abort", () => { request.aborted = init.signal.reason; answered.reject(init.signal.reason); }, { once: true });
      return answered.promise.then(text => {
        const chunk = { choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      });
    }
  };
}

function connections() {
  return createAiConnectionResolver({
    configuration: { schemaVersion: 1, registrations: {}, integrations: {
      assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
    } },
    authorize: () => ({ applicationId: "test-app", subjectId: "owner" })
  });
}

/** Two servers over one storage: each its own runtime, model and view of the storage. */
function servers(t) {
  const shared = sharedStorage();
  function server() {
    const { storage, server: state } = shared.view();
    const model = heldModel();
    const runtime = createConversationRuntime({ storage, connections: connections(), authorize: () => true, fetch: model.fetch, turnLease });
    t.after(() => runtime.close().catch(() => {}));
    return { runtime, model, state };
  }
  return { a: server(), b: server() };
}

test("a Stop through another server stops the running turn, and says who stopped it", async t => {
  const { a, b } = servers(t);
  const onA = await a.runtime.open({ id: "week", context: ava, configuration });
  const receipt = await onA.send({ messageId: "monday", text: "Plan Monday." });
  await a.model.started(0);

  const onB = await b.runtime.open({ id: "week", context: ben });
  assert.deepEqual(await onB.cancel(), { stopped: true }, "The server that took the Stop reports the turn stopped");
  assert.ok(a.model.requests[0].aborted, "The model request on the server running the turn was stopped");
  const turn = (await onB.read()).conversationLog.find(entry => entry.turnId === receipt.turnId);
  assert.equal(turn.metadata.runtime.status, "cancelled");
  assert.equal(turn.metadata.runtime.error, "Stopped by Ben Ito.");
  assert.equal(turn.metadata.runtime.stopped.name, "Ben Ito");
});

test("a second message through another server starts no second turn while the first runs", async t => {
  const { a, b } = servers(t);
  const onA = await a.runtime.open({ id: "week", context: ava, configuration });
  await onA.send({ messageId: "monday", text: "Plan Monday." });
  await a.model.started(0);

  const onB = await b.runtime.open({ id: "week", context: ava });
  await assert.rejects(onB.send({ messageId: "tuesday", text: "Plan Tuesday." }), { code: "conversation_busy" });
  assert.equal(b.model.requests.length, 0, "The other server sent nothing to its model");
  assert.deepEqual([(await onB.read()).status, (await onB.read()).phase], ["working", "working"], "The other server reads the turn as working");
  await assert.rejects(onB.configure({ systemPrompt: "Plan the month." }), { code: "conversation_busy" },
    "Settings change only once the turn running on the other server ends");

  a.model.answer(0, "Monday is planned.");
  await until(async () => (await onB.read()).conversationLog.at(-1)?.metadata.runtime.status === "complete", "The first turn never completed.");
  const receipt = await onB.send({ messageId: "tuesday", text: "Plan Tuesday." });
  await b.model.started(0);
  b.model.answer(0, "Tuesday is planned.");
  await until(async () => (await onB.read()).conversationLog.find(turn => turn.turnId === receipt.turnId)?.metadata.runtime.status === "complete",
    "Once the first turn ended, the other server ran the next one.");
});

// The lease runs on a fake Date: the stopped server's last beat set it to lapse exactly 400 ms on, which the test
// moves the clock to, while every other wait stays real.
test("a dead server's turn is taken over: the next message fails it and runs", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { a, b } = servers(t);
  const onA = await a.runtime.open({ id: "week", context: ava, configuration });
  const first = await onA.send({ messageId: "monday", text: "Plan Monday." });
  await a.model.started(0);
  a.state.stopped = true;

  const onB = await b.runtime.open({ id: "week", context: ava });
  await assert.rejects(onB.send({ messageId: "tuesday", text: "Plan Tuesday." }), { code: "conversation_busy" },
    "While its lease is still current, the stopped server's turn is still running");
  t.mock.timers.tick(turnLease.leaseMs - 1);
  await assert.rejects(onB.send({ messageId: "tuesday", text: "Plan Tuesday." }), { code: "conversation_busy" },
    "A millisecond before its lease lapses, the stopped server's turn is still running");
  // Once the stopped server's lease lapses, the next message takes the turn over.
  t.mock.timers.tick(1);
  const second = await onB.send({ messageId: "tuesday", text: "Plan Tuesday." });
  await b.model.started(0);
  b.model.answer(0, "Tuesday is planned.");
  const log = await until(async () => {
    const turns = (await onB.read()).conversationLog;
    return turns.find(turn => turn.turnId === second.turnId)?.metadata.runtime.status === "complete" && turns;
  }, "The taken-over conversation's next turn never completed.");
  const failed = log.find(turn => turn.turnId === first.turnId).metadata.runtime;
  assert.equal(failed.status, "interrupted");
  assert.equal(failed.error, "The server running this answer stopped before it completed. The request was not replayed.");
});

test("a Stop through another server takes over a dead server's turn", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { a, b } = servers(t);
  const onA = await a.runtime.open({ id: "week", context: ava, configuration });
  const first = await onA.send({ messageId: "monday", text: "Plan Monday." });
  await a.model.started(0);
  a.state.stopped = true;

  const onB = await b.runtime.open({ id: "week", context: ben });
  t.mock.timers.tick(turnLease.leaseMs - 1);
  let stopping = null;
  const cancelled = onB.cancel().finally(() => { stopping = "settled"; });
  // The Stop looks at the lease again every 10 ms; a millisecond before it lapses, it waits on.
  const reads = b.state.leaseReads;
  await until(() => b.state.leaseReads >= reads + 3, "The Stop never looked at the lease again.");
  assert.equal(stopping, null, "The Stop waits while the stopped server's lease is current");
  t.mock.timers.tick(1);
  assert.deepEqual(await cancelled, { stopped: true });
  const turn = (await onB.read()).conversationLog.find(entry => entry.turnId === first.turnId);
  assert.equal(turn.metadata.runtime.status, "interrupted");
});

test("a subscriber on another server hears the running turn start, its message admitted and the turn settle", async t => {
  const { a, b } = servers(t);
  const onB = await b.runtime.open({ id: "week", context: ben, configuration });
  const heard = [];
  await onB.subscribe(event => heard.push(event));

  const onA = await a.runtime.open({ id: "week", context: ava });
  const receipt = await onA.send({ messageId: "monday", text: "Plan Monday." });
  await a.model.started(0);
  await until(() => heard.some(event => event.type === "phase" && event.phase === "working"), "The other server's subscriber never heard the turn start.");
  await until(() => heard.some(event => event.type === "accepted" && event.messageId === "monday" && event.turnId === receipt.turnId),
    "The other server's subscriber never heard the message admitted.");
  a.model.answer(0, "Monday is planned.");
  const settled = await until(() => heard.find(event => event.type === "settled"), "The other server's subscriber never heard the turn settle.");
  assert.deepEqual([settled.turnId, settled.status, settled.conversationId], [receipt.turnId, "complete", "week"]);
  assert.equal((await onB.read()).conversationLog.at(-1).assistant.text, "Monday is planned.",
    "The saved conversation the subscriber reads again holds the answer");
});

test("the storage contract checks an adapter's turn leases: one write per version, scoped and detached", async () => {
  await verifyConversationStorageContract(sharedStorage().view().storage, { runtime: true });
  const lost = sharedStorage().view().storage;
  await assert.rejects(verifyConversationStorageContract({ ...lost, writeTurnLease: async () => true }, { runtime: true }),
    { message: /A write over a version no longer saved writes nothing/u }, "An adapter that writes over any version fails it");
});

test("a steer the running server took before it stopped is refused to its sender as unconfirmed, never as unsent", async t => {
  const shared = sharedStorage();
  const [onA, onB] = [shared.view(), shared.view()];
  const logger = { warn() {} };
  const leases = view => createConversationTurnLeases({ store: view.storage, timing: turnLease, logger });
  const [a, b] = [leases(onA), leases(onB)];
  const took = Promise.withResolvers();
  // Server A runs Ava's turn; at the beat that takes the steer, it stops, before it says whether it delivered it.
  const { held } = await a.claim("week", { messageId: "monday", authorId: "ava", current: () => ({ turnId: "000001", messageIds: ["monday"] }),
    onStop() {}, onLost() {}, onSteer(steer) { onA.server.stopped = true; took.resolve(steer); } });
  t.after(() => held.release());
  const steer = { messageId: "after", text: "Continue differently", origin: "user", attachmentIds: [] };
  const steering = b.steer("week", steer);
  // The holder takes the steer as it was queued.
  assert.deepEqual(await took.promise, { ...steer, state: "queued" });
  const unconfirmed = { statusCode: 409, code: "conversation_delivery_uncertain",
    message: "The server running this answer stopped before it confirmed this instruction.", messageCode: "assistant.conversation.steerUnconfirmed" };
  await assert.rejects(steering, unconfirmed, "the sender waits out the lease, then hears the steer may have reached the turn");
  // The next turn takes the lapsed lease over and keeps the steer refused as unconfirmed for a sender who asks again.
  const next = await b.claim("week", { messageId: "tuesday", authorId: "ava", current: () => ({ turnId: "000002", messageIds: ["tuesday"] }),
    onStop() {}, onLost() {}, onSteer() { assert.fail("A refused steer is never delivered to the next turn."); } });
  assert.equal(next.abandoned, true);
  t.after(() => next.held.release());
  await assert.rejects(leases(shared.view()).steer("week", steer), unconfirmed);
});

test("a runtime names the turn lease methods its storage lacks, which it needs to share turns across servers", () => {
  const plain = createConversationRuntime({ storage: createMemoryConversationStorage(), authorize: () => true });
  assert.deepEqual(plain.missingTurnLeaseMethods, ["readTurnLease", "writeTurnLease"]);
  const shared = createConversationRuntime({ storage: sharedStorage().view().storage, authorize: () => true });
  assert.deepEqual(shared.missingTurnLeaseMethods, []);
});

// A Claude process the test controls: "steering" answers with progress and keeps its turn open, so a steer can
// reach it; any other text is answered at once.
const CLAUDE = `
  import { createInterface } from "node:readline";
  import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
  import path from "node:path";
  const args = process.argv.slice(2);
  const emit = value => process.stdout.write(JSON.stringify(value) + "\\n");
  if (args[0] === "auth") {
    emit({ loggedIn: true, authMethod: "claude.ai", email: readFileSync(process.env.TEST_ACCOUNT, "utf8") });
    process.exit(0);
  }
  const option = name => args[args.indexOf(name) + 1];
  const id = option(args.includes("--resume") ? "--resume" : "--session-id");
  const project = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[^a-zA-Z0-9]/gu, "-"));
  mkdirSync(project, { recursive: true });
  const record = frame => appendFileSync(path.join(project, id + ".jsonl"), JSON.stringify(frame) + "\\n");
  createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    if (frame.type === "control_response") return;
    if (frame.type === "control_request") {
      emit({ type: "control_response", response: { request_id: frame.request_id, subtype: "success", response: {} } });
      if (frame.request.subtype === "interrupt") emit({ type: "result", subtype: "success", terminal_reason: "aborted_streaming", result: "" });
      return;
    }
    record(frame);
    emit(frame);
    const text = typeof frame.message.content === "string" ? frame.message.content
      : frame.message.content.filter(part => part.type === "text").map(part => part.text).join(" ");
    const answer = { type: "assistant", uuid: frame.uuid + "-answer", message: { id: frame.uuid + "-answer", content: [{ type: "text", text: "Answer: " + text }] } };
    // A shared conversation's message reaches Claude after its author's name.
    if (text.endsWith("steering")) {
      answer.message.content[0].text = "Initial progress";
      answer.message.stop_reason = "end_turn";
      record(answer); emit(answer);
      return;
    }
    record(answer); emit(answer);
    emit({ type: "result", subtype: "success", result: answer.message.content[0].text });
  });
`;

/**
 * Copies of a Claude application over one file storage, on machines of their own: `machine(name)` sets one up (its
 * working directory, Claude home and processes, which copies on one machine share) and returns a function that starts
 * a copy there, with `options` added to its runtime.
 */
async function claudeMachines(t, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-steer-"));
  const runtimes = [];
  t.after(async () => {
    try { for (const runtime of runtimes) await runtime.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const storage = createFileConversationStorage({ directory: path.join(directory, "storage") });
  async function machine(name) {
    const home = path.join(directory, name);
    const command = path.join(home, "claude.mjs");
    const account = path.join(home, "claude", ".credentials.json");
    await mkdir(path.dirname(account), { recursive: true });
    await writeFile(account, "owner@example.test");
    await writeFile(command, `#!${process.execPath}\n${CLAUDE}`, { mode: 0o700 });
    // A test-only environment: the stand-in Claude never sees the shell's keys.
    const env = testEnvironment({ HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "claude"), TEST_ACCOUNT: account });
    return () => {
      const runtime = createConversationRuntime({ engine: "claude", storage, authorize: () => true, turnLease,
        host: { workdir: home, env, commands: { claude: command } }, ...options });
      runtimes.push(runtime);
      return runtime;
    };
  }
  return { machine };
}

const claudeConfiguration = { systemPrompt: "Plan the week.", model: "test-model", effort: "high" };

/** Ava's turn on the first of two copies on one machine, kept running until it is steered or stopped. */
async function runningOnFirstCopy(t, options) {
  const { machine } = await claudeMachines(t, options);
  const first = await machine("first");
  const [a, b] = [first(), first()];
  const onA = await a.open({ id: "week", context: ava, configuration: claudeConfiguration });
  const progress = Promise.withResolvers();
  await onA.subscribe(event => { if (event.type === "message" && event.text === "Initial progress") progress.resolve(); });
  await onA.send({ messageId: "before", text: "steering" });
  await progress.promise;
  return { onA, b, machine };
}

test("a steer through another copy on the engine's machine reaches the running turn; a copy on another machine is refused",
  async t => {
  const { onA, b, machine } = await runningOnFirstCopy(t);
  const elsewhere = (await machine("second"))();
  await assert.rejects(elsewhere.open({ id: "week", context: ava }), { messageCode: "assistant.claude.otherHostConfiguration" },
    "A copy on another machine cannot reach the engine's process, and says so");
  const onB = await b.open({ id: "week", context: ava });
  const steered = await onB.send({ messageId: "after", text: "Continue differently", steer: true });
  assert.equal(steered.status, "accepted");
  assert.equal(steered.messageId, "after");
  const state = await onA.wait();
  assert.equal(state.error, "");
  assert.deepEqual(state.conversationLog.map(turn => turn.assistant?.text), ["Initial progress", "Answer: Continue differently"]);
  assert.equal(state.conversationLog[1].turnId, steered.turnId);
});

test("another person's steer through another copy is refused there, and nothing reaches the running turn", async t => {
  const { onA, b } = await runningOnFirstCopy(t, {
    messageAuthor: ({ context }) => ({ id: context.actor.id, name: context.actor.displayName })
  });
  const onB = await b.open({ id: "week", context: ben });
  await assert.rejects(onB.send({ messageId: "after", text: "Continue differently", steer: true }),
    { code: "conversation_steer_other_author", status: 409, messageCode: "assistant.conversation.steerOtherAuthor" });
  await onA.cancel();
  const state = await onA.wait();
  assert.deepEqual(state.conversationLog.map(turn => submittedText(turn)), ["steering"], "No steer was queued for the running turn");
});

test("a steer with files through another copy, whose sender cannot be shown to be the turn's author, is refused there", async t => {
  const resolved = [];
  const { onA, b } = await runningOnFirstCopy(t, { attachments: { resolve: async request => {
    resolved.push(request.context.actor.id);
    return { attachments: request.attachmentIds.map(attachmentId => ({ attachmentId, fileName: "plan.txt", size: 4 })),
      content: [{ type: "text", text: "plan" }] };
  } } });
  const onB = await b.open({ id: "week", context: ben });
  // Without message authors, the running copy would read Ben's files as Ava, whose turn it runs.
  await assert.rejects(onB.send({ messageId: "after", text: "Read this", attachmentIds: ["ava-only"], steer: true }),
    { code: "conversation_steer_attachments_unverified", status: 409 });
  await onA.cancel();
  const state = await onA.wait();
  assert.deepEqual(state.conversationLog.map(turn => submittedText(turn)), ["steering"], "No steer was queued for the running turn");
  assert.deepEqual(resolved, [], "No file was read for the refused steer");
});

const submittedText = turn => (turn.user || turn.system)?.text;
