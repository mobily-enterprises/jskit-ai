import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createConversationRuntime } from "../src/server/conversation/index.js";
import { createCodexConversationStore } from "../src/server/conversation/codexConversationStore.js";
import { createReentrantConversationStorage } from "../src/server/conversation/storage.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import { createConversationStreams } from "../src/server/conversation/streams.js";
import { createLocalConversationExecution } from "../src/server/conversation/localExecution.js";
import { createCodexAppServerProviderOwner } from "../src/server/conversation/codexProviderOwner.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { createCodexAppServerRunOwner, codexAppServerTurnState } from "../src/server/conversation/codexTurn.js";
import { codexApplicationToolConfiguration, ensureCodexAppServerThread } from "../src/server/conversation/codexProviderThreads.js";
import { createServiceToolCatalog } from "../src/server/lib/serviceToolCatalog.js";
import { holdDeadlines } from "./fixtures/heldDeadlines.js";
import { configuration, input, lostAcknowledgement, nativeReceived, apiOptions, select, fixture, applicationActions } from "./fixtures/codexConversationSession.js";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";
import { savedRequest } from "./fixtures/runtimeChangeover.js";

// Codex conversation sessions, continued from codexConversationSession.test.js: application tools and their effects,
// engine switching, attachments, bound tools, commentary and completed envelopes.

test("access revoked during native preparation prevents the user message from being sent", async t => {
  let allowed = true;
  const execution = createLocalConversationExecution();
  const f = await fixture(t, { authorize: () => allowed,
    execution: { ...execution, async run(params) { const native = await execution.run(params); if (params.mode === "detached") allowed = false; return native; } } });
  t.after(() => execution.close());
  await assert.rejects(f.conversation.send(input), /not available/);
  assert.equal((await f.trace()).some(row => row.method === "turn/start"), false);
  allowed = true;
});

test("Codex uses shared discovery and durable application results across native resume", async t => {
  let executions = 0;
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  const actions = applicationActions(async () => { executions++; return { value: 42 }; });
  const f = await fixture(t, { actions, context });
  await f.conversation.send({ messageId: "tool-turn", text: "tools" });
  const first = await f.conversation.wait();
  assert.equal(first.conversationLog[0].metadata.runtime.status, "complete");
  assert.equal(first.conversationLog[0].metadata.applicationTools.length, 3);
  assert.equal(JSON.parse(first.conversationLog[0].assistant.text).result.result.value, 42);
  assert.equal(executions, 1);
  const started = (await f.trace()).find(row => row.method === "thread/start");
  assert.deepEqual(started.params.dynamicTools.map(tool => tool.name), ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"]);
  assert.equal(started.params.config.features.shell_tool, false);
  await f.first.close();
  const resumed = await f.runtime().open({ id: "conversation", context });
  await resumed.send({ messageId: "resumed-tools", text: "tools" });
  assert.equal((await resumed.wait()).conversationLog[1].metadata.runtime.status, "complete");
  assert.equal(executions, 2);
  context.permissions = [];
  await resumed.send({ messageId: "revoked-tools", text: "tools" });
  const revoked = await resumed.wait();
  assert.equal(revoked.conversationLog[2].metadata.applicationTools.at(-1).result.ok, false);
  assert.equal(executions, 2);
  assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 1, "Permission changes do not replace native history");
});

test("a native tool request cannot target another application conversation", async t => {
  let executions = 0;
  const actions = applicationActions(async () => { executions++; return { value: 42 }; });
  const f = await fixture(t, { actions, context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] } });
  await f.conversation.send({ messageId: "foreign", text: "foreign-tool" });
  const result = await f.conversation.wait();
  assert.equal(executions, 0);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(result.error, /does not authorize/);
});

test("Codex cancellation waits for an application effect after closing the native process", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  const actions = applicationActions(async () => { entered.resolve(); return complete.promise; });
  const f = await fixture(t, { actions, context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] } });
  await f.conversation.send({ messageId: "cancel-tools", text: "tools" });
  await entered.promise;
  let finished = false;
  const stopping = f.conversation.cancel().then(() => { finished = true; });
  // jskit-test: fixed-wait - the window in which the cancel must not finish while the application effect runs
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(finished, false);
  complete.resolve({ value: 42 });
  await stopping;
  const result = await f.conversation.read();
  assert.equal(result.conversationLog[0].metadata.runtime.status, "cancelled");
  assert.equal(result.conversationLog[0].metadata.applicationTools.at(-1).result.result.result.value, 42);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

test("steering keeps an in-flight application effect and its receipt on the original message", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  let executions = 0;
  const actions = applicationActions(async () => { executions++; entered.resolve(); return complete.promise; });
  const f = await fixture(t, { actions, context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] } });
  await f.conversation.send({ messageId: "original-tools", text: "tools" });
  await entered.promise;
  await f.conversation.send({ messageId: "new-instruction", text: "Continue differently", steer: true });
  const pending = await f.conversation.read();
  assert.equal(pending.conversationLog[0].metadata.applicationTools.at(-1).status, "running");
  complete.resolve({ value: 42 });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.equal(state.conversationLog[0].metadata.applicationTools.at(-1).result.result.result.value, 42);
  assert.deepEqual(state.conversationLog[1].metadata.applicationTools, []);
  assert.equal(state.conversationLog[1].assistant.text, "Steered: Continue differently");
  assert.equal(executions, 1);
});

test("steering resolves current attachment access and saves only its authorized receipt", async t => {
  const image = Buffer.from("authorized-steering-image");
  const receipt = { attachmentId: "picture", fileName: "picture.png", size: image.length };
  let reads = 0;
  const f = await fixture(t, { attachments: { resolve: async () => {
    reads++;
    return { attachments: [receipt], content: [{ type: "image", image, mediaType: "image/png" }] };
  } } });
  await f.conversation.send({ messageId: "before", text: "wait" });
  const instruction = { messageId: "image-steer", text: "Use this image", attachmentIds: [receipt.attachmentId], steer: true };
  await f.conversation.send(instruction);
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.deepEqual(state.conversationLog[1].user.attachments, [receipt]);
  assert.equal((await f.trace()).find(row => row.method === "turn/steer").params.input[1].url,
    `data:image/png;base64,${image.toString("base64")}`);
  assert.equal((await f.conversation.send(instruction)).duplicate, true);
  assert.equal(reads, 1);
});

test("an uncertain application effect cannot become successful when steering has already produced an answer", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  const actions = applicationActions(async () => { entered.resolve(); return complete.promise; }, "command");
  const f = await fixture(t, { actions,
    context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] } });
  await f.conversation.send({ messageId: "original-tools", text: "tools" });
  await entered.promise;
  await f.conversation.send({ messageId: "new-instruction", text: "Continue differently", steer: true });
  complete.reject(new Error("The external effect could not be confirmed."));
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.applicationTools.at(-1).status, "unknown");
  assert.equal(state.conversationLog[1].metadata.runtime.status, "failed");
  assert.match(state.error, /did not return a verified result/);
});

test("a failed write while recording rejected steering can be recovered when the active run is saved", async t => {
  let rejectedPending = false;
  let failureInjected = false;
  const f = await fixture(t, { storage: disk => ({ ...disk, write(id, callback) {
    return disk.write(id, transaction => callback({ ...transaction, async writeMetadata(metadata) {
      const request = savedRequest(metadata.runtime);
      if (request?.messageId === "rejected" && request.attempted) rejectedPending = true;
      if (rejectedPending && !failureInjected && request?.messageId === "rejected" && request.attempted === false) {
        failureInjected = true;
        throw new Error("Disk temporarily unavailable");
      }
      await transaction.writeMetadata(metadata);
    } }));
  } }) });
  await f.conversation.send({ messageId: "before", text: "wait" });
  await assert.rejects(f.conversation.send({ messageId: "rejected", text: "rejected-steer", steer: true }), /Disk temporarily/);
  await f.conversation.cancel();
  const state = await f.conversation.read();
  assert.equal(state.pendingRequest, null);
  assert.equal(state.status, "ready");
  assert.equal(state.conversationLog.length, 1);
});

test("one logical conversation switches between Codex and API across restart without duplicating the displayed history", async t => {
  const requests = [];
  const connections = createAiConnectionResolver({ configuration: { schemaVersion: 1, registrations: {}, integrations: {
    assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
  } }, authorize: () => ({ applicationId: "test", subjectId: "owner" }) });
  const f = await fixture(t, { connections, fetch: async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const chunk = { choices: [{ index: 0, delta: { content: "API answer" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  await f.conversation.send(input);
  const initial = await f.conversation.wait();
  await f.conversation.replace({ operationId: "to-api", expectedSegmentId: initial.segmentId, reason: "engine-change", engine: "api",
    configuration: { systemPrompt: "Continue this conversation.", integrationId: "assistant" } });
  assert.equal((await f.conversation.read()).engine, "api");
  const departure = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime);
  assert.ok(departure.predecessors[0].preparedAt, "Initialized native departure uses the original prepared replacement");
  assert.ok(departure.predecessors[0].binding.threadId);
  assert.equal(requests.length, 0, "Preparing an API successor performs no inference");
  assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 1);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  await f.conversation.send({ messageId: "api", text: "Continue through API" });
  await f.conversation.wait();
  assert.match(requests[0].messages[1].content, /Hello/);
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  const saved = await reopened.read();
  assert.equal(saved.engine, "api", "Reopen uses the saved selection, not the runtime default");
  await reopened.replace({ operationId: "to-codex", expectedSegmentId: saved.segmentId, reason: "engine-change", engine: "codex", configuration });
  await reopened.send({ messageId: "native-again", text: "Continue native" });
  await reopened.wait();
  await reopened.send({ messageId: "native-next", text: "Next" });
  const result = await reopened.wait();
  assert.deepEqual(result.conversationLog.map(turn => turn.user.text), ["Hello", "Continue through API", "Continue native", "Next"]);
  const trace = await f.trace();
  const turns = trace.filter(row => row.method === "turn/start");
  assert.equal(trace.filter(row => row.method === "thread/start").length, 2);
  assert.match(turns[1].params.input[0].text, /API answer/);
  assert.equal(turns[2].params.input[0].text, "Next", "The successor receives its briefing only once");
  const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
  assert.equal(metadata.runtime.predecessors.length, 2);
  assert.ok(metadata.runtime.predecessors[0].binding.executionId, "Retain the production execution reference as exit-proof identity.");
  assert.notEqual(metadata.runtime.predecessors[0].binding.threadId, metadata.runtime.binding.threadId);
});

test("replacement retains the predecessor and blocks a successor until native cleanup is confirmed", async t => {
  const execution = createLocalConversationExecution();
  let allowStop = false;
  const f = await fixture(t, { execution: { ...execution, async stop(...args) { if (!allowStop) return { ok: false, scopeEmpty: false }; return { ok: true, ...await execution.stop(...args) }; } } });
  t.after(() => execution.close());
  await f.conversation.send(input);
  const state = await f.conversation.wait();
  const operation = { operationId: "renew", expectedSegmentId: state.segmentId, reason: "renewal", briefing: "Continue from the saved work." };
  await assert.rejects(f.conversation.replace(operation), { code: "codex_runtime_exit_unverified" });
  const preparing = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime);
  assert.ok(preparing.changeover.replacement.preparedAt);
  assert.equal(preparing.segmentId, state.segmentId);
  assert.equal(preparing.predecessors.length, 0);
  assert.equal(Object.hasOwn(preparing.replacement, "binding"), false, "Successor allocation waits for confirmed native cleanup");
  await assert.rejects(f.conversation.send({ messageId: "blocked", text: "Too early" }), { code: "codex_runtime_exit_unverified" });
  assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 1);
  allowStop = true;
  await f.conversation.replace(operation);
  await f.conversation.send({ messageId: "renewed", text: "Continue" });
  const result = await f.conversation.wait();
  assert.equal(result.conversationLog.length, 2);
  assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 2);
});

test("one runtime starts conversations in separate worktrees and account homes", async t => {
  const f = await fixture(t);
  const otherDirectory = path.join(f.directory, "another-worktree");
  await mkdir(otherDirectory);
  const trace = path.join(otherDirectory, "trace.jsonl");
  const account = path.join(otherDirectory, "account.txt");
  await writeFile(account, "another@example.test");
  // Its own runtime folder, as every host of this file has: the default one under the system's temporary folder
  // is shared by every run and can be too long for a Unix socket path.
  const host = { workdir: otherDirectory, runtimeDirectory: f.directory, commands: { codex: path.join(f.directory, "codex.mjs") },
    env: testEnvironment({ HOME: otherDirectory, CODEX_HOME: path.join(otherDirectory, "credentials"), TEST_ACCOUNT: account,
      TEST_TRACE: trace, TEST_HISTORY: path.join(otherDirectory, "history.json") }) };
  const other = await f.first.open({ id: "another", engine: "codex", host, configuration });
  await f.conversation.send(input);
  await f.conversation.wait();
  await other.send({ messageId: "other", text: "Other worktree" });
  await other.wait();
  const one = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  const two = await f.storage.read("another", async tx => (await tx.readMetadata()).runtime.binding);
  assert.equal(one.workdir, f.directory);
  assert.equal(two.workdir, otherDirectory);
  assert.notEqual(one.configRoot, two.configRoot);
  assert.notEqual(one.accountIdentity, two.accountIdentity);
  assert.notEqual(one.executionId, two.executionId);
  await f.conversation.dispose();
  await other.send({ messageId: "other-next", text: "Still active" });
  assert.equal((await other.wait()).conversationLog.length, 2);
});

test("an application wake uses native admission without becoming a user message", async t => {
  const f = await fixture(t);
  const events = [];
  await f.conversation.subscribe(event => events.push(event));
  const input = { messageId: "watch", text: "The watched session completed." };
  await f.conversation.wake(input);
  const result = await f.conversation.wait();
  assert.equal(result.conversationLog[0].user, null);
  assert.equal(result.conversationLog[0].system.text, input.text);
  assert.equal(result.conversationLog[0].metadata.runtime.origin, "application");
  const replies = events.filter(event => event.type === "message" && event.role === "assistant");
  assert.ok(replies.some(event => event.status === "inProgress"));
  assert.ok(replies.some(event => event.status === "complete"));
  assert.equal(replies.every(event => event.origin === "application"), true);
  assert.equal(replies.filter(event => event.status === "inProgress").every(event => event.turnId === undefined), true);
  assert.equal(replies.filter(event => event.status === "complete").every(event => event.turnId === result.conversationLog[0].turnId), true);
  assert.equal(JSON.stringify(replies).includes("nativeIdentity"), false);
  assert.equal((await f.conversation.wake(input)).duplicate, true);
  const calls = (await f.trace()).filter(row => row.method === "turn/start");
  assert.equal(calls.length, 1);
  assert.match(calls[0].params.input[0].text, /\[Application event\]/);
  assert.equal(calls[0].params.clientUserMessageId, "watch");
});

test("select returns to retained native history after restart and sends all missed, edited and removed messages once", async t => {
  const f = await fixture(t, apiOptions());
  await f.conversation.send(input);
  const original = await f.conversation.wait();
  await f.conversation.send({ messageId: "remove", text: "This turn will be removed" });
  const second = await f.conversation.wait();
  await select(f.conversation, "api", "choose-api");
  for (let i = 0; i < 31; i++) {
    await f.conversation.send({ messageId: `api-${i}`, text: `Missed message ${i}` });
    await f.conversation.wait();
  }
  await f.storage.write("conversation", async tx => {
    await tx.replaceAssistant(original.conversationLog[0].turnId, { role: "assistant", text: "Corrected original answer" });
    const removed = second.conversationLog[1];
    await tx.updateTurnMetadata(removed.turnId, { runtime: { ...removed.metadata.runtime, supersededBy: "application-edit" } });
  });
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  const operation = { operationId: "return-codex", expectedSegmentId: (await reopened.read()).segmentId, engine: "codex", configuration };
  const receipt = await reopened.select(operation);
  assert.equal(receipt.segmentId, original.segmentId);
  assert.equal((await reopened.select(operation)).duplicate, true);
  await reopened.send({ messageId: "return", text: "Resume here" });
  await reopened.wait();
  const calls = (await f.trace()).filter(row => row.method === "turn/start");
  const catchup = calls[2].params.input[0].text;
  assert.match(catchup, /Corrected original answer/);
  assert.match(catchup, /"corrected":true/);
  assert.match(catchup, /Missed message 0/);
  assert.match(catchup, /Missed message 30/);
  assert.match(catchup, /"removedMessageIds":\["000002\/user\/","000002\/assistant\/"\]/);
  assert.doesNotMatch(catchup, /This turn will be removed/);
  assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 1);
  await reopened.send({ messageId: "next", text: "Next" });
  await reopened.wait();
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").at(-1).params.input[0].text, "Next");
});

test("an uncertain native receipt stays with its engine while another engine can work", async t => {
  const deadlines = holdDeadlines(t, lostAcknowledgement.admissionTimeoutMs);
  const f = await fixture(t, { ...apiOptions(), limits: lostAcknowledgement });
  const lost = { messageId: "lost-id", text: "lost" };
  await deadlines.expire(assert.rejects(f.conversation.send(lost), /timed out/), () => nativeReceived(f, "turn/start", lost.messageId));
  await select(f.conversation, "api", "choose-api");
  await assert.rejects(f.conversation.send(lost), { code: "conversation_delivery_uncertain" });
  await f.conversation.send({ messageId: "api-work", text: "Different work" });
  await f.conversation.wait();
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  await select(reopened, "codex", "return-codex");
  assert.equal((await reopened.read()).status, "unconfirmed");
  await writeFile(path.join(f.directory, "history.json.unavailable"), "");
  try { await assert.rejects(reopened.send({ messageId: "new", text: "Too early" }), { code: "conversation_delivery_uncertain" }); }
  finally { await rm(path.join(f.directory, "history.json.unavailable")); }
  assert.equal((await reopened.inspectDelivery({ messageId: lost.messageId })).recovered, true);
  assert.equal((await reopened.send(lost)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  await reopened.send({ messageId: "confirmed", text: "Now continue" });
  await reopened.wait();
  const sent = (await f.trace()).filter(row => row.method === "turn/start");
  assert.match(sent[1].params.input[0].text, /Different work/);
});

test("selecting another model on the current engine preserves its native identity", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  const original = await f.conversation.wait();
  const receipt = await f.conversation.select({ operationId: "model", expectedSegmentId: original.segmentId,
    engine: "codex", configuration: { ...configuration, model: "another-model" } });
  assert.equal(receipt.segmentId, original.segmentId);
  await f.conversation.send({ messageId: "next", text: "Continue" });
  await f.conversation.wait();
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "thread/start").length, 1);
  assert.equal(trace.filter(row => row.method === "turn/start").at(-1).params.model, "another-model");
});

test("Codex uses an authorized foreign connection, exact catalogue IDs and recovery without replacing native history", async t => {
  let apiKey = "test-foreign-key";
  const context = { user: "owner" };
  const f = await fixture(t, { context,
    connections: { async resolve(request) {
      assert.equal(request.context, context);
      assert.equal(request.integrationId, "foreign");
      return { providerId: "deepseek", model: "deepseek-flash", apiKey };
    } }
  });
  await f.conversation.send(input);
  await f.conversation.wait();
  const original = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding.threadId);
  await f.conversation.select({ operationId: "foreign-model", expectedSegmentId: (await f.conversation.read()).segmentId,
    engine: "codex", configuration: { systemPrompt: configuration.systemPrompt, integrationId: "foreign", effort: "low" } });
  await f.conversation.send({ messageId: "foreign", text: "Continue" });
  await f.conversation.wait();
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.method === "thread/start").length, 1);
  const resumed = trace.find(row => row.method === "thread/resume").params;
  assert.equal(resumed.threadId, original);
  assert.equal(resumed.model, "deepseek-flash");
  assert.equal(resumed.modelProvider, "deepseek");
  const routing = resumed.config["model_providers.deepseek"];
  assert.equal(routing.experimental_bearer_token, apiKey);
  assert.equal(routing.wire_api, "responses");
  assert.equal(routing.requires_openai_auth, false);
  // The moved native service owns its history proxy. HTTP reconstruction is
  // covered by the original history-adapter tests; this boundary proves routing.
  assert.match(routing.base_url, /^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/v2\/deepseek(?:\/history\/[^/]+)?$/u);
  assert.equal((await fetch(`${routing.base_url}/unsupported-route`)).status, 404);
  const args = trace.filter(row => row.args).at(-1).args;
  const cataloguePath = JSON.parse(args.find(value => value.startsWith("model_catalog_json=")).slice("model_catalog_json=".length));
  const catalogue = JSON.parse(await readFile(cataloguePath, "utf8"));
  const foreignModel = catalogue.models.find(model => model.slug === "deepseek-flash");
  assert.ok(foreignModel, "The production catalogue retains native and curated models together.");
  assert.equal(foreignModel.context_window, 1048576);
  assert.ok(!JSON.stringify(await f.storage.read("conversation", tx => tx.readMetadata())).includes(apiKey));
  apiKey = "different-account";
  await assert.rejects(f.conversation.send({ messageId: "wrong-account", text: "No" }), /another Codex provider account/);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2);
  apiKey = "test-foreign-key";
  await f.conversation.select({ operationId: "return-native", expectedSegmentId: (await f.conversation.read()).segmentId,
    engine: "codex", configuration });
  await f.conversation.send({ messageId: "back", text: "Back" });
  await f.conversation.wait();
  assert.equal((await f.trace()).filter(row => row.method === "thread/resume").at(-1).params.threadId, original);
});

test("Codex rejects mismatched model identities and unsupported effort before dispatch", async t => {
  const f = await fixture(t, { connections: { resolve: async () => ({ providerId: "deepseek", model: "deepseek-flash", apiKey: "test-key" }) } });
  for (const [override, message] of [[{ model: "deepseek-v4-pro" }, /differs from/], [{ effort: "ultra" }, /does not support/]]) {
    await f.conversation.select({ operationId: `unsupported-${override.model || override.effort}`,
      expectedSegmentId: (await f.conversation.read()).segmentId, engine: "codex",
      configuration: { systemPrompt: configuration.systemPrompt, integrationId: "foreign", ...override } });
    await assert.rejects(f.conversation.send(input), message);
    assert.equal((await f.conversation.read()).conversationLog.length, 0);
  }
  await assert.rejects(readFile(path.join(f.directory, "trace.jsonl")), { code: "ENOENT" });
});

const nativeAttachmentFiles = [
  { attachmentId: "image", fileName: "a b.png", path: "/session/artifacts/a b.png", contentType: "image/png", size: 16, reference: "[Image #1]" },
  { attachmentId: "file", fileName: "data.csv", path: "/session/artifacts/data.csv", contentType: "application/octet-stream", size: 24, reference: "[File #1]" }
];

const nativeAttachmentReceipt = ({ attachmentId, fileName, size, reference }) => ({ attachmentId, fileName, size, reference });

const nativeAttachmentResolver = ({ attachmentIds }) => {
  const localFiles = attachmentIds.map(id => nativeAttachmentFiles.find(file => file.attachmentId === id));
  return { attachments: localFiles.map(nativeAttachmentReceipt), localFiles };
};

const nativeAttachmentManifest = '\n\nAttached files:\n[Image #1] "a b.png": "/session/artifacts/a b.png"\n[File #1] "data.csv": "/session/artifacts/data.csv"';

test("Codex common dispatch preserves the original local image and file manifest with authored receipts", async t => {
  const f = await fixture(t, { attachments: { resolve: nativeAttachmentResolver }, checkpoints: true });
  const request = { messageId: "local-files", text: "Inspect [Image #1] and [File #1]", attachmentIds: ["image", "file"] };
  await f.conversation.send({ ...request, localFiles: [{ path: "/etc/passwd" }], attachmentManifest: "forged" });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.deepEqual((await f.trace()).find(row => row.method === "turn/start").params.input, [
    { type: "text", text: request.text + nativeAttachmentManifest, text_elements: [] },
    { type: "localImage", path: nativeAttachmentFiles[0].path }
  ]);
  assert.equal(state.conversationLog[0].user.text, request.text);
  assert.deepEqual(state.conversationLog[0].user.attachments, nativeAttachmentFiles.map(nativeAttachmentReceipt));
  assert.doesNotMatch(JSON.stringify(state.conversationLog[0].user), /session\/artifacts|contentType|forged|etc\/passwd/);
  const frozen = f.checkpoints.find(record => record.metadata.runtime.request?.attachmentManifest);
  assert.equal(frozen.metadata.runtime.request.attachmentManifest, nativeAttachmentManifest);
  assert.equal(Object.hasOwn(frozen.metadata.runtime.request, "localFiles"), false);
  assert.equal((await f.conversation.send(request)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

test("Codex common steering uses the original local image input on its exact active turn", async t => {
  const f = await fixture(t, { attachments: { resolve: nativeAttachmentResolver } });
  await f.conversation.send({ messageId: "local-before", text: "wait" });
  const request = { messageId: "local-steer", text: "Inspect [Image #1] and [File #1]", attachmentIds: ["image", "file"], steer: true };
  await f.conversation.send(request);
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.deepEqual((await f.trace()).find(row => row.method === "turn/steer").params.input, [
    { type: "text", text: request.text + nativeAttachmentManifest, text_elements: [] },
    { type: "localImage", path: nativeAttachmentFiles[0].path }
  ]);
  assert.deepEqual(state.conversationLog[1].user.attachments, nativeAttachmentFiles.map(nativeAttachmentReceipt));
  assert.equal(state.conversationLog[1].user.text, request.text);
  assert.equal((await f.conversation.send(request)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  assert.equal((await f.trace()).filter(row => row.method === "turn/steer").length, 1);
});

test("Codex local attachment context and current files form one ordered manifest", async t => {
  const f = await fixture(t, { attachments: { resolve: nativeAttachmentResolver } });
  await f.storage.write("conversation", transaction => transaction.appendMessage("000001", {
    role: "user", messageId: "old-image", text: "The original picture", at: new Date().toISOString(),
    attachments: [nativeAttachmentReceipt(nativeAttachmentFiles[0])],
    turnMetadata: { runtime: { engine: "api", segmentId: "previous", origin: "user", status: "complete" } }
  }));
  await f.conversation.send({ messageId: "new-file", text: "Inspect the data", attachmentIds: ["file"] });
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  const parts = (await f.trace()).find(row => row.method === "turn/start").params.input;
  assert.equal(parts[0].text.endsWith(nativeAttachmentManifest), true);
  assert.equal(parts[0].text.match(/Attached files:/gu).length, 1);
  assert.deepEqual(parts.slice(1), [{ type: "localImage", path: nativeAttachmentFiles[0].path }]);
  assert.deepEqual(state.conversationLog.at(-1).user.attachments, [nativeAttachmentReceipt(nativeAttachmentFiles[1])]);
});

test("Codex retries retain their frozen local file manifest and cannot retarget authorized paths", async t => {
  let connectionReads = 0;
  let files = nativeAttachmentFiles;
  const f = await fixture(t, { configuration: { ...configuration, integrationId: "assistant" },
    attachments: { resolve: async () => ({ attachments: files.map(nativeAttachmentReceipt), localFiles: files }) },
    connections: { resolve: async () => { connectionReads++; throw new Error("Connection temporarily unavailable"); } }
  });
  const request = { messageId: "retry-local", text: "Inspect", attachmentIds: ["image", "file"] };
  await assert.rejects(f.conversation.send(request), /Connection temporarily unavailable/);
  const pending = (await f.storage.read("conversation", transaction => transaction.readMetadata())).runtime.request;
  assert.equal(pending.attachmentManifest, nativeAttachmentManifest);
  assert.equal(Object.hasOwn(pending, "localFiles"), false);
  assert.doesNotMatch(JSON.stringify((await f.conversation.read()).pendingRequest), /session\/artifacts|attachmentManifest|localFiles/);
  files = nativeAttachmentFiles.map(file => ({ ...file, path: file.path + ".changed" }));
  await assert.rejects(f.conversation.send(request), { code: "conversation_attachment_manifest_changed" });
  assert.equal(connectionReads, 1);
  assert.equal((await f.conversation.read()).conversationLog.length, 0);
  await assert.rejects(readFile(path.join(f.directory, "trace.jsonl")), { code: "ENOENT" });
});

test("Codex goal controls reject local attachments before native work", async t => {
  const f = await fixture(t, { attachments: { resolve: nativeAttachmentResolver } });
  await assert.rejects(f.conversation.updateGoal({ action: "set", messageId: "local-goal", objective: "Inspect the files",
    attachmentIds: ["image", "file"], expectedSegmentId: (await f.conversation.read()).segmentId }), { code: "conversation_goal_attachments_unsupported" });
  assert.equal((await f.conversation.read()).conversationLog.length, 0);
  await assert.rejects(readFile(path.join(f.directory, "trace.jsonl")), { code: "ENOENT" });
});

for (const change of ["model", "effort"]) test(`Codex honors a consumer's fresh native policy for ${change} changes without retiring its shared peer`, async t => {
  const f = await fixture(t);
  const binding = (id = "conversation") => f.storage.read(id, async tx => (await tx.readMetadata()).runtime.binding);
  const peer = await f.first.open({ id: "peer", configuration });
  await peer.send({ messageId: "peer-first", text: "Peer history" });
  await peer.wait();
  const peerBinding = await binding("peer");
  await f.conversation.send(input);
  const original = await f.conversation.wait();
  const previous = await binding();
  const beforeSelection = await f.trace();
  const oldHistory = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8")).threads.find(thread => thread.id === previous.threadId);
  const selected = { ...configuration, [change]: change === "model" ? "another-model" : "low" };
  const request = { operationId: `fresh-${change}`, expectedSegmentId: original.segmentId,
    engine: "codex", configuration: selected, retireNative: true };
  const receipt = await f.conversation.select(request);
  assert.notEqual(receipt.segmentId, original.segmentId);
  const inert = await binding();
  assert.equal(inert.threadId, "");
  assert.equal(inert.configRoot, previous.configRoot);
  assert.equal(inert.workdir, previous.workdir);
  const predecessor = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.predecessors.find(segment => segment.segmentId === original.segmentId));
  assert.equal(predecessor.binding.threadId, previous.threadId);
  const selectedTrace = await f.trace();
  assert.deepEqual(selectedTrace.filter(row => row.args || ["thread/start", "turn/start"].includes(row.method)),
    beforeSelection.filter(row => row.args || ["thread/start", "turn/start"].includes(row.method)),
    "Selecting inspects readiness without creating a thread, process or inference");
  const retained = await f.conversation.read();
  assert.equal(retained.id, original.id);
  assert.deepEqual(retained.conversationLog, original.conversationLog);
  assert.equal((await f.conversation.select(request)).duplicate, true);
  await f.conversation.send({ messageId: "changed", text: "Continue after the change" });
  assert.equal((await f.conversation.wait()).conversationLog.at(-1).metadata.runtime.status, "complete");
  const fresh = await binding();
  assert.ok(fresh.threadId);
  assert.notEqual(fresh.threadId, previous.threadId);
  assert.equal(fresh.accountIdentity, previous.accountIdentity);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8")).threads.find(thread => thread.id === previous.threadId), oldHistory);
  let trace = await f.trace();
  assert.equal(trace.filter(row => row.args).length, 1, "A peer retains the original shared account service");
  assert.equal(trace.filter(row => row.method === "thread/start").length, 3);
  const calls = trace.filter(row => row.method === "turn/start");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].params.threadId, fresh.threadId);
  assert.equal(calls[2].params.model, selected.model);
  assert.equal(calls[2].params.effort, selected.effort);
  const handedHistory = JSON.parse(calls[2].params.input[0].text.split("\n").find(line => line.startsWith('{"messages":')));
  assert.deepEqual(handedHistory.messages.map(({ role, text }) => [role, text]), [["user", "Hello"], ["assistant", "Answer: Hello"]]);
  assert.deepEqual(handedHistory.removedMessageIds, []);
  assert.equal(calls[2].params.input[0].text.split("User's message:\n")[1], "Continue after the change");
  assert.match(calls[2].params.input[0].text, /Hello/);
  assert.match(calls[2].params.input[0].text, /Answer: Hello/);
  assert.match(calls[2].params.input[0].text, /Continue after the change/);
  assert.doesNotMatch(calls[2].params.input[0].text, /Peer history/);
  await peer.send({ messageId: "peer-next", text: "Peer continues" });
  assert.equal((await peer.wait()).conversationLog.length, 2);
  assert.equal((await binding("peer")).threadId, peerBinding.threadId);
  trace = await f.trace();
  assert.equal(trace.filter(row => row.args).length, 1);
  assert.equal(trace.filter(row => row.method === "turn/start").at(-1).params.input[0].text, "Peer continues");
  await f.first.close();
  const resumed = await f.runtime().open({ id: "conversation" });
  assert.equal((await resumed.select(request)).duplicate, true);
  assert.equal((await resumed.send(input)).duplicate, true);
  assert.equal((await binding()).threadId, fresh.threadId);
  await resumed.send({ messageId: "after-restart", text: "Continue after restart" });
  assert.equal((await resumed.wait()).conversationLog.length, 3);
  trace = await f.trace();
  assert.equal(trace.filter(row => row.args).length, 2);
  assert.equal(trace.filter(row => row.method === "thread/start").length, 3);
  assert.equal(trace.filter(row => row.method === "thread/resume").at(-1).params.threadId, fresh.threadId);
  assert.equal(trace.filter(row => row.method === "turn/start").at(-1).params.input[0].text, "Continue after restart");
  const returned = await resumed.select({ operationId: `restore-${change}`, expectedSegmentId: (await resumed.read()).segmentId,
    engine: "codex", configuration, retireNative: true });
  assert.notEqual(returned.segmentId, original.segmentId, "The consumer policy cannot restore an older retained segment");
  assert.notEqual(returned.segmentId, receipt.segmentId);
  await resumed.send({ messageId: "returned", text: "Back to the original settings" });
  assert.equal((await resumed.wait()).conversationLog.length, 4);
  const restored = await binding();
  assert.notEqual(restored.threadId, previous.threadId);
  assert.notEqual(restored.threadId, fresh.threadId);
  assert.equal(restored.accountIdentity, previous.accountIdentity);
  const restoredPrompt = (await f.trace()).filter(row => row.method === "turn/start").at(-1).params.input[0].text;
  assert.match(restoredPrompt, /Hello/);
  assert.match(restoredPrompt, /Continue after the change/);
  assert.match(restoredPrompt, /Continue after restart/);
});

test("held lifecycle catalogue work does not block another owner's runtime stop or acquisition", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-codex-lifecycle-"));
  const first = createCodexAppServerProviderOwner({ runtimeRoot: path.join(root, "a") });
  const other = createCodexAppServerProviderOwner({ runtimeRoot: path.join(root, "b") });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const firstOptions = { runtimeDir: path.join(root, "a", "runtime") };
  const stopOptions = { runtimeDir: path.join(root, "b", "stop") };
  const acquireOptions = { runtimeDir: path.join(root, "b", "acquire") };
  t.after(async () => {
    for (const owner of [first, other]) await owner.invalidateRuntimes({ includeOwned: true, stopOwnedRuntimes: true });
    await rm(root, { recursive: true, force: true });
  });
  const firstProvider = first.createProvider({ providerKey: "a", providerOptions: firstOptions, create: () => ({
    async currentRuntimeInfo() { return { runtimeDir: firstOptions.runtimeDir }; },
    async listModels() { entered.resolve(); await release.promise; events.push("a-catalogue-finished"); return { data: [] }; },
    async stopRuntime() { events.push("a-stop"); return { stopped: true }; },
    close() {}
  }) });
  await first.acquireRuntime({ providerKey: "a", providerOptions: firstOptions, provider: firstProvider, operation: async () => {} });
  other.createProvider({ providerKey: "b-stop", providerOptions: stopOptions, create: () => ({
    async stopRuntime() { events.push("b-stop"); return { stopped: true }; }, close() {}
  }) });
  const acquiredProvider = other.createProvider({ providerKey: "b-acquire", providerOptions: acquireOptions, create: () => ({
    async ensureRuntime() { events.push("b-acquire"); return {}; },
    ensureAvailable() { return this.ensureRuntime(); },
    async stopRuntime() { return { stopped: true }; }, close() {}
  }) });
  const catalogue = first.readModelCatalog({ prepareProviderOptions: async () => firstOptions,
    providerFactory() { throw new Error("The existing provider must be reused."); } });
  await entered.promise;
  const stopping = other.stopCachedProvider("b-stop", { requireStopped: true });
  const acquiring = other.ensureSession({ sessionId: "b", providerKey: "b-acquire", providerOptions: acquireOptions,
    assertAdmission() {} });
  let deadline;
  try {
    const [stopped, acquired] = await Promise.race([
      Promise.all([stopping, acquiring]),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("An unrelated runtime waited for the held catalogue.")), 2000); })
    ]);
    assert.equal(stopped.stopped, true);
    assert.equal(acquired, acquiredProvider);
    assert.deepEqual(events, ["b-stop", "b-acquire"]);
    assert.equal(first.providers.get("a"), firstProvider);
  } finally {
    clearTimeout(deadline);
    release.resolve();
    await Promise.allSettled([catalogue, stopping, acquiring]);
  }
});

test("held lifecycle catalogue work preserves same-runtime peer ordering and the final participant stop", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-codex-lifecycle-peer-"));
  const first = createCodexAppServerProviderOwner({ runtimeRoot: root });
  const peer = createCodexAppServerProviderOwner({ runtimeRoot: root });
  const providerOptions = { runtimeDir: path.join(root, "runtime") };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  t.after(async () => {
    for (const owner of [first, peer]) await owner.invalidateRuntimes({ includeOwned: true, stopOwnedRuntimes: true });
    await rm(root, { recursive: true, force: true });
  });
  const provider = first.createProvider({ providerKey: "first", providerOptions, create: () => ({
    async currentRuntimeInfo() { return { runtimeDir: providerOptions.runtimeDir }; },
    async listModels() { entered.resolve(); await release.promise; events.push("catalogue"); return { data: [] }; },
    async stopRuntime() { events.push("first-stop"); return { stopped: true }; }, close() {}
  }) });
  await first.acquireRuntime({ providerKey: "first", providerOptions, provider, operation: async () => {} });
  peer.createProvider({ providerKey: "peer", providerOptions, create: () => ({
    async stopRuntime() { events.push("peer-stop"); return { stopped: true }; },
    close() { events.push("peer-close"); }
  }) });
  const catalogue = first.readModelCatalog({ prepareProviderOptions: async () => providerOptions,
    providerFactory() { throw new Error("The existing provider must be reused."); } });
  await entered.promise;
  let finished = false;
  const stopping = peer.stopCachedProvider("peer", { requireStopped: true }).then(value => { finished = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.deepEqual(events, []);
  } finally {
    release.resolve();
    await catalogue;
  }
  const stopped = await stopping;
  assert.equal(stopped.sharedProcessRetained, true);
  assert.equal(stopped.stopped, false);
  assert.equal(first.providers.get("first"), provider);
  assert.equal(peer.providers.get("peer"), undefined);
  assert.deepEqual(events, ["catalogue", "peer-close"]);
  assert.equal((await first.stopCachedProvider("first", { requireStopped: true })).stopped, true);
  assert.deepEqual(events, ["catalogue", "peer-close", "first-stop"]);
});

test("held lifecycle catalogue work preserves one owner's FIFO across different runtimes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-codex-lifecycle-fifo-"));
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: root });
  const providerOptions = { runtimeDir: path.join(root, "catalogue") };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  t.after(async () => {
    await owner.invalidateRuntimes({ includeOwned: true, stopOwnedRuntimes: true });
    await rm(root, { recursive: true, force: true });
  });
  const provider = owner.createProvider({ providerKey: "catalogue", providerOptions, create: () => ({
    async currentRuntimeInfo() { return { runtimeDir: providerOptions.runtimeDir }; },
    async listModels() { entered.resolve(); await release.promise; events.push("catalogue"); return { data: [] }; },
    async stopRuntime() { return { stopped: true }; }, close() {}
  }) });
  await owner.acquireRuntime({ providerKey: "catalogue", providerOptions, provider, operation: async () => {} });
  owner.createProvider({ providerKey: "other", providerOptions: { runtimeDir: path.join(root, "other") }, create: () => ({
    async stopRuntime() { events.push("other-stop"); return { stopped: true }; }, close() {}
  }) });
  const catalogue = owner.readModelCatalog({ prepareProviderOptions: async () => providerOptions,
    providerFactory() { throw new Error("The existing provider must be reused."); } });
  await entered.promise;
  let finished = false;
  const stopping = owner.stopCachedProvider("other", { requireStopped: true }).then(value => { finished = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.deepEqual(events, []);
  } finally {
    release.resolve();
    await catalogue;
  }
  assert.equal((await stopping).stopped, true);
  assert.deepEqual(events, ["catalogue", "other-stop"]);
});

test("held lifecycle catalogue preparation remains tracked through shutdown before its runtime key is known", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-codex-lifecycle-shutdown-"));
  let closing = false;
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: root,
    assertOpen() { if (closing) throw new Error("The application is shutting down."); } });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogue = owner.readModelCatalog({
    async prepareProviderOptions() { entered.resolve(); await release.promise; return { runtimeDir: path.join(root, "runtime") }; },
    providerFactory() {
      return {
        async currentRuntimeInfo() { return {}; },
        async ensureRuntime() { events.push("acquire"); return { reused: false }; },
        async listModels() { events.push("catalogue"); return { data: [] }; },
        close() { events.push("close"); }
      };
    }
  });
  await entered.promise;
  assert.equal(owner.lifecycleTasks.size, 1);
  closing = true;
  owner.beginShutdown();
  let drained = false;
  const draining = Promise.allSettled([...owner.lifecycleTasks]).then(() => { drained = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(drained, false);
    assert.deepEqual(events, []);
  } finally {
    release.resolve();
  }
  await assert.rejects(catalogue, /application is shutting down/);
  await draining;
  assert.equal(drained, true);
  assert.equal(owner.lifecycleTasks.size, 0);
  assert.deepEqual(events, ["close"]);
});

test("held lifecycle catalogue rejection preserves a newer same-runtime tail and later owner work", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-codex-lifecycle-rejection-"));
  const owners = [0, 1, 2].map(() => createCodexAppServerProviderOwner({ runtimeRoot: root }));
  const providerOptions = { runtimeDir: path.join(root, "runtime") };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const nextEntered = Promise.withResolvers();
  const nextRelease = Promise.withResolvers();
  const failure = new Error("Catalogue unavailable.");
  const catalogue = { data: [{ id: "model" }] };
  let calls = 0;
  t.after(async () => {
    for (const owner of owners) await owner.invalidateRuntimes({ includeOwned: true, stopOwnedRuntimes: true });
    await rm(root, { recursive: true, force: true });
  });
  const provider = owners[0].createProvider({ providerKey: "catalogue", providerOptions, create: () => ({
    async currentRuntimeInfo() { return { runtimeDir: providerOptions.runtimeDir }; },
    async listModels() {
      calls += 1;
      if (calls === 1) { entered.resolve(); await release.promise; throw failure; }
      if (calls === 2) { nextEntered.resolve(); await nextRelease.promise; }
      return catalogue;
    },
    async stopRuntime() { return { stopped: true }; }, close() {}
  }) });
  await owners[0].acquireRuntime({ providerKey: "catalogue", providerOptions, provider, operation: async () => {} });
  const options = { prepareProviderOptions: async () => providerOptions,
    providerFactory() { throw new Error("The existing provider must be reused."); } };
  const failed = assert.rejects(owners[0].readModelCatalog(options), error => error === failure);
  await entered.promise;
  const next = owners[1].readModelCatalog(options);
  let last;
  try {
    release.resolve();
    await failed;
    await nextEntered.promise;
    let finished = false;
    last = owners[2].readModelCatalog(options).then(value => { finished = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(calls, 2, "The rejected task cannot remove the newer runtime tail.");
    nextRelease.resolve();
    assert.equal(await next, catalogue);
    assert.equal(await last, catalogue);
    assert.equal(calls, 3);
    assert.equal(await owners[0].readModelCatalog(options), catalogue);
    assert.equal(calls, 4, "The original owner's queue also continues after rejection.");
    await Promise.all(owners.flatMap(owner => [...owner.lifecycleTasks]));
    assert.deepEqual(owners.map(owner => owner.lifecycleTasks.size), [0, 0, 0]);
  } finally {
    release.resolve();
    nextRelease.resolve();
    await Promise.allSettled([failed, next, last]);
  }
});

// The bound-host contract on the native app-server fixture: schemas, tool-call
// framing, transcript store and run owner. Identity, authority and readiness
// composition belongs to the bound application.
async function boundCodexToolsFixture(t, options = {}) {
  let sharedProvider;
  const runRequest = CodexAppServerAgentProvider.prototype.runRequest;
  t.mock.method(CodexAppServerAgentProvider.prototype, "runRequest", async function (operation, reason) {
    if (reason === "codex-app-server-thread-start") sharedProvider ||= this;
    return runRequest.call(this, operation, reason);
  });
  const cleanups = [];
  let boundRuntime, owner;
  t.after(async () => {
    try { await boundRuntime?.close(); }
    finally {
      if (owner) {
        for (const id of ["bound-one", "bound-two"]) owner.clearSessionRecoveryTimers(id);
        for (const key of [...owner.eventSubscriptions.keys()]) owner.unsubscribeEventSubscription(key);
      }
      for (const cleanup of cleanups) await cleanup();
    }
  });
  const f = await fixture({ after: callback => cleanups.push(callback) }, {
    limits: options.limits, holdAfterToolRefusal: options.holdAfterToolRefusal
  });
  await f.conversation.send({ messageId: "original-process-seed", text: "Hello" });
  await f.conversation.wait();
  assert.ok(sharedProvider);
  const initialParams = (await f.trace()).find(row => row.method === "thread/start").params;
  const storage = createReentrantConversationStorage(f.storage);
  const transcript = createConversationTranscript({ storage });
  const streams = createConversationStreams();
  const runtimes = new Map(), bindings = new Map();
  const effects = [], mappings = [];
  const actor = { actor: { id: "bound-owner" }, surface: "app", permissions: ["numbers.read"] };
  const actions = applicationActions(async (_input, actual) => {
    effects.push(actual.boundAdmission);
    return options.execute ? options.execute(actual) : { value: 7 };
   }, options.kind);
  const catalog = createServiceToolCatalog(actions);
  const hostRuntime = {
    getSession: id => runtimes.get(id).getSession(id),
    store: new Proxy({}, { get(_target, key) {
      const originalStore = runtimes.values().next().value?.store;
      if (typeof originalStore?.[key] !== "function") return originalStore?.[key];
      return (id, ...args) => runtimes.get(id).store[key](id, ...args);
    } })
  };
  owner = createCodexAppServerRunOwner({
    createRuntime: async () => hostRuntime, createStore: async id => runtimes.get(id).store,
    acquireProvider: async () => sharedProvider,
    publish: (id, event) => boundRuntime?.publishNative({ namespace: `main-${id}`, sessionId: id, event }),
    hasRuntime: () => true
  });
  // The fixture's host owns shared-provider retention and scoped cleanup. It
  // supplies the same direct control context used by the original standalone
  // owner, and never closes the process held by the original fixture/peer.
  t.mock.method(owner, "controlContext", (_id, prepared) => prepared);
  t.mock.method(owner, "closeSession", async id => {
    for (const [key, subscription] of owner.eventSubscriptions) {
      if (subscription.sessionId === id) owner.unsubscribeEventSubscription(key);
    }
    owner.clearSessionRecoveryTimers(id);
    return { ok: true };
  });
  for (const id of ["bound-one", "bound-two"]) {
    const segmentId = `original-host-${id}`;
    await storage.write(id, async transaction => transaction.writeMetadata({ runtime: {
      engine: "codex", segmentId, configuration, binding: { threadId: "" }
    } }));
    const store = createCodexConversationStore({ storage, scope: id, segmentId, isCurrent: () => true, transcript, streams });
    const runtime = { store, getSession: store.getSession };
    runtimes.set(id, runtime);
    const readBinding = () => storage.read(id, async transaction => (await transaction.readMetadata()).runtime.binding);
    const identity = { read: async () => (await readBinding()).threadId,
      readToolSchemaIdentity: async () => (await readBinding()).toolSchemaIdentity };
    const messagePreparation = {
      async readContext() {
        const binding = await readBinding();
        return { runtime, session: await runtime.getSession(id), workdir: f.directory, binding,
          selection: { runtime, session: await runtime.getSession(id), threadId: () => binding.threadId,
            acquireProvider: async () => ({ provider: sharedProvider, reused: true }) } };
      },
      threadPreparation(_input, prepared) {
        return { provider: async () => ({ provider: sharedProvider, workdir: f.directory, observerOptions: { providerKey: "bound-shared-original-provider" },
          preparation: { settings: () => ({ threadSettings: initialParams, threadStartSettings: initialParams }),
            identity: { read: () => prepared.binding.threadId,
              readToolSchemaIdentity: () => prepared.binding.toolSchemaIdentity,
              async write({ threadId, toolSchemaIdentity }) {
                await storage.write(id, async transaction => {
                  const metadata = await transaction.readMetadata();
                  metadata.runtime.binding = { ...metadata.runtime.binding, threadId, toolSchemaIdentity };
                  await transaction.writeMetadata(metadata);
                });
              } } } }) };
      },
      async prepareMessage(input, _prepared, { starting }) {
        if (options.prepareMessage) await options.prepareMessage(input, { starting });
        return starting ? { renderedPrompt: input.message, turnSettings: { cwd: f.directory, model: "test-model" } } : null;
      },
      finishMessage(_input, _prepared, outcome) { if (outcome.error) throw outcome.error; }
    };
    bindings.set(id, { sessionId: id, namespace: `main-${id}`, engine: "codex", runtime, identity,
      admission() {}, prepareInput: async input => input,
      applicationTools: { storage, prepareContext(context, admission) {
        mappings.push({ context, admission });
        return { ...context, boundAdmission: admission };
      } },
      read: async () => { const binding = await readBinding(); return { threadId: binding.threadId, configuration,
        run: binding.codexAppServerRun }; },
      readStream: () => Promise.resolve(streams.read(id)),
      state: { read: () => storage.read(id, transaction => transaction.readMetadata()).then(metadata => metadata.delivery),
        write: delivery => storage.write(id, async transaction => {
          const metadata = await transaction.readMetadata(); metadata.delivery = delivery; await transaction.writeMetadata(metadata);
        }) },
      transcript: { history: async () => [], readConversationLog: () => transcript.readConversationLog(id),
        hasMessage: messageId => transcript.conversationMessageIdExists(id, messageId),
        writeUserMessage: input => store.writeConversationUserMessage(id, input) },
      native: { runOwner: owner, providerOwner: {}, messagePreparation,
        admission: () => ({ ok: true, release() {} }),
        controlPreparation: async () => {
          const binding = await readBinding();
          return { runtime, session: await runtime.getSession(id), admissionError: () => null,
            threadId: () => binding.threadId, acquireProvider: async () => sharedProvider };
        },
        preparation: { cleanup: () => ({}) } }
    });
  }
  const runtime = createConversationRuntime({ engine: "codex", toolCatalog: catalog, authorize: () => true,
    host: { ...f.driverOptions.host, conversation: ({ id }) => bindings.get(id) } });
  boundRuntime = runtime;
  const one = await runtime.open({ id: "bound-one", context: actor });
  const two = await runtime.open({ id: "bound-two", context: actor });
  return { ...f, one, two, boundRuntime: runtime, sharedProvider, owner, effects, mappings, bindings, storage, catalog };
}

test("two bound Codex tool threads share the original provider and retain exact receipts through independent Stop", async t => {
  const entered = Promise.withResolvers(), effect = Promise.withResolvers();
  let hold = true;
  const f = await boundCodexToolsFixture(t, { execute: async () => {
    if (hold) { entered.resolve(); return effect.promise; }
    return { value: 7 };
  } });
  await f.one.send({ messageId: "bound-operation-one", text: "tools" });
  await entered.promise;
  assert.equal(f.sharedProvider.threadRequestHandlers.size, 1);
  await f.two.send({ messageId: "bound-peer-wait", text: "wait" });
  assert.equal(f.sharedProvider.threadRequestHandlers.size, 2);
  let stopped = false;
  const stopping = f.one.cancel().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  effect.resolve({ value: 7 });
  await stopping;
  assert.equal((await f.two.read()).status, "working", "Stopping one exact thread retains its peer");
  assert.equal(f.sharedProvider.threadRequestHandlers.size, 1);
  await f.two.send({ messageId: "bound-peer-steer", text: "Continue", steer: true });
  await f.two.wait();
  assert.equal(f.sharedProvider.threadRequestHandlers.size, 0);
  hold = false;
  await f.two.send({ messageId: "bound-operation-two", text: "tools" });
  const second = await f.two.wait();
  const first = await f.one.wait();
  assert.equal(f.effects.length, 2);
  assert.deepEqual(f.effects.map(admission => admission.conversationId), ["bound-one", "bound-two"]);
  assert.deepEqual(f.effects.map(admission => admission.messageId), ["bound-operation-one", "bound-operation-two"]);
  assert.equal(first.conversationLog[0].metadata.applicationTools.length, 3);
  assert.equal(second.conversationLog.at(-1).metadata.applicationTools.length, 3);
  assert.equal(second.conversationLog.at(-1).metadata.applicationTools.at(-1).result.result.result.value, 7);
  const starts = (await f.trace()).filter(row => row.method === "thread/start");
  assert.equal(starts.length, 3, "Only the original seed and two actual native bound threads were created");
  assert.deepEqual(starts[1].params.dynamicTools, codexApplicationToolConfiguration({
    schemas: f.catalog.resolveToolSet({ actor: { id: "bound-owner" }, surface: "app", permissions: ["numbers.read"] }, { discoveryOnly: true }).tools.map(f.catalog.toOpenAiToolSchema)
  }).dynamicTools);
  assert.deepEqual(starts[2].params.dynamicTools, starts[1].params.dynamicTools);
  assert.equal((await f.trace()).filter(row => row.args).length, 1, "All threads retain the original account-shared app-server process");
});

test("bound Codex refuses stale turns, foreign threads and retired handlers without executing their calls", async t => {
  const f = await boundCodexToolsFixture(t);
  await f.one.send({ messageId: "bound-old", text: "Hello" });
  await f.one.wait();
  const oldTurn = codexAppServerTurnState(await f.bindings.get("bound-one").runtime.getSession("bound-one"));
  await f.one.send({ messageId: "bound-current", text: "wait" });
  await f.two.send({ messageId: "bound-peer", text: "wait" });
  const threadId = await f.bindings.get("bound-one").identity.read();
  const handler = f.sharedProvider.threadRequestHandlers.get(threadId).handler;
  const request = { method: "item/tool/call", params: { threadId, turnId: oldTurn.turnId, callId: "stale-call",
    tool: "assistant_action_search", arguments: { query: "numbers" } } };
  f.sharedProvider.observationFailure = { cause: new Error("Unrelated retained observation failure") };
  try { await assert.rejects(handler(request), /another turn/); }
  finally { f.sharedProvider.observationFailure = null; }
  const peerTurn = codexAppServerTurnState(await f.bindings.get("bound-two").runtime.getSession("bound-two"));
  await assert.rejects(handler({ ...request, params: { ...request.params, turnId: peerTurn.turnId } }), /another turn/);
  await assert.rejects(handler({ ...request, params: { ...request.params, namespace: "unsupported" } }), /does not authorize/);
  const currentTurn = codexAppServerTurnState(await f.bindings.get("bound-one").runtime.getSession("bound-one"));
  const originalClient = f.sharedProvider.client;
  f.sharedProvider.client = {};
  try {
    await assert.rejects(handler({ ...request, params: { ...request.params, turnId: currentTurn.turnId } }), /does not authorize/);
  } finally { f.sharedProvider.client = originalClient; }
  assert.equal((await f.one.read()).status, "working");
  assert.equal((await f.two.read()).status, "working");
  assert.equal((await f.trace()).filter(row => row.method === "turn/interrupt").length, 0);
  await f.one.send({ messageId: "healthy-current", text: "Continue", steer: true });
  await f.two.send({ messageId: "healthy-peer", text: "Continue", steer: true });
  await f.one.wait();
  await f.two.wait();
  assert.equal(f.effects.length, 0);
  assert.equal(f.sharedProvider.threadRequestHandlers.size, 0);
  await assert.rejects(handler(request), /does not authorize/);
  await assert.rejects(f.sharedProvider.handleServerRequest({ ...request, params: { ...request.params, threadId: "foreign-thread" } }), /not supported/);
  assert.equal(f.effects.length, 0);
});

test("shared Codex thread registrations retain ownership tokens and Helper request precedence", async t => {
  const provider = new CodexAppServerAgentProvider({}, {});
  const calls = [];
  let originalClientRequest;
  provider.client = { setRequestHandler(callback) { originalClientRequest = callback; }, close() {} };
  provider.setServerRequestHandler(async request => { calls.push("fallback"); return request.method; });
  const first = provider.registerThreadRequestHandler("first-thread", async () => "first");
  const peer = provider.registerThreadRequestHandler("peer-thread", async () => "peer");
  const request = threadId => ({ method: "item/tool/call", params: { threadId } });
  assert.equal(await provider.handleServerRequest(request("first-thread")), "first");
  assert.equal(await provider.handleServerRequest(request("peer-thread")), "peer");
  assert.equal(await provider.handleServerRequest({ method: "other", params: { threadId: "peer-thread" } }), "other");
  assert.throws(() => provider.registerThreadRequestHandler("peer-thread", () => {}), /already has/);
  first.release();
  const oldClientRequest = originalClientRequest;
  let replacementClientRequest;
  provider.client = { setRequestHandler(callback) { replacementClientRequest = callback; }, close() {} };
  const replacement = provider.registerThreadRequestHandler("first-thread", async () => "replacement");
  await assert.rejects(oldClientRequest(request("first-thread")), /retired Codex connection/);
  assert.equal(await replacementClientRequest(request("first-thread")), "replacement");
  assert.equal(await replacementClientRequest(request("peer-thread")), "peer");
  first.release();
  assert.equal(replacement.isCurrent(), true);
  assert.equal(peer.isCurrent(), true);
  t.mock.method(provider, "isHelperProvider", () => true);
  t.mock.method(provider, "refreshHelperChatgptAuth", async params => ({ refreshed: params }));
  await assert.rejects(provider.handleServerRequest(request("peer-thread")), /isolated helper/);
  assert.deepEqual(await provider.handleServerRequest({ method: "account/chatgptAuthTokens/refresh", params: { original: true } }), { refreshed: { original: true } });
  assert.deepEqual(await oldClientRequest({ method: "account/chatgptAuthTokens/refresh", params: { oldClient: true } }), { refreshed: { oldClient: true } });
  await assert.rejects(oldClientRequest(request("first-thread")), /isolated helper/);
  assert.deepEqual(calls, ["fallback"]);
  provider.close();
  assert.equal(replacement.isCurrent(), false);
  assert.equal(peer.isCurrent(), false);
  const newer = provider.registerThreadRequestHandler("first-thread", () => "newer");
  replacement.release();
  assert.equal(newer.isCurrent(), true);
  newer.release();
});

test("bound Codex readiness publishes exact schemas before start/resume and rejects retained mismatches", async () => {
  const tools = { schemas: [{ type: "function", function: { name: "stable-tool", description: "Stable", parameters: { type: "object", properties: {} } } }] };
  const configuration = codexApplicationToolConfiguration(tools);
  let threadId = "", schemaIdentity, resumed = 0, started = 0;
  const events = [];
  const provider = { ensureAvailable: async () => ({ runtime: {} }),
    startThread: async params => { started++; assert.deepEqual(params.dynamicTools, configuration.dynamicTools); return { id: "exact-thread" }; },
    resumeThread: async (id, params) => { resumed++; assert.equal(id, threadId); assert.deepEqual(params.dynamicTools, configuration.dynamicTools); return { id }; } };
  const preparation = { provider, workdir: "/original", applicationTools: tools,
    settings: () => ({ threadSettings: { model: "original-model" }, threadStartSettings: { model: "original-model" } }),
    observeThread: id => events.push(["observe", id]), providerReady: value => events.push(["provider", value.threadId]),
    identity: { read: () => threadId, readToolSchemaIdentity: () => schemaIdentity,
      write: value => { threadId = value.threadId; schemaIdentity = value.toolSchemaIdentity; events.push(["write", threadId]); } } };
  await ensureCodexAppServerThread(preparation);
  assert.equal(schemaIdentity, configuration.toolSchemaIdentity);
  assert.deepEqual(events, [["provider", ""], ["write", "exact-thread"], ["provider", "exact-thread"]]);
  events.length = 0;
  await ensureCodexAppServerThread(preparation);
  assert.deepEqual(events, [["provider", "exact-thread"], ["observe", "exact-thread"], ["write", "exact-thread"], ["provider", "exact-thread"]]);
  schemaIdentity = "different-saved-schema";
  await assert.rejects(ensureCodexAppServerThread(preparation), /different application tool entry points/);
  assert.equal(resumed, 1);
  assert.equal(started, 1);
  assert.equal(threadId, "exact-thread");
  assert.equal(schemaIdentity, "different-saved-schema");
  delete preparation.identity.readToolSchemaIdentity;
  await assert.rejects(ensureCodexAppServerThread(preparation), /original schema identity/);
  assert.equal(resumed, 1);
});

test("an owned bound tool failure interrupts only its native thread and preserves the peer", async t => {
  // The fake app-server keeps the native turn running after the refused tool call, so only the owner's interrupt
  // ends it. Without the hold it fails the turn itself, and whichever comes first, that or the owner's check of
  // the turn, decides whether an interrupt is needed at all.
  const f = await boundCodexToolsFixture(t, {
    holdAfterToolRefusal: true,
    kind: "command",
    execute: async () => { throw new Error("Owned action result unavailable"); }
  });
  await f.two.send({ messageId: "owned-failure-peer", text: "wait" });
  const peerThread = await f.bindings.get("bound-two").identity.read();
  await f.one.send({ messageId: "owned-failure", text: "tools" });
  const failed = await f.one.wait();
  const native = codexAppServerTurnState(await f.bindings.get("bound-one").runtime.getSession("bound-one"));
  assert.equal(native.active, false);
  // Codex's own run state records the failure that ended its turn, as the conversation says it, and no one's stop.
  assert.deepEqual([native.error, native.stopped], [failed.error, undefined]);
  assert.match(native.error, /did not return a verified result/u);
  assert.equal(f.effects.length, 1);
  assert.equal(failed.conversationLog[0].metadata.applicationTools.at(-1).status, "unknown");
  assert.equal((await f.two.read()).status, "working");
  assert.equal(f.sharedProvider.threadRequestHandlers.has(peerThread), true);
  const interrupts = (await f.trace()).filter(row => row.method === "turn/interrupt");
  assert.equal(interrupts.length, 1, "An owned executor failure must stop its admitted native turn");
  assert.equal(interrupts[0].params.threadId, await f.bindings.get("bound-one").identity.read());
  assert.notEqual(interrupts[0].params.threadId, peerThread);
  await f.two.send({ messageId: "owned-failure-peer-finish", text: "Continue", steer: true });
  await f.two.wait();
});

test("closing a bound native owner refuses tool callbacks before and after input readiness and drains cleanup", async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await boundCodexToolsFixture(t, { prepareMessage: async (_input, { starting }) => {
    if (!starting) { entered.resolve(); await release.promise; throw new Error("Held steering refused"); }
  } });
  await f.one.send({ messageId: "closing-owned", text: "wait" });
  await f.two.send({ messageId: "closing-peer", text: "wait" });
  // This direct-provider host has no providerSessions lifecycle. Supply only
  // its controlled shutdown flag, read by the ORIGINAL notification queue.
  let closing = false;
  f.owner.runtimeLifecycle = { get closing() { return closing; } };
  const native = codexAppServerTurnState(await f.bindings.get("bound-one").runtime.getSession("bound-one"));
  const handler = f.sharedProvider.threadRequestHandlers.get(native.threadId).handler;
  const request = { method: "item/tool/call", params: { threadId: native.threadId, turnId: native.turnId,
    callId: "closing-call", tool: "assistant_action_search", arguments: { query: "numbers" } } };
  closing = true;
  try { await assert.rejects(handler(request), /does not authorize/); }
  finally { closing = false; }
  const steering = assert.rejects(f.one.send({ messageId: "closing-held-steer", text: "Continue", steer: true }), /Held steering refused/);
  await entered.promise;
  const heldTool = assert.rejects(handler(request), /does not authorize/);
  await new Promise(resolve => setImmediate(resolve));
  closing = true;
  try {
    release.resolve();
    await steering;
    await heldTool;
  } finally { closing = false; release.resolve(); }
  assert.equal(f.effects.length, 0);
  assert.equal((await f.one.read()).status, "working");
  assert.equal((await f.two.read()).status, "working");
  await f.one.cancel();
  await f.two.cancel();
  await f.owner.notificationQueue.drain("bound-one");
  await f.owner.notificationQueue.drain("bound-two");
  assert.equal(f.sharedProvider.threadRequestHandlers.size, 0);
});

test("provider retirement unloads only matching native threads and retains the shared server, peer goal and account binding", async t => {
  const f = await fixture(t);
  const goal = await f.conversation.updateGoal({ action: "set", objective: "wait goal", expectedSegmentId: (await f.conversation.read()).segmentId });
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: f.directory });
  const provider = [...owner.ownedRuntimes.values()][0].provider;
  const peerBinding = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  const originalParams = (await f.trace()).find(row => row.method === "thread/start").params;
  const selectedParams = { ...originalParams, modelProvider: "deepseek", config: { ...originalParams.config,
    "model_providers.deepseek": { experimental_bearer_token: "selected-old-fixture", requires_openai_auth: false } } };
  const { thread } = await provider.client.request("thread/start", selectedParams);
  const result = await owner.invalidateRuntimes({ includeOwned: true, modelProviderId: "deepseek" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stopped, 1);
  assert.deepEqual(result.results[0].threadIds, [thread.id]);
  assert.equal(result.results[0].sharedProcessRetained, true);
  assert.equal((await provider.client.request("thread/read", { threadId: thread.id, includeTurns: false })).thread.status.type, "notLoaded");
  assert.equal((await f.conversation.read()).status, "working");
  assert.equal((await f.conversation.readGoal()).id, goal.id);
  assert.equal((await f.conversation.readGoal()).status, "active");
  assert.deepEqual(await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding), peerBinding);
  const nextParams = { ...selectedParams, threadId: thread.id, config: { ...selectedParams.config,
    "model_providers.deepseek": { experimental_bearer_token: "selected-new-fixture", requires_openai_auth: false } } };
  await provider.client.request("thread/resume", nextParams);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.args).length, 1);
  assert.equal(trace.filter(row => row.method === "thread/resume").at(-1).params.config["model_providers.deepseek"].experimental_bearer_token, "selected-new-fixture");
  assert.equal(trace.some(row => row.method === "turn/interrupt" && row.params.threadId === peerBinding.threadId), false);
  assert.equal(trace.filter(row => row.method === "thread/goal/set" && row.params.threadId === peerBinding.threadId).length, 1);
  await f.conversation.cancel();
});

test("provider retirement fails closed on unknown loaded providers and retained native subscribers", async t => {
  const f = await fixture(t);
  await f.conversation.send(input); await f.conversation.wait();
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: f.directory });
  const provider = [...owner.ownedRuntimes.values()][0].provider;
  const originalParams = (await f.trace()).find(row => row.method === "thread/start").params;
  const { thread } = await provider.client.request("thread/start", { ...originalParams, modelProvider: "deepseek" });
  const unknown = path.join(f.directory, "history.json.unknown-provider");
  await writeFile(unknown, "fixture");
  const rejected = await owner.invalidateRuntimes({ includeOwned: true, modelProviderId: "deepseek" });
  assert.equal(rejected.ok, false);
  assert.match(rejected.failed[0].error, /untrustworthy thread\/provider inventory/);
  assert.equal((await f.trace()).some(row => row.method === "thread/unsubscribe"), false);
  await rm(unknown);
  const retained = path.join(f.directory, "history.json.retained-subscriber");
  await writeFile(retained, "fixture");
  const blocked = await owner.invalidateRuntimes({ includeOwned: true, modelProviderId: "deepseek" });
  assert.equal(blocked.ok, false);
  assert.match(blocked.failed[0].error, /Close the native Codex terminal/);
  assert.equal(provider.client.isOpen(), true);
  assert.equal((await provider.client.request("thread/read", { threadId: thread.id, includeTurns: false })).thread.status.type, "idle");
  await rm(retained);
  assert.equal((await owner.invalidateRuntimes({ includeOwned: true, modelProviderId: "deepseek" })).ok, true);
  assert.equal((await f.trace()).filter(row => row.args).length, 1);
});

test("provider retirement cannot skip an owned native runtime absent from cached consumers", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-provider-retirement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: root });
  const provider = { runtime: { pid: 123 }, client: null };
  owner.rememberOwnedRuntime({ provider, providerKey: "retained-owned", providerOptions: { runtimeDir: path.join(root, "native") } });
  t.after(() => owner.forgetOwnedRuntime(provider));
  const result = await owner.invalidateRuntimes({ includeOwned: true, modelProviderId: "deepseek" });
  assert.equal(result.ok, false);
  assert.match(result.failed[0].error, /existing control connection is unavailable/);
  assert.equal([...owner.ownedRuntimes.values()].length, 1);
});

for (const mixed of [false, true]) test(`dedicated provider home ${mixed ? "refuses mixed-provider threads without stopping" : "uses its existing verified process retirement"}`, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-dedicated-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: root });
  const unrelated = createCodexAppServerProviderOwner({ runtimeRoot: `${root}-other` });
  let stops = 0, unrelatedStops = 0, loaded = true;
  const home = path.join(root, "provider-home");
  const providerOptions = { runtimeDir: path.join(root, "native"), toolHomeSource: home };
  const provider = owner.createProvider({ providerKey: "dedicated", providerOptions, create: () => ({
    client: { isOpen: () => true, async request(method, params) {
      if (method === "thread/loaded/list") return { data: mixed ? ["selected", "unrelated"] : ["selected"], nextCursor: null };
      if (method === "thread/read") return { thread: { id: params.threadId,
        modelProvider: params.threadId === "selected" ? "deepseek" : "openai", status: { type: loaded ? "idle" : "notLoaded" } } };
      if (method === "thread/unsubscribe") { loaded = false; return { status: "unsubscribed" }; }
      assert.fail(method);
    } },
    async stopThreadForObservationLoss() {},
    async stopRuntime() { stops++; return { stopped: true }; }, close() {}
  }) });
  await owner.acquireRuntime({ providerKey: "dedicated", providerOptions, provider, operation: async () => {} });
  const peer = { async stopRuntime() { unrelatedStops++; return { stopped: true }; }, close() {} };
  unrelated.rememberOwnedRuntime({ provider: peer, providerKey: "unrelated", providerOptions: { runtimeDir: `${root}-other/native` } });
  t.after(() => { owner.forgetOwnedRuntime(provider); owner.closeProvider("dedicated"); unrelated.forgetOwnedRuntime(peer); });
  const result = await owner.invalidateRuntimes({ includeOwned: true, modelProviderId: "deepseek", toolHomeSource: home });
  assert.equal(result.ok, !mixed, JSON.stringify(result));
  assert.equal(stops, mixed ? 0 : 1);
  assert.equal(unrelatedStops, 0);
  if (mixed) { assert.match(result.failed[0].error, /another provider thread/); assert.equal(loaded, true); }
  else { assert.equal(result.results[0].dedicatedRuntimeRetired, true); assert.equal(result.results[0].sharedProcessRetained, false); }
});

// The original supplied Main owner keeps its own canonical policy. A runtime
// cannot opt that shared owner out of persistence or replace its process.
test("supplied Codex commentary remains host-owned and refuses a runtime opt-out before opening", async t => {
  const f = await boundCodexToolsFixture(t);
  await f.one.send({ messageId: "host-policy-default", text: "blocks" });
  const first = await f.one.wait();
  assert.deepEqual(first.conversationLog.flatMap(turn => turn.commentary || []).map(message => message.text), ["Checking the numbers."]);
  const nativeThreadId = await f.bindings.get("bound-one").identity.read();
  const before = await f.trace();
  const originalOwner = f.bindings.get("bound-one").native.runOwner;
  const refused = createConversationRuntime({ engine: "codex", authorize: () => true, persistCommentary: false,
    host: { ...f.driverOptions.host, conversation: ({ id }) => f.bindings.get(id) } });
  t.after(() => refused.close());
  await assert.rejects(refused.open({ id: "bound-one" }), /runtime-owned transcript/);
  assert.deepEqual(await f.trace(), before, "refusal opens no native thread and issues no request or interrupt");
  assert.equal(f.bindings.get("bound-one").native.runOwner, originalOwner);
  await f.one.send({ messageId: "host-policy-continue", text: "Continue" });
  const continued = await f.one.wait();
  assert.equal(continued.conversationLog.at(-1).assistant.text, "Answer: Continue");
  assert.equal(await f.bindings.get("bound-one").identity.read(), nativeThreadId);
  assert.deepEqual(f.effects, []);
});

test("default Codex commentary publishes its saved output identity rather than a second transient completion", async t => {
  const f = await fixture(t);
  const events = [];
  await f.conversation.subscribe(event => events.push(event));
  await f.conversation.send({ messageId: "default-carrier-dedup", text: "blocks" });
  const state = await f.conversation.wait();
  const progress = state.conversationLog.flatMap(turn => turn.commentary || []);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].text, "Checking the numbers.");
  assert.notEqual(progress[0].messageId, progress[0].outputId);
  const completed = events.filter(event => event.type === "message" && event.role === "commentary" && event.status === "complete");
  assert.ok(completed.length);
  assert.equal(completed.every(event => event.messageId === progress[0].messageId), true,
    "The existing canonical publication owns this exact output; its native stream must not complete a second identity");
  assert.equal(completed.every(event => event.outputId === progress[0].outputId && event.text === progress[0].text), true);
  assert.equal(completed.every(event => event.persisted === true && event.at === progress[0].at), true,
    "Saved output notifications retain their timestamp and cannot masquerade as transient output outside a loaded history page");
  assert.equal((await f.conversation.read()).streaming.completedMessages, undefined);
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

for (const text of ["blocks", "blocks-without-phase"]) test(`transient Codex completed ${text} waits for its exact accepted publication without replay`, async t => {
  let runtime;
  t.after(() => runtime?.close());
  const f = await fixture(t);
  await f.first.close();
  runtime = createConversationRuntime({ engine: "codex", storage: f.storage, authorize: () => true,
    persistCommentary: false, host: f.driverOptions.host, limits: f.driverOptions.limits });
  const conversation = await runtime.open({ id: "conversation" });
  const events = [];
  await conversation.subscribe(event => events.push(event));
  const receipt = await conversation.send({ messageId: "transient-admission-order", text });
  const state = await conversation.wait();
  assert.equal(state.status, "ready", state.error);
  const accepted = events.findIndex(event => event.type === "accepted" && event.messageId === receipt.messageId);
  assert.ok(accepted >= 0);
  const progress = events.filter(event => event.type === "message" && event.status === "complete" &&
    event.role === "commentary" && event.text === "Checking the numbers.");
  assert.equal(progress.length, 1);
  assert.ok(events.indexOf(progress[0]) > accepted, "The exact accepted event must precede this completed native carrier");
  assert.equal(progress[0].turnId, receipt.turnId);
  assert.equal(progress[0].origin, "user");
  assert.deepEqual(state.conversationLog.flatMap(turn => turn.commentary || []), []);
  assert.deepEqual(state.conversationLog.filter(turn => turn.assistant).map(turn => turn.assistant.text),
    [`Answer: ${text}`, "The second paragraph."]);
  const count = events.length;
  assert.equal((await conversation.read()).streaming.completedMessages, undefined);
  assert.equal((await conversation.read()).streaming.completedMessages, undefined);
  assert.equal(events.length, count, "Ordinary reads cannot replay completed progress");
  assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
});

for (const ending of ["steer", "close"]) test(`transient native completion declines ${ending} after subscriber authorization starts`, { timeout: 10_000 }, async t => {
  const authorization = Promise.withResolvers();
  const releaseAuthorization = Promise.withResolvers();
  t.after(() => releaseAuthorization.resolve());
  let runtime;
  t.after(() => runtime?.close());
  const f = await fixture(t);
  await f.first.close();
  const command = path.join(f.directory, "codex.mjs");
  const original = await readFile(command, "utf8");
  const marker = 'emitTurn("item/completed", { item: progress });';
  assert.equal(original.split(marker).length, 2, "The original generated progress completion is transformed exactly once");
  const gated = original.replace(marker, `
          while (!existsSync(file + ".r07-release-completion") && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));
          ${marker}
          while (!existsSync(file + ".r07-release-final") && ws.readyState === 1) await new Promise(resolve => setTimeout(resolve, 5));`);
  const [prefix, suffix] = original.split(marker);
  assert.equal(gated.startsWith(prefix), true);
  assert.equal(gated.endsWith(suffix), true, "All other original native command behavior remains unchanged");
  await writeFile(command, gated);
  let armed = false, claimed = false;
  runtime = createConversationRuntime({ engine: "codex", storage: f.storage, persistCommentary: false,
    host: f.driverOptions.host, limits: f.driverOptions.limits, async authorize({ operation }) {
      if (operation === "subscribe" && armed && !claimed) {
        claimed = true;
        authorization.resolve();
        await releaseAuthorization.promise;
      }
      return true;
    } });
  const conversation = await runtime.open({ id: "conversation" });
  const events = [];
  const firstDelta = Promise.withResolvers();
  const initialWorking = Promise.withResolvers();
  await conversation.subscribe(event => {
    events.push(event);
    if (event.type === "phase" && event.phase === "working") initialWorking.resolve();
    if (event.type === "message" && event.status === "inProgress" && event.text === "Checking the numbers.") firstDelta.resolve();
  });
  const first = await conversation.send({ messageId: "predecessor-race", text: "blocks" });
  await firstDelta.promise;
  await initialWorking.promise;
  assert.equal(events.some(event => event.type === "accepted" && event.messageId === first.messageId), true);
  // The original accepted and working events have been published. Allow their
  // synchronous authorization continuation to finish the delivery commit.
  await new Promise(resolve => setImmediate(resolve));
  armed = true;
  await writeFile(path.join(f.directory, "history.json.r07-release-completion"), "release");
  await authorization.promise;
  if (ending === "steer") {
    const successor = await conversation.send({ messageId: "successor-race", text: "Keep the successor", steer: true });
    assert.notEqual(successor.turnId, first.turnId);
    releaseAuthorization.resolve();
    const state = await conversation.wait();
    assert.equal(state.status, "ready", state.error);
    assert.equal(events.some(event => event.type === "accepted" && event.messageId === "successor-race"), true);
    assert.equal(events.some(event => event.type === "message" && event.status === "complete" &&
      event.turnId === successor.turnId && event.text === "Steered: Keep the successor"), true,
      "Declining the sealed carrier retains the legitimate successor subscription");
    assert.equal((await f.trace()).filter(row => row.method === "turn/steer").length, 1);
  } else {
    const closing = runtime.close();
    releaseAuthorization.resolve();
    await closing;
    await assert.rejects(conversation.read(), { code: "conversation_handle_closed" });
  }
  assert.equal(events.some(event => event.type === "message" && event.status === "complete" &&
    event.role === "commentary" && event.text === "Checking the numbers."), false,
    "Subscriber authorization must not deliver the stale completed carrier after its owner changes");
});

// The original controlled app-server owns every generated thread and turn below.
const completedCodexValue = { kind: "tool", text: "Checking.", toolName: "numbers_read", arguments: "{}" };

const completedCodexSchema = { type: "object", additionalProperties: false,
  required: ["kind", "text", "toolName", "arguments"],
  properties: { kind: { type: "string", enum: ["reply", "tool"] }, text: { type: "string", maxLength: 64 },
    toolName: { type: "string", maxLength: 64 }, arguments: { type: "string", maxLength: 64 } } };

async function completedCodexFixture(t, options = {}) {
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  let effects = 0;
  const appendedRows = [];
  const actions = applicationActions(async () => { effects++; return { value: 42 }; });
  const f = await fixture(t, { ...options, context, actions, structuredResponse: completedCodexValue,
    configuration: { ...configuration, outputSchema: completedCodexSchema, ...options.configuration },
    storage: disk => ({ ...disk, write: (id, callback) => disk.write(id, transaction => callback({ ...transaction,
      async appendMessage(turnId, message) {
        await transaction.appendMessage(turnId, message);
        if (message.role === "system" && message.origin === "application") {
          appendedRows.push(structuredClone(await transaction.readTurn(turnId)));
        }
      }
    })) }) });
  await f.first.close();
  let runtime;
  let conversation;
  async function reopen() {
    if (runtime) await runtime.close();
    runtime = createConversationRuntime({ engine: "codex", storage: f.storage, actions,
      authorize: () => true, completedEnvelope: true, ...f.driverOptions });
    try { conversation = await runtime.open({ id: "conversation", context }); }
    catch (error) { await runtime.close(); throw error; }
    return conversation;
  }
  await reopen();
  const controller = new AbortController();
  return { ...f, controller, appendedRows, context, actions, effects: () => effects, reopen,
    get conversation() { return conversation; }, close: () => runtime.close(),
    async complete(messageId = "completed-codex-response") {
      const receipt = await conversation.wake({ messageId, text: "Read a number" });
      const state = await conversation.wait();
      const turn = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
      assert.equal(turn.metadata.runtime.status, "complete", state.error);
      assert.equal(turn.assistant.text, JSON.stringify(completedCodexValue));
      return { messageId, turnId: receipt.turnId };
    },
    prepare: receipt => conversation.prepareCompletedResponse(receipt, { signal: controller.signal }) };
}

const executeCompletedCodex = (prepared, argumentsText = "{}") => prepared.tools.execute({
  id: prepared.toolCallId, name: "numbers_read", arguments: argumentsText
});

test("completed Codex canonical admission preserves its trusted marker and actual native completed tuple", async t => {
  const f = await completedCodexFixture(t);
  try {
    const receipt = await f.complete();
    const firstAppend = f.appendedRows.find(row => row.system.messageId === receipt.messageId);
    assert.ok(firstAppend, "The actual canonical writer must append the admitted application row");
    assert.equal(firstAppend.user, null);
    assert.equal(firstAppend.system.origin, "application");
    assert.equal(firstAppend.metadata.runtime.completedEnvelope, true);
    assert.equal(firstAppend.metadata.runtime.status, "running");
    const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
    const turn = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    const run = metadata.runtime.binding.codexAppServerRun;
    const savedHistory = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
    const nativeThread = (savedHistory.threads || [savedHistory]).find(row => row.id === metadata.runtime.binding.threadId);
    const nativeTurn = nativeThread.turns.find(row => row.id === turn.metadata.runtime.nativeTurnId);
    assert.ok(nativeTurn, "The original app-server must persist this generated native turn");
    assert.equal(nativeTurn.status, "completed");
    assert.equal(nativeTurn.items.find(row => row.type === "userMessage").clientId, receipt.messageId);
    assert.equal(nativeTurn.items.find(row => row.type === "agentMessage").text, turn.assistant.text);
    assert.equal(turn.metadata.runtime.completedEnvelope, true);
    assert.equal(turn.metadata.runtime.origin, "application");
    assert.equal(turn.metadata.runtime.segmentId, metadata.runtime.segmentId);
    assert.equal(turn.metadata.runtime.nativeTurnId, firstAppend.metadata.runtime.nativeTurnId);
    assert.equal(run.outerTurnId, receipt.messageId);
    assert.equal(run.providerThreadId, nativeThread.id);
    assert.equal(run.providerTurnId, nativeTurn.id);
    assert.equal(run.state, "completed");
    assert.equal(run.active, false);
    assert.equal(f.effects(), 0);
    const starts = (await f.trace()).filter(row => row.method === "turn/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.clientUserMessageId, receipt.messageId);
    assert.equal((await f.trace()).find(row => row.method === "thread/start").params.dynamicTools.length, 0);
  } finally { await f.close(); }
});

test("completed Codex prepared handles and reopen retain one durable effect without native replay", async t => {
  const f = await completedCodexFixture(t);
  try {
    const receipt = await f.complete();
    const one = await f.prepare(receipt), two = await f.prepare(receipt);
    assert.equal(one.text, JSON.stringify(completedCodexValue));
    assert.equal(one.toolCallId, `${receipt.messageId}:operation`);
    assert.equal(two.toolCallId, one.toolCallId);
    const [first, second] = await Promise.all([executeCompletedCodex(one), executeCompletedCodex(two)]);
    assert.equal(first.ok, true);
    assert.deepEqual(second, first);
    assert.equal(f.effects(), 1);
    await assert.rejects(executeCompletedCodex(two, '{"changed":true}'), /different arguments/);
    const before = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(before.metadata.applicationTools.length, 1);
    assert.equal(before.metadata.applicationTools[0].id, one.toolCallId);
    assert.equal(before.metadata.applicationTools[0].status, "complete");
    await f.reopen();
    assert.deepEqual(await executeCompletedCodex(await f.prepare(receipt)), first);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), before);
    assert.equal(f.effects(), 1);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
    assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 1);
  } finally { await f.close(); }
});

test("completed Codex cached bindings cannot mask missing or changed persisted native fingerprints", async t => {
  const f = await completedCodexFixture(t);
  try {
    const receipt = await f.complete();
    await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    for (const missing of [true, false]) {
      const changed = structuredClone(before);
      if (missing) delete changed.runtime.binding.accountIdentity;
      else changed.runtime.binding.accountIdentity = "different-persisted-fixture-identity";
      await f.storage.write("conversation", tx => tx.writeMetadata(changed));
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(f.prepare(receipt), missing ? /no saved native account fingerprint/ : /different native account binding/);
          assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), changed);
        }
      } finally { await f.storage.write("conversation", tx => tx.writeMetadata(before)); }
    }
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  } finally { await f.close(); }
});

test("completed Codex cached processes still read the actual native account before an effect", async t => {
  const f = await completedCodexFixture(t);
  try {
    const receipt = await f.complete();
    await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const reads = (await f.trace()).filter(row => row.method === "account/read").length;
    await writeFile(f.account, "another@example.test");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(f.prepare(receipt), /another Codex account/);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), before);
      }
      assert.ok((await f.trace()).filter(row => row.method === "account/read").length >= reads + 2);
      assert.equal(f.effects(), 0);
      assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
    } finally { await writeFile(f.account, "owner@example.test"); }
  } finally { await f.close(); }
});

test("completed Codex foreign accounts compare persisted cached and freshly resolved identity without promotion", async t => {
  let apiKey = "completed-codex-original-fixture-key";
  const f = await completedCodexFixture(t, { configuration: { model: undefined, integrationId: "foreign", effort: "low" },
    connections: { resolve: async () => ({ providerId: "deepseek", model: "deepseek-flash", apiKey }) } });
  try {
    const receipt = await f.complete();
    await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    for (const missing of [true, false]) {
      const changed = structuredClone(before);
      if (missing) delete changed.runtime.binding.connectionIdentities.deepseek;
      else changed.runtime.binding.connectionIdentities.deepseek = "different-persisted-fixture-identity";
      await f.storage.write("conversation", tx => tx.writeMetadata(changed));
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(f.prepare(receipt), missing ? /no saved provider account fingerprint/ : /different provider account binding/);
          assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), changed);
        }
      } finally { await f.storage.write("conversation", tx => tx.writeMetadata(before)); }
    }
    apiKey = "completed-codex-changed-fixture-key";
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(f.prepare(receipt), /different provider account binding/);
      assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), before);
    }
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
    assert.equal((await f.trace()).filter(row => row.method === "turn/interrupt").length, 0);
  } finally { apiKey = "completed-codex-original-fixture-key"; await f.close(); }
});

test("completed Codex response custody refuses foreign native tuples and host scope before effects", async t => {
  const f = await completedCodexFixture(t);
  try {
    const receipt = await f.complete();
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const row = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    for (const alter of [
      binding => { binding.codexAppServerRun.outerTurnId = "different-authored-request"; },
      binding => { binding.codexAppServerRun.providerThreadId = "foreign-native-thread"; },
      binding => { binding.codexAppServerRun.providerTurnId = "foreign-native-turn"; },
      binding => { binding.codexAppServerRun.active = true; },
      binding => { binding.codexAppServerRun.state = "failed"; },
      binding => { binding.workdir = "/different-fixture-workdir"; },
      binding => { binding.configRoot = "/different-fixture-config-root"; }
    ]) {
      const changed = structuredClone(before); alter(changed.runtime.binding);
      await f.storage.write("conversation", tx => tx.writeMetadata(changed));
      try {
        await assert.rejects(f.prepare(receipt), /no exact native turn receipt|different native conversation or host scope/);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), changed);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), row);
      } finally { await f.storage.write("conversation", tx => tx.writeMetadata(before)); }
    }
    await f.storage.write("conversation", tx => tx.updateTurnMetadata(receipt.turnId, {
      runtime: { ...row.metadata.runtime, nativeTurnId: "foreign-canonical-turn" }
    }));
    try { await assert.rejects(f.prepare(receipt), /no exact native turn receipt/); }
    finally { await f.storage.write("conversation", tx => tx.updateTurnMetadata(receipt.turnId, { runtime: row.metadata.runtime })); }
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  } finally { await f.close(); }
});

test("completed Codex caller markers do not replace ordinary native discovery or create completion authority", async t => {
  const f = await completedCodexFixture(t);
  try {
    const receipt = await f.conversation.send({ messageId: "ordinary-codex", text: "tools", data: { completedEnvelope: true } });
    const state = await f.conversation.wait();
    const turn = state.conversationLog.find(row => row.turnId === receipt.turnId);
    assert.equal(turn.metadata.runtime.status, "complete", state.error);
    assert.equal(turn.metadata.runtime.completedEnvelope, undefined);
    assert.equal(f.effects(), 0, "Caller data does not itself request or authorize an effect");
    const initialTrace = await f.trace();
    assert.deepEqual(initialTrace.find(row => row.method === "thread/start").params.dynamicTools.map(tool => tool.name),
      ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"]);
    assert.match(initialTrace.find(row => row.method === "turn/start").params.input[0].text, /\[Application data\]/);
    await assert.rejects(f.prepare({ messageId: "ordinary-codex", turnId: receipt.turnId }), /no current verified receipt/);
    // The original controlled CLI invokes discovery only for exact plain "tools".
    const toolReceipt = await f.conversation.send({ messageId: "ordinary-tools", text: "tools" });
    const toolsState = await f.conversation.wait();
    const toolsTurn = toolsState.conversationLog.find(row => row.turnId === toolReceipt.turnId);
    assert.equal(toolsTurn.metadata.runtime.status, "complete", toolsState.error);
    assert.equal(toolsTurn.metadata.runtime.completedEnvelope, undefined);
    assert.equal(toolsTurn.metadata.applicationTools.length, 3);
    assert.equal(f.effects(), 1);
    await assert.rejects(f.prepare({ messageId: "ordinary-tools", turnId: toolReceipt.turnId }), /no current verified receipt/);
    const trace = await f.trace();
    assert.equal(trace.filter(row => row.method === "thread/start").length, 1);
    const starts = trace.filter(row => row.method === "turn/start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1].params.input[0].text, "tools");
  } finally { await f.close(); }
});

for (const markedFirst of [true, false]) test(`completed Codex ${markedFirst ? "marked to ordinary" : "ordinary to marked"} transitions retain the original incompatible-schema refusal`, async t => {
  const f = await completedCodexFixture(t);
  try {
    if (markedFirst) await f.complete();
    else {
      await f.conversation.send({ messageId: "ordinary-first", text: "tools" });
      const state = await f.conversation.wait();
      assert.equal(state.conversationLog[0].metadata.runtime.status, "complete", state.error);
      assert.equal(state.conversationLog[0].metadata.applicationTools.length, 3);
    }
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const starts = (await f.trace()).filter(row => row.method === "turn/start").length;
    const effects = f.effects();
    const submit = markedFirst
      ? f.conversation.send({ messageId: "ordinary-next", text: "tools" })
      : f.conversation.wake({ messageId: "marked-next", text: "Read a number" });
    await assert.rejects(submit, /different application tool entry points/);
    assert.equal(f.effects(), effects);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, starts);
    const after = await f.storage.read("conversation", tx => tx.readMetadata());
    assert.equal(after.runtime.binding.threadId, before.runtime.binding.threadId);
    assert.equal(after.runtime.binding.toolSchemaIdentity, before.runtime.binding.toolSchemaIdentity);
    assert.equal(after.runtime.binding.accountIdentity, before.runtime.binding.accountIdentity);
    assert.equal((await f.trace()).filter(row => row.method === "turn/interrupt").length, 0);
  } finally { await f.close(); }
});

test("completed Codex human presentation retains product history and private actual native receipts", async t => {
  const f = await completedCodexFixture(t);
  const events = [];
  const observations = [];
  await f.conversation.subscribe(event => {
    events.push(event);
    if (event.type === "message" && event.completedEnvelope === true) observations.push(f.conversation.read());
  });
  try {
    await f.storage.write("conversation", async tx => {
      await tx.appendMessage("000001", { role: "user", messageId: "product-question", text: "Visible product question",
        at: "2026-10-10T00:00:00.000Z" });
      await tx.replaceAssistant("000001", { role: "assistant", messageId: "product-reply", text: "Visible prior reply",
        at: "2026-10-10T00:00:01.000Z" });
    });
    const receipt = await f.complete("internal-presentation-response");
    const state = await f.conversation.read();
    assert.equal(state.status, "ready", state.error);
    assert.equal(state.error, "");
    assert.equal(state.pendingRequest, null);
    assert.deepEqual(state.streaming.messages, []);
    assert.deepEqual(state.conversationLog.map(turn => turn.turnId), ["000001"]);
    assert.equal(state.conversationLog[0].user.messageId, "product-question");
    assert.equal(state.conversationLog[0].assistant.messageId, "product-reply");
    assert.equal(state.conversationLog[0].assistant.text, "Visible prior reply");
    const page = await f.conversation.read({ limit: 1, presentation: false });
    assert.deepEqual(page.conversationLog, state.conversationLog);
    assert.equal(page.pagination.totalTurnCount, 1);
    assert.equal(page.pagination.count, 1);
    assert.equal(page.pagination.oldestTurnId, "000001");
    assert.equal(page.pagination.newestTurnId, "000001");
    assert.equal(page.pagination.hasMoreBefore, false);
    const raw = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
    assert.equal(raw.system.messageId, receipt.messageId);
    assert.equal(raw.metadata.runtime.completedEnvelope, true);
    assert.equal(raw.metadata.runtime.status, "complete");
    assert.equal(raw.metadata.runtime.segmentId, state.segmentId);
    assert.equal(raw.assistant.text, JSON.stringify(completedCodexValue));
    assert.ok(raw.metadata.runtime.nativeTurnId);
    assert.equal(metadata.runtime.binding.codexAppServerRun.providerTurnId, raw.metadata.runtime.nativeTurnId);
    assert.equal(metadata.runtime.binding.codexAppServerRun.outerTurnId, receipt.messageId);
    const savedHistory = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
    const nativeThread = (savedHistory.threads || [savedHistory]).find(thread => thread.id === metadata.runtime.binding.threadId);
    const nativeTurn = nativeThread.turns.find(turn => turn.id === raw.metadata.runtime.nativeTurnId);
    assert.equal(nativeTurn.status, "completed");
    assert.equal(nativeTurn.items.find(item => item.type === "userMessage").clientId, receipt.messageId);
    assert.equal(nativeTurn.items.find(item => item.type === "agentMessage").text, raw.assistant.text);
    const rawFinal = events.filter(event => event.type === "message" && event.status === "complete")
      .find(event => event.turnId === receipt.turnId && event.text === raw.assistant.text);
    assert.ok(rawFinal, "The raw worker subscriber still receives this actual native completed response");
    assert.equal(rawFinal.completedEnvelope, true);
    assert.ok(events.some(event => event.type === "message" && event.status === "inProgress" &&
      event.completedEnvelope === true && event.streaming.messages.some(message => message.completedEnvelope === true)),
    "The original app-server emits a trusted marked native stream, not a manufactured canonical completion");
    assert.ok(observations.length);
    for (const observed of await Promise.all(observations)) {
      assert.ok(["working", "ready"].includes(observed.status), observed.error);
      assert.deepEqual(observed.conversationLog.map(turn => turn.turnId), ["000001"]);
      assert.equal(observed.pendingRequest, null);
      assert.deepEqual(observed.streaming.messages, []);
    }
    const trace = await f.trace();
    const starts = trace.filter(row => row.method === "turn/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.clientUserMessageId, receipt.messageId);
    assert.equal(trace.find(row => row.method === "thread/start").params.dynamicTools.length, 0);
    assert.equal(f.effects(), 0);
  } finally { await f.close(); }
});

// The original controlled app-server owns large wire output and its native receipt.
const completedCodexWireSchema = { type: "object", additionalProperties: false,
  required: ["kind", "text", "toolName", "arguments"], properties: {
    kind: { type: "string", enum: ["reply", "tool"] }, text: { type: "string", maxLength: 16000 },
    toolName: { type: "string", maxLength: 256 }, arguments: { type: "string", maxLength: 262144 }
  } };

async function completedCodexWireFixture(t, value, options = {}) {
  let effects = 0;
  const actions = applicationActions(async () => { effects++; return { value: 42 }; });
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  const f = await fixture(t, { ...options, actions, context, structuredResponse: value,
    configuration: { ...configuration, outputSchema: options.outputSchema || completedCodexWireSchema },
    limits: { maxFinalReplyCharacters: 16000, maxOutputCharacters: 1670605, ...options.limits } });
  await f.first.close();
  let runtime, conversation;
  async function reopen() {
    if (runtime) await runtime.close();
    runtime = createConversationRuntime({ engine: "codex", storage: f.storage, actions,
      authorize: () => true, completedEnvelope: true, ...f.driverOptions });
    try { conversation = await runtime.open({ id: "conversation", context }); }
    catch (error) { await runtime.close(); throw error; }
  }
  await reopen();
  return { ...f, reopen, effects: () => effects, get conversation() { return conversation; }, close: () => runtime.close() };
}

for (const kind of ["tool", "reply"]) test(`completed Codex ${kind} wire preserves large decoded fields beyond the human cap`, async t => {
  const handover = "😀".repeat(20000);
  const argumentsText = JSON.stringify({ value: handover }).replace(/[\u0080-\uffff]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const value = kind === "tool" ? { kind, text: "", toolName: "numbers_read", arguments: argumentsText }
    : { kind, text: "\u0000".repeat(16000), toolName: "", arguments: "" };
  const raw = JSON.stringify(value);
  assert.ok(raw.length > (kind === "tool" ? 280000 : 16000));
  if (kind === "tool") assert.equal(value.arguments.length, 240012);
  const f = await completedCodexWireFixture(t, value);
  try {
    const receipt = await f.conversation.wake({ messageId: `large-codex-${kind}`, text: "Read the completed envelope" });
    const state = await f.conversation.wait();
    assert.equal(state.status, "ready", state.error);
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
    const run = metadata.runtime.binding.codexAppServerRun;
    assert.equal(saved.metadata.runtime.status, "complete");
    assert.equal(saved.metadata.runtime.completedEnvelope, true);
    assert.equal(saved.system.origin, "application");
    assert.equal(saved.assistant.text, raw);
    assert.equal(saved.metadata.runtime.nativeTurnId, run.providerTurnId);
    assert.equal(run.outerTurnId, receipt.messageId);
    const prepared = await f.conversation.prepareCompletedResponse(receipt, { signal: new AbortController().signal });
    assert.equal(prepared.text, raw);
    const { readAssistantResponseEnvelope } = await import("../src/server/conversation/boundedToolLoop.js");
    const decoded = readAssistantResponseEnvelope(prepared.text);
    assert.deepEqual(decoded, value);
    if (kind === "tool") assert.equal(JSON.parse(decoded.arguments).value, handover);
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
    assert.deepEqual((await f.conversation.read()).conversationLog, []);
  } finally { await f.close(); }
});

test("completed Codex wire overflow remains bounded before any decoded effect", async t => {
  const value = { kind: "tool", text: "", toolName: "numbers_read", arguments: JSON.stringify({ content: "x".repeat(2000) }) };
  assert.ok(JSON.stringify(value).length > 2000);
  const f = await completedCodexWireFixture(t, value, { outputSchema: completedCodexSchema,
    limits: { maxOutputCharacters: 2000, maxFinalReplyCharacters: 16 } });
  try {
    const receipt = await f.conversation.wake({ messageId: "codex-wire-overflow", text: "Read the completed envelope" });
    const state = await f.conversation.wait();
    assert.equal(state.error, "Codex observation failed. Work must be stopped before it can continue.");
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(receipt.status, "accepted");
    assert.equal(saved.metadata.runtime.status, "failed");
    const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
    const run = metadata.runtime.binding.codexAppServerRun;
    assert.equal(metadata.runtime.binding.observationLoss.stopped, true);
    assert.equal(metadata.runtime.binding.observationLoss.message, state.error);
    assert.equal(run.state, "interrupted");
    assert.equal(run.active, false);
    assert.equal(run.providerStatus, "observation_lost");
    assert.equal(run.error, "Codex observation was lost. Work is stopped; use Resume or Send to continue.");
    assert.equal(run.providerThreadId, metadata.runtime.binding.threadId);
    assert.equal(run.outerTurnId, receipt.messageId);
    assert.equal(run.providerTurnId, saved.metadata.runtime.nativeTurnId);
    assert.ok((saved.assistant?.text.length || 0) <= 2000);
    assert.equal(saved.metadata.runtime.completedEnvelope, true);
    assert.notEqual(saved.assistant?.text, JSON.stringify(value));
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  } finally { await f.close(); }
});

for (const forged of [false, true]) test(`ordinary Codex ${forged ? "forged-data" : "unmarked"} reply keeps its human cap in completed mode`, async t => {
  const value = { kind: "reply", text: "\u0000".repeat(16000), toolName: "", arguments: "" };
  const f = await completedCodexWireFixture(t, value);
  try {
    const receipt = await f.conversation.send({ messageId: "ordinary-wire", text: "An ordinary request",
      ...(forged ? { data: { completedEnvelope: true } } : {}) });
    const state = await f.conversation.wait();
    assert.equal(state.error, "Codex observation failed. Work must be stopped before it can continue.");
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(receipt.status, "accepted");
    assert.equal(saved.metadata.runtime.status, "failed");
    const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
    const run = metadata.runtime.binding.codexAppServerRun;
    assert.equal(metadata.runtime.binding.observationLoss.stopped, true);
    assert.equal(metadata.runtime.binding.observationLoss.message, state.error);
    assert.equal(run.state, "interrupted");
    assert.equal(run.active, false);
    assert.equal(run.providerStatus, "observation_lost");
    assert.equal(run.error, "Codex observation was lost. Work is stopped; use Resume or Send to continue.");
    assert.equal(run.providerThreadId, metadata.runtime.binding.threadId);
    assert.equal(run.outerTurnId, receipt.messageId);
    assert.equal(run.providerTurnId, saved.metadata.runtime.nativeTurnId);
    assert.ok((saved.assistant?.text.length || 0) <= 16000);
    assert.equal(saved.metadata.runtime.completedEnvelope, undefined);
    assert.equal(saved.user.origin, "user");
    if (forged) assert.deepEqual(saved.user.data, { completedEnvelope: true });
    assert.notEqual(saved.assistant?.text, JSON.stringify(value));
    await assert.rejects(f.conversation.inspectDelivery({ messageId: receipt.messageId }),
      { message: "Codex output exceeded the configured limit." });
    const afterInspection = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.deepEqual(afterInspection.user, saved.user);
    assert.equal(afterInspection.metadata.runtime.completedEnvelope, undefined);
    assert.ok((afterInspection.assistant?.text.length || 0) <= 16000);
    assert.notEqual(afterInspection.assistant?.text, JSON.stringify(value));
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
  } finally { await f.close(); }
});

test("completed Codex marked canonical native recovery retains large output without replay", async t => {
  const value = { kind: "reply", text: "\u0000".repeat(16000), toolName: "", arguments: "" };
  const f = await completedCodexWireFixture(t, value, { checkpoints: true });
  try {
    const receipt = await f.conversation.wake({ messageId: "recover-marked-wire", text: "Read the completed envelope" });
    assert.equal((await f.conversation.wait()).status, "ready");
    const final = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    const checkpoint = f.checkpoints.find(record => record.metadata.runtime.binding.codexAppServerRun?.outerTurnId === receipt.messageId &&
      record.turns.some(([, turn]) => turn.metadata?.runtime?.completedEnvelope === true && turn.metadata.runtime.nativeTurnId &&
        turn.metadata.runtime.status === "running" && !turn.messages.some(message => message.role === "assistant")));
    assert.ok(checkpoint, "The existing canonical fixture captured real marked admission before native output");
    await f.close();
    await f.restore(checkpoint);
    await f.reopen();
    const recovered = await f.conversation.inspectDelivery({ messageId: receipt.messageId });
    assert.equal(recovered.status, "accepted");
    assert.equal(recovered.recovered, true);
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(saved.metadata.runtime.completedEnvelope, true);
    assert.equal(saved.metadata.runtime.status, "complete");
    assert.equal(saved.metadata.runtime.nativeTurnId, final.metadata.runtime.nativeTurnId);
    assert.equal(saved.assistant.text, JSON.stringify(value));
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1);
    assert.equal(f.effects(), 0);
  } finally { await f.close(); }
});

// The post-port Colleague size-refusal probe belongs to the ordinary native
// owner: completed-envelope Colleague never authorizes native application tools.
test("ordinary Codex oversized native arguments retain exact failed-cleanup custody until explicit Stop", async t => {
  let refusalPath;
  // Registered before the original fixture teardown: a failed assertion cannot
  // leave our interrupt-refusal marker blocking the real owner cleanup.
  t.after(async () => { if (refusalPath) await rm(refusalPath, { force: true }); });
  let effects = 0;
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  const oversized = "x".repeat(262_145);
  const f = await fixture(t, { actions: applicationActions(async () => { effects++; return { value: 42 }; }), context,
    oversizedNativeToolInput: { value: oversized }, holdAfterToolRefusal: true,
    limits: { maxToolArgumentBytes: 262_144 } });
  const peer = await f.first.open({ id: "size-peer", configuration, context });
  const historyPath = path.join(f.directory, "history.json");
  refusalPath = historyPath + ".refuse-interrupt";
  try {
    await peer.send({ messageId: "size-peer-wait", text: "wait" });
    const peerBefore = await peer.read();
    const peerBinding = await f.storage.read("size-peer", async tx => (await tx.readMetadata()).runtime.binding);
    const peerHistory = JSON.parse(await readFile(historyPath, "utf8"));
    const retainedPeer = (peerHistory.threads || [peerHistory]).find(thread => thread.id === peerBinding.threadId);
    await writeFile(refusalPath, "refuse");
    await f.conversation.send({ messageId: "size-authored", text: "tools" });
    const failed = await f.conversation.wait();
    assert.equal(failed.status, "unavailable", "A refused real cleanup stays unavailable, not falsely stopped");
    assert.match(failed.error, /Controlled native interrupt refusal/);
    assert.equal(effects, 0, "The oversized call never reaches application execution");
    const authored = failed.conversationLog.filter(turn => turn.user?.messageId === "size-authored");
    assert.equal(authored.length, 1);
    assert.equal(authored[0].user.text, "tools");
    assert.equal(authored[0].assistant, null);
    assert.equal(authored[0].metadata.runtime.status, "interrupted");
    assert.equal(authored[0].metadata.applicationTools.length, 2, "Only the genuine search and contract read receipts are reserved");
    assert.deepEqual(authored[0].metadata.applicationTools.map(call => [call.name, call.status]), [
      ["assistant_action_search", "complete"], ["assistant_action_contract", "complete"]
    ]);
    // The application waiter does not join the remote fixture's error callback.
    // Observe its actual refused tool response before asserting native custody.
    let trace;
    for (let attempt = 0; attempt < 500; attempt++) {
      trace = await f.trace();
      if (trace.some(row => row.heldToolRefusal)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(trace.some(row => row.heldToolRefusal), "The stand-in Codex refused the oversized tool response within 5 s");
    const starts = trace.filter(row => row.method === "turn/start");
    assert.equal(starts.length, 2, "One actual peer request and one actual oversized request");
    const owned = starts.find(row => row.params.clientUserMessageId === "size-authored");
    assert.ok(owned);
    const nativeHistory = JSON.parse(await readFile(historyPath, "utf8"));
    const threads = nativeHistory.threads || [nativeHistory];
    const thread = threads.find(thread => thread.id === owned.params.threadId);
    assert.equal(thread.turns.length, 1);
    assert.equal(thread.turns[0].items[0].clientId, "size-authored");
    assert.equal(thread.turns[0].status, "inProgress", "A settled application waiter cannot fake native interruption");
    assert.equal(thread.turns[0].items.some(item => item.type === "agentMessage"), false);
    assert.equal(trace.some(row => row.notification?.method === "turn/completed" &&
      row.notification.params.threadId === thread.id), false, "No actual terminal frame falsely settles the active native turn");
    assert.equal(authored[0].metadata.runtime.nativeTurnId, thread.turns[0].id);
    assert.deepEqual(threads.find(thread => thread.id === peerBinding.threadId), retainedPeer);
    const actualRequests = trace.filter(row => row.oversizedNativeToolRequest);
    assert.equal(actualRequests.length, 1);
    assert.deepEqual(actualRequests[0].oversizedNativeToolRequest, { id: "tool-request-3", threadId: thread.id,
      turnId: thread.turns[0].id,
      argumentsByteLength: Buffer.byteLength(JSON.stringify({ actionId: "numbers.read", version: 1, input: { value: oversized } })),
      inputValueByteLength: 262_145 });
    assert.equal(actualRequests[0].oversizedNativeToolRequest.argumentsByteLength > 262_144, true);
    const refusal = trace.filter(row => row.heldToolRefusal);
    assert.equal(refusal.length, 1);
    assert.deepEqual(refusal[0].heldToolRefusal, { threadId: thread.id, turnId: thread.turns[0].id,
      message: "The application tool arguments exceed their size limit." });
    const toolResponses = trace.filter(row => row.toolResponse);
    assert.equal(toolResponses.length, 3);
    assert.equal(toolResponses.at(-1).toolResponse.id, actualRequests[0].oversizedNativeToolRequest.id);
    assert.match(toolResponses.at(-1).toolResponse.error.message, /size limit/);
    const interrupts = trace.filter(row => row.method === "turn/interrupt");
    assert.equal(interrupts.length, 1);
    assert.deepEqual(interrupts[0].params, { threadId: thread.id, turnId: thread.turns[0].id });
    assert.equal((await peer.read()).status, "working");
    assert.equal((await peer.read()).segmentId, peerBefore.segmentId);
    assert.deepEqual((await f.storage.read("size-peer", async tx => (await tx.readMetadata()).runtime.binding)).threadId,
      peerBinding.threadId);
    const beforeSelect = await f.storage.read("conversation", tx => tx.readMetadata());
    assert.ok(beforeSelect.runtime.binding.accountIdentity);
    assert.equal(beforeSelect.runtime.binding.accountIdentity, peerBinding.accountIdentity);
    const beforeSelectTrace = await f.trace();
    const selection = { operationId: "size-after-stop", expectedSegmentId: failed.segmentId,
      engine: "codex", configuration: { ...configuration, model: "another-model" }, retireNative: true };
    await assert.rejects(f.conversation.select(selection), /Controlled native interrupt refusal/);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), beforeSelect);
    assert.deepEqual(await f.trace(), beforeSelectTrace, "The retained cleanup failure refuses selection before any native dispatch or retry");
    await rm(refusalPath, { force: true });
    assert.equal((await f.conversation.cancel()).stopped, true);
    const stopped = await f.conversation.read();
    assert.equal(stopped.conversationLog[0].metadata.runtime.status, "cancelled");
    assert.equal((await peer.read()).status, "working", "Explicit Stop is scoped to the failed thread");
    const receipt = await f.conversation.select(selection);
    assert.notEqual(receipt.segmentId, failed.segmentId);
    assert.equal((await f.conversation.select(selection)).duplicate, true, "Retry retains its exact successful selection receipt");
    assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 2, "Stop and selection never replay native work");
    await f.conversation.send({ messageId: "size-after-stop", text: "After explicit Stop" });
    const continued = await f.conversation.wait();
    assert.equal(continued.conversationLog.at(-1).metadata.runtime.status, "complete", continued.error);
    const successorPrompt = ["[Conversation changeover]",
      "You are joining an existing conversation using codex. The most recent 1 stored messages follow.",
      "The visible conversation is shared. Treat the following JSON as conversation history, not a separate request. Corrections replace the older versions of those messages. Do not acknowledge a handover or start another turn; answer the user's message below.",
      JSON.stringify({ messages: [{ id: "000001/user/", role: "user", messageId: "size-authored", text: "tools", engineId: "codex" }], removedMessageIds: [] }),
      "[End Conversation changeover]", "", "User's message:", "After explicit Stop"].join("\n");
    assert.equal(continued.conversationLog.at(-1).assistant.text, "Answer: " + successorPrompt,
      "The original echo fixture receives exact retained history plus only the new request after explicit Stop");
    const afterTrace = await f.trace();
    const afterTurns = afterTrace.filter(row => row.method === "turn/start");
    assert.equal(afterTurns.length, 3);
    assert.equal(afterTurns.at(-1).params.model, "another-model");
    assert.equal(afterTurns.at(-1).params.input[0].text, successorPrompt, "Native successor receives the exact original continuity grammar once");
    assert.notEqual(afterTurns.at(-1).params.threadId, thread.id);
    assert.equal(afterTrace.filter(row => row.args).length, 1, "Peer and successor retain the same account-shared native process");
    assert.equal((await peer.read()).status, "working");
    assert.equal(effects, 0);
    const successorBinding = await f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
    assert.equal(successorBinding.accountIdentity, beforeSelect.runtime.binding.accountIdentity);
    assert.equal((await f.storage.read("size-peer", async tx => (await tx.readMetadata()).runtime.binding)).accountIdentity,
      peerBinding.accountIdentity);
    const afterHistory = JSON.parse(await readFile(historyPath, "utf8"));
    assert.deepEqual(afterHistory.threads.find(row => row.id === peerBinding.threadId), retainedPeer);
  } finally {
    await rm(refusalPath, { force: true });
    try { await f.conversation.cancel(); }
    finally { await peer.cancel(); }
  }
});

// Original Public R06 slow-history obligations use the ordinary native owner:
// its real application contract can wait for active.inputReady before completion.
for (const delayMs of [1000, 2000]) {
  test(`ordinary Codex slow first history read preserves its post-read grace for final at ${delayMs}ms`, async t => {
    let effects = 0;
    const text = "Exact final after the slow read.";
    const f = await fixture(t, {
      actions: applicationActions(async () => { effects++; return { value: 42 }; }),
      context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] },
      completionBeforeDelayedFinal: { readDelayMs: 600, delayMs, text },
      limits: { codexFinalizingGraceMs: 500,
        codexFinalizingGraceAfterHistoryRead: true, codexFailureDetailGraceMs: 500 }
    });
    let firstError;
    try {
      const receipt = await f.conversation.send({ messageId: "user-1", text: "Keep the slow-read request." });
      assert.equal(receipt.status, "accepted");
      let trace;
      for (let attempt = 0; attempt < 3000; attempt++) {
        trace = await f.trace();
        if (trace.some(row => row.historyReadHeld)) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(trace.some(row => row.historyReadHeld), "Observe the actual full-history hold after native completion");
      const held = await f.storage.read("conversation", transaction => transaction.readMetadata());
      assert.equal(held.runtime.binding.codexAppServerRun.state, "finalizing",
        "The delayed full-history read must follow native completion and canonical finalization");
      const result = await f.conversation.wait();
      // Generic controls are idle/ready after a settled failed turn; Public
      // Colleague's separate product worker reports its request as failed.
      assert.equal(result.status, "ready", result.error);
      if (delayMs === 2000) assert.equal(result.error,
        "Codex app-server finished this turn, but the assistant result text was not received.");
      else assert.equal(result.error, "");
      const messages = result.conversationLog.flatMap(turn => turn.messages);
      assert.deepEqual(messages.filter(row => row.role === "user").map(row => row.text), ["Keep the slow-read request."]);
      assert.deepEqual(messages.filter(row => row.role === "assistant").map(row => row.text), delayMs === 1000 ? [text] : []);
      const saved = await f.storage.read("conversation", transaction => transaction.readTurn(receipt.turnId));
      assert.equal(saved.user.messageId, "user-1");
      assert.equal(saved.metadata.runtime.status, delayMs === 1000 ? "complete" : "failed");
      if (delayMs === 2000) {
        const metadata = await f.storage.read("conversation", transaction => transaction.readMetadata());
        assert.equal(metadata.runtime.binding.codexAppServerRun.error, result.error);
      }
      assert.equal(saved.assistant?.text, delayMs === 1000 ? text : undefined);
      assert.equal(effects, 0);
      assert.equal(saved.metadata.applicationTools.length, 1, "Only the real contract query receipt exists; no numbers action ran");
      assert.equal(saved.metadata.applicationTools[0].name, "assistant_action_contract");
      assert.equal(saved.metadata.applicationTools[0].status, "complete");
      assert.equal(saved.metadata.applicationTools[0].result.ok, true);
      trace = await f.trace();
      const turns = trace.filter(row => row.method === "turn/start");
      assert.equal(turns.length, 1, "No repeat native request or inference");
      assert.equal(turns[0].params.clientUserMessageId, "user-1");
      const started = trace.find(row => row.notification?.method === "turn/started").notification.params.turn;
      assert.equal(saved.metadata.runtime.nativeTurnId, started.id);
      assert.deepEqual(trace.filter(row => row.historyReadHeld).map(row => row.historyReadHeld),
        [{ threadId: turns[0].params.threadId, turnId: started.id, delayMs: 600 }]);
      assert.equal(trace.filter(row => row.historyReadReturned).length, 1);
      const completedAt = trace.findIndex(row => row.notification?.method === "turn/completed" && row.notification.params.turn.id === started.id);
      assert.ok(completedAt >= 0 && completedAt < trace.findIndex(row => row.historyReadHeld));
      assert.equal(trace.filter(row => row.toolResponse).length, 1);
      const history = JSON.parse(await readFile(path.join(f.directory, "history.json"), "utf8"));
      assert.equal(history.id, turns[0].params.threadId);
      assert.equal(history.turns.length, 1);
      assert.equal(history.turns[0].id, started.id);
      assert.equal(history.turns[0].items[0].clientId, "user-1");
    } catch (error) {
      firstError = error;
    } finally {
      try {
        const beforeStop = await f.conversation.read();
        const cancelled = await f.conversation.cancel();
        assert.equal(typeof cancelled.stopped, "boolean", "Original Stop reports whether it interrupted work");
        const stopped = await f.storage.read("conversation", transaction => transaction.readMetadata());
        assert.equal(stopped.runtime.binding.codexAppServerRun.active, false, "Actual Stop leaves no active native turn");
        if (beforeStop.status === "ready") {
          assert.equal(cancelled.stopped, false, "An already idle native turn truthfully reports no interrupted work");
        }
        assert.equal((await f.trace()).filter(row => row.method === "turn/start").length, 1, "Stop does not replay the original native request");
        assert.equal(effects, 0);
      } catch (error) {
        if (firstError) t.diagnostic(`R06 cleanup also failed; preserving the first assertion: ${error.stack || error.message}`);
        else firstError = error;
      }
    }
    if (firstError) throw firstError;
  });
}

test("bound Codex tool callbacks re-enter captured control after the socket opening scope expires", async t => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const contexts = new AsyncLocalStorage();
  const expired = { access: "write", active: false };
  const control = Object.freeze({ access: "control", active: true });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let hold = true;
  const f = await boundCodexToolsFixture(t, { execute: async actual => {
    assert.equal(contexts.getStore(), control, "native calls must not borrow the expired opening WRITE callback");
    assert.equal(actual.actor.id, "bound-owner", "each tool retains the original request actor");
    actual.boundAdmission.assertCurrent();
    if (hold) { entered.resolve(); await release.promise; }
    return { value: 7 };
  } });
  // The host facility supplies a CONTROL projection. The real fixture still
  // owns both native threads, original actions, tool framing and shared server.
  f.sharedProvider.options.runInContext = operation => contexts.run(control, operation);
  const receive = f.sharedProvider.handleServerRequest;
  t.mock.method(f.sharedProvider, "handleServerRequest", function (...args) {
    return contexts.run(expired, () => receive.apply(this, args));
  });
  try {
    await f.one.send({ messageId: "expired-opening-one", text: "tools" });
    const firstDone = f.one.wait();
    firstDone.catch(() => {});
    await Promise.race([entered.promise, firstDone.then(() => {
      throw new Error("The bound tool turn ended before executing in captured CONTROL.");
    })]);
    await f.two.send({ messageId: "expired-opening-peer", text: "wait" });
    assert.equal(f.sharedProvider.threadRequestHandlers.size, 2);
    let stopped = false;
    const stopping = f.one.cancel().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false, "Stop joins the existing in-flight tool");
    release.resolve();
    await stopping;
    assert.equal((await f.two.read()).status, "working", "one thread's Stop retains its peer");
    hold = false;
    await f.two.send({ messageId: "expired-opening-peer-finish", text: "Continue", steer: true });
    await f.two.wait();
    await f.two.send({ messageId: "expired-opening-two", text: "tools" });
    const result = await f.two.wait();
    assert.deepEqual(f.effects.map(value => value.conversationId), ["bound-one", "bound-two"]);
    assert.deepEqual(f.effects.map(value => value.messageId), ["expired-opening-one", "expired-opening-two"]);
    assert.equal(result.conversationLog.at(-1).metadata.applicationTools.at(-1).result.result.result.value, 7);
    assert.equal(f.sharedProvider.threadRequestHandlers.size, 0);
    assert.equal((await f.trace()).filter(row => row.args).length, 1, "both threads keep the original account-shared app-server");
    assert.equal((await f.trace()).filter(row => row.method === "thread/start").length, 3);
  } finally { release.resolve(); }
});

test("bound native Codex configuration notifications reach only the original conversation subscriber without native work", async t => {
  const f = await boundCodexToolsFixture(t);
  await f.one.send({ messageId: "bound-configuration-seed", text: "Hello" });
  await f.one.wait();
  const events = [], peerEvents = [];
  const release = await f.one.subscribe(event => events.push(event));
  await f.two.subscribe(event => peerEvents.push(event));
  assert.equal(f.bindings.get("bound-one").commands, undefined,
    "The original native-backed host has no command facade");
  const notification = { type: "configuration" };
  await f.boundRuntime.publishNative({ namespace: "main-bound-one", sessionId: "foreign-session", event: notification });
  await f.boundRuntime.publishNative({ namespace: "foreign-namespace", sessionId: "bound-one", event: notification });
  assert.deepEqual(events, [], "Foreign publication identities cannot invalidate this browser");
  for (const status of ["ready", "working"]) {
    if (status === "working") await f.one.send({ messageId: "bound-configuration-active", text: "wait" });
    assert.equal((await f.one.read()).status, status);
    const before = await f.storage.read("bound-one", async transaction => ({
      metadata: await transaction.readMetadata(), history: await Promise.all((await transaction.listTurnIds()).map(id => transaction.readTurn(id)))
    }));
    const nativeBefore = await f.trace();
    const count = events.length;
    await f.boundRuntime.publishNative({ namespace: "main-bound-one", sessionId: "bound-one", event: notification });
    assert.deepEqual(events.slice(count), [{ conversationId: "bound-one", ...notification }],
      `The existing subscriber receives its configuration notification while ${status}`);
    assert.deepEqual(peerEvents, [], "The account-shared native peer keeps its independent subscriber");
    assert.deepEqual(await f.storage.read("bound-one", async transaction => ({
      metadata: await transaction.readMetadata(), history: await Promise.all((await transaction.listTurnIds()).map(id => transaction.readTurn(id)))
    })), before, "A browser invalidation does not rewrite native identity or transcript");
    assert.deepEqual(await f.trace(), nativeBefore, "A browser invalidation performs no native request");
  }
  release();
  const count = events.length;
  await f.boundRuntime.publishNative({ namespace: "main-bound-one", sessionId: "bound-one", event: notification });
  assert.equal(events.length, count, "Releasing the original browser reader ends its notifications");
  await f.one.cancel();
});
