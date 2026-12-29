import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createFileConversationStorage } from "../src/server/conversation/index.js";
import { createCodexConversationStore } from "../src/server/conversation/codexConversationStore.js";
import { createReentrantConversationStorage } from "../src/server/conversation/storage.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import { createConversationStreams } from "../src/server/conversation/streams.js";
import { createLocalConversationExecution } from "../src/server/conversation/localExecution.js";
import { REFUSALS_WITHOUT_STEP } from "../src/server/conversation/tools.js";
import { createCodexConversationDriver } from "../src/server/conversation/providers/codexDriver.js";
import { createCodexAppServerProviderOwner } from "../src/server/conversation/codexProviderOwner.js";
import { CodexAppServerJsonRpcClient } from "../src/server/conversation/codexClient.js";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { holdDeadlines } from "./fixtures/heldDeadlines.js";
import { configuration, input, lostAcknowledgement, nativeReceived, apiOptions, select, fixture, applicationActions } from "./fixtures/codexConversationSession.js";
import { sendCostAt, withoutSize } from "./fixtures/longConversation.js";

// A saved message as the runtime reads it, without the storage's revision stamps.
const asRead = ({ transcriptRevision: _revision, transcriptRemovals: _removals, ...message }) => message;

// Codex conversation sessions: goals, admission and steering, the shared process and its restarts, account changes
// and stops. codexConversationSessionTools.test.js has the rest.

test("a Codex send reads and writes as much at 12,000 saved turns as at 500, its native turn's end included", async t => {
  const costs = await sendCostAt(async measured => {
    // Reasoning in two fragments is written once or twice as the fragments meet the driver's writes, which is timing,
    // not history: both sizes get it in one fragment, so only the history differs between them.
    const f = await fixture(t, { storage: () => measured.storage, oneReasoningFragment: true });
    return async messageId => {
      await f.conversation.send({ messageId, text: `Question ${messageId}` });
      const state = await f.conversation.wait({ limit: 1 });
      assert.equal(state.conversationLog.at(-1).metadata.runtime.status, "complete", state.error);
    };
  });
  assert.deepEqual(withoutSize(costs[1]), withoutSize(costs[0]), JSON.stringify(costs));
});

test("a Codex turn's end gives its outcome to every turn its native turn wrote, not only its request's", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "before", text: "steering" });
  const [request] = (await f.conversation.read()).conversationLog;
  const { segmentId, nativeTurnId } = request.metadata.runtime;
  assert.ok(nativeTurnId);
  // A turn the native turn's history wrote, as the Codex store saves a user message the runtime did not author.
  const turnId = await f.storage.write("conversation", async transaction => {
    const id = await transaction.nextTurnId();
    await transaction.appendMessage(id, { role: "user", messageId: "native-only", text: "Typed into the native session",
      at: new Date().toISOString(), turnMetadata: { runtime: { status: "running", engine: "codex", segmentId, origin: "user", nativeTurnId } } });
    return id;
  });
  await f.conversation.cancel();
  const turns = (await f.conversation.read()).conversationLog;
  assert.deepEqual(turns.map(turn => [turn.turnId, turn.metadata.runtime.status]), [[request.turnId, "cancelled"], [turnId, "cancelled"]]);
});

test("marked native output keeps its admitted private turn while human messages are queued", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-private-output-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createReentrantConversationStorage(createFileConversationStorage({ directory }));
  const transcript = createConversationTranscript({ storage, applicationTurns: true });
  for (const [role, method] of [["assistant", "writeConversationAssistantMessage"],
    ["commentary", "writeConversationCommentaryMessage"], ["thinking", "writeConversationThinkingMessage"]]) {
    const scope = `private-${role}`, segmentId = `segment-${role}`;
    const nativeIdentity = { threadId: `thread-${role}`, turnId: `native-${role}` };
    const privateTurnId = await storage.write(scope, async transaction => {
      await transaction.writeMetadata({ runtime: { engine: "codex", segmentId, binding: {
        threadId: nativeIdentity.threadId, codexAppServerRun: {
          providerThreadId: nativeIdentity.threadId, providerTurnId: nativeIdentity.turnId, outerTurnId: "private-input"
        }
      } } });
      const turnId = await transaction.nextTurnId();
      await transaction.appendMessage(turnId, { role: "system", origin: "application", messageId: "private-input",
        text: "The admitted application envelope", at: "2026-10-10T00:00:00.000Z",
        turnMetadata: { runtime: { status: "running", engine: "codex", segmentId, origin: "application",
          completedEnvelope: true, nativeTurnId: nativeIdentity.turnId } } });
      return turnId;
    });
    await transcript.writeConversationUserMessage(scope, { messageId: "queued-B", text: "Wait, discuss it first" });
    await transcript.writeConversationUserMessage(scope, { messageId: "queued-C", text: "Only read the guide" });
    const before = await transcript.readConversationLog(scope);
    const store = createCodexConversationStore({ storage, scope, segmentId, isCurrent: () => true,
      transcript, streams: createConversationStreams() });
    assert.equal(await store[method](scope), null, "Omitted native output remains an empty no-op");
    await assert.rejects(transcript[method](scope, { turnId: "missing-private-turn", text: "Do not retarget" }),
      /original turn no longer exists/);
    assert.deepEqual(await transcript.readConversationLog(scope), before, "Missing exact targets leave every row untouched");
    const input = { messageId: `native-message-${role}`, outputId: `native-output-${role}`,
      text: "Private native output", nativeIdentity };
    const written = await store[method](scope, input);
    assert.equal(written.turnId, privateTurnId);
    const message = written.messages.find(message => message.role === role);
    assert.equal(message.messageId, input.messageId);
    assert.equal(message.outputId, input.outputId);
    assert.equal(message.text, input.text);
    assert.deepEqual((await transcript.readConversationLog(scope)).slice(1), before.slice(1),
      "Later human questions retain their exact words and no native reply/progress");
    assert.equal(await store[method](scope, input), null, "The same native message is saved only once");
    assert.equal((await transcript.readConversationLog(scope, { presentation: true })).some(turn =>
      turn.messages.some(message => message.text === input.text)), false, "Private carrier output stays out of human history");
    if (role === "assistant") {
      const corrected = await store.upsertConversationAssistantMessage(scope, {
        turnId: privateTurnId, text: "Corrected private native output", nativeIdentity
      });
      assert.equal(corrected.assistant.messageId, input.messageId);
      assert.equal(corrected.assistant.outputId, input.outputId);
      assert.equal(corrected.assistant.text, "Corrected private native output");
    }
    await transcript.writeConversationAssistantMessage(scope, { messageId: "ordinary-final", text: "Ordinary unpinned final" });
    assert.equal((await transcript.readConversationLog(scope)).at(-1).assistant.text, "Ordinary unpinned final",
      "The generic transcript still pairs unpinned output with the latest open human turn");
    const retained = await transcript.readConversationLog(scope);
    await storage.write(scope, async transaction => {
      const metadata = await transaction.readMetadata();
      metadata.runtime.binding.codexAppServerRun.outerTurnId = "missing-private-input";
      metadata.runtime.request = { messageId: "missing-private-input", origin: "application", completedEnvelope: true };
      await transaction.writeMetadata(metadata);
    });
    await assert.rejects(store[method](scope, { ...input, messageId: "lost-private-output" }), /original turn no longer exists/,
      "A pending marked receipt cannot fall back to a later human row when its private turn is absent");
    assert.throws(() => store[method]("foreign-scope", input), /another conversation/);
    assert.deepEqual(await transcript.readConversationLog(scope), retained);
  }
});

test("Codex structured output uses the existing native turn setting without changing conversation identity", async t => {
  const outputSchema = { type: "object", additionalProperties: false,
    properties: { answer: { type: "string", maxLength: 32 } }, required: ["answer"] };
  const f = await fixture(t, { configuration: { ...configuration, outputSchema } });
  await f.conversation.send(input);
  const first = await f.conversation.wait();
  assert.equal(first.capabilities.structuredOutput, true);
  assert.deepEqual(first.configuration.outputSchema, outputSchema);
  const turns = () => f.trace().then(rows => rows.filter(row => row.method === "turn/start"));
  assert.deepEqual((await turns())[0].params.outputSchema, outputSchema);
  const threadId = (await f.storage.read("conversation", tx => tx.readMetadata())).runtime.binding.threadId;
  await assert.rejects(f.conversation.configure({ outputSchema: { type: "string" } }), /finite positive maxLength/);
  assert.equal((await turns()).length, 1, "An unbounded schema fails before another provider turn");
  assert.deepEqual((await f.conversation.read()).configuration.outputSchema, outputSchema);
  await f.conversation.configure({ outputSchema: undefined });
  await f.conversation.send({ messageId: "ordinary", text: "Use ordinary output" });
  await f.conversation.wait();
  assert.equal(Object.hasOwn((await turns())[1].params, "outputSchema"), false);
  assert.equal((await f.storage.read("conversation", tx => tx.readMetadata())).runtime.binding.threadId, threadId);
});

test("native binding writes preserve the current original run without copying it to a replacement", async t => {
  const f = await fixture(t);
  const savedRun = { id: "codex_app_server", state: "completed", active: false,
    outerTurnId: "outer-before-open", providerTurnId: "native-before-open", sentinel: { kept: true },
    events: [{ kind: "complete", detail: { kept: true } }] };
  async function writeRun(run) {
    await f.storage.write("conversation", async transaction => {
      const metadata = await transaction.readMetadata();
      metadata.runtime.binding.codexAppServerRun = run;
      await transaction.writeMetadata(metadata);
    });
  }
  const state = () => f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime);
  await writeRun(savedRun);
  await f.conversation.send(input);
  await f.conversation.wait();
  function assertAdvanced(run, previous, messageId, threadId) {
    assert.deepEqual(run.sentinel, previous.sentinel);
    assert.deepEqual(run.events.slice(0, previous.events.length), previous.events,
      "Binding writes preserve the exact ordered event prefix from the current store.");
    const kinds = run.events.slice(previous.events.length).map(event => event.kind);
    const claimed = kinds.indexOf("codex-app-server-turn-claimed");
    const active = kinds.indexOf("codex-app-server-turn-active");
    const finalizing = kinds.indexOf("codex-app-server-turn-finalizing");
    const idle = kinds.indexOf("codex-app-server-turn-idle");
    assert.ok(claimed >= 0 && claimed < active && active < finalizing && finalizing < idle);
    assert.equal(run.outerTurnId, messageId);
    assert.equal(run.providerThreadId, threadId);
    assert.ok(run.providerTurnId);
    assert.notEqual(run.providerTurnId, previous.providerTurnId);
    assert.equal(run.state, "completed");
    assert.equal(run.active, false);
  }
  const firstState = await state();
  assertAdvanced(firstState.binding.codexAppServerRun, savedRun, input.messageId, firstState.binding.threadId);
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  const latestRun = { ...savedRun, outerTurnId: "outer-latest", providerTurnId: "native-latest",
    events: [...savedRun.events, { kind: "later-record", unknownField: [1, 2] }] };
  await writeRun(latestRun);
  await reopened.send({ messageId: "after-open", text: "Continue" });
  const completed = await reopened.wait();
  const latestState = await state();
  const advancedRun = latestState.binding.codexAppServerRun;
  assertAdvanced(advancedRun, latestRun, "after-open", latestState.binding.threadId);
  await reopened.replace({ operationId: "fresh-native", expectedSegmentId: completed.segmentId,
    reason: "renewal", briefing: "Continue the saved work." });
  const replacement = await state();
  assert.equal(Object.hasOwn(replacement.binding, "codexAppServerRun"), false);
  assert.deepEqual(replacement.predecessors.at(-1).binding.codexAppServerRun, advancedRun);
});

test("Codex exposes the durable native identity before dispatch, respects a rejected gate and never runs a goal as a message", async t => {
  const f = await fixture(t);
  await f.first.close();
  const driver = createCodexConversationDriver(f.driverOptions);
  const readBinding = () => f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  const storage = createReentrantConversationStorage(f.storage);
  const segmentId = await storage.read("conversation", async tx => (await tx.readMetadata()).runtime.segmentId);
  const store = createCodexConversationStore({ storage, scope: "conversation", segmentId, isCurrent: () => true,
    transcript: createConversationTranscript({ storage }), streams: createConversationStreams() });
  const provider = await driver.open({ binding: await readBinding(),
    conversation: { sessionId: "conversation", runtime: { store, getSession: store.getSession }, publish() {}, checkpoint() {} },
    writeBinding: binding => f.storage.write("conversation", async tx => {
      const metadata = await tx.readMetadata();
      const { codexAppServerRun: _stale, ...next } = binding;
      metadata.runtime.binding = { ...next, ...(metadata.runtime.binding.codexAppServerRun
        ? { codexAppServerRun: metadata.runtime.binding.codexAppServerRun } : {}) };
      await tx.writeMetadata(metadata);
    }),
    onFailure() {}
  });
  const blocked = new Error("Dispatch stopped by the persisted delivery gate.");
  let checked = false;
  try {
    await assert.rejects(provider.run({ configuration, input: { ...input, goal: { action: "set", objective: "Finish the goal" } },
      signal: new AbortController().signal,
      beforeDispatch() { assert.fail("A goal is never dispatched as a message."); },
      accept() { assert.fail("A goal is never admitted as a message."); },
      onMessage() {}, onEvent() {}
    }), { message: "Codex goals are controls. Inspect any unresolved goal-message record before continuing.",
      messageCode: "assistant.codex.goalsAreControls" });
    await assert.rejects(provider.run({ configuration, input, signal: new AbortController().signal,
      async beforeDispatch(identity) {
        assert.deepEqual(identity, { threadId: (await readBinding()).threadId });
        assert.ok(identity.threadId);
        checked = true;
        throw blocked;
      },
      accept() { assert.fail("A rejected dispatch must not admit the message."); },
      onMessage() {}, onEvent() {}
    }), error => error === blocked);
    assert.equal(checked, true);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 0);
  } finally { await provider.dispose(); }
});

test("Codex goal controls preserve native scheduling without authored command messages", async t => {
  const f = await fixture(t);
  const state = await f.conversation.read();
  assert.deepEqual(state.capabilities.goalCommands, {
    set: { delivery: "control", interruptsTurn: false }, resume: { delivery: "control", interruptsTurn: false },
    pause: { delivery: "control", interruptsTurn: true }, cancel: { delivery: "control", interruptsTurn: false }
  });
  const command = { action: "set", objective: "Finish the goal", expectedSegmentId: state.segmentId, tokenBudget: 40 };
  const events = [];
  await f.conversation.subscribe(event => events.push(event));
  assert.equal((await f.conversation.updateGoal(command)).objective, command.objective);
  const completed = await settledNativeGoal(f);
  assert.equal(completed.error, "");
  assert.equal(completed.goal.status, "budgetLimited");
  assert.equal(completed.goal.tokensUsed, 45);
  assert.equal(completed.conversationLog.some(turn => turn.user || turn.system), false);
  assert.equal(completed.pendingRequest, null);
  const saved = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime);
  assert.equal(Object.hasOwn(saved.binding, "goalRequest"), false);
  assert.equal(Object.hasOwn(saved.binding, "goalReceipt"), false);
  assert.equal(saved.binding.codexAppServerRun.providerThreadId, saved.binding.threadId);
  assert.equal(saved.binding.codexAppServerRun.providerGoalStatus, "budgetLimited");
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "thread/goal/set").length, 1);
  assert.equal(trace.filter(row => row.method === "turn/start").length, 0);
  assert.equal(trace.some(row => row.method === "thread/inject_items"), false);
  assert.equal(trace.find(row => row.method === "thread/start").params.config.features.goals, true);
  assert.equal(events.filter(event => event.type === "accepted").length, 0);
  assert.ok(events.some(event => event.type === "goal" && event.goal?.status === "budgetLimited"));
});

test("a goal added during ordinary Codex work preserves its answer, tool receipt and native turn", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  let calls = 0;
  const authorized = [];
  const context = { actor: { id: "original" }, surface: "app", permissions: ["numbers.read"] };
  const f = await fixture(t, { context, checkpoints: true,
    actions: applicationActions(async () => {
      calls++;
      if (calls === 1) { entered.resolve(); return complete.promise; }
      return { value: calls };
    }),
    authorize: ({ context, operation }) => { if (operation === "tool") authorized.push(context.actor.id); return true; }
  });
  await f.conversation.send({ messageId: "ordinary", text: "tools" });
  await entered.promise;
  const before = await f.conversation.read();
  const other = await f.first.open({ id: "conversation", context: { ...context, actor: { id: "goal-owner" } } });
  const command = { action: "set", messageId: "during", objective: "tools goal", expectedSegmentId: before.segmentId, tokenBudget: 40 };
  await other.updateGoal(command);
  const admitted = await other.read();
  assert.equal(admitted.conversationLog[0].metadata.runtime.nativeTurnId, before.conversationLog[0].metadata.runtime.nativeTurnId);
  assert.equal(admitted.conversationLog[0].metadata.applicationTools.at(-1).status, "running");
  assert.equal(admitted.conversationLog.length, 1);
  assert.equal(admitted.pendingRequest, null);
  complete.resolve({ value: 42 });
  const state = await other.wait();
  assert.equal(state.error, "");
  assert.equal(state.goal.status, "budgetLimited");
  assert.equal(state.conversationLog.filter(turn => turn.user || turn.system).length, 1);
  assert.equal(state.conversationLog[0].metadata.applicationTools.find(call => call.name === "assistant_action_execute").result.result.result.value, 42);
  assert.equal(state.conversationLog[0].metadata.runtime.goalMessageId, undefined);
  assert.equal(state.conversationLog[0].metadata.runtime.nativeTurnId, before.conversationLog[0].metadata.runtime.nativeTurnId);
  assert.equal(state.conversationLog[0].metadata.applicationTools.length, 12);
  assert.equal(calls, 4);
  assert.ok(authorized.includes("original"));
  assert.equal(authorized.every(actor => actor === "original"), true);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.filter(row => row.method === "thread/goal/set").length, 1);
  assert.equal(trace.filter(row => row.args).length, 1);
  assert.equal(trace.some(row => row.method === "thread/inject_items"), false);
});

test("older uncertain Codex goal-message records remain inspection-only", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  const before = await f.conversation.wait();
  const command = { action: "set", expectedGoalId: null, expectedSegmentId: before.segmentId, objective: "Old goal" };
  await f.storage.write("conversation", async transaction => {
    const metadata = await transaction.readMetadata();
    const pending = { messageId: "old-goal", text: command.objective, origin: "user", attachments: [], goal: command,
      at: "2026-01-01T00:00:00.000Z", attempted: true, threadId: metadata.runtime.binding.threadId,
      message: "Old frozen native prompt", seen: metadata.runtime.changeover.engines.codex.seen };
    // The authored request, and its frozen prompt as Codex's pending attempt.
    const { attempted, threadId, message, seen, ...authored } = pending;
    metadata.runtime.request = authored;
    metadata.runtime.changeover.engines.codex.pending = { messageId: pending.messageId, message, displayMessage: pending.text,
      displayAttachments: [], attachmentIds: [], seen, attempted, threadId };
    metadata.runtime.binding.goalRequest = { messageId: pending.messageId, afterTurnId: "old-boundary", command };
    metadata.runtime.binding.goalReceipt = { messageId: pending.messageId, afterTurnId: "old-boundary" };
    await transaction.writeMetadata(metadata);
    const turnId = await transaction.nextTurnId();
    await transaction.appendMessage(turnId, { role: "user", ...pending,
      turnMetadata: { runtime: { engine: "codex", segmentId: before.segmentId, status: "interrupted" } } });
  });
  const snapshot = () => f.storage.read("conversation", async transaction => ({ metadata: await transaction.readMetadata(),
    turns: await Promise.all((await transaction.listTurnIds()).map(id => transaction.readTurn(id))) }));
  const saved = await snapshot();
  await assert.rejects(f.conversation.updateGoal(command), { statusCode: 409, code: "conversation_delivery_uncertain",
    message: "Check the uncertain command's delivery before changing the goal.",
    messageCode: "assistant.conversation.goalCommandDeliveryUncertain" });
  const inspected = await f.conversation.inspectDelivery({ messageId: "old-goal" });
  assert.equal(inspected.status, "accepted");
  assert.match(inspected.recoveryLimitation, /offline inspection/);
  assert.deepEqual(await snapshot(), saved);
  await f.storage.write("conversation", async transaction => {
    const metadata = await transaction.readMetadata();
    delete metadata.runtime.request;
    delete metadata.runtime.changeover.engines.codex.pending;
    await transaction.writeMetadata(metadata);
  });
  const bindingOnly = await snapshot();
  await assert.rejects(f.conversation.updateGoal(command), { statusCode: 409, code: "conversation_delivery_uncertain",
    message: "A goal command from an earlier runtime has unresolved delivery. Inspect its saved state before changing the goal.",
    messageCode: "assistant.conversation.earlierGoalCommandUnresolved" });
  assert.deepEqual(await snapshot(), bindingOnly);
  assert.equal((await f.trace()).filter(row => row.method === "thread/goal/set").length, 0);
});

test("Cancel stops observed Codex work without implicitly pausing its standalone goal, and says who stopped it", async t => {
  const f = await fixture(t, { context: { actor: { id: "owner" } } });
  const { segmentId } = await f.conversation.read();
  const goal = await f.conversation.updateGoal({ action: "set", objective: "wait goal", expectedSegmentId: segmentId });
  assert.equal((await f.conversation.read()).status, "working");
  assert.deepEqual(await f.conversation.cancel(), { stopped: true });
  const stopped = await f.conversation.read();
  assert.equal(stopped.status, "ready");
  // Work no turn of this runtime runs (Codex's own goal turn) stops with the same sentence and fields as any turn.
  assert.deepEqual([stopped.error, stopped.errorMessageCode, stopped.stopped?.by, stopped.stopped?.name],
    ["Stopped by someone.", "assistant.conversation.stoppedBySomeone", "person", undefined]);
  assert.equal((await f.conversation.readGoal()).status, "active");
  assert.equal((await f.conversation.read()).conversationLog.some(turn => turn.user || turn.system), false);
  assert.deepEqual((await f.trace()).filter(row => row.method === "thread/goal/set").map(row => row.params.status), ["active"]);
  await f.conversation.updateGoal({ action: "pause", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  assert.equal((await f.conversation.readGoal()).status, "paused");
  assert.deepEqual(await f.conversation.cancel(), { stopped: false });
});

test("explicit Codex steering joins the original active goal without inventing a starting run", async t => {
  const f = await fixture(t);
  const { segmentId } = await f.conversation.read();
  const goal = await f.conversation.updateGoal({ action: "set", objective: "wait goal", expectedSegmentId: segmentId });
  const original = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding.codexAppServerRun);
  assert.equal(original.active, true);
  const receipt = await f.conversation.send({ messageId: "steer-control", text: "Finish this part", steer: true });
  assert.equal(receipt.status, "accepted");
  await f.conversation.updateGoal({ action: "pause", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  const completed = await f.conversation.wait();
  assert.equal(completed.error, "");
  const authored = completed.conversationLog.filter(turn => turn.user || turn.system);
  assert.equal(authored.length, 1);
  assert.equal(authored[0].user.messageId, "steer-control");
  assert.equal(authored[0].metadata.runtime.nativeTurnId, original.providerTurnId);
  assert.equal(authored[0].assistant.text, "Steered: Finish this part");
  const stored = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding.codexAppServerRun);
  assert.equal(stored.outerTurnId, original.outerTurnId);
  assert.equal(stored.events.some(event => event.kind === "codex-app-server-turn-claimed"), false);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 0);
  assert.deepEqual(trace.filter(row => row.method === "turn/steer").map(row => ({
    threadId: row.params.threadId, turnId: row.params.expectedTurnId, messageId: row.params.clientUserMessageId
  })), [{ threadId: original.providerThreadId, turnId: original.providerTurnId, messageId: "steer-control" }]);
});

test("a rejected goal leaves ordinary Codex work running and steerable", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "ordinary", text: "steering" });
  const { segmentId } = await f.conversation.read();
  await assert.rejects(f.conversation.updateGoal({ action: "set", messageId: "rejected-goal", objective: "rejected goal",
    expectedSegmentId: segmentId }), /Goal rejected/);
  const pending = await f.conversation.read();
  assert.equal(pending.pendingRequest, null);
  assert.equal(pending.conversationLog.length, 1);
  await f.conversation.send({ messageId: "finish", text: "Finish now", steer: true });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.equal(state.conversationLog.at(-1).assistant.text, "Steered: Finish now");
  assert.equal((await f.trace()).filter(row => row.args).length, 1);
});

test("a native create_goal retains its authored owner and recovers only the exact tracked result", async t => {
  const f = await fixture(t, { checkpoints: true });
  await f.conversation.send({ messageId: "native", text: "native-goal" });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.equal(state.goal.status, "complete");
  assert.deepEqual(state.conversationLog.filter(turn => turn.user || turn.system).map(turn => turn.user.messageId), ["native"]);
  assert.equal(state.conversationLog.some(turn => turn.system?.text === "Continue working on the goal."), false);
  const native = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
  const lastTurnId = native.turns.at(-1).id;
  const checkpoint = f.checkpoints.find(record => record.metadata.runtime.binding.codexAppServerRun?.providerTurnId === lastTurnId &&
    record.metadata.runtime.binding.codexAppServerRun.active &&
    !record.turns.some(([, turn]) => turn.messages.some(message => message.role === "assistant" && message.text === "Goal reply 3")));
  assert.ok(checkpoint, "The original owner must persist successor ownership before its output.");
  assert.equal(checkpoint.metadata.runtime.binding.codexAppServerRun.outerTurnId, "native");
  const savedReplies = checkpoint.turns.flatMap(([, turn]) => turn.messages.filter(message => message.role === "assistant").map(asRead));
  await f.restore(checkpoint);
  const reopened = await f.runtime().open({ id: "conversation" });
  const receipt = await reopened.inspectDelivery({ messageId: "native" });
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.recoveryLimitation, undefined);
  const recovered = await reopened.read();
  const replies = recovered.conversationLog.flatMap(turn => turn.messages.filter(message => message.role === "assistant"));
  for (const saved of savedReplies) assert.deepEqual(replies.find(message => message.messageId === saved.messageId), saved);
  assert.equal(replies.filter(message => message.text === "Goal reply 3").length, 1);
  assert.deepEqual(recovered.conversationLog.filter(turn => turn.user || turn.system).map(turn => turn.user.messageId), ["native"]);
  await reopened.inspectDelivery({ messageId: "native" });
  assert.deepEqual((await reopened.read()).conversationLog, recovered.conversationLog);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  assert.equal((await f.trace()).some(row => row.method === "thread/goal/set"), false);
});

test("Pause goal stops the active Codex conversation and preserves its goal for Resume", async t => {
  const f = await fixture(t);
  const { segmentId } = await f.conversation.read();
  const goal = await f.conversation.updateGoal({ action: "set", objective: "wait goal", tokenBudget: 100,
    expectedSegmentId: segmentId });
  assert.equal((await f.conversation.read()).status, "working");
  const paused = await f.conversation.updateGoal({ action: "pause", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  assert.equal(paused.id, goal.id);
  assert.equal(paused.objective, goal.objective);
  assert.equal(paused.tokenBudget, goal.tokenBudget);
  assert.equal(paused.status, "paused");
  assert.equal((await f.conversation.read()).status, "ready");
  const trace = await f.trace();
  const pause = trace.findIndex(row => row.method === "thread/goal/set" && row.params.status === "paused");
  const stop = trace.findIndex(row => row.method === "turn/interrupt");
  assert.ok(pause >= 0 && stop > pause, "goal scheduling stops before interrupting the active turn");
  assert.equal(trace.filter(row => row.method === "turn/interrupt").length, 1);
  assert.equal(trace.some(row => row.method === "thread/goal/clear"), false);
  await f.conversation.updateGoal({ action: "resume", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  const resumed = await f.conversation.readGoal();
  assert.equal(resumed.id, goal.id);
  assert.equal(resumed.status, "active");
});

test("Codex goal pause, process restart, resume and clear retain the same goal identity", async t => {
  const f = await fixture(t);
  const { segmentId } = await f.conversation.read();
  await f.conversation.updateGoal({ action: "set", messageId: "start", objective: "wait goal", expectedSegmentId: segmentId });
  const goal = await f.conversation.readGoal();
  assert.equal(goal.status, "active");
  await f.conversation.updateGoal({ action: "pause", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  assert.equal((await f.conversation.readGoal()).status, "paused");
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  assert.equal((await reopened.readGoal()).id, goal.id);
  await reopened.updateGoal({ action: "resume", messageId: "resume", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  assert.equal((await reopened.readGoal()).status, "active");
  assert.equal(await reopened.updateGoal({ action: "cancel", expectedGoalId: goal.id, expectedSegmentId: segmentId }), null);
  assert.equal(await reopened.readGoal(), null);
  await reopened.cancel();
  assert.equal((await reopened.wait()).status, "ready");
});

test("reading a Codex goal started by another native client does not pause it", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  assert.equal((await f.conversation.wait()).status, "ready");
  const { args } = (await f.trace()).find(row => row.args);
  const external = new CodexAppServerJsonRpcClient({ endpoint: args[args.indexOf("--listen") + 1] });
  await external.connect();
  try {
    await external.initialize();
    const { id: threadId } = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
    const { goal } = await external.request("thread/goal/set", { threadId, objective: "wait goal", status: "active" });
    for (let index = 0; index < 2; index++) {
      const observed = await f.conversation.readGoal();
      assert.equal(observed.status, "active");
      assert.equal(observed.objective, goal.objective);
    }
    assert.equal((await external.request("thread/goal/get", { threadId })).goal.status, "active");
    assert.equal((await f.trace()).filter(row => row.method === "thread/goal/set").length, 1);
  } finally { external.close(); }
});

test("goal commands reject stale identity, invalid budgets and unauthorized callers", async t => {
  const f = await fixture(t);
  const { segmentId } = await f.conversation.read();
  const command = { action: "set", objective: "Finish the goal", expectedSegmentId: segmentId };
  await assert.rejects(f.conversation.updateGoal({ ...command, tokenBudget: 0 }), /positive token budget/);
  await assert.rejects(f.conversation.updateGoal({ ...command, expectedSegmentId: "old" }), /conversation changed/);
  await f.conversation.updateGoal(command);
  await f.conversation.wait();
  await assert.rejects(f.conversation.updateGoal(command), /native goal changed/);
  await assert.rejects(f.conversation.updateGoal({ action: "cancel", expectedSegmentId: segmentId, expectedGoalId: "stale" }), /native goal changed/);
  const denied = await fixture(t, { authorize: ({ operation }) => operation !== "goal" });
  await assert.rejects(denied.conversation.updateGoal({ ...command, expectedSegmentId: (await denied.conversation.read()).segmentId }), { statusCode: 403 });
});

test("accepted Codex output is recovered after a restart without resending the request", async t => {
  const f = await fixture(t, { checkpoints: true });
  await f.conversation.send({ ...input, text: "blocks-without-phase" });
  const finished = await f.conversation.wait();
  const checkpoint = f.checkpoints.find(record => record.turns[0]?.[1].metadata?.runtime?.nativeTurnId &&
    record.turns[0][1].metadata.runtime.status === "running" &&
    record.turns[0][1].messages.some(message => message.role === "commentary" && message.text === "Checking the numbers.") &&
    !record.turns[0][1].messages.some(message => message.role === "assistant"));
  assert.ok(checkpoint, "No checkpoint held the running turn with its commentary and no answer. Each checkpoint's turn " +
    "(status, native turn id, messages): " + JSON.stringify(f.checkpoints.map(record => {
      const turn = record.turns[0]?.[1];
      return [turn?.metadata?.runtime?.status ?? "none", turn?.metadata?.runtime?.nativeTurnId ? "set" : "unset",
        (turn?.messages || []).map(message => message.role === "commentary" ? `commentary "${message.text}"` : message.role)];
    })));
  await f.restore(checkpoint);
  const reopened = await f.runtime().open({ id: "conversation" });
  const receipt = await reopened.inspectDelivery({ messageId: input.messageId });
  assert.equal(receipt.duplicate, true);
  assert.equal(receipt.recovered, true);
  const state = await reopened.read();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(state.conversationLog[0].assistant.text, finished.conversationLog[0].assistant.text);
  assert.equal(state.conversationLog[0].commentary[0].text, "Checking the numbers.");
  await reopened.inspectDelivery({ messageId: input.messageId });
  assert.deepEqual((await reopened.read()).conversationLog, state.conversationLog);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

test("a native completed goal cannot certify an application tool with an unknown outcome", async t => {
  let calls = 0;
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  const f = await fixture(t, { actions: applicationActions(async () => ({ value: ++calls })), context, checkpoints: true,
    nativeGoalObjective: "tools goal", limits: { maxToolCalls: 9 } });
  await f.conversation.send({ messageId: "uncertain-effect", text: "native-goal" });
  assert.equal((await f.conversation.wait()).goal.status, "complete");
  const checkpoint = f.checkpoints.find(record => record.turns.some(([, turn]) =>
    turn.messages.some(message => message.role === "user" && message.messageId === "uncertain-effect") &&
    turn.metadata?.applicationTools?.length === 3 && turn.metadata.applicationTools[2].status === "running"));
  assert.ok(checkpoint, "The authored effect reservation must be durable before its result.");
  const [turnId, reserved] = checkpoint.turns.find(([, turn]) =>
    turn.messages.some(message => message.role === "user" && message.messageId === "uncertain-effect"));
  assert.equal(checkpoint.metadata.runtime.binding.codexAppServerRun.outerTurnId, "uncertain-effect");
  await f.restore(checkpoint);
  const reopened = await f.runtime().open({ id: "conversation", context });
  const receipt = await reopened.inspectDelivery({ messageId: "uncertain-effect" });
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.turnId, turnId);
  const state = await reopened.read();
  const authored = state.conversationLog.filter(turn => turn.user || turn.system);
  assert.equal(authored.length, 1);
  assert.equal(authored[0].user.messageId, "uncertain-effect");
  assert.equal(authored[0].metadata.runtime.status, "interrupted");
  assert.match(authored[0].metadata.runtime.error, /tool has no verified result/);
  assert.match(state.error, /tool has no verified result/);
  assert.deepEqual(authored[0].metadata.applicationTools, reserved.metadata.applicationTools);
  await reopened.inspectDelivery({ messageId: "uncertain-effect" });
  assert.deepEqual((await reopened.read()).conversationLog, state.conversationLog);
  assert.equal(calls, 3);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.filter(row => row.toolResponse).length, 9);
  assert.equal(trace.some(row => row.method === "thread/inject_items" || row.method === "thread/goal/set"), false);
});

// The runtime's time limit stops a Codex turn: Codex's own saved run state says so, never a person or the shutdown.
test("a Codex turn the time limit stops says the time limit in Codex's own run state", async t => {
  const timeoutMs = 10_000;
  const setTimer = globalThis.setTimeout;
  let deadline = null;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (deadline || delay !== timeoutMs) return setTimer(callback, delay, ...args);
    deadline = () => callback(...args);
    return setTimer(() => {}, 0);
  });
  const f = await fixture(t, { context: { actor: { id: "owner", displayName: "Ava Moretti" } }, limits: { timeoutMs } });
  await f.conversation.send({ messageId: "limited", text: "steering" });
  assert.equal(typeof deadline, "function", "The request armed its deadline with the configured time limit");
  deadline();
  const snapshot = await f.conversation.wait();
  assert.equal(snapshot.conversationLog[0].metadata.runtime.stopped?.by, "timeLimit");
  const run = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding.codexAppServerRun);
  assert.deepEqual([run.error, run.stopped?.by], ["The conversation request exceeded its time limit.", "timeLimit"]);
});

// A provider error with no person's Stop fails its turn, whenever Codex answers the interrupt that cleans it up: before
// or after the 500 ms grace for a failure's details. Codex reports the interrupted turn first; its answer to the
// interrupt comes 300 ms or 700 ms later.
for (const answeredAfterMs of [300, 700]) {
  test(`a provider error fails its Codex turn when its cleanup interrupt is answered after ${answeredAfterMs} ms`, async t => {
    const f = await fixture(t, { limits: { codexFailureDetailGraceMs: 500 }, interruptAnsweredAfterMs: answeredAfterMs });
    await f.conversation.send({ messageId: "failing", text: "error-only-active" });
    const settled = await f.conversation.wait();
    assert.deepEqual([settled.conversationLog[0].metadata.runtime.status, settled.conversationLog[0].metadata.runtime.stopped],
      ["failed", undefined]);
  });
}

test("native history cannot overwrite cancelled work or turn a failed answer into success", async t => {
  const f = await fixture(t, { context: { actor: { id: "owner" } } });
  await f.conversation.send({ messageId: "cancelled", text: "steering" });
  await f.conversation.cancel();
  await f.conversation.inspectDelivery({ messageId: "cancelled" });
  const stopped = (await f.conversation.read()).conversationLog[0].metadata.runtime;
  assert.equal(stopped.status, "cancelled");
  assert.deepEqual([stopped.error, stopped.stopped?.by, stopped.stopped?.name], ["Stopped by someone.", "person", undefined], "Codex's stopped turn says who stopped it and when, as every engine's does");
  // Codex's own saved run state says the same: a person's Stop through the runtime's handle, never the shutdown.
  const run = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding.codexAppServerRun);
  assert.deepEqual([run.error, run.stopped?.by], ["Stopped by someone.", "person"], "Codex's run state names the Stop's person");
  await f.conversation.send({ messageId: "failed", text: "failed" });
  await f.conversation.wait();
  await f.conversation.inspectDelivery({ messageId: "failed" });
  assert.equal((await f.conversation.read()).conversationLog[1].metadata.runtime.status, "failed");
});

test("automatic goal turns retain all nine application tool receipts on their authored request", async t => {
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  let calls = 0;
  const actions = applicationActions(async () => ({ value: ++calls }));
  const f = await fixture(t, { actions, context, nativeGoalObjective: "tools goal", limits: { maxToolCalls: 9 } });
  await f.conversation.send({ messageId: "tools-goal", text: "native-goal" });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.equal(calls, 3);
  const authored = state.conversationLog.filter(turn => turn.user || turn.system);
  assert.equal(authored.length, 1);
  assert.equal(authored[0].user.messageId, "tools-goal");
  assert.equal(authored[0].metadata.applicationTools.length, 9);
  assert.equal(new Set(authored[0].metadata.applicationTools.map(call => call.id)).size, 9);
  assert.ok(authored[0].metadata.applicationTools.every(call => call.status === "complete"));
  assert.deepEqual(authored[0].metadata.applicationTools.filter(call => call.name === "assistant_action_execute")
    .map(call => call.result.result.result.value), [1, 2, 3]);
  for (const turn of state.conversationLog) {
    assert.equal(turn.metadata.runtime.status, "complete");
    if (turn !== authored[0]) assert.equal(turn.metadata.applicationTools, undefined);
  }
  const replies = state.conversationLog.flatMap(turn => turn.messages.filter(message => message.role === "assistant"));
  for (const text of ["Goal reply 1", "Goal reply 2", "Goal reply 3"]) {
    assert.equal(replies.filter(message => message.text === text).length, 1);
  }
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.filter(row => row.toolResponse).length, 9);
  assert.equal(trace.some(row => row.method === "thread/inject_items" || row.method === "thread/goal/set"), false);
});

// A refused call's result, as Codex receives it.
const refusedCall = response => response.toolResponse.result?.success === false &&
  JSON.parse(response.toolResponse.result.contentItems[0].text).error?.code === "assistant_tool_call_limit";

test("automatic goal turns cannot reset their authored request's application tool budget: calls past it are refused, never run, and the goal ends with the model's answers", async t => {
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  let calls = 0;
  const f = await fixture(t, { actions: applicationActions(async () => ({ value: ++calls })), context,
    nativeGoalObjective: "tools goal", limits: { maxToolCalls: 3 } });
  await f.conversation.send({ messageId: "refused-goal", text: "native-goal" });
  const state = await f.conversation.wait();
  const responses = (await f.trace()).filter(row => row.toolResponse);
  assert.equal(responses.length, 9, "Three calls in each of the three goal turns");
  assert.deepEqual(responses.map(refusedCall), [false, false, false, true, true, true, true, true, true]);
  assert.match(JSON.parse(responses[3].toolResponse.result.contentItems[0].text).error.message,
    /Call no more tools: answer the person from what you have gathered/u);
  assert.equal(calls, 1, "The goal's later turns do not run the action again");
  assert.equal(state.error, "");
  const authored = state.conversationLog.filter(turn => turn.user || turn.system);
  assert.equal(authored[0].metadata.runtime.status, "complete");
  assert.equal(authored[0].metadata.applicationTools.length, 3, "Refused calls are not recorded");
  const replies = state.conversationLog.flatMap(turn => turn.messages.filter(message => message.role === "assistant"));
  for (const text of ["Goal reply 1", "Goal reply 2", "Goal reply 3"]) {
    assert.equal(replies.filter(message => message.text === text).length, 1);
  }
});

// Three calls run, the next REFUSALS_WITHOUT_STEP are refused, and the one after them fails the turn.
const BUDGET_FAILURE_REQUEST = 3 + REFUSALS_WITHOUT_STEP + 1;

for (const deferBudgetCompletion of [false, true]) test(deferBudgetCompletion
  ? "automatic goal tool failure verifies recovery when native completion follows the saved terminal"
  : "a goal that keeps calling application tools past its refused calls' bound fails its authored request", async t => {
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  let calls = 0;
  const f = await fixture(t, { actions: applicationActions(async () => ({ value: ++calls })), context,
    nativeGoalObjective: "endless tools goal", limits: { maxToolCalls: 3 }, deferBudgetCompletion, budgetFailureRequest: BUDGET_FAILURE_REQUEST });
  await f.conversation.send({ messageId: "bounded-goal", text: "native-goal" });
  const state = await f.conversation.wait();
  const trace = await f.trace();
  const responses = trace.filter(row => row.toolResponse);
  assert.equal(responses.length, BUDGET_FAILURE_REQUEST);
  assert.deepEqual(responses.slice(3, -1).map(refusedCall), Array(REFUSALS_WITHOUT_STEP).fill(true));
  assert.match(responses.at(-1).toolResponse.error.message, /application tool-call limit/);
  assert.equal(state.status, "ready");
  assert.match(state.error, /application tool-call limit/);
  assert.equal(calls, 1);
  const authored = state.conversationLog.filter(turn => turn.user || turn.system);
  assert.equal(authored.length, 1);
  assert.equal(authored[0].user.messageId, "bounded-goal");
  assert.equal(authored[0].metadata.runtime.status, "failed");
  assert.equal(authored[0].metadata.applicationTools.length, 3);
  assert.ok(authored[0].metadata.applicationTools.every(call => call.status === "complete"));
  assert.equal(authored[0].metadata.applicationTools.at(-1).result.result.result.value, 1);
  assert.equal(state.conversationLog.some(turn => turn.messages.some(message => message.role === "assistant" && /^Goal reply/u.test(message.text))), false);
  const stopped = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding);
  assert.equal(stopped.observationLoss.stopped, true);
  assert.equal(stopped.observationLoss.message, "Codex observation failed. Work must be stopped before it can continue.");
  assert.equal(stopped.codexAppServerRun.state, "interrupted");
  assert.equal(stopped.codexAppServerRun.active, false);
  assert.equal(stopped.codexAppServerRun.providerStatus, "observation_lost");
  assert.equal(stopped.codexAppServerRun.outerTurnId, "bounded-goal");
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  if (deferBudgetCompletion) {
    const fourth = trace.find(row => row.budgetCompletion?.kind === "fourth-request").budgetCompletion;
    assert.equal(fourth.threadId, stopped.threadId);
    assert.equal(fourth.turnId, stopped.codexAppServerRun.providerTurnId);
    assert.equal(fourth.callId, fourth.turnId + "-" + BUDGET_FAILURE_REQUEST);
    assert.equal(trace.find(row => row.budgetCompletion?.kind === "fourth-response").budgetCompletion.budgetFailure, true);
    for (const kind of ["failed-held", "interrupted-held"]) {
      assert.ok(trace.some(row => row.budgetCompletion?.kind === kind &&
        row.budgetCompletion.threadId === fourth.threadId && row.budgetCompletion.turnId === fourth.turnId));
    }
    const release = JSON.parse(await readFile(path.join(f.directory, "history.json") + ".budget-terminal-" + fourth.turnId, "utf8"));
    assert.deepEqual(release, { threadId: fourth.threadId, turnId: fourth.turnId, outerTurnId: "bounded-goal" });
    const native = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
    assert.equal(native.id, fourth.threadId);
    assert.equal(native.goal.status, "paused");
  }
});

test("failed tracked Codex history storage stops owned work and recovers the exact result without replay", async t => {
  let rejectHistory = false;
  // Resolved by the write that saves the inspected turn's stop for its lost observation, while history is refused.
  const observationStopped = Promise.withResolvers();
  const stoppedForLoss = binding => binding?.observationLoss?.stopped &&
    binding.codexAppServerRun?.providerStatus === "observation_lost" && !binding.codexAppServerRun.active;
  const f = await fixture(t, { checkpoints: true, storage: disk => ({ read: disk.read,
    write: async (scope, callback) => {
      const written = await disk.write(scope, async transaction => {
        const result = await callback(transaction);
        if (rejectHistory) for (const id of await transaction.listTurnIds()) {
          const turn = await transaction.readTurn(id);
          if (turn.messages.some(message => message.role === "assistant" && message.text === "Goal reply 3")) {
            throw new Error("Goal storage failed");
          }
        }
        return result;
      });
      if (rejectHistory && scope === "conversation") {
        const binding = await disk.read(scope, async transaction => (await transaction.readMetadata()).runtime.binding);
        if (stoppedForLoss(binding)) observationStopped.resolve(binding);
      }
      return written;
    }
  }) });
  await f.conversation.send({ messageId: "storage-goal", text: "native-goal" });
  assert.equal((await f.conversation.wait()).error, "");
  const native = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
  const nativeTurnId = native.turns.at(-1).id;
  const checkpoint = f.checkpoints.find(record => record.metadata.runtime.binding.codexAppServerRun?.providerTurnId === nativeTurnId &&
    record.metadata.runtime.binding.codexAppServerRun.active &&
    !record.turns.some(([, turn]) => turn.messages.some(message => message.role === "assistant" && message.text === "Goal reply 3")));
  assert.ok(checkpoint, "The original run must own the exact missing result before startup recovery.");
  const previousReplies = checkpoint.turns.flatMap(([, turn]) => turn.messages.filter(message => message.role === "assistant").map(asRead));
  await f.restore(checkpoint);
  const recoveryTraceStart = (await f.trace()).length;
  const reopened = await f.runtime().open({ id: "conversation" });
  rejectHistory = true;
  try {
    await assert.rejects(reopened.inspectDelivery({ messageId: "storage-goal" }), /Goal storage failed/);
    // The stop may be saved before the refused inspection settles, or after it.
    const saved = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding);
    const stopped = stoppedForLoss(saved) ? saved
      : await within(observationStopped.promise, "The inspected turn's stop for its lost observation was never saved.", 5_000);
    assert.ok(stopped.observationLoss, "The original inspected-turn failure must retain its observation barrier.");
    assert.equal(stopped.observationLoss.stopped, true);
    assert.equal(stopped.codexAppServerRun.active, false);
    assert.equal(stopped.codexAppServerRun.providerStatus, "observation_lost");
    assert.equal(stopped.codexAppServerRun.providerThreadId, native.id);
    assert.equal(stopped.codexAppServerRun.providerTurnId, nativeTurnId);
    assert.equal(stopped.codexAppServerRun.outerTurnId, "storage-goal");
    const failed = await reopened.read();
    assert.deepEqual(failed.conversationLog.flatMap(turn => turn.messages.filter(message => message.role === "assistant")), previousReplies);
    assert.equal(failed.conversationLog.filter(turn => turn.user || turn.system).length, 1);
  } finally { rejectHistory = false; }
  const receipt = await reopened.inspectDelivery({ messageId: "storage-goal" });
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.recovered, true);
  const recovered = await reopened.read();
  const replies = recovered.conversationLog.flatMap(turn => turn.messages.filter(message => message.role === "assistant"));
  for (const previous of previousReplies) assert.deepEqual(replies.find(message => message.messageId === previous.messageId), previous);
  assert.equal(replies.filter(message => message.text === "Goal reply 3").length, 1);
  assert.equal(recovered.conversationLog[0].user.messageId, "storage-goal");
  assert.equal(recovered.conversationLog[0].metadata.runtime.status, "interrupted");
  await reopened.inspectDelivery({ messageId: "storage-goal" });
  assert.deepEqual((await reopened.read()).conversationLog, recovered.conversationLog);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.slice(recoveryTraceStart).some(row => row.method === "thread/resume" || row.method === "turn/start"), false);
});

test("goal continuations stop when authorization changes at the next native turn", async t => {
  let allowed = true;
  let calls = 0;
  let firstToolTurnId;
  const denied = [];
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  const f = await fixture(t, { actions: applicationActions(async () => ({ value: ++calls })), context,
    nativeGoalObjective: "tools goal", limits: { maxToolCalls: 9 },
    authorize: input => {
      if (input.operation !== "send" || allowed) return true;
      denied.push({ operation: input.operation, actorId: input.context.actor.id, conversationId: input.conversationId });
      return false;
    },
    storage: disk => ({ read: disk.read, write: (scope, callback) => disk.write(scope, async transaction => {
      const result = await callback(transaction);
      const run = (await transaction.readMetadata()).runtime.binding.codexAppServerRun;
      if (!firstToolTurnId) for (const id of await transaction.listTurnIds()) {
        const calls = (await transaction.readTurn(id)).metadata?.applicationTools;
        if (calls?.length === 3 && calls.every(call => call.status === "complete")) {
          firstToolTurnId = run.providerTurnId;
          assert.ok(calls.every(call => call.id.startsWith(`${firstToolTurnId}-`)));
        }
      }
      // The saved first effect precedes its native response. Revoke when the
      // original owner adopts that exact turn's successor, before publication.
      if (firstToolTurnId && run.events.some(event => event.kind === "codex-app-server-turn-continued" &&
          event.previousProviderTurnId === firstToolTurnId)) allowed = false;
      return result;
    }) }) });
  await f.conversation.send({ messageId: "revoked-goal", text: "native-goal" });
  const state = await f.conversation.wait();
  assert.ok(denied.length, "The next native turn must recheck its admitted actor.");
  for (const request of denied) assert.deepEqual(request, { operation: "send", actorId: "owner", conversationId: "conversation" });
  const authored = state.conversationLog.filter(turn => turn.user || turn.system);
  assert.equal(authored.length, 1);
  assert.equal(authored[0].user.messageId, "revoked-goal");
  assert.equal(authored[0].metadata.applicationTools.length, 3);
  assert.ok(authored[0].metadata.applicationTools.every(call => call.status === "complete"));
  assert.equal(authored[0].metadata.applicationTools.at(-1).result.result.result.value, 1);
  assert.equal(calls, 1);
  const replies = state.conversationLog.flatMap(turn => turn.messages.filter(message => message.role === "assistant"));
  assert.equal(replies.filter(message => message.text === "Goal reply 1").length, 1);
  assert.equal(replies.some(message => message.text === "Goal reply 2"), false);
  assert.match(state.error, /not available to this identity/);
  const trace = await f.trace();
  const responses = trace.filter(row => row.toolResponse);
  assert.equal(responses.length, 4);
  assert.match(responses.at(-1).toolResponse.error.message, /not available to this identity/);
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.some(row => row.method === "thread/inject_items"), false);
  const stopped = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding);
  assert.deepEqual(trace.filter(row => row.method === "thread/goal/set").map(row => row.params), [
    { threadId: stopped.threadId, status: "paused" }
  ]);
  assert.equal(stopped.observationLoss.stopped, true);
  assert.equal(stopped.codexAppServerRun.active, false);
  assert.equal(stopped.codexAppServerRun.providerStatus, "observation_lost");
  assert.equal(stopped.codexAppServerRun.outerTurnId, "revoked-goal");
});

test("a paused goal stays with its native conversation when another engine is selected", async t => {
  const f = await fixture(t, apiOptions());
  const { segmentId } = await f.conversation.read();
  await f.conversation.updateGoal({ action: "set", messageId: "retained-goal", objective: "wait goal", expectedSegmentId: segmentId });
  const goal = await f.conversation.readGoal();
  await f.conversation.updateGoal({ action: "pause", expectedGoalId: goal.id, expectedSegmentId: segmentId });
  assert.equal((await f.conversation.read()).status, "ready");
  assert.equal((await f.trace()).filter(row => row.method === "turn/interrupt").length, 1);
  await select(f.conversation, "api", "to-api");
  assert.equal((await f.conversation.read()).goal, null);
  assert.equal(await f.conversation.readGoal(), null);
  await select(f.conversation, "codex", "back-to-codex");
  assert.equal((await f.conversation.readGoal()).id, goal.id);
  assert.equal((await f.conversation.readGoal()).status, "paused");
});

test("the host can grant and revoke native Codex coding tools without enabling ambient integrations", async t => {
  const f = await fixture(t, { nativeTools: true });
  assert.equal(f.conversation.capabilities.nativeTools, true);
  await f.conversation.send(input);
  await f.conversation.wait();
  const params = (await f.trace()).find(row => row.method === "thread/start").params;
  assert.equal(params.sandbox, "danger-full-access");
  assert.equal(params.config.features.unified_exec, true);
  assert.equal(params.config.features.shell_tool, true);
  assert.equal(params.config.features.hooks, false);
  assert.equal(params.config.features.plugins, false);
  assert.equal(params.environments, undefined);
  assert.equal(params.runtimeWorkspaceRoots, undefined);
  assert.equal(params.selectedCapabilityRoots, undefined);
  assert.equal(params.config.shell_environment_policy.set.TEST_ACCOUNT, f.account);
  await f.first.close();
  const revoked = await f.runtime({ nativeTools: false }).open({ id: "conversation", configuration });
  await revoked.send({ messageId: "second", text: "No tools now" });
  await revoked.wait();
  const resumed = (await f.trace()).find(row => row.method === "thread/resume").params;
  assert.equal(resumed.sandbox, "read-only");
  assert.equal(resumed.config.features.shell_tool, false);
  assert.deepEqual(resumed.environments, []);
  assert.deepEqual(Object.keys(resumed.config.shell_environment_policy.set).sort(), ["JSKIT_CONVERSATION_INSTRUCTIONS", "PATH"]);
});

test("Codex enables only the host command hook and disables ambient hooks", async t => {
  const f = await fixture(t, { nativeTools: true, commandWrapper: "/host/command wrapper" });
  await f.conversation.send(input);
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete", state.error);
  const params = (await f.trace()).find(row => row.method === "thread/start").params;
  assert.equal(params.config.features.hooks, true);
  assert.deepEqual(params.config.hooks.state, { ambient: { enabled: false }, command: { enabled: true, trusted_hash: "sha256:owned" } });
  const trace = await f.trace();
  assert.equal(trace.some(row => row.method === "config/batchWrite"), false);
  assert.equal(trace.filter(row => row.args).length, 1);
  assert.match(params.config.hooks.PreToolUse[0].hooks[0].command, /commandHook.js/);
});

test("Codex refuses dispatch when its required command hook is missing", async t => {
  const f = await fixture(t, { nativeTools: true, commandWrapper: "/host/wrapper", missingCommandHook: true });
  await assert.rejects(f.conversation.send(input), /required command wrapper/);
  assert.equal((await f.trace()).some(row => row.method === "thread/start"), false);
});

// An older Codex reports no history mode for the thread it creates; its provider refuses only "legacy" (codexProviderThreads.test.js).
test("Codex refuses a new conversation whose thread it creates without paginated history, for a message and a goal", async t => {
  const missing = { message: "Codex did not create the required paginated history. Update Codex before starting this conversation.",
    messageCode: "assistant.codex.paginatedHistoryMissing" };
  // Each command creates the conversation's first thread, so each has a conversation of its own.
  const sent = await fixture(t, { historyMode: null });
  await assert.rejects(sent.conversation.send(input), missing, "the first message");
  const goal = await fixture(t, { historyMode: null });
  await assert.rejects(goal.conversation.updateGoal({ action: "set", objective: "Finish the goal",
    expectedSegmentId: (await goal.conversation.read()).segmentId }), missing, "the first goal");
  for (const f of [sent, goal]) {
    const trace = await f.trace();
    assert.equal(trace.filter(row => row.method === "thread/start").length, 1);
    assert.equal(trace.some(row => ["turn/start", "thread/goal/set"].includes(row.method)), false, "no work was started");
  }
});

test("Codex receives authorized image content and retains receipts through uncertain admission", async t => {
  const image = Buffer.from("authorized-image");
  const receipt = { attachmentId: "picture", fileName: "picture.png", size: image.length };
  let reads = 0;
  const deadlines = holdDeadlines(t, lostAcknowledgement.admissionTimeoutMs);
  const f = await fixture(t, { limits: lostAcknowledgement, attachments: { resolve: async () => {
    reads++;
    return { attachments: [receipt], content: [{ type: "image", image, mediaType: "image/png" }] };
  } } });
  await f.conversation.send({ ...input, attachmentIds: [receipt.attachmentId] });
  const first = await f.conversation.wait();
  assert.equal(first.conversationLog[0].metadata.runtime.status, "complete", first.error);
  assert.deepEqual((await f.trace()).find(row => row.method === "turn/start").params.input, [
    { type: "text", text: input.text, text_elements: [] }, { type: "image", url: `data:image/png;base64,${image.toString("base64")}` }
  ]);
  const missing = { messageId: "lost-image", text: "lost", attachmentIds: [receipt.attachmentId] };
  await deadlines.expire(assert.rejects(f.conversation.send(missing)), () => nativeReceived(f, "turn/start", missing.messageId));
  const uncertain = await f.conversation.read();
  assert.deepEqual(uncertain.pendingRequest.attachments, [receipt]);
  assert.doesNotMatch(JSON.stringify(uncertain), /YXV0aG9yaXplZC1pbWFnZQ==/);
  assert.equal((await f.conversation.inspectDelivery({ messageId: missing.messageId })).status, "accepted");
  assert.deepEqual((await f.conversation.read()).conversationLog.at(-1).user.attachments, [receipt]);
  assert.equal(reads, 2);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2);
});

// Settles as `promise` does, or fails with `waited` after two seconds, and leaves no timer running either way.
async function within(promise, waited, limitMs = 2_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(waited)), limitMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function settledNativeGoal(f) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const state = await f.conversation.read();
    if (state.goal && state.goal.status !== "active" && state.status !== "working") {
      // Original goal publication precedes durable run reconciliation. Wait for
      // both owners before asserting their settled state; neither can be skipped.
      const run = await f.storage.read("conversation", async transaction =>
        (await transaction.readMetadata()).runtime.binding.codexAppServerRun);
      if (run?.providerGoalStatus === state.goal.status) return state;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("The original native goal owner did not publish its settled state.");
}

test("Codex delivery timing uses the common native receipt and first-response stages", async t => {
  const timings = [];
  const f = await fixture(t, { onDeliveryTiming: event => timings.push(event) });
  assert.equal((await f.conversation.send({ messageId: "timed-request", text: "Private message" })).status, "accepted");
  await f.conversation.wait();
  const stages = timings.map(event => event.stage);
  const common = ["received", "preparation-started", "provider-started", "runtime-ready", "dispatch-started",
    "native-acknowledged", "receipt-persisted", "accepted"];
  assert.deepEqual(stages.filter(stage => common.includes(stage)).slice(0, 8), common);
  assert.deepEqual(stages.slice(2, 7), ["authorized", "history-read", "state-read", "request-saved", "input-prepared"]);
  assert.equal(stages.filter(stage => stage === "first-response").length, 1);
  assert.equal(JSON.stringify(timings).includes("Private message"), false);
});

test("Codex admits, streams, persists reasoning and deduplicates using native receipts", async t => {
  const f = await fixture(t);
  const events = [];
  await f.conversation.subscribe(event => events.push(event));
  assert.equal((await f.conversation.send(input)).status, "accepted");
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(state.conversationLog[0].assistant.text, "Answer: Hello");
  assert.equal(state.conversationLog[0].thinking[0].text, "Reasoning summary");
  assert.ok(events.some(event => event.type === "message" && event.text === "Answer: "));
  const replies = events.filter(event => event.type === "message" && event.role === "assistant");
  assert.equal(new Set(replies.map(event => event.messageId)).size, 1);
  assert.equal(state.conversationLog[0].assistant.messageId, replies[0].messageId);
  assert.equal((await f.conversation.send(input)).duplicate, true);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.find(row => row.method === "thread/start").params.config.mcp_servers.ambient.enabled, false);
});

test("Codex reports common compaction and retry phases without exposing native status values", async t => {
  const f = await fixture(t);
  const phases = [];
  await f.conversation.subscribe(event => { if (event.type === "phase") phases.push(event.phase); });
  await f.conversation.send({ messageId: "phases", text: "phases" });
  assert.equal((await f.conversation.wait()).phase, "");
  assert.deepEqual(phases, ["preparing", "working", "compacting", "working", "retrying", "working", ""]);
});

test("Codex steering admits once and preserves original unfinished-reply grouping and identities", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const events = [];
  await f.conversation.subscribe(event => {
    events.push(event);
    if (event.type === "message" && event.text === "Initial progress") started.resolve();
  });
  await f.conversation.send({ messageId: "before", text: "steering" });
  await started.promise;
  const steering = { messageId: "after", text: "New instruction", steer: true };
  const [one, two] = await Promise.all([f.conversation.send(steering), f.conversation.send(steering)]);
  assert.equal(one.turnId, two.turnId);
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.equal(state.conversationLog.length, 3);
  assert.deepEqual(state.conversationLog.filter(turn => turn.user).map(turn => turn.user.messageId), ["before", "after"]);
  assert.equal(state.conversationLog[0].assistant, null);
  assert.equal(state.conversationLog[0].metadata.runtime.continuedBy, "after");
  assert.equal(state.conversationLog[1].assistant.text, "Initial progress");
  assert.equal(state.conversationLog[2].user, null);
  assert.equal(state.conversationLog[2].assistant.text, "Steered: New instruction");
  assert.equal(state.conversationLog[2].metadata.runtime.origin, "user");
  assert.equal(events.some(event => event.status === "inProgress" && event.text === "Initial progress late old text"), true);
  const live = events.filter(event => event.type === "message" && event.status === "inProgress");
  assert.ok(live.length);
  assert.equal(live.every(event => event.origin === "user" && event.turnId === undefined), true);
  const replies = state.conversationLog.filter(turn => turn.assistant);
  assert.equal(new Set(replies.map(turn => turn.assistant.messageId)).size, 2);
  for (const turn of replies) {
    const publications = events.filter(event => event.type === "message" && event.status === "complete" &&
      event.messageId === turn.assistant.messageId);
    assert.ok(publications.length);
    assert.equal(publications.every(event => event.turnId === turn.turnId && event.text === turn.assistant.text), true);
    assert.equal(publications.every(event => event.origin === "user"), true);
  }
  assert.deepEqual(events.filter(event => event.type === "accepted").map(event => event.messageId), ["before", "after"]);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/start").length, 1);
  assert.equal(trace.filter(row => row.method === "turn/steer").length, 1);
  assert.equal(trace.find(row => row.method === "turn/steer").params.clientUserMessageId, "after");
  assert.equal((await f.conversation.send(steering)).duplicate, true);
  await assert.rejects(f.conversation.send({ ...steering, messageId: "idle" }), { code: "conversation_steer_turn_finished", delivery: "not-sent" });
  const next = { messageId: "idle", text: steering.text };
  await f.conversation.send(next);
  await f.conversation.wait();
  assert.equal((await f.conversation.send(next)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2);
});

test("Codex steering rejection leaves the active turn available and checks authorization before dispatch", async t => {
  let allowed = true;
  const f = await fixture(t, { authorize: ({ operation }) => operation !== "steer" || allowed });
  await f.conversation.send({ messageId: "before", text: "wait" });
  await assert.rejects(f.conversation.send({ messageId: "rejected", text: "rejected-steer", steer: true }), /Steering rejected/);
  assert.equal((await f.conversation.read()).pendingRequest, null);
  allowed = false;
  await assert.rejects(f.conversation.send({ messageId: "forbidden", text: "New instruction", steer: true }), { code: "conversation_forbidden" });
  assert.equal((await f.trace()).filter(row => row.method === "turn/steer").length, 1);
  allowed = true;
  await f.conversation.send({ messageId: "accepted", text: "Continue", steer: true });
  assert.equal((await f.conversation.wait()).conversationLog.length, 2);
});

test("lost Codex steering acknowledgement keeps its own durable request without resending", async t => {
  const deadlines = holdDeadlines(t, lostAcknowledgement.admissionTimeoutMs);
  const f = await fixture(t, { limits: lostAcknowledgement });
  await f.conversation.send({ messageId: "before", text: "wait" });
  const input = { messageId: "lost-steering", text: "lost-steer", steer: true };
  await deadlines.expire(assert.rejects(f.conversation.send(input), /timed out/), () => nativeReceived(f, "turn/steer", input.messageId));
  const active = await f.conversation.read();
  assert.equal(active.status, "working");
  assert.equal(active.pendingRequest.messageId, input.messageId);
  assert.equal((await f.trace()).filter(row => row.method === "turn/interrupt").length, 0);
  assert.deepEqual(await f.conversation.cancel(), { stopped: true });
  const state = await f.conversation.wait();
  assert.equal(state.status, "unconfirmed");
  assert.equal(state.pendingRequest.messageId, input.messageId);
  assert.equal(state.pendingRequest.steering, true);
  assert.equal((await f.conversation.inspectDelivery({ messageId: input.messageId })).status, "accepted");
  assert.equal((await f.conversation.send(input)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.method === "turn/steer").length, 1);
  assert.equal((await f.conversation.read()).conversationLog.length, 2);
});

// Rule shared by every engine: a late acknowledgement is a delivery, not a failure. Codex answers a steer only after
// the host's window has passed; the running turn went on, and Codex's receipt, when it comes, settles the steer as
// delivered without a retry or another native submission.
test("a Codex steer acknowledged after its window is delivered when Codex's receipt arrives, without a resend", async t => {
  const deadlines = holdDeadlines(t, lostAcknowledgement.admissionTimeoutMs);
  const f = await fixture(t, { limits: lostAcknowledgement });
  await f.conversation.send({ messageId: "before", text: "wait" });
  const input = { messageId: "late-steering", text: "late-steer", steer: true };
  await deadlines.expire(assert.rejects(f.conversation.send(input), /timed out/), () => nativeReceived(f, "turn/steer", input.messageId));
  assert.equal((await f.conversation.read()).status, "working");
  await writeFile(path.join(f.directory, "history.json.release-late-steer"), "");
  const state = await f.conversation.wait();
  assert.notEqual(state.status, "unconfirmed");
  assert.equal(state.pendingRequest, null, "The late receipt settled the steer");
  assert.equal(state.error, "", "A delivered steer leaves no error on its turn");
  assert.ok(state.conversationLog.some(turn => turn.user?.text === "late-steer"), "The steer is in the conversation as delivered");
  assert.equal((await f.trace()).filter(row => row.method === "turn/steer").length, 1);
});

for (const text of ["blocks", "blocks-without-phase"]) test(`Codex preserves speech identities across progress and ${text}`, async t => {
  const f = await fixture(t);
  const events = [];
  await f.conversation.subscribe(event => { if (event.type === "message") events.push(event); });
  await f.conversation.send({ messageId: "blocks", text });
  const state = await f.conversation.wait();
  const turn = state.conversationLog[0];
  const replies = state.conversationLog.filter(row => row.assistant);
  assert.equal(replies.map(row => row.assistant.text).join("\n\n"), `Answer: ${text}\n\nThe second paragraph.`);
  assert.deepEqual(replies.map(row => row.assistant.text), [`Answer: ${text}`, "The second paragraph."]);
  const binding = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  const nativeMessageId = itemId => `codex-${createHash("sha256").update([
    binding.threadId, turn.metadata.runtime.nativeTurnId, "assistant-item", itemId
  ].join("\u0000")).digest("hex")}`;
  assert.deepEqual(replies.map(row => row.assistant.messageId), ["answer", "tail"].map(nativeMessageId));
  assert.deepEqual(replies.map(row => row.assistant.outputId), ["answer", "tail"].map(nativeMessageId));
  assert.equal(turn.commentary[0].text, "Checking the numbers.");
  const progress = events.filter(message => message.text === "Checking the numbers.");
  assert.equal(new Set(progress.map(message => message.outputId)).size, 1);
  assert.equal(progress.at(-1).role, "commentary");
  assert.equal(progress.at(-1).status, "complete");
  assert.equal(turn.commentary[0].outputId, nativeMessageId("progress"));
  assert.notEqual(turn.commentary[0].messageId, progress.find(message => message.status === "inProgress").messageId);
  const answers = events.filter(message => message.role === "assistant" && message.text.startsWith("Answer:"));
  assert.equal(new Set(answers.map(message => message.messageId)).size, 1);
  assert.equal(answers.at(-1).messageId, turn.assistant.messageId);
  assert.notEqual(turn.assistant.messageId, turn.commentary[0].messageId);
  for (let index = 1; index < answers.length; index++) assert.ok(answers[index].text.startsWith(answers[index - 1].text));
  for (const itemId of ["answer", "tail"]) {
    const output = events.filter(message => message.role === "assistant" && message.messageId === nativeMessageId(itemId));
    // Explicit final history can retire the tail before its queued live events.
    assert.equal(output.some(message => message.status === "inProgress"), itemId === "answer" || text === "blocks-without-phase");
    const completed = output.findIndex(message => message.status === "complete");
    assert.ok(completed >= 0);
    assert.equal(output.slice(completed).some(message => message.status === "inProgress"), false);
    assert.deepEqual([...new Set(output.map(message => message.outputId))], [nativeMessageId(itemId)]);
  }
});

test("Codex changes instructions on its existing shared process and native history", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  await f.conversation.wait();
  await f.conversation.send({ messageId: "unchanged", text: "Again" });
  await f.conversation.wait();
  assert.equal((await f.trace()).filter(row => row.args).length, 1);
  const beforeChange = (await f.trace()).length;
  await f.conversation.configure({ systemPrompt: "New instructions", model: "new-model" });
  await f.conversation.send({ messageId: "changed", text: "Continue" });
  await f.conversation.wait();
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.args).length, 1);
  assert.equal(trace.filter(row => row.method === "thread/start").length, 1);
  assert.equal(trace.slice(beforeChange).find(row => row.method === "thread/resume").params.developerInstructions, "New instructions");
  assert.equal(trace.filter(row => row.method === "thread/inject_items").length, 1);
});

test("Codex shutdown and reopen retain native identity, settings and accepted messages", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  await f.conversation.wait();
  await f.first.close();
  const binding = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  assert.ok(binding.executionId);
  const reopened = await f.runtime().open({ id: "conversation" });
  assert.equal((await reopened.send(input)).duplicate, true);
  await reopened.send({ messageId: "restart", text: "Continue" });
  assert.equal((await reopened.wait()).conversationLog.length, 2);
  const resumed = (await f.trace()).find(row => row.method === "thread/resume");
  assert.equal(resumed.params.threadId, binding.threadId);
  assert.equal(resumed.params.developerInstructions, configuration.systemPrompt, "The new process resumes with the conversation's system prompt");
  // The production owner stops the service when its last consumer closes.
  // Reopening starts a service, while retaining the same native history.
  assert.equal((await f.trace()).filter(row => row.args).length, 2);
});

for (const closeFirst of [true, false]) test(`closing one common runtime retains its working Codex peer (first: ${closeFirst})`, async t => {
  const f = await fixture(t);
  const peerRuntime = f.runtime();
  const peer = await peerRuntime.open({ id: "peer", configuration });
  const closing = closeFirst ? f.conversation : peer;
  const working = closeFirst ? peer : f.conversation;
  await closing.send(input);
  await closing.wait();
  await working.send({ messageId: "working", text: "wait" });
  await (closeFirst ? f.first : peerRuntime).close();
  assert.equal((await working.read()).status, "working");
  await working.send({ messageId: "steer", text: "Continue", steer: true });
  assert.equal((await working.wait()).conversationLog.at(-1).assistant.text, "Steered: Continue");
  assert.equal((await f.trace()).filter(row => row.args).length, 1);
});

test("concurrent final common-runtime closes stop the shared Codex service once", async t => {
  const execution = createLocalConversationExecution();
  let stops = 0;
  const f = await fixture(t, { execution: { ...execution, async stop(options) {
    stops++;
    return execution.stop(options);
  } } });
  t.after(() => execution.close());
  const peerRuntime = f.runtime();
  const peer = await peerRuntime.open({ id: "peer", configuration });
  await f.conversation.send(input);
  await f.conversation.wait();
  await peer.send(input);
  await peer.wait();
  const before = stops;
  await Promise.all([f.first.close(), peerRuntime.close()]);
  assert.equal(stops - before, 1);
});

for (const loseFirst of [true, false]) test(`shared Codex fallback records both common-runtime barriers before stop (first: ${loseFirst})`, async t => {
  const providers = new Map();
  const runRequest = CodexAppServerAgentProvider.prototype.runRequest;
  t.mock.method(CodexAppServerAgentProvider.prototype, "runRequest", async function (operation, reason) {
    const result = await runRequest.call(this, operation, reason);
    if (reason === "codex-app-server-thread-start") providers.set(result.thread.id, this);
    return result;
  });
  const execution = createLocalConversationExecution();
  const barriers = [];
  let storage;
  const f = await fixture(t, { execution: { ...execution, async stop(options) {
    if (storage) barriers.push(await Promise.all(["conversation", "peer"].map(id => storage.read(id,
      async transaction => (await transaction.readMetadata()).runtime.binding.observationLoss))));
    return execution.stop(options);
  } } });
  t.after(() => execution.close());
  storage = f.storage;
  const peer = await f.runtime().open({ id: "peer", configuration });
  await f.conversation.send({ messageId: "first-working", text: "wait" });
  await peer.send({ messageId: "peer-working", text: "wait" });
  const binding = await storage.read(loseFirst ? "conversation" : "peer",
    async transaction => (await transaction.readMetadata()).runtime.binding);
  const source = providers.get(binding.threadId);
  assert.ok(source);
  source.client.close();
  await source.failObservation(new Error("Forced observation loss"));
  const states = await Promise.all([f.conversation.wait(), peer.wait()]);
  assert.ok(barriers.some(values => values.every(value => value?.stopped === false)),
    "both durable admission barriers must precede shared process stop");
  assert.ok(states.every(state => state.status === "ready"));
  for (const id of ["conversation", "peer"]) {
    const saved = await storage.read(id, async transaction => (await transaction.readMetadata()).runtime.binding);
    assert.equal(saved.observationLoss.stopped, true);
  }
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2, "recovery must not replay work");
});

test("account invalidation reaches common consumers without stopping another runtime scope", async t => {
  const f = await fixture(t);
  const other = await fixture(t);
  const peer = await f.runtime().open({ id: "peer", configuration });
  await f.conversation.send({ messageId: "first-working", text: "wait" });
  await peer.send({ messageId: "peer-working", text: "wait" });
  await other.conversation.send({ messageId: "other-working", text: "wait" });
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: f.directory });
  const result = await owner.invalidateRuntimes({ includeOwned: true, requireVerifiedExit: true, stopOwnedRuntimes: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.providerCount, 2);
  assert.equal(result.stopped, 1);
  const states = await within(Promise.all([f.conversation.wait(), peer.wait()]), "Invalidated consumers did not settle");
  assert.ok(states.every(state => state.status === "ready"));
  assert.equal((await other.conversation.read()).status, "working");
  await other.conversation.cancel();
});

test("unverified account invalidation keeps both common cleanup owners and settles their waiters unavailable", async t => {
  const execution = createLocalConversationExecution();
  let allowStop = true;
  const f = await fixture(t, { execution: { ...execution, async stop(...args) {
    if (!allowStop) return { ok: false, scopeEmpty: false };
    return { ok: true, ...await execution.stop(...args) };
  } } });
  t.after(() => execution.close());
  const other = await fixture(t);
  const peer = await f.runtime().open({ id: "peer", configuration });
  await f.conversation.send({ messageId: "first-working", text: "wait" });
  await peer.send({ messageId: "peer-working", text: "wait" });
  await other.conversation.send({ messageId: "other-working", text: "wait" });
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: f.directory });
  allowStop = false;
  try {
    const result = await owner.invalidateRuntimes({ includeOwned: true, requireVerifiedExit: true, stopOwnedRuntimes: true });
    assert.equal(result.ok, false);
    assert.equal(result.providerCount, 2);
    assert.equal(result.stopped, 0);
    assert.ok(result.failed.some(failure => failure.code === "codex_runtime_exit_unverified" && failure.retryable));
    const states = await within(Promise.all([f.conversation.wait(), peer.wait()]), "Unverified consumers did not settle");
    assert.ok(states.every(state => state.status === "unavailable"));
    for (const id of ["conversation", "peer"]) {
      const saved = await f.storage.read(id, async transaction => (await transaction.readMetadata()).runtime.binding);
      assert.equal(saved.observationLoss.stopped, false);
      assert.ok(saved.observationLoss.runtime.executionId);
      assert.equal(saved.codexAppServerRun.providerStatus, "observation_lost");
      assert.equal(saved.codexAppServerRun.active, true);
    }
    await assert.rejects(f.conversation.send(input), { code: "codex_runtime_invalidated" });
    assert.equal((await other.conversation.read()).status, "working");
  } finally { allowStop = true; }
  await f.conversation.cancel();
  await peer.cancel();
  assert.ok((await Promise.all([f.conversation.read(), peer.read()])).every(state => state.status === "ready"));
  assert.equal((await f.trace()).filter(row => row.args).length, 1, "cleanup cannot start another native process");
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2, "cleanup cannot replay either request");
  assert.equal((await other.conversation.read()).status, "working");
  await other.conversation.cancel();
});

for (const stage of ["preparation", "completion"]) test(`account invalidation retains durable retry ownership after failed ${stage} storage`, async t => {
  let rejectStorage = false;
  const failure = new Error(`Invalidation ${stage} could not be persisted`);
  const f = await fixture(t, { storage: disk => ({ read: disk.read,
    write: (scope, callback) => disk.write(scope, transaction => callback({
      ...transaction,
      async writeMetadata(metadata) {
        const binding = metadata.runtime?.binding;
        const rejected = stage === "preparation"
          ? binding?.codexAppServerRun?.providerStatus === "observation_lost"
          : binding?.observationLoss?.stopped;
        if (rejectStorage && rejected) throw failure;
        return transaction.writeMetadata(metadata);
      }
    }))
  }) });
  const peer = await f.runtime().open({ id: "peer", configuration });
  await f.conversation.send({ messageId: "first-working", text: "wait" });
  await peer.send({ messageId: "peer-working", text: "wait" });
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: f.directory });
  rejectStorage = true;
  try {
    const result = await owner.invalidateRuntimes({ includeOwned: true, requireVerifiedExit: true, stopOwnedRuntimes: true });
    assert.equal(result.ok, false);
    assert.equal(result.providerCount, 2);
    assert.equal(result.stopped, 1);
    assert.equal(result.failed.filter(value => value.error === failure.message && value.retryable).length, 2);
    const states = await within(Promise.all([f.conversation.wait(), peer.wait()]),
      "Failed invalidation consumers did not settle");
    assert.ok(states.every(state => state.status === "unavailable"));
    for (const id of ["conversation", "peer"]) {
      const saved = await f.storage.read(id, async transaction => (await transaction.readMetadata()).runtime.binding);
      assert.equal(saved.observationLoss.stopped, false);
      assert.ok(saved.observationLoss.runtime.executionId);
      assert.equal(saved.codexAppServerRun.active, true);
    }
  } finally { rejectStorage = false; }
  await f.conversation.cancel();
  await peer.cancel();
  assert.ok((await Promise.all([f.conversation.read(), peer.read()])).every(state => state.status === "ready"));
  for (const id of ["conversation", "peer"]) {
    const saved = await f.storage.read(id, async transaction => (await transaction.readMetadata()).runtime.binding);
    assert.equal(saved.observationLoss.stopped, true);
    assert.equal(saved.codexAppServerRun.active, false);
  }
  assert.equal((await f.trace()).filter(row => row.args).length, 1, "storage retry cannot start another native process");
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2, "storage retry cannot repeat inference");
});

test("failed stopped-state persistence retains Codex recovery across reopening without starting work", async t => {
  let source;
  let rejectStopped = false;
  const runRequest = CodexAppServerAgentProvider.prototype.runRequest;
  t.mock.method(CodexAppServerAgentProvider.prototype, "runRequest", async function (operation, reason) {
    if (reason === "codex-app-server-thread-start") source = this;
    return runRequest.call(this, operation, reason);
  });
  const f = await fixture(t, { checkpoints: true, storage: disk => ({
    read: disk.read,
    write: (scope, callback) => disk.write(scope, transaction => callback({
      ...transaction,
      async writeMetadata(metadata) {
        if (rejectStopped && metadata.runtime?.binding?.observationLoss?.stopped) {
          throw new Error("Stopped state could not be persisted");
        }
        return transaction.writeMetadata(metadata);
      }
    }))
  }) });
  await f.conversation.send({ messageId: "unfinished", text: "wait" });
  rejectStopped = true;
  source.client.close();
  await assert.rejects(source.failObservation(new Error("Lost observation")), /Stopped state could not be persisted/);
  await f.conversation.wait();
  assert.equal((await f.conversation.read()).status, "unavailable");
  const checkpoint = f.checkpoints.findLast(record => record.metadata.runtime?.binding?.observationLoss?.stopped === false);
  assert.ok(checkpoint, "the pending barrier and exact runtime owner must remain durable");
  rejectStopped = false;
  await f.restore(checkpoint);
  const starts = (await f.trace()).filter(row => row.args).length;
  const reopened = await f.runtime().open({ id: "conversation", configuration });
  assert.equal((await reopened.read()).status, "unavailable");
  await reopened.cancel();
  const saved = await f.storage.read("conversation", async transaction => (await transaction.readMetadata()).runtime.binding);
  assert.equal(saved.observationLoss.stopped, true);
  assert.equal((await f.trace()).filter(row => row.args).length, starts, "cleanup cannot launch a new native server");
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1, "cleanup cannot replay the user message");
});

test("shared provider invalidation selects the exact account and workspace", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-codex-owner-"));
  const main = createCodexAppServerProviderOwner({ runtimeRoot: root });
  const common = createCodexAppServerProviderOwner();
  const calls = [];
  t.after(async () => {
    for (const owner of [main, common]) await owner.invalidateRuntimes({ includeOwned: true, stopOwnedRuntimes: true });
    await rm(root, { recursive: true, force: true });
  });
  for (const [owner, key, runtimeDir, toolHomeSource] of [
    [main, "main-a", path.join(root, "a"), "account-a"],
    [common, "common-a", path.join(root, "a"), "account-a"],
    [common, "common-b", path.join(root, "b"), "account-b"],
    [common, "other-workspace", `${root}-other/a`, "account-a"]
  ]) {
    const providerOptions = { runtimeDir, toolHomeSource };
    const provider = owner.createProvider({ providerKey: key, providerOptions, create: () => ({
      close() { calls.push([key, "close"]); },
      async stopRuntime() { calls.push([key, "stop"]); return { stopped: true }; }
    }) });
    await owner.acquireRuntime({ providerKey: key, providerOptions, provider, operation: async () => {} });
  }
  const result = await main.invalidateRuntimes({ includeOwned: true, requireVerifiedExit: true,
    stopOwnedRuntimes: true, toolHomeSource: "account-a" });
  assert.equal(result.ok, true);
  assert.equal(result.providerCount, 2);
  assert.equal(result.stopped, 1);
  assert.deepEqual(calls, [["main-a", "close"], ["common-a", "stop"]]);
  assert.ok(common.providers.get("common-b"));
  assert.ok(common.providers.get("other-workspace"));
});

test("Codex cancellation drains owned work, and a deadline saves a failed turn", async t => {
  // A turn's deadline runs from its start, which includes starting Codex, so the test holds each turn's
  // deadline timer and runs it itself. The stopped turn's native ending is held until its deadline has run:
  // a deadline reached while a stop drains leaves that stop the turn's outcome.
  const timeoutMs = 3_600_000;
  const setTimer = globalThis.setTimeout;
  const deadlines = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== timeoutMs) return setTimer(callback, delay, ...args);
    deadlines.push(() => callback(...args));
    return setTimer(() => {}, 0);
  });
  const f = await fixture(t, { limits: { timeoutMs } });
  const holdInterrupted = path.join(f.directory, "history.json.hold-interrupted");
  await f.conversation.send({ messageId: "cancel", text: "wait" });
  assert.equal(deadlines.length, 1, "The request armed its deadline with the configured time limit");
  await writeFile(holdInterrupted, "hold");
  const stopping = f.conversation.cancel();
  while (!(await f.trace()).some(row => row.interruptHeld)) await new Promise(resolve => setTimer(resolve, 5));
  deadlines[0]();
  await rm(holdInterrupted);
  assert.deepEqual(await stopping, { stopped: true });
  await assert.rejects(f.conversation.send({ messageId: "late-after-stop", text: "Do more", steer: true }), {
    code: "conversation_not_steerable", delivery: "not-sent"
  });
  await f.conversation.send({ messageId: "timeout", text: "wait" });
  assert.equal(deadlines.length, 2);
  deadlines[1]();
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "cancelled");
  assert.equal(state.conversationLog[1].metadata.runtime.status, "failed");
  assert.match(state.error, /time limit/);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "turn/interrupt").length, 2);
  assert.equal(trace.filter(row => row.args).length, 1);
});

// An upgraded binding keeps its native thread but has no saved Codex run. With
// its Codex account gone, reading, Stop and selection still start nothing.
test("a Codex binding with no saved run reads ready, and Stop and selection start no Codex work", async t => {
  const f = await fixture(t, apiOptions());
  await f.first.close();
  await f.storage.write("conversation", async transaction => {
    const metadata = await transaction.readMetadata();
    assert.equal(Object.hasOwn(metadata.runtime.binding, "codexAppServerRun"), false);
    metadata.runtime.binding = { ...metadata.runtime.binding, threadId: "imported-thread", processInstanceId: "" };
    await transaction.writeMetadata(metadata);
  });
  await rm(f.account);
  const conversation = await f.runtime().open({ id: "conversation" });
  const state = await conversation.read();
  assert.equal(state.status, "ready");
  assert.equal(state.phase, "");
  assert.deepEqual(await conversation.cancel(), { stopped: false });
  await select(conversation, "api", "imported-to-api");
  assert.equal((await conversation.read()).engine, "api");
  await assert.rejects(f.trace(), { code: "ENOENT" }, "No Codex process was started");
});

test("lost Codex acknowledgement stays uncertain until native history proves the exact message", async t => {
  const deadlines = holdDeadlines(t, lostAcknowledgement.admissionTimeoutMs);
  const f = await fixture(t, { limits: lostAcknowledgement });
  const lost = { messageId: "lost-id", text: "lost" };
  await deadlines.expire(assert.rejects(f.conversation.send(lost), /timed out/), () => nativeReceived(f, "turn/start", lost.messageId));
  assert.equal((await f.conversation.read()).status, "unconfirmed");
  await writeFile(path.join(f.directory, "history.json.unavailable"), "");
  try { await assert.rejects(f.conversation.send(lost), /uncertain/); }
  finally { await rm(path.join(f.directory, "history.json.unavailable")); }
  const recovered = await f.conversation.inspectDelivery({ messageId: lost.messageId });
  assert.equal(recovered.status, "accepted");
  assert.equal((await f.conversation.send(lost)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

test("explicit rejection and a failed native turn do not become successful answers", async t => {
  const f = await fixture(t);
  await assert.rejects(f.conversation.send({ messageId: "rejected", text: "rejected" }), /Turn rejected/);
  assert.equal((await f.conversation.read()).status, "ready");
  await f.conversation.send({ messageId: "failed", text: "failed" });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "failed");
  assert.equal(state.conversationLog[0].assistant, null);
});

test("changing the native account cannot submit more work to the previous account's thread", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  await f.conversation.wait();
  await writeFile(f.account, "another@example.test");
  await assert.rejects(f.conversation.send({ messageId: "different", text: "Continue" }), /another Codex account/);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

test("Codex distinguishes native account IDs sharing an email without treating token refresh as a new account", async t => {
  const f = await fixture(t);
  const root = path.join(f.directory, "codex");
  await mkdir(root);
  const credential = accountId => writeFile(path.join(root, "auth.json"), JSON.stringify({ tokens: {
    account_id: accountId, access_token: Math.random().toString()
  } }));
  await credential("first-account");
  await f.conversation.send(input);
  await f.conversation.wait();
  await credential("first-account");
  await f.conversation.send({ messageId: "refreshed", text: "Continue" });
  await f.conversation.wait();
  await credential("different-account");
  await assert.rejects(f.conversation.send({ messageId: "different", text: "Continue" }), /another Codex account/);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2);
});

test("Codex refuses malformed or oversized credential data and a signed-out account before starting a turn", async t => {
  const f = await fixture(t);
  const root = path.join(f.directory, "codex");
  await mkdir(root);
  const authFile = path.join(root, "auth.json");
  const unreadable = { message: "Codex credential data could not be read. Restore its account configuration.",
    messageCode: "assistant.codex.credentialsUnreadable" };
  await writeFile(authFile, "{ \"tokens\": ");
  await assert.rejects(f.conversation.send({ messageId: "malformed", text: "Hello" }), unreadable, "malformed credentials");
  // Valid credentials followed by padding past 1 MiB: only the size limit refuses them.
  await writeFile(authFile, JSON.stringify({ tokens: { account_id: "padded-account" } }) + " ".repeat(1024 * 1024));
  await assert.rejects(f.conversation.send({ messageId: "oversized", text: "Hello" }), unreadable, "oversized credentials");
  await rm(authFile);
  // Codex answers an account with no email and no API key: nobody is signed in.
  await writeFile(f.account, "");
  await assert.rejects(f.conversation.send({ messageId: "signed-out", text: "Hello" }),
    { message: "Sign in with codex login before using this conversation.", messageCode: "assistant.codex.signInRequired" });
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 0, "no turn was started");
});

test("losing the Codex socket stops its process and preserves the failed accepted turn", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "disconnect", text: "disconnect" });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "failed");
  const binding = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  assert.equal(binding.executionId, "");
  await f.conversation.send(input);
  assert.equal((await f.conversation.wait()).conversationLog[1].assistant.text, "Answer: Hello");
});

test("cancel during a shared Codex handshake releases its caller and leaves startup available to a peer", async t => {
  const gateDirectory = await mkdtemp(path.join(tmpdir(), "jskit-codex-startup-gate-"));
  t.after(() => rm(gateDirectory, { recursive: true, force: true }));
  const gate = path.join(gateDirectory, "ready");
  const f = await fixture(t, { environment: { TEST_STARTUP_WAIT: gate } });
  const sending = f.conversation.send(input);
  sending.catch(() => {});
  // Until the handshake begins, or the send ends first with its own outcome: the 30-second handshake timeout bounds it
  // however slowly the machine starts the process.
  let ended = null;
  sending.then(
    () => { ended = new Error("Codex's send finished before its initialization."); },
    error => { ended = error; }
  );
  while (!(await f.trace().catch(() => [])).some(row => row.method === "initialize")) {
    if (ended) throw ended;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  // The handshake is still held (its gate is written only below): the send ends as the cancel stops the starting
  // server, not with the 30-second handshake timeout, which this test could not outlast.
  await f.conversation.cancel();
  await assert.rejects(sending, { messageCode: "assistant.conversation.stoppedOnClose", message: "Stopped when the application shut down." });
  assert.equal((await f.conversation.read()).conversationLog.length, 0);
  await writeFile(gate, "ready");
  const peer = await f.first.open({ id: "peer", configuration });
  await peer.send({ messageId: "peer-first", text: "Hello from the peer" });
  assert.equal((await peer.wait()).conversationLog[0].assistant.text, "Answer: Hello from the peer");
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.args).length, 1);
  assert.deepEqual(trace.filter(row => row.method === "turn/start").map(row => row.params.clientUserMessageId), ["peer-first"]);
});

test("an unconfirmed Codex stop blocks new work and supports an explicit cleanup retry", async t => {
  const execution = createLocalConversationExecution();
  let allowStop = false;
  const f = await fixture(t, { execution: { ...execution, async stop(...args) { if (!allowStop) return { ok: false, scopeEmpty: false }; return { ok: true, ...await execution.stop(...args) }; } } });
  t.after(() => execution.close());
  await f.conversation.send({ messageId: "waiting", text: "disconnect" });
  await f.conversation.wait();
  assert.equal((await f.conversation.read()).status, "unavailable");
  await assert.rejects(f.conversation.send(input), { code: "codex_runtime_exit_unverified" });
  allowStop = true;
  await f.conversation.cancel();
  await f.conversation.send(input);
  assert.equal((await f.conversation.wait()).status, "ready");
});

test("in a conversation several people share, a message steers only its own author's running turn", async t => {
  let speaker = { id: "ava", name: "Ava" };
  const f = await fixture(t, { messageAuthor: () => speaker });
  const started = Promise.withResolvers();
  await f.conversation.subscribe(event => {
    if (event.type === "message" && event.text === "Initial progress") started.resolve();
  });
  await f.conversation.send({ messageId: "before", text: "steering" });
  await started.promise;
  speaker = { id: "ben", name: "Ben" };
  await assert.rejects(f.conversation.send({ messageId: "ben-steer", text: "New instruction", steer: true }),
    { code: "conversation_steer_other_author", status: 409, messageCode: "assistant.conversation.steerOtherAuthor" });
  speaker = { id: "ava", name: "Ava" };
  await f.conversation.send({ messageId: "after", text: "New instruction", steer: true });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.deepEqual(state.conversationLog.filter(turn => turn.user).map(turn => turn.user.messageId), ["before", "after"],
    "Ava's steering joined her turn; Ben's never reached it");
  assert.equal((await f.trace()).some(row => row.params?.clientUserMessageId === "ben-steer"), false, "Codex never heard Ben's message");
});
