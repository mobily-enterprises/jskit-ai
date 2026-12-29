import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createConversationRuntime, createConversationTranscript, createFileConversationStorage, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { createLocalConversationExecution } from "../src/server/conversation/localExecution.js";
import { createOpenCodeConversationDriver } from "../src/server/conversation/providers/opencodeDriver.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createSchema } from "json-rest-schema";
import { measuredConversationStorage, sendCostAt, withoutSize } from "./fixtures/longConversation.js";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";
import { savedRequest, savedSeen } from "./fixtures/runtimeChangeover.js";

const configuration = { systemPrompt: "Fresh instructions", integrationId: "assistant" };
const input = { messageId: "first", text: "Hello" };

test("OpenCode exposes the durable native identity before dispatch and respects a rejected gate", async t => {
  const f = await fixture(t);
  await f.first.close();
  const driver = createOpenCodeConversationDriver(f.driverOptions);
  const readBinding = () => f.storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding);
  const provider = await driver.open({ binding: await readBinding(),
    writeBinding: binding => f.storage.write("conversation", async tx => {
      const metadata = await tx.readMetadata();
      metadata.runtime.binding = binding;
      await tx.writeMetadata(metadata);
    }),
    onFailure() {}
  });
  const blocked = new Error("Dispatch stopped by the persisted delivery gate.");
  let checked = false;
  try {
    await assert.rejects(provider.run({ configuration, input, signal: new AbortController().signal,
      async beforeDispatch(identity) {
        assert.deepEqual(identity, { threadId: (await readBinding()).sessionId });
        assert.ok(identity.threadId);
        checked = true;
        throw blocked;
      },
      accept() { assert.fail("A rejected dispatch must not admit the message."); },
      onMessage() {}, onEvent() {}
    }), error => error === blocked);
    assert.equal(checked, true);
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 0);
  } finally { await provider.dispose(); }
});

test("OpenCode wraps native commands only for the bound conversation", async t => {
  const f = await fixture(t, { nativeTools: true, commandWrapper: "/host/command wrapper" });
  await f.conversation.send({ messageId: "command", text: "wrapped-command" });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete", state.error);
  assert.deepEqual(JSON.parse(state.conversationLog[0].assistant.text), {
    args: { command: "'/host/command wrapper' 'pwd'", description: "Current directory" }, foreignRejected: true
  });
});

test("OpenCode receives inline authorized images without granting filesystem access", async t => {
  const image = Buffer.from("authorized-image");
  const receipt = { attachmentId: "picture", fileName: "picture.png", size: image.length };
  const f = await fixture(t, { attachments: { resolve: async () => ({
    attachments: [receipt], content: [{ type: "image", image, mediaType: "image/png" }]
  }) } });
  await f.conversation.send({ ...input, attachmentIds: [receipt.attachmentId] });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete", state.error);
  assert.deepEqual(state.conversationLog[0].user.attachments, [receipt]);
  const trace = await f.trace();
  assert.deepEqual(trace.find(row => row.url?.endsWith("/prompt_async")).body.parts, [
    { type: "text", text: input.text }, { type: "file", mime: "image/png", url: `data:image/png;base64,${image.toString("base64")}` }
  ]);
  assert.equal(trace.some(row => row.url?.includes("/permission")), false);
  assert.equal((await f.conversation.send({ ...input, attachmentIds: [receipt.attachmentId] })).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
});

// Every test starts its own OpenCode server and runs its turns against it, so the runtime checks the starting server's
// health every 5 ms instead of every 100, and reads a turn's native history every 5 ms instead of every 250.
const nativeChecks = { opencodeReadyPollMs: 5, opencodeHistoryPollMs: 5 };

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-conversation-"));
  const command = path.join(directory, "opencode.mjs");
  const trace = path.join(directory, "trace.jsonl");
  const partialSeen = path.join(directory, "partial-seen");
  const nativeBusy = path.join(directory, "native-busy");
  await writeFile(command, `#!${process.execPath}
    import { createServer } from "node:http";
    import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
    import { randomUUID } from "node:crypto";
    const log = value => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(value) + "\\n");
    const configuration = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    const hooks = await (await import(configuration.plugin[0])).default();
    const file = process.env.OPENCODE_DB;
    const sessions = new Map((existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []).map(session => [session.id, session]));
    const save = () => writeFileSync(file, JSON.stringify([...sessions.values()]));
    const streams = new Set();
    const assistantResponses = ${JSON.stringify(options.assistantResponses || [])};
    const busy = new Set();
    const heldAnswers = new Map();
    let sequence = [...sessions.values()].reduce((sum, session) => sum + session.messages.length, 0);
    const row = (role, id, parts, extra = {}) => ({ info: { role, id, time: { created: ++sequence }, ...extra }, parts });
    const server = createServer(async (req, res) => {
      let source = "";
      for await (const chunk of req) source += chunk;
      const body = source ? JSON.parse(source) : {};
      const pieces = req.url.split("/");
      const sessionId = pieces[1] === "api" ? pieces[3] : pieces[1] === "session" ? pieces[2] : "";
      let session = sessions.get(sessionId);
      log({ method: req.method, url: req.url, ...(req.url.startsWith("/auth/") ? {} : { body }) });
      if (req.headers.authorization !== "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64")) {
        res.writeHead(401); res.end(); return;
      }
      const reply = (value, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.url === "/global/health") {
        if (${Boolean(options.startupWait)}) return;
        return reply({ healthy: true, version: "1.18.31" });
      }
      if (req.url.startsWith("/auth/")) return reply(true);
      if (req.url === "/path") return reply({ directory: req.headers["x-opencode-directory"] });
      // A catalogue that no longer offers the configured model.
      if (req.url === "/provider" && ${Boolean(options.modelMissing)}) return reply({ all: Object.keys(configuration.provider).map(id => ({ id, models: {} })) });
      if (req.url === "/provider") return reply({ all: Object.entries(configuration.provider).map(([id, provider]) => ({
        id, models: Object.fromEntries(Object.entries({ ...(provider.models || { "test-model": {} }), ...${JSON.stringify(options.modelDefinitions || {})} }).map(([id, model]) => [id, { ...model, id, variants: { low: {}, high: {} } }]))
      })) });
      if (req.url === "/api/session" && req.method === "POST") {
        if (!body.model?.id || body.location?.directory !== process.cwd()) return reply({ message: "Invalid native session parameters" }, 422);
        session = { id: "ses_" + randomUUID().replaceAll("-", ""), messages: [] }; sessions.set(session.id, session); save(); return reply({ data: { id: session.id } });
      }
      if (req.url.startsWith("/api/session/")) {
        if (!session) return reply({ message: "Missing session" }, 404);
        // A native store that answers a saved conversation with another one.
        const answered = ${Boolean(options.sessionAnswersAnother)} && req.method === "GET" && pieces.length === 4 ? "ses_another" : session.id;
        return reply({ data: { id: answered } });
      }
      if (pieces[1] === "session" && pieces.length === 3 && pieces[2].startsWith("ses_")) {
        if (!session) return reply({ message: "Missing session" }, 404);
        if (req.method === "PATCH") { session.permission = body.permission; save(); }
        return reply({ id: session.id, permission: session.permission || [] });
      }
      // Once the test marks it, every saved native conversation is still working, as after another client's prompt.
      const working = existsSync(${JSON.stringify(nativeBusy)}) ? [...busy, ...sessions.keys()] : [...busy];
      if (req.url === "/session/status") return reply(Object.fromEntries(working.map(id => [id, { type: "busy" }])));
      if (req.url.endsWith("/abort")) { busy.delete(session.id); return reply(true); }
      if (req.url === "/event") {
        if (${Boolean(options.eventWait)}) return;
        res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders();
        streams.add(res); req.on("close", () => streams.delete(res)); return;
      }
      if (req.url.includes("/message")) {
        if (${Boolean(options.historyUnavailable)}) return reply({ message: "Native history unavailable" }, 503);
        // An answer is partial in the first read of it and completes as that read is answered. A held answer
        // completes at the first read after the test saw its partial streamed, or after 10 s, so a partial that never
        // streams fails the test instead of hanging it.
        const held = heldAnswers.get(session.id);
        if (held?.atNextRead) {
          reply(session.messages);
          heldAnswers.delete(session.id); held.complete();
          return;
        }
        if (held && (existsSync(${JSON.stringify(partialSeen)}) || Date.now() - held.since > 10_000)) {
          heldAnswers.delete(session.id); held.complete();
        }
        return reply(session.messages);
      }
      if (req.url.endsWith("/prompt_async")) {
        const text = body.parts[0].text;
        if (text === "rejected") return reply({ message: "Native request rejected" }, 422);
        if (!${Boolean(options.unobservedInput)}) session.messages.push(row("user", body.messageID, body.parts));
        // An input native history records as created before everything else in the conversation.
        if (text === ${JSON.stringify(options.earliestInput || null)}) {
          session.messages.at(-1).info.time.created = 0;
          save(); reply(null, 204); return;
        }
        save();
        // A steer's first output can exist before OpenCode's acknowledgement reaches the bridge.
        const acknowledgeAfterOutput = ${Boolean(options.steerOutputBeforeAcknowledgement)} && busy.has(session.id);
        busy.add(session.id);
        if (text === "lost") return;
        if (!acknowledgeAfterOutput) reply(null, 204);
        if (text === "wait") return;
        if (text === "steering") {
          session.messages.push(row("assistant", randomUUID(), [{ type: "text", text: "Initial progress" }], { parentID: body.messageID }));
          save(); return;
        }
        if (text === "phases") {
          for (const [type, timeout] of [["retry", 10], ["busy", 25]]) setTimeout(() => {
            for (const stream of streams) stream.write("data: " + JSON.stringify({ type: "session.status",
              properties: { sessionID: session.id, status: { type } } }) + "\\n\\n");
          }, timeout);
        }
        if (text === "disconnect") { for (const stream of streams) stream.end(); return; }
        if (text === "failed") {
          busy.delete(session.id);
          session.messages.push(row("assistant", randomUUID(), [], { error: { data: { message: "Model unavailable" } } })); save(); return;
        }
        const response = assistantResponses.shift();
        if (response) {
          session.messages.push(row("assistant", randomUUID(), response.content || [{ type: "text", text: response.text }], {
            parentID: body.messageID, finish: "stop"
          }));
          busy.delete(session.id); save(); return;
        }
        let answerText = "Answer: " + text;
        if (text === "wrapped-command") {
          const output = { args: { command: "pwd", description: "Current directory" } };
          await hooks["tool.execute.before"]({ tool: "bash", sessionID: session.id }, output);
          try { await hooks["tool.execute.before"]({ tool: "bash", sessionID: "unowned" }, { args: { command: "pwd" } }); }
          catch { output.foreignRejected = true; }
          answerText = JSON.stringify(output);
        }
        if (text === "tools" || text === "foreign-tool") {
          const invoke = async (name, input) => {
            const id = randomUUID();
            const part = { type: "tool", callID: id, tool: name, state: { status: "running", input } };
            const message = row("assistant", randomUUID(), [part], { parentID: body.messageID, finish: "tool-calls" });
            session.messages.push(message); save();
            await hooks["tool.execute.before"]({ tool: name, sessionID: session.id });
            const result = await hooks.tool[name].execute(input, { sessionID: session.id, messageID: message.info.id,
              callID: text === "foreign-tool" ? "foreign-id" : id, abort: new AbortController().signal });
            part.state = { ...part.state, status: "completed", output: result }; save();
            return result;
          };
          try {
            await invoke("assistant_action_search", { query: "numbers" });
            await invoke("assistant_action_contract", { actionId: "numbers.read", version: 1 });
            answerText = await invoke("assistant_action_execute", { actionId: "numbers.read", version: 1, input: {} });
          } catch (error) {
            busy.delete(session.id);
            session.messages.push(row("assistant", randomUUID(), [], { error: { data: { message: error.message } } })); save(); return;
          }
        }
        if (text === "refused-tools") {
          // A model that keeps retrying an ungranted native tool and never answers.
          while (busy.has(session.id)) {
            const part = { type: "tool", callID: randomUUID(), tool: "assistant_action_search", state: { status: "running", input: {} } };
            session.messages.push(row("assistant", randomUUID(), [part], { parentID: body.messageID, finish: "tool-calls" }));
            try { await hooks["tool.execute.before"]({ tool: part.tool, sessionID: session.id }, { args: {} }); }
            catch (error) { part.state = { ...part.state, status: "error", error: error.message }; }
            save();
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          return;
        }
        if (text === "compact") {
          session.messages.push(row("user", randomUUID(), [{ type: "compaction", auto: true }]));
          session.messages.push(row("assistant", randomUUID(), [{ type: "text", text: "Native summary" }], { summary: true, finish: "stop" }));
          session.messages.push(row("user", randomUUID(), [{ type: "text", text: "Continue" }]));
          await hooks.event({ event: { type: "session.compacted", properties: { sessionID: session.id } } });
        }
        const output = { system: ["ambient instructions"] };
        await hooks["experimental.chat.system.transform"]({ sessionID: session.id }, output);
        log({ system: output.system, sessionId: session.id });
        const answer = row("assistant", randomUUID(), [{ type: "reasoning", text: "Reasoning summary" }, { type: "text", text: "Answer: " }]);
        session.messages.push(answer); save();
        if (acknowledgeAfterOutput) reply(null, 204);
        const complete = () => {
          answer.parts[1].text = answerText;
          answer.info.finish = "stop"; answer.info.time.completed = Date.now(); save();
          busy.delete(session.id);
        };
        heldAnswers.set(session.id, { complete, since: Date.now(), atNextRead: ${!options.holdPartialAnswer} });
        return;
      }
      reply({ message: "Unexpected route" }, 404);
    });
    log({ configuration, isolated: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
      inheritedSecret: process.env.UNRELATED_SECRET || null, environment: { ...process.env } });
    // Like OpenCode 1.18.31's \`serve\`, it listens where --port says (0: a port the system gives it) and names the port.
    server.listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1",
      () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
  `, { mode: 0o700 });
  const storage = options.storage || createFileConversationStorage({ directory: path.join(directory, "storage") });
  let key = "test-key";
  // A test-only environment, never the shell's; the planted secret is one OpenCode must not inherit.
  const hostEnvironment = testEnvironment({ HOME: directory, UNRELATED_SECRET: "must-not-inherit" });
  const runtimes = [];
  t.after(async () => {
    try { for (const runtime of runtimes) await runtime.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const runtime = () => {
    const value = createConversationRuntime({ engine: "opencode", storage, authorize: options.authorize || (() => true), actions: options.actions, attachments: options.attachments,
      onDeliveryTiming: options.onDeliveryTiming,
      connections: { resolve: options.resolve || (async () => ({ providerId: "test", model: "test-model", sdkPackage: "@ai-sdk/openai-compatible",
        modelLimits: { context: 32000, output: 4000 }, apiKey: key })) },
      host: { workdir: directory, env: hostEnvironment,
        commands: { opencode: command }, execution: options.execution, nativeTools: options.nativeTools, commandWrapper: options.commandWrapper, opencode: options.opencode },
      limits: { ...nativeChecks, ...options.limits } });
    runtimes.push(value);
    return value;
  };
  const first = runtime();
  const conversation = await first.open({ id: "conversation", configuration: options.configuration || configuration, context: options.context });
  return { directory, storage, first, runtime, conversation, setKey: value => { key = value; },
    driverOptions: {
      connections: { resolve: options.resolve || (async () => ({ providerId: "test", model: "test-model", sdkPackage: "@ai-sdk/openai-compatible",
        modelLimits: { context: 32000, output: 4000 }, apiKey: key })) },
      host: { workdir: directory, env: hostEnvironment,
        commands: { opencode: command }, execution: options.execution, nativeTools: options.nativeTools, commandWrapper: options.commandWrapper, opencode: options.opencode },
      limits: { ...nativeChecks, ...options.limits }
    },
    binding: () => storage.read("conversation", async tx => (await tx.readMetadata()).runtime.binding),
    releasePartialAnswer: () => writeFile(partialSeen, ""),
    markNativeBusy: () => writeFile(nativeBusy, ""),
    async writeBinding(change) {
      await storage.write("conversation", async tx => {
        const metadata = await tx.readMetadata();
        metadata.runtime.binding = change(metadata.runtime.binding);
        await tx.writeMetadata(metadata);
      });
    },
    async trace() { return (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line)); } };
}

test("an OpenCode send reads and writes as much at 12,000 saved turns as at 500, joining the saved chat and returning to it", async t => {
  const costs = await sendCostAt(async measured => {
    const f = await fixture(t, { storage: measured.storage });
    return async messageId => {
      await f.conversation.send({ messageId, text: `Question ${messageId}` });
      const state = await f.conversation.wait({ limit: 1 });
      assert.equal(state.conversationLog.at(-1).metadata.runtime.status, "complete", state.error);
    };
  });
  assert.deepEqual(withoutSize(costs[1]), withoutSize(costs[0]), JSON.stringify(costs));
});

test("OpenCode delivery timing uses the common receipt stages without recording authored content", async t => {
  const timings = [];
  const f = await fixture(t, { onDeliveryTiming: event => timings.push(event) });
  const receipt = await f.conversation.send({ messageId: "timed-request", text: "Private message" });
  assert.equal(receipt.status, "accepted");
  await f.conversation.wait();
  const stages = timings.map(event => event.stage);
  const common = ["received", "preparation-started", "provider-started", "runtime-ready", "dispatch-started",
    "native-acknowledged", "receipt-persisted", "accepted"];
  assert.deepEqual(stages.filter(stage => common.includes(stage)).slice(0, 8), common);
  assert.deepEqual(stages.slice(2, 7), ["authorized", "history-read", "state-read", "request-saved", "input-prepared"]);
  assert.equal(stages.filter(stage => stage === "first-response").length, 1);
  assert.equal(JSON.stringify(timings).includes("Private message"), false);
});

test("OpenCode structured output shares the original prompt and completed-result normalization across reopen", async t => {
  const outputSchema = { type: "object", additionalProperties: false,
    properties: { answer: { type: "string", maxLength: 32 } }, required: ["answer"] };
  const expected = '{"answer":"Done"}';
  const f = await fixture(t, { configuration: { ...configuration, outputSchema },
    assistantResponses: [{ text: `\x60\x60\x60json\n${expected}\n\x60\x60\x60` }] });
  const events = [];
  await f.conversation.subscribe(event => events.push(event));
  await f.conversation.send(input);
  const result = await f.conversation.wait();
  assert.equal(result.capabilities.structuredOutput, true);
  assert.equal(result.conversationLog[0].user.text, input.text, "Schema framing is native context, never authored history");
  assert.equal(result.conversationLog[0].assistant.text, expected);
  const prompt = (await f.trace()).find(row => row.url?.endsWith("/prompt_async")).body.parts[0].text;
  assert.equal(prompt, [input.text, "", "Return only one JSON value matching this JSON Schema. Do not wrap it in Markdown code fences:",
    JSON.stringify(outputSchema)].join("\n"));
  assert.deepEqual(events.filter(event => event.type === "message" && event.role === "assistant" && event.status === "complete").map(event => event.text), [expected]);
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  const saved = await reopened.read();
  assert.deepEqual(saved.configuration.outputSchema, outputSchema);
  assert.equal(saved.conversationLog[0].assistant.text, expected);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
});

test("OpenCode structured output enforces the raw output bound before removing JSON fences", async t => {
  const f = await fixture(t, { configuration: { ...configuration, outputSchema: { type: "string", maxLength: 1 } },
    limits: { maxOutputCharacters: 8 }, assistantResponses: [{ text: '\x60\x60\x60json\n"x"\n\x60\x60\x60' }] });
  await f.conversation.send(input);
  const result = await f.conversation.wait();
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(result.error, /output exceeded the configured limit/);
  assert.equal(result.conversationLog[0].assistant, null);
});

test("OpenCode structured output counts its schema framing before native dispatch", async t => {
  const f = await fixture(t, { configuration: { ...configuration, outputSchema: { type: "string", maxLength: 1 } },
    limits: { maxInputCharacters: 20 } });
  await assert.rejects(f.conversation.send(input), /structured input exceeded the configured limit/);
  assert.equal((await f.trace()).some(row => row.url?.endsWith("/prompt_async")), false);
  assert.equal((await f.conversation.read()).conversationLog.length, 0);
});

test("OpenCode admits once, streams and saves native reasoning through the common runtime", async t => {
  // OpenCode text streams only through the runtime's history reads, so the native answer stays partial until this
  // subscriber has seen it streamed, instead of for a fixed 100 ms that a read under load could miss.
  const f = await fixture(t, { holdPartialAnswer: true });
  const events = [];
  await f.conversation.subscribe(event => {
    events.push(event);
    if (event.type === "message" && event.text === "Answer: ") void f.releasePartialAnswer();
  });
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
  assert.equal(trace.filter(item => item.url?.endsWith("/prompt_async")).length, 1);
  assert.equal(trace.find(item => item.url === "/api/session").body.model.id, "test-model");
  assert.equal(trace.find(item => item.url?.endsWith("/prompt_async")).body.model.modelID, "test-model");
  assert.equal(trace[0].inheritedSecret, null);
  // Of the application's environment, OpenCode keeps only the locale, time zone, PATH, proxy and certificate settings.
  const passedOn = /^(PATH|LANG|LC_\w+|TZ|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/u;
  assert.deepEqual(Object.entries(testEnvironment({ HOME: f.directory, UNRELATED_SECRET: "must-not-inherit" }))
    .filter(([name, value]) => !passedOn.test(name) && trace[0].environment[name] === value).map(([name]) => name), []);
  assert.deepEqual(trace[0].configuration.agent[trace.find(item => item.url?.endsWith("/prompt_async")).body.agent].permission, { "*": "ask",
    assistant_action_search: "deny", assistant_action_contract: "deny", assistant_action_execute: "deny", doom_loop: "deny" });
  assert.match(trace[0].configuration.plugin[0], /openCodePlugin\.js$/u);
  assert.deepEqual(trace[0].configuration.provider.test.models["test-model"].limit, { context: 32000, output: 4000 });
  assert.equal(trace[0].configuration.provider.test.models["test-model"].id, "test-model");
  assert.equal(trace[0].isolated, "1");
});

test("independent common conversations share one OpenCode server and keep separate native histories", async t => {
  const f = await fixture(t, { context: { actor: { id: "owner" } } });
  const second = await f.first.open({ id: "second-conversation", configuration: { ...configuration, systemPrompt: "Second instructions" } });
  await f.conversation.send({ messageId: "first-work", text: "wait" });
  await second.send({ messageId: "second-work", text: "Hello second" });
  const result = await second.wait();
  assert.equal(result.conversationLog[0].assistant.text, "Answer: Hello second");
  let trace = await f.trace();
  assert.equal(trace.filter(item => item.configuration).length, 1);
  const secondBinding = await f.storage.read("second-conversation", async tx => (await tx.readMetadata()).runtime.binding);
  assert.notEqual((await f.binding()).sessionId, secondBinding.sessionId);
  assert.equal((await f.binding()).databasePath, secondBinding.databasePath);
  await f.conversation.cancel();
  const stopped = (await f.conversation.wait()).conversationLog[0].metadata.runtime;
  assert.equal(stopped.status, "cancelled");
  assert.deepEqual([stopped.error, stopped.stopped?.by, stopped.stopped?.name], ["Stopped by someone.", "person", undefined], "OpenCode's stopped turn says who stopped it and when, as every engine's does");
  await f.conversation.dispose();
  await second.send({ messageId: "second-more", text: "Continue second" });
  assert.equal((await second.wait()).conversationLog.length, 2);
  trace = await f.trace();
  assert.equal(trace.filter(item => item.configuration).length, 1);
  assert.deepEqual(trace.filter(item => item.system).map(item => item.system), [["Second instructions"], ["Second instructions"]]);
  await f.first.close();
  const resumed = await f.runtime().open({ id: "second-conversation" });
  await resumed.send({ messageId: "after-restart", text: "Resume second" });
  assert.equal((await resumed.wait()).conversationLog.length, 3);
  assert.equal((await f.storage.read("second-conversation", async tx => (await tx.readMetadata()).runtime.binding)).sessionId, secondBinding.sessionId);
});

test("OpenCode reports the same work and retry phases as the other drivers", async t => {
  // The answer stays partial until the runtime has reported work resuming after the retry.
  const f = await fixture(t, { holdPartialAnswer: true });
  const phases = [];
  await f.conversation.subscribe(event => {
    if (event.type !== "phase") return;
    phases.push(event.phase);
    if (phases.at(-2) === "retrying" && event.phase === "working") void f.releasePartialAnswer();
  });
  await f.conversation.send({ messageId: "phases", text: "phases" });
  assert.equal((await f.conversation.wait()).phase, "");
  assert.deepEqual(phases, ["preparing", "working", "retrying", "working", ""]);
});

test("disposing an unopened restored binding does not stop its recorded shared server", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  await f.conversation.wait();
  const saved = await f.binding();
  const peer = await f.first.open({ id: "peer", configuration });
  await peer.send({ messageId: "peer-work", text: "wait" });
  await f.conversation.dispose();
  // A restart can leave the old server reference in the durable binding.
  // Restoring it grants neither a new acquisition nor ownership of peers.
  await f.storage.write("conversation", async tx => {
    const metadata = await tx.readMetadata();
    metadata.runtime.binding = saved;
    await tx.writeMetadata(metadata);
  });
  const restored = await f.first.open({ id: "conversation" });
  await restored.dispose();
  assert.equal((await peer.read()).status, "working");
  assert.equal((await f.trace()).filter(row => row.configuration).length, 1);
  await peer.cancel();
  assert.equal((await peer.wait()).conversationLog[0].metadata.runtime.status, "cancelled");
});

test("the production reasoning-only recovery keeps one common turn and preserves its reasoning", async t => {
  const f = await fixture(t, { assistantResponses: [{
    content: [{ id: "reasoning-only-part", text: "The command completed and the result is 42.", type: "reasoning" }],
    text: ""
  }, { text: "The result is 42." }] });
  await f.conversation.send({ messageId: "client-message-reasoning-only", text: "Run the command and tell me its result." });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog.length, 1);
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete", state.error);
  assert.equal(state.conversationLog[0].thinking[0].text, "The command completed and the result is 42.");
  assert.equal(state.conversationLog[0].assistant.text, "The result is 42.");
  const prompts = (await f.trace()).filter(row => row.url?.endsWith("/prompt_async"));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].body.parts[0].text, /previous response ended without a user-facing final answer/u);
});

test("the production recovery stops after two reasoning-only completions through the common runtime", async t => {
  const reasoningOnly = id => ({
    content: [{ id, text: "I have the result but did not emit a final answer.", type: "reasoning" }], text: ""
  });
  const f = await fixture(t, { assistantResponses: [reasoningOnly("reasoning-only-first"), reasoningOnly("reasoning-only-second")] });
  await f.conversation.send({ messageId: "client-message-reasoning-only-twice", text: "Run the command and tell me its result." });
  const state = await f.conversation.wait();
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 2);
  assert.equal(state.conversationLog.length, 1);
  assert.equal(state.conversationLog[0].metadata.runtime.status, "failed");
  assert.equal(state.error, "OpenCode finished without a user-facing final response. Please send your message again.");
  assert.equal(state.conversationLog[0].assistant, null);
});

test("a model that keeps calling refused native tools fails visibly and stops its native turn", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "client-message-refused-tools", text: "refused-tools" });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog.length, 1);
  assert.equal(state.conversationLog[0].metadata.runtime.status, "failed");
  assert.equal(state.error, "The model kept calling tools that this conversation does not provide and gave no answer. No tool ran. Your message is kept; retry or choose another model.");
  assert.equal(state.conversationLog[0].assistant, null);
  assert.ok((await f.trace()).some(row => row.url?.endsWith("/abort")), "The refused native loop is stopped");
});

test("OpenCode steering follows the newly admitted input in the same native conversation", async t => {
  // A steer's first output can exist before the bridge commits the steer's admission, and a
  // native history poll can return it in between. Make that order certain on any machine:
  // once the steer is about to be sent, polls wait for its acknowledgement, which comes when
  // its output exists, and its admission commit waits for such a poll to return.
  let steer = null;
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const held = steer;
    const route = new URL(url).pathname;
    const poll = held && init.method === "GET" && route.endsWith("/message");
    if (poll) await held.acknowledgement.promise;
    const response = await nativeFetch(url, init);
    if (held && route.endsWith("/prompt_async")) {
      held.acknowledged = true;
      held.acknowledgement.resolve();
    }
    if (!poll) return response;
    // The whole reply is read here, so the bridge handles it without waiting on the network.
    const body = await response.text();
    held.read.resolve(body);
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  t.after(() => { globalThis.fetch = nativeFetch; });
  const steering = { messageId: "after", text: "Continue differently", steer: true };
  const f = await fixture(t, {
    steerOutputBeforeAcknowledgement: true,
    // At this stage the OpenCode monitor already follows the steered input.
    onDeliveryTiming({ messageId, stage }) {
      if (!steer && messageId === steering.messageId && stage === "runtime-ready") {
        steer = { acknowledged: false, acknowledgement: Promise.withResolvers(), read: Promise.withResolvers() };
      }
    },
    async authorize({ operation }) {
      if (operation === "steer" && steer?.acknowledged) await steer.read.promise;
      return true;
    }
  });
  const started = Promise.withResolvers();
  const events = [];
  await f.conversation.subscribe(event => {
    events.push(event);
    if (event.type === "message" && event.text === "Initial progress") started.resolve();
  });
  await f.conversation.send({ messageId: "before", text: "steering" });
  await started.promise;
  const [one, two] = await Promise.all([f.conversation.send(steering), f.conversation.send(steering)]);
  assert.match(await steer.read.promise, /Answer: /u, "The poll the admission waited for returned the steered output");
  assert.equal(one.turnId, two.turnId);
  const state = await f.conversation.wait();
  assert.equal(state.error, "");
  assert.equal(state.conversationLog.length, 2);
  assert.equal(state.conversationLog[0].assistant.text, "Initial progress");
  assert.equal(state.conversationLog[1].assistant.text, "Answer: Continue differently");
  for (const turn of state.conversationLog) assert.equal(turn.assistant.messageId,
    events.find(event => event.role === "assistant" && event.turnId === turn.turnId).messageId);
  const trace = await f.trace();
  assert.equal(trace.filter(row => row.configuration).length, 1);
  assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
  assert.equal(trace.filter(row => row.url?.endsWith("/prompt_async")).length, 2);
  assert.equal((await f.conversation.send(steering)).duplicate, true);
});

test("OpenCode steering rejection does not abandon the existing turn", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "before", text: "wait" });
  await assert.rejects(f.conversation.send({ messageId: "rejected", text: "rejected", steer: true }), /Native request rejected/);
  assert.equal((await f.conversation.read()).pendingRequest, null);
  await f.conversation.send({ messageId: "after", text: "Continue", steer: true });
  assert.equal((await f.conversation.wait()).conversationLog.length, 2);
});

// A test whose native acknowledgement or event connection never arrives waits out this admission deadline; every
// other test keeps the product's, which only a hang reaches.
const lostAdmission = { admissionTimeoutMs: 250 };

test("lost OpenCode steering acknowledgement retains a recoverable receipt without resending", async t => {
  const f = await fixture(t, { limits: lostAdmission });
  await f.conversation.send({ messageId: "before", text: "wait" });
  const steering = { messageId: "lost-steering", text: "lost", steer: true };
  // Only that message is uncertain: the running turn and its tools go on, and nothing aborts it.
  await assert.rejects(f.conversation.send(steering), { delivery: "uncertain" });
  assert.equal((await f.conversation.read()).status, "working");
  assert.equal((await f.trace()).some(row => row.url?.endsWith("/abort")), false);
  // Once the turn ends (here the person's Stop), the uncertain steer's receipt is checked: OpenCode had it.
  assert.deepEqual(await f.conversation.cancel(), { stopped: true });
  await f.conversation.wait();
  assert.equal((await f.conversation.inspectDelivery({ messageId: steering.messageId })).status, "accepted");
  assert.equal((await f.conversation.send(steering)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 2);
});

test("OpenCode validates common model and effort fields against its exact native catalogue", async t => {
  const f = await fixture(t);
  await f.conversation.configure({ model: "test-model", effort: "high" });
  await f.conversation.send(input);
  await f.conversation.wait();
  assert.equal((await f.trace()).find(row => row.url?.endsWith("/prompt_async")).body.variant, "high");
  await f.conversation.configure({ effort: "medium" });
  await assert.rejects(f.conversation.send({ messageId: "unsupported", text: "No" }), /does not support/);
  await f.conversation.configure({ model: "different-model" });
  await assert.rejects(f.conversation.send({ messageId: "mismatch", text: "No" }), /differs from/);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
  const retained = await f.binding();
  await f.conversation.configure({ model: "test-model", effort: "low" });
  await f.conversation.send({ messageId: "changed-effort", text: "Continue with less reasoning" });
  await f.conversation.wait();
  const trace = await f.trace();
  const sessionPath = `/api/session/${retained.sessionId}`;
  assert.deepEqual(trace.filter(row => row.url?.startsWith(sessionPath)).map(row => [row.method, row.url, row.body]), [
    ["GET", sessionPath, {}],
    ["POST", `${sessionPath}/model`, { model: { id: "test-model", providerID: "test", variant: "low" } }],
    ["POST", `${sessionPath}/agent`, { agent: trace.find(row => row.url === "/api/session").body.agent }]
  ]);
  assert.equal((await f.binding()).sessionId, retained.sessionId);
  assert.equal((await f.binding()).databasePath, retained.databasePath);
  assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
});

// `kind`: "command" for an action whose failure may have changed something (an uncertain effect); a query's failure
// changed nothing, so its outcome is known.
function applicationActions(execute, kind = "query") {
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.tools", domain: "numbers", actions: [{
    id: "numbers.read", version: 1, kind, channels: ["automation"], surfaces: ["app"],
    permission: { require: "all", permissions: ["numbers.read"] },
    input: { schema: createSchema({}), mode: "replace" },
    output: { schema: createSchema({ value: { type: "number", required: true } }), mode: "replace" }, execute
  }] });
  return actions;
}

test("OpenCode shares discovery, saved results and current permissions across native resume", async t => {
  let executions = 0;
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  const f = await fixture(t, { context, actions: applicationActions(async () => { executions++; return { value: 42 }; }) });
  await f.conversation.send({ messageId: "tool-turn", text: "tools" });
  const first = await f.conversation.wait();
  assert.equal(first.conversationLog[0].metadata.runtime.status, "complete", first.error);
  assert.equal(first.conversationLog[0].metadata.applicationTools.length, 3);
  assert.equal(JSON.parse(first.conversationLog[0].assistant.text).result.result.value, 42);
  assert.equal(executions, 1);
  const trace = await f.trace();
  assert.deepEqual(trace[0].configuration.agent[trace.find(item => item.url?.endsWith("/prompt_async")).body.agent].permission, { "*": "ask", assistant_action_search: "allow",
    assistant_action_contract: "allow", assistant_action_execute: "allow", doom_loop: "deny" });
  const original = await f.binding();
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
  assert.equal((await f.binding()).sessionId, original.sessionId);
  assert.equal((await f.trace()).filter(item => item.configuration).length, 2);
});

test("OpenCode rejects calls that do not match the admitted native tool identity", async t => {
  let executions = 0;
  const f = await fixture(t, {
    actions: applicationActions(async () => { executions++; return { value: 42 }; }),
    context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] }
  });
  await f.conversation.send({ messageId: "foreign", text: "foreign-tool" });
  const result = await f.conversation.wait();
  assert.equal(executions, 0);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(result.error, /does not match an admitted native tool use/);
  assert.deepEqual(result.conversationLog[0].metadata.applicationTools, []);
});

test("OpenCode stops after an uncertain application effect and retains its receipt", async t => {
  let executions = 0;
  const f = await fixture(t, {
    actions: applicationActions(async () => {
      executions++;
      throw Object.assign(new Error("Acknowledgement lost"), { statusCode: 503 });
    }, "command"),
    context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] }
  });
  await f.conversation.send({ messageId: "uncertain", text: "tools" });
  const result = await f.conversation.wait();
  assert.equal(executions, 1);
  assert.equal(result.conversationLog[0].metadata.runtime.status, "failed");
  assert.equal(result.conversationLog[0].metadata.applicationTools.at(-1).status, "unknown");
  assert.match(result.error, /Inspect its target/);
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
});

test("intermediate tool messages cannot finish a turn and cancellation drains an invoked action", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  const f = await fixture(t, {
    actions: applicationActions(async () => { entered.resolve(); return complete.promise; }),
    context: { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] }
  });
  t.after(() => complete.resolve({ value: 42 }));
  await f.conversation.send({ messageId: "cancel-tools", text: "tools" });
  await entered.promise;
  // Several native completion polls see the finished tool-call message.
  const readsBefore = (await f.trace()).filter(row => row.url?.includes("/message")).length;
  while ((await f.trace()).filter(row => row.url?.includes("/message")).length < readsBefore + 3) await delay(5);
  assert.equal((await f.conversation.read()).status, "working");
  let finished = false;
  const stopping = f.conversation.cancel().then(() => { finished = true; });
  // jskit-test: fixed-wait - the window in which the cancel must not finish while the application effect runs
  await delay(50);
  assert.equal(finished, false);
  complete.resolve({ value: 42 });
  await stopping;
  const result = await f.conversation.read();
  assert.equal(result.conversationLog[0].metadata.runtime.status, "cancelled");
  assert.equal(result.conversationLog[0].metadata.applicationTools.at(-1).result.result.result.value, 42);
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
});

test("updated instructions replace the native system lane and survive compaction and process restart", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  await f.conversation.wait();
  const session = (await f.binding()).sessionId;
  await f.conversation.configure({ systemPrompt: "Changed instructions" });
  await f.conversation.send({ messageId: "second", text: "compact" });
  assert.equal((await f.conversation.wait()).conversationLog[1].assistant.text, "Answer: compact");
  assert.equal((await f.trace()).filter(item => item.configuration).length, 1, "prompt updates do not replace this native process");
  assert.equal((await f.trace()).filter(item => item.url?.startsWith(`/api/session/${session}`)).length, 0,
    "the established native selection does not repeat read/model/agent controls");
  await f.first.close();
  const resumed = await f.runtime().open({ id: "conversation" });
  await resumed.send({ messageId: "third", text: "Again" });
  assert.equal((await resumed.wait()).conversationLog.length, 3);
  assert.equal((await f.binding()).sessionId, session);
  assert.deepEqual((await f.trace()).filter(item => item.system).map(item => item.system), [
    ["Fresh instructions"], ["Changed instructions"], ["Changed instructions"]
  ]);
});

test("cancel drains the owned OpenCode process before another native turn", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "waiting", text: "wait" });
  await f.conversation.cancel();
  assert.equal((await f.conversation.wait()).conversationLog[0].metadata.runtime.status, "cancelled");
  assert.equal((await f.binding()).executionId, "");
  await f.conversation.send(input);
  assert.equal((await f.conversation.wait()).conversationLog[1].assistant.text, "Answer: Hello");
});

test("a lost native acknowledgement is inspected by exact message identity without resending", async t => {
  const f = await fixture(t, { limits: lostAdmission });
  await assert.rejects(f.conversation.send({ messageId: "lost-id", text: "lost" }));
  assert.equal((await f.conversation.read()).status, "unconfirmed");
  const receipt = await f.conversation.inspectDelivery({ messageId: "lost-id" });
  assert.equal(receipt.recovered, true);
  assert.equal((await f.conversation.read()).conversationLog[0].metadata.runtime.status, "interrupted");
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
});

test("unavailable or absent native admission remains unknown without replaying the request", async t => {
  for (const options of [{ historyUnavailable: true }, { unobservedInput: true }]) {
    const f = await fixture(t, { ...options, limits: lostAdmission });
    await assert.rejects(f.conversation.send({ messageId: "lost-id", text: "lost" }));
    assert.deepEqual(await f.conversation.inspectDelivery({ messageId: "lost-id" }), {
      status: "unknown", messageId: "lost-id"
    });
    assert.equal((await f.conversation.read()).status, "unconfirmed");
    await assert.rejects(f.conversation.send({ messageId: "retry", text: "Hello" }), /uncertain delivery/);
    assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
  }
});

test("a bound OpenCode message its host proves never arrived is not sent and no longer blocks the next one", async t => {
  for (const admission of ["unknown", "not-admitted"]) {
    const f = await boundMainFixture(t, admission);
    await assert.rejects(f.conversation.send({ messageId: "lost-id", text: "lost" }), /acknowledgement was lost/);
    assert.equal((await f.conversation.read()).status, "unconfirmed");
    if (admission === "unknown") {
      await assert.rejects(f.conversation.inspectDelivery({ messageId: "lost-id" }), { code: "conversation_delivery_uncertain" });
      assert.equal((await f.conversation.read()).status, "unconfirmed");
      await assert.rejects(f.conversation.send({ messageId: "retry", text: "Hello" }), /uncertain delivery/);
      assert.deepEqual(f.dispatched, ["lost-id"]);
      continue;
    }
    const receipt = await f.conversation.inspectDelivery({ messageId: "lost-id" });
    assert.equal(receipt.status, "not-sent");
    assert.equal(receipt.messageId, "lost-id");
    assert.equal((await f.conversation.read()).status, "ready");
    assert.deepEqual(f.dispatched, ["lost-id"], "Inspection never resends the lost prompt");
    await f.conversation.send({ messageId: "retry", text: "Hello" });
    assert.deepEqual(f.dispatched, ["lost-id", "retry"]);
  }
});

test("a bound OpenCode conversation whose host offers no selection operation refuses select and configure, and a replacement needs a briefing", async t => {
  const f = await boundMainFixture(t, "unknown");
  const { segmentId } = await f.conversation.read();
  assert.equal(segmentId, "opencode:ses_bound_main");
  const selectionRequired = { statusCode: 409, code: "conversation_host_selection_required",
    message: "This host requires its authorized assistant selection operation.", messageCode: "assistant.conversation.hostSelectionRequired" };
  await assert.rejects(f.conversation.select({ operationId: "select", expectedSegmentId: segmentId, engine: "opencode",
    configuration: { model: "another" } }), selectionRequired, "select");
  await assert.rejects(f.conversation.configure({ model: "another" }), selectionRequired, "configure");
  for (const briefing of [undefined, "", "   "]) {
    await assert.rejects(f.conversation.replace({ operationId: "replace", expectedSegmentId: segmentId, reason: "renewal",
      ...(briefing === undefined ? {} : { briefing }) }), { statusCode: 400, code: "conversation_replacement_briefing_required",
      message: "Native replacement requires a continuity briefing.", messageCode: "assistant.conversation.replacementBriefingRequired" },
    JSON.stringify(briefing));
  }
  assert.equal((await f.conversation.read()).segmentId, segmentId, "nothing was replaced");
  assert.deepEqual(f.dispatched, []);
});

test("a bound OpenCode replacement accepts only a renewal, without an engine or configuration, and select always refuses", async t => {
  const written = [];
  const f = await boundMainFixture(t, "unknown", { selection: { async write(input) { written.push(input); } } });
  const { segmentId } = await f.conversation.read();
  const invalid = { statusCode: 400, code: "conversation_replacement_request_invalid",
    message: "A host-bound conversation's replacement accepts only the renewal reason, without an engine or configuration.",
    messageCode: "assistant.conversation.hostReplacementRenewalOnly" };
  const operation = { operationId: "replace", expectedSegmentId: segmentId, briefing: "Continue from the saved history." };
  for (const patch of [{ reason: "engine-change" }, { reason: "model-change" }, { reason: "engine-change", engine: "codex" },
    { reason: "renewal", engine: "opencode" }, { reason: "renewal", configuration: { model: "another" } }]) {
    await assert.rejects(f.conversation.replace({ ...operation, ...patch }), invalid, JSON.stringify(patch));
  }
  const selectionRequired = { statusCode: 409, code: "conversation_host_selection_required",
    message: "This host requires its authorized assistant selection operation.", messageCode: "assistant.conversation.hostSelectionRequired" };
  await assert.rejects(f.conversation.select({ operationId: "select", expectedSegmentId: segmentId, engine: "opencode",
    configuration: { model: "another" } }), selectionRequired, "select");
  await assert.rejects(f.conversation.configure({ model: "another" }), selectionRequired, "configure");
  assert.deepEqual(written, [], "the host's selection is never written");
  assert.equal(f.delivery(), undefined, "no delivery state was written");
  assert.equal((await f.conversation.read()).segmentId, segmentId, "nothing was replaced");
  assert.deepEqual(f.dispatched, []);
});

// A host-bound OpenCode Main through the common runtime. The host's prepared
// inspection projects the native observation to `admission`; the stand-in native
// owner keeps the shared runtime's prepared-message seam, finds the prompt absent
// from complete history, and records each dispatch in place of /prompt_async.
async function boundMainFixture(t, admission, host = {}) {
  const storage = createMemoryConversationStorage();
  const transcript = createConversationTranscript({ storage });
  const threadId = "ses_bound_main";
  const dispatched = [];
  let delivery;
  const owner = { turns: new Map(), processes: new Map(), monitors: new Map(),
    readSessionState: async () => ({ ok: true, thread: { id: threadId } }),
    async sendPreparedMessage(prepared) {
      const { messageId, message } = prepared.input;
      dispatched.push(messageId);
      await prepared.input.onPromptSending({ threadId });
      if (messageId === "lost-id") throw new Error("The OpenCode prompt acknowledgement was lost.");
      return prepared.project({ delivered: true, conversationTurn: await transcript.writeConversationUserMessage("main", { messageId, text: message }) });
    },
    inspectPreparedMessage: async prepared => prepared.project({ accepted: false, messages: [] }),
    interruptPreparedTurn: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }) };
  const binding = { sessionId: "main", namespace: "bound-main", engine: "opencode", runtime: { store: {} },
    native: { owner, acquire: async context => ({ key: "bound-main", options: context || {} }), preparation: {
      cleanup: () => ({ sessionId: "main", options: {}, application: {} }),
      interruption: async () => ({}),
      message: async input => ({ key: "bound-main", input, project: value => value }),
      inspection: async input => ({ threadId: input.threadId, inputMessageId: `msg_${input.messageId}`,
        project: observation => ({ ok: true, admission: observation?.accepted ? "accepted" : admission,
          messageId: input.messageId, threadId: input.threadId }) })
    } },
    admission() {}, prepareInput: async input => input,
    read: async () => ({ threadId, configuration: { model: "native" }, turn: { active: false }, delivery }),
    readStream: async () => ({ messages: [] }),
    state: { read: async () => delivery, write: async value => { delivery = structuredClone(value); } },
    transcript: { history: async () => [], readConversationLog: () => transcript.readConversationLog("main"),
      hasMessage: id => transcript.conversationMessageIdExists("main", id),
      writeUserMessage: input => transcript.writeConversationUserMessage("main", input) }, ...host };
  const runtime = createConversationRuntime({ authorize: () => true, host: { conversation: () => binding } });
  t.after(() => runtime.close());
  return { conversation: await runtime.open({ id: "main", context: { actor: { id: "owner" } } }), dispatched, delivery: () => delivery };
}

test("accepted OpenCode output can be recovered after restart without repeating inference", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  const finished = await f.conversation.wait();
  await f.first.close();
  await f.storage.write("conversation", async transaction => {
    const turn = await transaction.readTurn("000001");
    await transaction.updateTurnMetadata(turn.turnId, { runtime: { ...turn.metadata.runtime, status: "running" } });
    await transaction.replaceAssistant(turn.turnId, { ...turn.assistant, text: "Partial reply" });
  });
  const reopened = await f.runtime().open({ id: "conversation" });
  assert.equal((await reopened.inspectDelivery({ messageId: input.messageId })).recovered, true);
  const state = await reopened.read();
  assert.equal(state.conversationLog[0].assistant.text, finished.conversationLog[0].assistant.text);
  assert.equal(state.conversationLog[0].metadata.runtime.status, "interrupted");
  await reopened.inspectDelivery({ messageId: input.messageId });
  assert.deepEqual((await reopened.read()).conversationLog, state.conversationLog);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
});

test("native rejection and an admitted model failure retain different admission outcomes", async t => {
  const f = await fixture(t);
  await assert.rejects(f.conversation.send({ messageId: "bad", text: "rejected" }), /Native request rejected/);
  assert.equal((await f.conversation.read()).status, "ready");
  assert.equal((await f.conversation.inspectDelivery({ messageId: "bad" })).status, "not-sent");
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
  assert.equal((await f.conversation.read()).conversationLog.length, 0);
  await f.conversation.send({ messageId: "failed", text: "failed" });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog.length, 1);
  assert.equal(state.conversationLog[0].metadata.runtime.status, "failed");
  assert.match(state.error, /Model unavailable/);
});

test("OpenCode refuses a different resolved account before dispatch", async t => {
  const f = await fixture(t);
  await f.conversation.send(input);
  await f.conversation.wait();
  f.setKey("another-account");
  await assert.rejects(f.conversation.send({ messageId: "second", text: "Again" }), /another OpenCode account/);
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
  assert.equal((await f.conversation.inspectDelivery({ messageId: "second" })).status, "not-sent");
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 1);
});

test("loss of the event connection fails accepted work and proves process cleanup", async t => {
  const f = await fixture(t);
  await f.conversation.send({ messageId: "disconnect", text: "disconnect" });
  assert.equal((await f.conversation.wait()).conversationLog[0].metadata.runtime.status, "failed");
  assert.equal((await f.binding()).executionId, "");
});

test("event readiness failure does not submit a native message", async t => {
  const f = await fixture(t, { eventWait: true, limits: lostAdmission });
  await assert.rejects(f.conversation.send(input), /admission deadline/);
  assert.equal((await f.conversation.read()).conversationLog.length, 0);
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 0);
});

/**
 * Waits until OpenCode's startup reaches its health check, which the fixture's server never answers with startupWait.
 * A startup that ends first fails with its own outcome: the driver bounds startup by its native health deadline, so the
 * wait ends however slowly the machine starts the process.
 */
async function startupBegun(f, sending) {
  let ended = null;
  sending.then(
    () => { ended = new Error("OpenCode's send finished before its startup health check."); },
    error => { ended = error; }
  );
  while (!(await f.trace().catch(() => [])).some(item => item.url === "/global/health")) {
    if (ended) throw ended;
    await delay(20);
  }
}

test("cancel interrupts OpenCode startup instead of waiting for the native health deadline", async t => {
  const f = await fixture(t, { startupWait: true });
  const sending = f.conversation.send(input);
  sending.catch(() => {});
  await startupBegun(f, sending);
  await f.conversation.cancel();
  // The send ends as the cancel stops the starting server, not with the 30 s native health deadline's
  // assistant_opencode_start_timeout (which this test could not outlast).
  await assert.rejects(sending, { code: "assistant_opencode_start_failed", messageCode: "assistant.conversation.stoppedOnClose",
    message: "Stopped when the application shut down." });
  assert.equal((await f.binding()).executionId, "");
});

test("unconfirmed cleanup blocks replacement until an explicit cleanup retry succeeds", async t => {
  const execution = createLocalConversationExecution();
  let allowStop = false;
  t.after(() => { allowStop = true; });
  const f = await fixture(t, { execution: { start: execution.start, stop: id => allowStop ? execution.stop(id) : { scopeEmpty: false } } });
  t.after(() => execution.close());
  await f.conversation.send({ messageId: "waiting", text: "wait" });
  await assert.rejects(f.conversation.cancel(), /cleanup could not be confirmed/);
  await assert.rejects(f.conversation.send(input), /cleanup could not be confirmed/);
  allowStop = true;
  await f.conversation.cancel();
  await f.conversation.send(input);
  assert.equal((await f.conversation.wait()).conversationLog.at(-1).assistant.text, "Answer: Hello");
});

test("unconfirmed OpenCode startup cleanup stays owned and Stop retries that exact execution", async t => {
  const execution = createLocalConversationExecution();
  let allowStop = false;
  t.after(() => { allowStop = true; });
  const stoppedIds = [];
  const f = await fixture(t, { startupWait: true, execution: { start: execution.start, stop(id, options) {
    stoppedIds.push(id);
    return allowStop ? execution.stop(id, options) : { scopeEmpty: false };
  } } });
  t.after(() => execution.close());
  const sending = f.conversation.send(input);
  sending.catch(() => {});
  await startupBegun(f, sending);
  await assert.rejects(f.conversation.cancel(), /cleanup could not be confirmed/);
  await assert.rejects(sending);
  const saved = await f.binding();
  assert.ok(saved.executionId);
  await assert.rejects(f.conversation.cancel(), /cleanup could not be confirmed/);
  await assert.rejects(f.conversation.send(input), /cleanup could not be confirmed/);
  assert.equal((await f.trace()).filter(row => row.configuration).length, 1);
  allowStop = true;
  await f.conversation.cancel();
  assert.equal((await f.binding()).executionId, "");
  assert.equal((await f.conversation.read()).status, "ready");
  assert.ok(stoppedIds.length >= 3);
  assert.deepEqual([...new Set(stoppedIds)], [saved.executionId]);
});

test("access revoked during connection preparation prevents native dispatch", async t => {
  let allowed = true;
  const f = await fixture(t, { authorize: () => allowed, resolve: async () => {
    allowed = false;
    return { providerId: "test", model: "test-model", apiKey: "test", sdkPackage: "@ai-sdk/openai-compatible" };
  } });
  await assert.rejects(f.conversation.send(input), /not available/);
  assert.equal((await f.trace()).filter(item => item.url?.endsWith("/prompt_async")).length, 0);
});

test("OpenCode common dispatch preserves original local image input and exact conversation directory permission", async t => {
  const localFiles = [
    { attachmentId: "image", fileName: "a b.png", path: "/session/artifacts/a b.png", contentType: "image/png", size: 16, reference: "[Image #1]" },
    { attachmentId: "file", fileName: "data.csv", path: "/session/artifacts/data.csv", contentType: "application/octet-stream", size: 24, reference: "[File #1]" }
  ];
  const attachments = localFiles.map(({ attachmentId, fileName, size, reference }) => ({ attachmentId, fileName, size, reference }));
  const f = await fixture(t, { attachments: { resolve: async () => ({ attachments, localFiles }) } });
  const request = { messageId: "local-files", text: "Inspect [Image #1] and [File #1]", attachmentIds: ["image", "file"] };
  await f.conversation.send({ ...request, localFiles: [{ path: "/etc/passwd" }], attachmentManifest: "forged" });
  const state = await f.conversation.wait();
  assert.equal(state.conversationLog[0].metadata.runtime.status, "complete", state.error);
  assert.equal(state.conversationLog[0].user.text, request.text);
  assert.deepEqual(state.conversationLog[0].user.attachments, attachments);
  assert.doesNotMatch(JSON.stringify(state.conversationLog[0].user), /session\/artifacts|contentType|forged|etc\/passwd/);
  const trace = await f.trace();
  const promptIndex = trace.findIndex(row => row.url?.endsWith("/prompt_async"));
  assert.deepEqual(trace[promptIndex].body.parts, [
    { type: "text", text: 'Inspect [Image #1] and [File #1]\n\nAttached files:\n[Image #1] "a b.png": "/session/artifacts/a b.png"\n[File #1] "data.csv": "/session/artifacts/data.csv"' },
    { type: "file", mime: "image/png", filename: "a b.png", url: "file:///session/artifacts/a%20b.png" }
  ]);
  const sessionId = (await f.binding()).sessionId;
  const permissionIndex = trace.findIndex(row => row.method === "PATCH" && row.url === `/session/${sessionId}`);
  assert.ok(permissionIndex >= 0 && permissionIndex < promptIndex);
  assert.deepEqual(trace[permissionIndex].body.permission, [{ permission: "external_directory", pattern: "/session/artifacts/*", action: "allow" }]);
  assert.equal((await f.conversation.send(request)).duplicate, true);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
  await f.conversation.send({ ...request, messageId: "local-again" });
  await f.conversation.wait();
  assert.equal((await f.trace()).filter(row => row.method === "PATCH" && row.url === `/session/${sessionId}`).length, 1);
});


test("OpenCode provider selection rotates only the incompatible binding and retains canonical history", async t => {
  let model = "test-model";
  const f = await fixture(t, { modelDefinitions: { "other-model": {} }, resolve: async ({ integrationId }) => ({
    providerId: integrationId, model, sdkPackage: "@ai-sdk/openai-compatible",
    modelLimits: { context: 32000, output: 4000 }, apiKey: `key-${integrationId}`
  }) });
  await f.conversation.send(input);
  const before = await f.conversation.wait();
  const original = await f.binding();
  model = "other-model";
  await f.conversation.select({ operationId: "same-provider-model", expectedSegmentId: before.segmentId,
    engine: "opencode", configuration: { ...configuration, model, effort: "low" } });
  assert.deepEqual(await f.binding(), original, "A model change within the same provider retains its native session and account");
  assert.equal((await f.conversation.read()).segmentId, before.segmentId);
  await f.conversation.send({ messageId: "second", text: "Same account" });
  const current = await f.conversation.wait();
  const selection = { operationId: "different-provider", expectedSegmentId: current.segmentId,
    engine: "opencode", configuration: { ...configuration, integrationId: "flash", model, effort: "low" } };
  const selected = await f.conversation.select(selection);
  assert.notEqual(selected.segmentId, current.segmentId);
  const inert = await f.binding();
  assert.notEqual(inert.directory, original.directory);
  assert.equal(inert.sessionId, "");
  assert.equal(inert.accountIdentity, undefined);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 2,
    "Selecting another provider must not run inference");
  assert.deepEqual((await f.conversation.read()).conversationLog, current.conversationLog);
  assert.equal((await f.conversation.select(selection)).duplicate, true);
  await f.conversation.send({ messageId: "third", text: "Continue with Flash" });
  const after = await f.conversation.wait();
  assert.equal(after.id, current.id);
  assert.equal(after.error, "");
  assert.deepEqual(after.conversationLog.slice(0, 2), current.conversationLog);
  const fresh = await f.binding();
  assert.notEqual(fresh.sessionId, original.sessionId);
  assert.notEqual(fresh.accountIdentity, original.accountIdentity);
  const prompts = (await f.trace()).filter(row => row.url?.endsWith("/prompt_async"));
  assert.equal(prompts.length, 3);
  assert.match(prompts[2].body.parts[0].text, /Hello/);
  assert.match(prompts[2].body.parts[0].text, /Same account/);
  assert.match(prompts[2].body.parts[0].text, /Continue with Flash/);
  await f.first.close();
  const reopened = await f.runtime().open({ id: "conversation" });
  assert.equal((await reopened.select(selection)).duplicate, true);
  assert.deepEqual(await f.binding(), { ...fresh, executionId: "", processDirectory: "" });
  assert.deepEqual((await reopened.read()).conversationLog, after.conversationLog);
});

for (const change of ["model", "effort"]) {
  test(`OpenCode selection honors a consumer's fresh native policy for ${change} changes without losing written history`, async t => {
    let model = "test-model";
    const f = await fixture(t, { modelDefinitions: { "other-model": {} }, resolve: async () => ({
      providerId: "test", model, sdkPackage: "@ai-sdk/openai-compatible", apiKey: "same-account"
    }) });
    await f.conversation.send(input);
    const before = await f.conversation.wait();
    const original = await f.binding();
    if (change === "model") model = "other-model";
    const selection = { operationId: `fresh-${change}`, expectedSegmentId: before.segmentId, engine: "opencode",
      configuration: { ...configuration, model, effort: change === "effort" ? "high" : "low" }, retireNative: true };
    await assert.rejects(f.conversation.select({ ...selection, retireNative: "yes" }), { code: "conversation_replacement_request_invalid" });
    assert.deepEqual(await f.binding(), original);
    const selected = await f.conversation.select(selection);
    assert.notEqual(selected.segmentId, before.segmentId);
    const inert = await f.binding();
    assert.notEqual(inert.directory, original.directory);
    assert.equal(inert.sessionId, "");
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1,
      "Changing the selection cannot submit another authored request");
    assert.deepEqual((await f.conversation.read()).conversationLog, before.conversationLog);
    assert.equal((await f.conversation.select(selection)).duplicate, true);
    await f.conversation.send({ messageId: "after-change", text: "Continue our discussion" });
    const after = await f.conversation.wait();
    assert.equal(after.error, "");
    assert.equal(after.id, before.id);
    assert.notEqual((await f.binding()).sessionId, original.sessionId);
    assert.equal((await f.binding()).accountIdentity, original.accountIdentity);
    assert.deepEqual(after.conversationLog[0], before.conversationLog[0]);
    const prompts = (await f.trace()).filter(row => row.url?.endsWith("/prompt_async"));
    assert.equal(prompts.length, 2);
    assert.match(prompts[1].body.parts[0].text, /Hello/);
    assert.match(prompts[1].body.parts[0].text, /Continue our discussion/);
    assert.deepEqual(prompts[1].body.model, { providerID: "test", modelID: model });
    assert.equal(prompts[1].body.variant, change === "effort" ? "high" : "low");
    await f.first.close();
    const reopened = await f.runtime().open({ id: "conversation" });
    assert.equal((await reopened.select(selection)).duplicate, true);
    assert.deepEqual((await reopened.read()).conversationLog, after.conversationLog);
  });
}

test("OpenCode explicit selection recovers an older mismatched configuration without replaying its rejected request", async t => {
  const f = await fixture(t, { resolve: async ({ integrationId }) => ({
    providerId: integrationId, model: "test-model", sdkPackage: "@ai-sdk/openai-compatible",
    modelLimits: { context: 32000, output: 4000 }, apiKey: `key-${integrationId}`
  }) });
  await f.conversation.send(input);
  const original = await f.conversation.wait();
  const oldBinding = await f.binding();
  // Earlier same-engine selection wrote the new configuration but kept this
  // binding. Configure reproduces those exact persisted facts without replacing
  // the original identity guard or running an alternative sender.
  await f.conversation.configure({ integrationId: "flash" });
  await assert.rejects(f.conversation.send({ messageId: "rejected-greeting", text: "Do not replay this greeting" }),
    /another OpenCode account/);
  await f.conversation.wait();
  const rejected = await f.storage.read("conversation", async tx => savedRequest((await tx.readMetadata()).runtime));
  assert.equal(rejected.messageId, "rejected-greeting");
  assert.equal(rejected.attempted, false);
  assert.deepEqual(await f.binding(), { ...oldBinding, executionId: "", processDirectory: "" });
  const restoring = { operationId: "restore-original-provider", expectedSegmentId: original.segmentId,
    engine: "opencode", configuration };
  const restored = await f.conversation.select(restoring);
  const switchToFlash = { operationId: "select-flash-after-restore", expectedSegmentId: restored.segmentId,
    engine: "opencode", configuration: { ...configuration, integrationId: "flash" } };
  await f.conversation.select(switchToFlash);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
  assert.equal((await f.conversation.inspectDelivery({ messageId: rejected.messageId })).status, "not-sent");
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
  await f.conversation.send({ messageId: "new-authored-message", text: "Continue the same conversation" });
  const after = await f.conversation.wait();
  assert.equal(after.id, original.id);
  assert.equal(after.error, "");
  assert.deepEqual(after.conversationLog[0], original.conversationLog[0]);
  const saved = await f.storage.read("conversation", tx => tx.readMetadata());
  assert.deepEqual(saved.runtime.predecessors.find(segment => segment.request?.messageId === rejected.messageId).request, rejected,
    "The original rejected request remains with its predecessor, not a new dispatch");
  const prompts = (await f.trace()).filter(row => row.url?.endsWith("/prompt_async"));
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1].body.parts[0].text, /Do not replay this greeting|rejected-greeting/);
  assert.match(prompts[1].body.parts[0].text, /Hello/);
});

// A re-sent message whose delivery is still unknown in the retained predecessor is refused, never sent again.
const retainedDeliveryRefusal = { status: 409, code: "conversation_delivery_uncertain",
  messageCode: "assistant.conversation.retainedDeliveryUncertain",
  message: "This message has uncertain delivery in a retained conversation. Select that engine and check its receipt before submitting it again." };

test("OpenCode provider selection retains an uncertain predecessor without resending its authored ID", async t => {
  const f = await fixture(t, { unobservedInput: true, limits: lostAdmission, resolve: async ({ integrationId }) => ({
    providerId: integrationId, model: "test-model", sdkPackage: "@ai-sdk/openai-compatible",
    modelLimits: { context: 32000, output: 4000 }, apiKey: `key-${integrationId}`
  }) });
  await assert.rejects(f.conversation.send({ messageId: "unknown-old-id", text: "lost" }));
  const before = await f.conversation.wait();
  const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
  assert.equal(savedRequest(metadata.runtime).attempted, true);
  await f.conversation.select({ operationId: "switch-with-unknown", expectedSegmentId: before.segmentId,
    engine: "opencode", configuration: { ...configuration, integrationId: "flash" } });
  const saved = await f.storage.read("conversation", tx => tx.readMetadata());
  assert.deepEqual(saved.runtime.predecessors.at(-1).request, savedRequest(metadata.runtime));
  assert.deepEqual(await f.conversation.inspectDelivery({ messageId: "unknown-old-id" }), { status: "unknown", messageId: "unknown-old-id" });
  await assert.rejects(f.conversation.send({ messageId: "unknown-old-id", text: "lost" }), retainedDeliveryRefusal);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
});


test("OpenCode fresh native selection retains an uncertain predecessor without resending its authored ID", async t => {
  const f = await fixture(t, { unobservedInput: true, limits: lostAdmission });
  await assert.rejects(f.conversation.send({ messageId: "unknown-old-id", text: "lost" }));
  const before = await f.conversation.wait();
  const metadata = await f.storage.read("conversation", tx => tx.readMetadata());
  assert.equal(savedRequest(metadata.runtime).attempted, true);
  await f.conversation.select({ operationId: "fresh-with-unknown", expectedSegmentId: before.segmentId,
    engine: "opencode", configuration: { ...configuration, effort: "high" }, retireNative: true });
  const saved = await f.storage.read("conversation", tx => tx.readMetadata());
  assert.deepEqual(saved.runtime.predecessors.at(-1).request, savedRequest(metadata.runtime));
  assert.notEqual(saved.runtime.binding.directory, metadata.runtime.binding.directory);
  assert.equal(saved.runtime.binding.sessionId, "");
  await assert.rejects(f.conversation.send({ messageId: "unknown-old-id", text: "lost" }), retainedDeliveryRefusal);
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
});

test("returning to OpenCode restores only a retained binding with the selected integration", async t => {
  const f = await fixture(t, { resolve: async ({ integrationId }) => ({
    providerId: integrationId, model: "test-model", sdkPackage: "@ai-sdk/openai-compatible",
    modelLimits: { context: 32000, output: 4000 }, apiKey: `key-${integrationId}`
  }) });
  await f.conversation.send(input);
  const before = await f.conversation.wait();
  const original = await f.binding();
  const otherEngine = await f.conversation.select({ operationId: "api-between", expectedSegmentId: before.segmentId,
    engine: "api", configuration });
  const selected = await f.conversation.select({ operationId: "return-to-flash", expectedSegmentId: otherEngine.segmentId,
    engine: "opencode", configuration: { ...configuration, integrationId: "flash" } });
  assert.notEqual(selected.segmentId, before.segmentId);
  assert.notEqual((await f.binding()).directory, original.directory);
  assert.equal((await f.binding()).sessionId, "");
  await f.conversation.send({ messageId: "after-api", text: "The same discussion on Flash" });
  const after = await f.conversation.wait();
  assert.equal(after.error, "");
  assert.equal(after.id, before.id);
  assert.deepEqual(after.conversationLog[0], before.conversationLog[0]);
  const flash = await f.binding();
  const apiAgain = await f.conversation.select({ operationId: "api-again", expectedSegmentId: after.segmentId,
    engine: "api", configuration });
  const restored = await f.conversation.select({ operationId: "restore-flash", expectedSegmentId: apiAgain.segmentId,
    engine: "opencode", configuration: { ...configuration, integrationId: "flash" } });
  assert.equal(restored.segmentId, selected.segmentId);
  assert.deepEqual(await f.binding(), { ...flash, executionId: "", processDirectory: "" },
    "Returning to the same integration restores native identity after verified process cleanup");
  assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 2);
});

// Every recovery variant starts from the same answered first turn: one OpenCode server answers it once, its saved
// conversation is kept, and each variant edits a fresh copy of it and reopens it on a runtime of its own.
test("Opencode recovery of an answered turn enforces the final reply limit it reopens with", async t => {
  const limits = { maxFinalReplyCharacters: 13 };
  const f = await fixture(t, { limits });
  await f.conversation.send(input);
  assert.equal((await f.conversation.wait()).conversationLog[0].assistant.text, "Answer: Hello");
  await f.first.close();
  const storageDirectory = path.join(f.directory, "storage");
  const answered = path.join(f.directory, "answered-storage");
  await cp(storageDirectory, answered, { recursive: true });
  /** Reopens the answered conversation, edited by `edit`, with `maxFinalReplyCharacters`; its runtime closes after. */
  async function reopen(t, maxFinalReplyCharacters, edit) {
    await rm(storageDirectory, { recursive: true, force: true });
    await cp(answered, storageDirectory, { recursive: true });
    await f.storage.write("conversation", async tx => edit(tx, await tx.readTurn("000001")));
    limits.maxFinalReplyCharacters = maxFinalReplyCharacters;
    const runtime = f.runtime();
    t.after(() => runtime.close());
    return runtime.open({ id: "conversation" });
  }

  for (const maxFinalReplyCharacters of [13, 12]) {
    await t.test("a recovered reply enforces the configured final limit of " + maxFinalReplyCharacters, async t => {
      const reopened = await reopen(t, maxFinalReplyCharacters, async (tx, turn) => {
        await tx.updateTurnMetadata(turn.turnId, { runtime: { ...turn.metadata.runtime, status: "running" } });
        await tx.replaceAssistant(turn.turnId, { ...turn.assistant, text: "" });
      });
      const receipt = await reopened.inspectDelivery({ messageId: input.messageId });
      assert.equal(receipt.status, "accepted", "A reply rejection must retain the proven user admission");
      assert.equal(receipt.recovered, true);
      const state = await reopened.read();
      const turn = state.conversationLog[0];
      assert.equal(turn.user.text, input.text);
      assert.equal(turn.metadata.runtime.status, maxFinalReplyCharacters === 13 ? "interrupted" : "failed");
      assert.equal(turn.assistant?.text, maxFinalReplyCharacters === 13 ? "Answer: Hello" : "");
      if (maxFinalReplyCharacters === 12) assert.match(state.error, /final reply limit/);
      assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1, "Recovery cannot repeat inference");
    });
  }

  for (const savedStatus of ["cancelled", "failed", "unknown-tool", "interrupted"]) {
    await t.test("an oversized recovery preserves " + savedStatus + " evidence", async t => {
      const reopened = await reopen(t, 11, async (tx, turn) => {
        await tx.replaceAssistant(turn.turnId, { ...turn.assistant, text: "" });
        await tx.updateTurnMetadata(turn.turnId, { runtime: { ...turn.metadata.runtime,
          status: savedStatus === "unknown-tool" ? "interrupted" : savedStatus,
          error: savedStatus === "unknown-tool" ? "" : "Exact prior " + savedStatus + " cause." },
          ...(savedStatus === "unknown-tool" ? { applicationTools: [{ id: "unresolved-tool", status: "unknown" }] } : {}) });
      });
      const receipt = await reopened.inspectDelivery({ messageId: input.messageId });
      assert.equal(receipt.status, "accepted");
      const state = await reopened.read();
      assert.equal(state.conversationLog[0].metadata.runtime.status, ["unknown-tool", "interrupted"].includes(savedStatus) ? "failed" : savedStatus);
      assert.notEqual(state.conversationLog[0].assistant?.text, "Answer: Hello");
      if (savedStatus === "unknown-tool") {
        assert.match(state.error, /application tool has no verified result.*Inspect its target/);
        assert.deepEqual(state.conversationLog[0].metadata.applicationTools, [{ id: "unresolved-tool", status: "unknown" }]);
      } else if (savedStatus === "interrupted") assert.match(state.error, /final reply limit/);
      else assert.equal(state.error, "Exact prior " + savedStatus + " cause.");
      assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    });
  }
});


// Opt-in bound host uses the same native server, registry and Send/monitor owner.
// The original standalone fixture above remains byte-for-byte unchanged.
async function boundToolFixture(t, { runInContext, monitorRunInContext, monitorContext, unstartable = false } = {}) {
  const { createOpenCodeConversationServer, openCodeApplicationToolSchemas } = await import("../src/server/conversation/openCodeProcess.js");
  const { createOpenCodeSharedRuntime } = await import("../src/server/conversation/openCodeRuntime.js");
  const { ensureOpenCodeSession } = await import("../src/server/conversation/openCodeNativeSession.js");
  const { observeOpenCodeEvents } = await import("../src/server/conversation/openCodeTurn.js");
  let owner;
  const handles = [];
  t.after(async () => {
    try { for (const handle of handles) await handle.dispose(); }
    finally { await owner?.stop("bound-fixture-close"); }
  });
  const f = await fixture(t);
  await f.first.close();
  const registryPath = path.join(f.directory, "bound-environments.json");
  owner = createOpenCodeSharedRuntime({ scope: f.directory });
  const connection = await f.driverOptions.connections.resolve({});
  const selected = { modelProviderId: connection.providerId, fingerprint: "bound-account" };
  const environments = new Map();
  async function open(id, execute) {
    const key = path.join(f.directory, id);
    let threadId = "";
    let lastConfiguration;
    const receipts = [];
    const start = async () => ({ connections: [selected], server: await createOpenCodeConversationServer({
      command: unstartable ? path.join(f.directory, "missing-opencode") : f.driverOptions.host.commands.opencode, workdir: f.directory, stateDirectory: f.directory,
      databasePath: path.join(f.directory, "bound-native.json"), sessionEnvironmentRegistry: registryPath,
      connection, env: f.driverOptions.host.env
    }) });
    const driver = createOpenCodeConversationDriver(f.driverOptions);
    const handle = await driver.open({ onFailure() {}, conversation: {
      publish() {}, native: { owner,
        acquire: async context => ({ key, options: context || {}, runInContext }),
        preparation: {
          cleanup: () => ({ sessionId: id, options: {}, application: {
            closeTerminals: async () => ({ ok: true }), beforeRelease: async () => {},
            afterRelease: async () => {}, failure: error => { throw error; }, onRemoved: async () => { environments.delete(key); await owner.writeBindings(registryPath, key, []); }
          } }),
          interruption: async () => ({ key, threadId, async writeRun() {}, failure: error => { throw error; } }),
          async message(input, options) {
            const nativeId = `msg_bound_${input.messageId}`;
            lastConfiguration = options.applicationTools;
            return { key, input: { id: nativeId, threadId, workdir: f.directory }, application: {
              async writeRun() {},
              async prepare() {
                const target = owner.processes.get(key) || await owner.acquire(key, async () => {
                  const shared = await owner.ensure(selected, start);
                  return { key, sessionId: id, workdir: f.directory, upstreamSessionId: threadId, abortController: new AbortController(), server: shared.server };
                });
                const session = { selection: { agentId: "jskit-assistant-actions", modelId: "test-model", modelProviderId: "test" },
                  model: { id: "test-model", providerID: "test" }, workdir: f.directory,
                  invalidIdentity: () => new Error("Missing native identity"), identity: {
                    write: async id => { threadId = id; },
                    publish: async id => {
                      environments.set(key, { upstreamSessionId: id, workdir: f.directory, modelProviderId: "test",
                        conversation: { systemPrompt: "Bound original instructions", nativeTools: false, tools: options.applicationTools } });
                      await owner.writeBindings(registryPath, environments, [...environments.values()]);
                    }
                  } };
                await ensureOpenCodeSession(target, session);
                return { target, session };
              },
              prompt: () => ({ agent: "jskit-assistant-actions", model: { id: "test-model", providerID: "test" },
                prompt: { text: input.message }, beforeDispatch: threadId => input.onPromptSending({ threadId }) }),
              commit: async admitted => { const turn = { turnId: input.messageId, messages: [{ role: "user", messageId: input.messageId, text: input.message }] }; receipts.push({ admitted, turn }); return turn; },
              monitor: {
                runInContext: monitorRunInContext,
                prepare: () => ({ fields: {} }),
                create(target, turn, _metadata, options) { return {
                  observe: (_turn, signal) => observeOpenCodeEvents(target.server.client, target.upstreamSessionId,
                    { signal, abortController: turn.abortController, eventStartedAt: turn.eventStartedAt }),
                  eventReady: options.eventReady, finalResponse: { agent: "jskit-assistant-actions", model: { id: "test-model", providerID: "test" }, recoveryMessageId: `msg_recovery_${nativeId}` },
                  async writeRun() { await monitorContext?.("writeRun"); },
                  async projectMessages() { await monitorContext?.("projectMessages"); return { failure: "", providerApiFailure: false }; },
                  completeResult: (_turn, result) => result.failure,
                  onRetired() { monitorContext?.("onRetired"); }
                }; }
              }
            }, project: value => value };
          }
        }
      }
    } });
    handles.push(handle);
    function send(messageId, message, tools = true, steering = false, { signal = new AbortController().signal, context = {} } = {}) {
      const accepted = Promise.withResolvers(), committed = Promise.withResolvers();
      const command = { input: { messageId, nativeMessage: { messageId, message } }, context,
        signal, deliveryCommitted: committed.promise,
        beforeDispatch: async identity => { assert.equal(identity.threadId, threadId); assert.ok(threadId); },
        accept: async value => { assert.equal(value.conversationTurn.turnId, messageId); accepted.resolve(value); committed.resolve(); },
        ...(tools ? { tools: { schemas: openCodeApplicationToolSchemas, maximumArgumentBytes: 32000,
          execute: async (call, options) => { assert.equal(options.messageId, messageId); return execute(call, options); } } } : {}) };
      const completion = steering ? handle.steer(command) : handle.run(command);
      // As for the runtime, a run that ends without admitting its message ends its delivery: its native server did not
      // start, or its dispatch failed. The admission then fails with the run's own failure instead of never settling.
      completion.then(result => accepted.reject(result?.value?.failure?.error ||
        new Error("The run ended without admitting its message.")), accepted.reject);
      accepted.promise.catch(() => {});
      return { completion, accepted: accepted.promise };
    }
    return { key, handle, send, steer: (messageId, message) => send(messageId, message, true, true), receipts, get threadId() { return threadId; }, get configuration() { return lastConfiguration; } };
  }
  return { ...f, owner, open };
}

// A step only a running send reaches (its tool call entered, its history read) fails with that run's own end when the
// run ends first, as when its native server stops, instead of never settling.
function duringRun(running, step) {
  return Promise.race([step, running.completion.then(result => {
    throw result?.value?.failure?.error || new Error("The run ended before reaching this step.");
  })]);
}

test("opted bound OpenCode reuses native tool identity and authored commit with independent shared peers", async t => {
  const f = await boundToolFixture(t);
  const calls = [];
  const a = await f.open("main-a", async (call, options) => { calls.push({ call, messageId: options.messageId }); return { result: { result: { value: 42 } } }; });
  const b = await f.open("main-b", async () => assert.fail("A peer must not receive another session's tools"));
  const peer = b.send("peer-wait", "wait", false);
  await peer.accepted;
  const first = a.send("original-words", "tools");
  await first.accepted;
  await first.completion;
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(value => value.messageId), ["original-words", "original-words", "original-words"]);
  assert.deepEqual(calls.map(value => value.call.name), ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"]);
  assert.equal(a.receipts.length, 1);
  assert.equal(a.receipts[0].turn.messages[0].text, "tools");
  assert.notEqual(a.threadId, b.threadId);
  assert.equal(f.owner.processes.size, 2);
  assert.equal(f.owner.turns.get(b.key).active, true);
  await assert.rejects(fetch(a.configuration.url, { method: "POST" }));
  await b.handle.cancel();
  await peer.completion;
  assert.equal((await f.trace()).filter(value => value.configuration).length, 1);
});

test("opted bound OpenCode refuses foreign and retired tool callbacks without interrupting the current owner", async t => {
  const f = await boundToolFixture(t);
  let calls = 0;
  const main = await f.open("main", async () => { calls++; return {}; });
  const active = main.send("active-words", "wait");
  await active.accepted;
  const configuration = main.configuration;
  async function invoke(patch) {
    const response = await fetch(configuration.url, { method: "POST", headers: {
      authorization: `Bearer ${configuration.token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: main.threadId, messageId: "retired-assistant", id: "retired-call", name: "assistant_action_execute", input: {}, ...patch }) });
    assert.equal(response.status, 400);
  }
  await invoke({ sessionId: "foreign-session" });
  await invoke({});
  assert.equal(calls, 0);
  assert.equal(f.owner.turns.get(main.key).active, true);
  assert.equal(f.owner.turns.get(main.key).abortController.signal.aborted, false);
  await main.handle.cancel({ context: { actor: { id: "kim", displayName: "Kim Ito" } } });
  await active.completion;
  // OpenCode's turn record, which its host saves, says the shared stop: who stopped it, from the Stop's context, and when.
  const stopped = f.owner.turns.get(main.key);
  assert.deepEqual([stopped.error, stopped.stopped?.by, stopped.stopped?.name], ["Stopped by Kim Ito.", "person", "Kim Ito"]);
});


// The runtime ends a turn it runs by aborting the command: a stop's reason (its time limit) says that stop on OpenCode's
// own turn record, and a reason that is no stop (a failure) records that failure, with no one's stop, never the
// command's person.
test("opted bound OpenCode records the time limit's stop, and a failure as that failure, on its own turn record", async t => {
  const f = await boundToolFixture(t);
  const person = { actor: { id: "kim", displayName: "Kim Ito" } };
  const limit = { message: "The conversation request exceeded its time limit.", stopped: { by: "timeLimit", at: new Date().toISOString() } };
  for (const [name, reason, expected] of [
    ["limited", Object.assign(new Error(limit.message), { stopped: limit.stopped }), [limit.message, "timeLimit"]],
    ["failed", new Error("An application effect failed."), ["An application effect failed.", undefined]]
  ]) {
    const main = await f.open(name, async () => ({}));
    const abort = new AbortController();
    const running = main.send(`${name}-words`, "wait", true, false, { signal: abort.signal, context: person });
    await running.accepted;
    abort.abort(reason);
    await running.completion.catch(() => {});
    const turn = f.owner.turns.get(main.key);
    assert.deepEqual([turn.error, turn.stopped?.by], expected, `${name}: OpenCode's turn record`);
  }
});

test("opted bound OpenCode owned tool failure stops its native turn and preserves the shared peer", async t => {
  const f = await boundToolFixture(t);
  const main = await f.open("failed-main", async () => { throw new Error("Owned application effect failed"); });
  const peer = await f.open("healthy-peer", async () => assert.fail("Foreign effect"));
  const waiting = peer.send("peer-active", "wait", false);
  await waiting.accepted;
  const failing = main.send("failed-effect", "tools");
  await failing.accepted;
  await assert.rejects(failing.completion, /Owned application effect failed/);
  assert.equal(f.owner.turns.get(main.key).active, false);
  assert.equal(f.owner.turns.get(peer.key).active, true);
  assert.equal(f.owner.turns.get(peer.key).abortController.signal.aborted, false);
  assert.equal(f.owner.processes.size, 2);
  await peer.handle.cancel();
  await waiting.completion;
});

// A host can refuse to start the native server (here its executable is missing; under a host's task limit, its spawn
// fails with EAGAIN). The send ends with that start failure at once and its admission fails with it, never waits.
test("opted bound OpenCode send whose native server cannot start ends with that failure instead of awaiting admission", async t => {
  const f = await boundToolFixture(t, { unstartable: true });
  const main = await f.open("unstartable-main", async () => assert.fail("No native server ran this effect"));
  const running = main.send("unstartable-words", "wait");
  await assert.rejects(running.accepted, /Could not start .*missing-opencode/);
  const { value } = await running.completion;
  assert.match(value.failure.error.message, /Could not start .*missing-opencode/);
  assert.equal(value.failure.attempted, false);
  const turn = f.owner.turns.get(main.key);
  assert.deepEqual([turn.active, turn.state], [false, "failed"]);
  assert.equal(main.receipts.length, 0);
});

test("opted bound OpenCode Stop drains its invoked application action through the original native owner", async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  // Before the fixture's own cleanup, which drains this action: a failed assertion must not leave it running.
  t.after(() => complete.resolve({}));
  const f = await boundToolFixture(t);
  const main = await f.open("draining-main", async (_call, options) => {
    entered.resolve(options.signal);
    return complete.promise;
  });
  const running = main.send("drain-effect", "tools");
  await running.accepted;
  const signal = await duringRun(running, entered.promise);
  let stopped = false;
  const stopping = main.handle.cancel().then(() => { stopped = true; });
  // The Stop aborts the running action's signal; a Stop that ended first, without that abort, fails below.
  await Promise.race([new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })), stopping]);
  assert.equal(signal.aborted, true);
  // jskit-test: fixed-wait - the window in which the Stop must not finish while the application effect runs
  await delay(50);
  assert.equal(stopped, false);
  complete.resolve({});
  await stopping;
  await running.completion;
  assert.equal(f.owner.turns.get(main.key).active, false);
  await assert.rejects(fetch(main.configuration.url, { method: "POST" }));
});


async function boundNativeToolRequest(f, main) {
  const target = f.owner.processes.get(main.key);
  const messages = (await target.server.client.messages(main.threadId)).data;
  const message = messages.find(row => row.type === "assistant" && row.content.some(part => part.type === "tool"));
  assert.ok(message, "The callback must match an actual retained native assistant tool row");
  const tool = message.content.find(part => part.type === "tool");
  return { target, invoke: () => fetch(main.configuration.url, { method: "POST", headers: {
    authorization: `Bearer ${main.configuration.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: main.threadId, messageId: message.id, id: tool.callID,
      name: tool.tool, input: tool.state.input }) }) };
}

test("opted bound OpenCode refuses an old input callback held across steering in the same active native turn", async t => {
  const f = await boundToolFixture(t);
  const effectEntered = Promise.withResolvers(), effectComplete = Promise.withResolvers();
  const readEntered = Promise.withResolvers(), readComplete = Promise.withResolvers();
  let calls = 0;
  const main = await f.open("steered-main", async () => { if (++calls === 1) { effectEntered.resolve(); return effectComplete.promise; } return {}; });
  const peer = await f.open("steered-peer", async () => assert.fail("Foreign effect"));
  const waiting = peer.send("peer-active", "wait", false);
  await waiting.accepted;
  const running = main.send("input-a", "tools");
  await running.accepted;
  await duringRun(running, effectEntered.promise);
  const originalTurn = f.owner.turns.get(main.key);
  const { target, invoke } = await boundNativeToolRequest(f, main);
  const messages = target.server.client.messages;
  let held = false;
  try {
    target.server = { ...target.server, client: { ...target.server.client, async messages(...args) {
      const result = await messages(...args);
      if (args[1]?.limit === 100 && args[1].order === undefined && !held) {
        held = true; readEntered.resolve(); await readComplete.promise;
      }
      return result;
    } } };
    const callback = invoke();
    await duringRun(running, readEntered.promise);
    const steered = main.steer("input-b", "wait");
    await steered.accepted;
    await steered.completion;
    assert.equal(f.owner.turns.get(main.key), originalTurn);
    assert.equal(f.owner.processes.get(main.key), target);
    assert.equal(originalTurn.inputMessageId, "msg_bound_input-b");
    readComplete.resolve();
    const response = await callback;
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /retired native turn/);
    assert.equal(calls, 1, "A stale callback must not reach the common executor");
    assert.equal(originalTurn.active, true);
    assert.equal(originalTurn.abortController.signal.aborted, false);
    assert.equal(f.owner.turns.get(peer.key).abortController.signal.aborted, false);
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/abort")).length, 0);
  } finally {
    readComplete.resolve(); effectComplete.resolve({});
    await main.handle.cancel(); await running.completion;
    await peer.handle.cancel(); await waiting.completion;
  }
});

test("opted bound OpenCode does not abort newer same-turn input when an already invoked old effect fails", async t => {
  const f = await boundToolFixture(t);
  const firstEntered = Promise.withResolvers(), firstComplete = Promise.withResolvers();
  const secondEntered = Promise.withResolvers(), secondComplete = Promise.withResolvers();
  let calls = 0;
  const main = await f.open("effect-steered-main", async (_call, options) => {
    assert.equal(options.messageId, "input-a");
    if (++calls === 1) { firstEntered.resolve(); return firstComplete.promise; }
    secondEntered.resolve(); return secondComplete.promise;
  });
  const peer = await f.open("effect-steered-peer", async () => assert.fail("Foreign effect"));
  const waiting = peer.send("peer-active", "wait", false);
  await waiting.accepted;
  const running = main.send("input-a", "tools");
  await running.accepted;
  await duringRun(running, firstEntered.promise);
  const originalTurn = f.owner.turns.get(main.key);
  const { target, invoke } = await boundNativeToolRequest(f, main);
  try {
    const callback = invoke();
    await duringRun(running, secondEntered.promise);
    const steered = main.steer("input-b", "wait");
    await steered.accepted;
    await steered.completion;
    assert.equal(f.owner.turns.get(main.key), originalTurn);
    assert.equal(f.owner.processes.get(main.key), target);
    assert.equal(originalTurn.inputMessageId, "msg_bound_input-b");
    secondComplete.reject(new Error("Old invoked effect failed after newer accepted input"));
    const response = await callback;
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Old invoked effect failed/);
    assert.equal(calls, 2);
    assert.equal(originalTurn.active, true);
    assert.equal(originalTurn.abortController.signal.aborted, false);
    assert.equal(f.owner.turns.get(peer.key).abortController.signal.aborted, false);
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/abort")).length, 0);
  } finally {
    secondComplete.resolve({}); firstComplete.resolve({});
    await main.handle.cancel(); await running.completion;
    await peer.handle.cancel(); await waiting.completion;
  }
});

// Observe the original standalone HTTP/plugin fixture and its canonical writer.
// Completed rows always come from the native prompt handler, never a seeded turn.
const completedOpenCodeValue = { kind: "tool", text: "Checking.", toolName: "numbers_read", arguments: "{}" };
const completedOpenCodeSchema = { type: "object", additionalProperties: false,
  required: ["kind", "text", "toolName", "arguments"],
  properties: { kind: { type: "string", enum: ["reply", "tool"] }, text: { type: "string", maxLength: 64 },
    toolName: { type: "string", maxLength: 64 }, arguments: { type: "string", maxLength: 64 } } };
async function completedOpenCodeFixture(t, options = {}) {
  const context = { actor: { id: "owner" }, surface: "app", permissions: ["numbers.read"] };
  let effects = 0;
  let accountResolutions = 0;
  const appendedRows = [];
  const actions = applicationActions(async () => { effects++; return { value: 42 }; });
  const f = await fixture(t, { ...options, context, actions,
    assistantResponses: options.assistantResponses || [{ text: JSON.stringify(completedOpenCodeValue) }],
    configuration: { ...configuration, outputSchema: completedOpenCodeSchema, ...options.configuration } });
  await f.first.close();
  const storage = { ...f.storage,
    write: (id, callback) => f.storage.write(id, transaction => callback({ ...transaction,
      async appendMessage(turnId, message) {
        await transaction.appendMessage(turnId, message);
        if (message.role === "system" && message.origin === "application") {
          appendedRows.push(structuredClone(await transaction.readTurn(turnId)));
        }
      }
    })) };
  let runtime;
  let conversation;
  async function close() {
    if (runtime) { await runtime.close(); runtime = null; }
  }
  async function reopen() {
    await close();
    runtime = createConversationRuntime({ engine: "opencode", storage, actions, authorize: () => true,
      completedEnvelope: true, ...f.driverOptions,
      connections: { resolve: async input => { accountResolutions++; return f.driverOptions.connections.resolve(input); } } });
    try { conversation = await runtime.open({ id: "conversation", context }); }
    catch (error) { await close(); throw error; }
    return conversation;
  }
  await reopen();
  const controller = new AbortController();
  return { ...f, context, controller, appendedRows, actions, close, reopen,
    effects: () => effects, accountResolutions: () => accountResolutions,
    get conversation() { return conversation; },
    async complete(messageId = "completed-opencode-response") {
      const receipt = await conversation.wake({ messageId, text: "Read a number" });
      const state = await conversation.wait();
      const turn = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
      assert.equal(turn.metadata.runtime.status, "complete", state.error);
      assert.equal(turn.metadata.runtime.completedEnvelope, true);
      assert.equal(turn.assistant.text, JSON.stringify(completedOpenCodeValue));
      return { messageId, turnId: receipt.turnId };
    },
    prepare: receipt => conversation.prepareCompletedResponse(receipt, { signal: controller.signal }) };
}
const executeCompletedOpenCode = (prepared, argumentsText = "{}") => prepared.tools.execute({
  id: prepared.toolCallId, name: "numbers_read", arguments: argumentsText
});

test("completed OpenCode canonical admission preserves its trusted marker and actual native association", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    assert.equal(f.appendedRows.length, 1);
    const admitted = f.appendedRows[0];
    assert.equal(admitted.turnId, receipt.turnId);
    assert.equal(admitted.system.messageId, receipt.messageId);
    assert.equal(admitted.system.origin, "application");
    assert.equal(admitted.user, null);
    assert.equal(admitted.metadata.runtime.completedEnvelope, true);
    assert.equal(admitted.metadata.runtime.status, "running");
    const canonical = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(canonical.system.messageId, admitted.system.messageId);
    assert.equal(canonical.metadata.runtime.segmentId, admitted.metadata.runtime.segmentId);
    assert.equal(canonical.metadata.runtime.engine, "opencode");
    assert.equal(canonical.metadata.runtime.status, "complete");
    assert.equal(canonical.metadata.runtime.completedEnvelope, true);
    const binding = await f.binding();
    assert.match(binding.sessionId, /^ses_/);
    assert.equal(typeof binding.accountIdentity, "string");
    assert.ok(binding.accountIdentity);
    const trace = await f.trace();
    const prompts = trace.filter(row => row.url?.endsWith("/prompt_async"));
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].url, `/session/${binding.sessionId}/prompt_async`);
    assert.equal(prompts[0].body.agent, "jskit-assistant");
    assert.equal(prompts[0].body.model.modelID, "test-model");
    assert.match(prompts[0].body.parts[0].text, /Return only one JSON value matching this JSON Schema/);
    const sessions = JSON.parse(await readFile(binding.databasePath, "utf8"));
    const native = sessions.find(row => row.id === binding.sessionId);
    assert.ok(native);
    const authored = native.messages.find(row => row.info.role === "user" && row.info.id === prompts[0].body.messageID);
    assert.ok(authored, "The native owner recorded the actual admitted prompt ID");
    const answer = native.messages.find(row => row.info.role === "assistant" && row.info.parentID === authored.info.id);
    assert.ok(answer);
    assert.equal(answer.info.finish, "stop");
    assert.equal(answer.parts[0].text, JSON.stringify(completedOpenCodeValue));
    assert.equal(canonical.assistant.messageId, `${receipt.turnId}:${answer.info.id}:assistant`);
    const prepared = await f.prepare(receipt);
    assert.equal(prepared.text, canonical.assistant.text);
    assert.equal(prepared.toolCallId, `${receipt.messageId}:operation`);
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.url === "/api/session").length, 1);
  } finally { await f.close(); }
});

test("preparing a completed OpenCode response reads as many turns with many later turns as with a few", async t => {
  const reads = [];
  for (const later of [5, 200]) {
    const measured = measuredConversationStorage({});
    const f = await completedOpenCodeFixture(t, { storage: measured.storage });
    try {
      const receipt = await f.complete();
      // Plain turns saved after the receipt, as a chat that went on talking leaves them.
      await measured.storage.write("conversation", async transaction => {
        for (let index = 0; index < later; index += 1) {
          await transaction.appendMessage(await transaction.nextTurnId(), { role: "user", text: `Later ${index}`,
            messageId: `later-${index}`, at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() });
        }
      });
      measured.reset();
      await f.prepare(receipt);
      reads.push(measured.counted.reads);
    } finally { await f.close(); }
  }
  assert.equal(reads[1], reads[0], `turn reads with 5 and 200 later turns: ${reads.join(" and ")}`);
});

test("completed OpenCode prepared handles and reopen retain one durable effect without native replay", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    const originalBinding = await f.binding();
    const readsBefore = (await f.trace()).filter(row => row.url?.includes("/message")).length;
    const one = await f.prepare(receipt), two = await f.prepare(receipt);
    assert.equal(one.text, JSON.stringify(completedOpenCodeValue));
    assert.equal(one.toolCallId, `${receipt.messageId}:operation`);
    assert.equal(two.toolCallId, one.toolCallId);
    const [first, second] = await Promise.all([executeCompletedOpenCode(one), executeCompletedOpenCode(two)]);
    assert.equal(first.ok, true);
    assert.deepEqual(second, first);
    assert.equal(f.effects(), 1);
    await assert.rejects(executeCompletedOpenCode(two, '{"changed":true}'), /different arguments/);
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(saved.metadata.applicationTools.length, 1);
    assert.equal(saved.metadata.applicationTools[0].id, one.toolCallId);
    assert.equal(saved.metadata.applicationTools[0].status, "complete");
    await f.reopen();
    assert.deepEqual(await executeCompletedOpenCode(await f.prepare(receipt)), first);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), saved);
    const restored = await f.binding();
    for (const key of ["sessionId", "accountIdentity", "workdir", "directory", "databasePath", "runtimeDirectory"]) {
      assert.equal(restored[key], originalBinding[key]);
    }
    assert.equal(f.effects(), 1);
    const trace = await f.trace();
    assert.ok(trace.filter(row => row.url?.includes("/message")).length >= readsBefore + 4,
      "Both prepared handles and the cold owner inspect the real native input history");
    assert.equal(trace.filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
  } finally { await f.close(); }
});

test("completed OpenCode cached bindings cannot mask missing or changed persisted native fingerprints", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    const prepared = await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    for (const missing of [true, false]) {
      const changed = structuredClone(before);
      if (missing) delete changed.runtime.binding.accountIdentity;
      else changed.runtime.binding.accountIdentity = "different-persisted-fixture-identity";
      await f.storage.write("conversation", tx => tx.writeMetadata(changed));
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(f.prepare(receipt), missing ? /no saved account fingerprint/ : /different account binding/);
          await assert.rejects(executeCompletedOpenCode(prepared), /identity changed|no saved account fingerprint|different account binding/);
          assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), changed);
        }
      } finally { await f.storage.write("conversation", tx => tx.writeMetadata(before)); }
    }
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    assert.equal((await f.trace()).filter(row => row.url === "/api/session").length, 1);
  } finally { await f.close(); }
});

test("completed OpenCode freshly resolved accounts cannot inherit cached completion authority", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    const prepared = await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const resolutions = f.accountResolutions();
    f.setKey("changed-opencode-fixture-account");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(f.prepare(receipt), /different account binding/);
        await assert.rejects(executeCompletedOpenCode(prepared), /different account binding/);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), before);
      }
      assert.ok(f.accountResolutions() >= resolutions + 4, "Every preparation and effect checks the original fresh connection resolver");
      assert.equal(f.effects(), 0);
      assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
      assert.equal((await f.trace()).filter(row => row.url === "/api/session").length, 1);
    } finally { f.setKey("test-key"); }
  } finally { await f.close(); }
});

test("completed OpenCode requires its actual admitted native input on cold inspection", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    await f.prepare(receipt);
    const canonical = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    const binding = await f.binding();
    const prompt = (await f.trace()).find(row => row.url?.endsWith("/prompt_async"));
    await f.close();
    const nativeSource = await readFile(binding.databasePath, "utf8");
    const sessions = JSON.parse(nativeSource);
    const session = sessions.find(row => row.id === binding.sessionId);
    const accepted = session.messages.filter(row => row.info.role === "user" && row.info.id === prompt.body.messageID);
    assert.equal(accepted.length, 1, "Remove only evidence that the original native prompt handler actually wrote");
    session.messages = session.messages.filter(row => row !== accepted[0]);
    await writeFile(binding.databasePath, JSON.stringify(sessions));
    try {
      const readsBefore = (await f.trace()).filter(row => row.url?.includes("/message")).length;
      // If the original cold owner refuses before inspection, keep that real
      // failure visible; do not seed or replace a native/canonical completion.
      await f.reopen();
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(f.prepare(receipt), /could not verify this response association/);
      }
      assert.ok((await f.trace()).filter(row => row.url?.includes("/message")).length >= readsBefore + 2);
      assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), canonical);
      assert.equal(f.effects(), 0);
      assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
      assert.equal((await f.trace()).filter(row => row.url === "/api/session").length, 1);
    } finally { await f.close(); await writeFile(binding.databasePath, nativeSource); }
  } finally { await f.close(); }
});

test("completed OpenCode response custody refuses foreign native conversation and host scope before effects", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    const prepared = await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const canonical = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    for (const [key, value] of [
      ["sessionId", "ses_foreign_fixture_session"], ["workdir", "/different-fixture-workdir"],
      ["directory", "/different-fixture-directory"], ["databasePath", "/different-fixture-history"],
      ["runtimeDirectory", "/different-fixture-runtime"]
    ]) {
      const changed = structuredClone(before);
      changed.runtime.binding[key] = value;
      await f.storage.write("conversation", tx => tx.writeMetadata(changed));
      try {
        await assert.rejects(f.prepare(receipt), /different native conversation or host scope/);
        await assert.rejects(executeCompletedOpenCode(prepared), /identity changed|different native conversation or host scope/);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), changed);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), canonical);
      } finally { await f.storage.write("conversation", tx => tx.writeMetadata(before)); }
    }
    assert.equal(f.effects(), 0);
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    assert.equal((await f.trace()).filter(row => row.url === "/api/session").length, 1);
  } finally { await f.close(); }
});

test("completed OpenCode caller markers preserve ordinary native discovery without completion authority", async t => {
  const f = await completedOpenCodeFixture(t, { assistantResponses: [], configuration: { outputSchema: undefined } });
  try {
    const receipt = await f.conversation.send({ messageId: "ordinary-opencode", text: "tools", data: { completedEnvelope: true } });
    const state = await f.conversation.wait();
    const turn = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(turn.metadata.runtime.status, "complete", state.error);
    assert.equal(turn.metadata.runtime.completedEnvelope, undefined);
    assert.equal(f.effects(), 0, "Caller data is not a completed-envelope effect authorization");
    const initialTrace = await f.trace();
    const ordinaryPrompt = initialTrace.find(row => row.url?.endsWith("/prompt_async"));
    assert.equal(ordinaryPrompt.body.agent, "jskit-assistant-actions");
    assert.match(ordinaryPrompt.body.parts[0].text, /\[Application data\]/);
    assert.deepEqual(initialTrace[0].configuration.agent[ordinaryPrompt.body.agent].permission, {
      "*": "ask", assistant_action_search: "allow", assistant_action_contract: "allow", assistant_action_execute: "allow",
      doom_loop: "deny"
    });
    await assert.rejects(f.prepare({ messageId: "ordinary-opencode", turnId: receipt.turnId }), /no current verified receipt/);
    // The original native fixture invokes discovery only for exact plain tools.
    const toolReceipt = await f.conversation.send({ messageId: "ordinary-opencode-tools", text: "tools" });
    const toolsState = await f.conversation.wait();
    const toolsTurn = await f.storage.read("conversation", tx => tx.readTurn(toolReceipt.turnId));
    assert.equal(toolsTurn.metadata.runtime.status, "complete", toolsState.error);
    assert.equal(toolsTurn.metadata.runtime.completedEnvelope, undefined);
    assert.equal(toolsTurn.metadata.applicationTools.length, 3);
    assert.equal(f.effects(), 1);
    assert.equal(JSON.parse(toolsTurn.assistant.text).result.result.value, 42);
    await assert.rejects(f.prepare({ messageId: "ordinary-opencode-tools", turnId: toolReceipt.turnId }), /no current verified receipt/);
    const trace = await f.trace();
    const prompts = trace.filter(row => row.url?.endsWith("/prompt_async"));
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].body.parts[0].text, "tools");
    assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
  } finally { await f.close(); }
});


test("completed OpenCode prepared reply preserves native receipt and publishes one plain final across reopen", async t => {
  const value = { kind: "reply", text: "  Verified OpenCode reply.  ", toolName: "", arguments: "" };
  const f = await completedOpenCodeFixture(t, { assistantResponses: [{ text: JSON.stringify(value) }] });
  try {
    const { createConversationTranscript } = await import("../src/server/conversation/transcript.js");
    const transcript = createConversationTranscript({ storage: f.storage });
    const plain = await transcript.writeConversationUserMessage("conversation", {
      messageId: "opencode-product-user", text: "Actual product request", data: { original: true }
    });
    const receipt = await f.conversation.wake({ messageId: "opencode-internal-reply", text: "Give a reply" },
      { excludedMessageIds: [plain.user.messageId] });
    const state = await f.conversation.wait();
    assert.equal(state.status, "ready", state.error);
    const raw = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(raw.metadata.runtime.status, "complete");
    assert.equal(raw.metadata.runtime.completedEnvelope, true);
    assert.equal(raw.assistant.text, JSON.stringify(value));
    const binding = await f.binding();
    const nativeBefore = JSON.parse(await readFile(binding.databasePath, "utf8")).find(row => row.id === binding.sessionId);
    const prompt = (await f.trace()).find(row => row.url?.endsWith("/prompt_async"));
    const authored = nativeBefore.messages.find(row => row.info.role === "user" && row.info.id === prompt.body.messageID);
    assert.ok(authored);
    const answer = nativeBefore.messages.find(row => row.info.role === "assistant" && row.info.parentID === authored.info.id);
    assert.ok(answer);
    assert.equal(answer.info.finish, "stop");
    assert.equal(answer.parts[0].text, JSON.stringify(value));
    assert.equal(raw.assistant.messageId, `${receipt.turnId}:${answer.info.id}:assistant`);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const first = await f.prepare(receipt), second = await f.prepare(receipt);
    const [one, two] = await Promise.all([first.publishReply({ turnId: plain.turnId }), second.publishReply({ turnId: plain.turnId })]);
    assert.deepEqual(two, one);
    assert.equal(one.assistant.text, "Verified OpenCode reply.");
    assert.deepEqual(one.user, plain.user);
    assert.equal(one.metadata?.runtime?.engine, undefined);
    const { conversationMessageIdentity, conversationMessageVersion } = await import("../src/server/conversation/continuity.js");
    const assistantIdentity = conversationMessageIdentity(plain.turnId, one.assistant);
    const after = await f.storage.read("conversation", tx => tx.readMetadata());
    assert.deepEqual(savedSeen(after.runtime), { ...savedSeen(before.runtime),
      [assistantIdentity]: conversationMessageVersion(one.assistant, { includeData: true }) });
    const savedRaw = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.deepEqual(savedRaw, { ...raw, metadata: { ...raw.metadata,
      runtime: { ...raw.metadata.runtime, publishedReplyTurnId: plain.turnId } } });
    await f.reopen();
    assert.deepEqual(await (await f.prepare(receipt)).publishReply({ turnId: plain.turnId }), one);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), savedRaw);
    assert.deepEqual(savedSeen((await f.storage.read("conversation", tx => tx.readMetadata())).runtime), savedSeen(after.runtime));
    const restored = await f.binding();
    for (const key of ["sessionId", "accountIdentity", "workdir", "directory", "databasePath", "runtimeDirectory"]) {
      assert.equal(restored[key], binding[key]);
    }
    assert.deepEqual(JSON.parse(await readFile(restored.databasePath, "utf8")).find(row => row.id === restored.sessionId).messages,
      nativeBefore.messages, "Publication and cold replay preserve the actual native input/answer identities and history");
    assert.deepEqual((await f.conversation.read()).conversationLog.map(turn => turn.assistant?.text), ["Verified OpenCode reply."]);
    const trace = await f.trace();
    assert.equal(trace.filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
    assert.equal(f.effects(), 0);
  } finally { await f.close(); }
});

test("a completed OpenCode response refuses a malformed receipt or reply target, a used or changed target and another operation", async t => {
  const value = { kind: "reply", text: "Verified OpenCode reply.", toolName: "", arguments: "" };
  const f = await completedOpenCodeFixture(t, { assistantResponses: [{ text: JSON.stringify(value) }] });
  try {
    const transcript = createConversationTranscript({ storage: f.storage });
    const plain = await transcript.writeConversationUserMessage("conversation", { messageId: "plain-request", text: "A product request" });
    const other = await transcript.writeConversationUserMessage("conversation", { messageId: "other-request", text: "Another request" });
    const answered = await transcript.writeConversationUserMessage("conversation", { messageId: "answered-request", text: "Already answered" });
    await transcript.writeConversationAssistantMessage("conversation", { messageId: "answered-reply", text: "An earlier answer" });
    const receipt = await f.conversation.wake({ messageId: "internal-reply", text: "Give a reply" },
      { excludedMessageIds: ["plain-request", "other-request", "answered-request"] });
    const state = await f.conversation.wait();
    assert.equal(state.status, "ready", state.error);
    const signal = f.controller.signal;
    const malformed = { name: "TypeError", message: "Completed responses require their exact receipt and the application worker signal." };
    await assert.rejects(f.conversation.prepareCompletedResponse(receipt, {}), malformed);
    await assert.rejects(f.conversation.prepareCompletedResponse({ ...receipt, messageId: "" }, { signal }), malformed);
    await assert.rejects(f.conversation.prepareCompletedResponse({ ...receipt, turnId: 7 }, { signal }), malformed);
    await assert.rejects(f.conversation.prepareCompletedResponse({ ...receipt, messageId: "m".repeat(247) }, { signal }),
      { name: "TypeError", message: "The completed response call identity exceeds its limit." });
    const prepared = await f.prepare(receipt);
    for (const input of [null, [plain.turnId], { turnId: plain.turnId, text: "Another text" }, { turnId: "" }, { turnId: ` ${plain.turnId}` },
      { turnId: "t".repeat(129) }]) {
      await assert.rejects(prepared.publishReply(input), { name: "TypeError", message: "Reply publication requires only its exact existing plain turn id." },
        JSON.stringify(input));
    }
    const noTarget = { status: 409, code: "conversation_completed_reply_no_target", messageCode: "assistant.conversation.completedReplyNoTarget",
      message: "The completed reply has no current plain authored target." };
    await assert.rejects(prepared.publishReply({ turnId: receipt.turnId }), noTarget, "the completed response's own turn");
    await assert.rejects(prepared.publishReply({ turnId: "999999" }), noTarget, "a turn that does not exist");
    await assert.rejects(prepared.publishReply({ turnId: answered.turnId }), { status: 409, code: "conversation_reply_target_used",
      messageCode: "assistant.conversation.replyTargetUsed", message: "This plain reply target already has unassociated content or consumption." });
    assert.equal((await prepared.publishReply({ turnId: plain.turnId })).assistant.text, "Verified OpenCode reply.");
    await assert.rejects(prepared.publishReply({ turnId: other.turnId }), { status: 409, code: "conversation_published_reply_changed",
      messageCode: "assistant.conversation.publishedReplyChanged", message: "The published reply target or text changed." });
    assert.equal((await f.storage.read("conversation", tx => tx.readTurn(other.turnId))).assistant ?? null, null, "The other target stays unanswered");
    // A saved application operation of another response owns this one.
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    await f.storage.write("conversation", tx => tx.updateTurnMetadata(receipt.turnId, {
      applicationTools: [{ id: "another-response:operation", status: "complete" }] }));
    await assert.rejects(f.prepare(receipt), { status: 409, code: "conversation_response_other_operation",
      messageCode: "assistant.conversation.responseOtherOperation", message: "This response already belongs to a different application operation." });
    assert.equal(saved.metadata.runtime.publishedReplyTurnId, plain.turnId);
    assert.equal(f.effects(), 0);
  } finally { await f.close(); }
});

test("a prepared completed OpenCode response waits while a native response runs, and retires when its native conversation is replaced", async t => {
  const f = await completedOpenCodeFixture(t);
  try {
    const receipt = await f.complete();
    const prepared = await f.prepare(receipt);
    await f.conversation.send({ messageId: "waiting", text: "wait" });
    await assert.rejects(executeCompletedOpenCode(prepared), { status: 409, code: "conversation_busy",
      messageCode: "assistant.conversation.waitForNativeResponse", message: "Wait for the native response to finish." });
    await f.conversation.cancel();
    await f.conversation.replace({ operationId: "renewal", expectedSegmentId: (await f.conversation.read()).segmentId,
      reason: "renewal", briefing: "Continue from the saved history." });
    await assert.rejects(executeCompletedOpenCode(prepared), { status: 409, code: "conversation_response_owner_changed",
      messageCode: "assistant.conversation.responseOwnerChanged", message: "The completed response owner changed." });
    assert.equal(f.effects(), 0, "neither refusal ran the action");
  } finally { await f.close(); }
});

test("completed OpenCode prepared reply rechecks the original fresh account before publication", async t => {
  const value = { kind: "reply", text: "Verified OpenCode reply.", toolName: "", arguments: "" };
  const f = await completedOpenCodeFixture(t, { assistantResponses: [{ text: JSON.stringify(value) }] });
  try {
    const { createConversationTranscript } = await import("../src/server/conversation/transcript.js");
    const transcript = createConversationTranscript({ storage: f.storage });
    const plain = await transcript.writeConversationUserMessage("conversation", {
      messageId: "opencode-refused-product-user", text: "Actual product request"
    });
    const receipt = await f.conversation.wake({ messageId: "opencode-account-reply", text: "Give a reply" },
      { excludedMessageIds: [plain.user.messageId] });
    const state = await f.conversation.wait();
    assert.equal(state.status, "ready", state.error);
    const raw = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(raw.metadata.runtime.status, "complete");
    assert.equal(raw.assistant.text, JSON.stringify(value));
    const prepared = await f.prepare(receipt);
    const before = await f.storage.read("conversation", tx => tx.readMetadata());
    const resolutions = f.accountResolutions();
    f.setKey("changed-opencode-fixture-account");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(prepared.publishReply({ turnId: plain.turnId }), /different account binding/);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(plain.turnId)), plain);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), raw);
        assert.deepEqual(await f.storage.read("conversation", tx => tx.readMetadata()), before);
      }
      assert.ok(f.accountResolutions() >= resolutions + 2, "Publication uses the actual fresh connection resolver, not the prepared cached account");
      const trace = await f.trace();
      assert.equal(trace.filter(row => row.url?.endsWith("/prompt_async")).length, 1);
      assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
      assert.equal(f.effects(), 0);
    } finally { f.setKey("test-key"); }
  } finally { await f.close(); }
});


// Preserve the original fixed-envelope decoded limits at the native wire boundary.
const completedOpenCodeWireSchema = { type: "object", additionalProperties: false,
  required: ["kind", "text", "toolName", "arguments"], properties: {
    kind: { type: "string", enum: ["reply", "tool"] }, text: { type: "string", maxLength: 16000 },
    toolName: { type: "string", maxLength: 256 }, arguments: { type: "string", maxLength: 262144 }
  } };

for (const kind of ["tool", "reply"]) test(`completed OpenCode ${kind} wire retains large decoded fields through native storage and preparation`, async t => {
  const handover = "😀".repeat(20000);
  const argumentsText = JSON.stringify({ value: handover }).replace(/[\u0080-\uffff]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const value = kind === "tool" ? { kind, text: "", toolName: "numbers_read", arguments: argumentsText }
    : { kind, text: "\u0000".repeat(16000), toolName: "", arguments: "" };
  const raw = JSON.stringify(value);
  assert.ok(raw.length > (kind === "tool" ? 280000 : 16000));
  if (kind === "tool") assert.equal(value.arguments.length, 240012);
  else assert.equal(value.text.length, 16000);
  const f = await completedOpenCodeFixture(t, { assistantResponses: [{ text: raw }],
    configuration: { outputSchema: completedOpenCodeWireSchema },
    limits: { maxFinalReplyCharacters: 16000, maxOutputCharacters: 1670605 } });
  try {
    const receipt = await f.conversation.wake({ messageId: `opencode-large-${kind}-wire`, text: "Read the completed envelope" });
    const state = await f.conversation.wait();
    assert.equal(state.status, "ready", state.error);
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(saved.metadata.runtime.status, "complete");
    assert.equal(saved.metadata.runtime.completedEnvelope, true);
    assert.equal(saved.system.origin, "application");
    assert.equal(saved.system.messageId, receipt.messageId);
    assert.equal(f.appendedRows.length, 1);
    assert.equal(f.appendedRows[0].metadata.runtime.completedEnvelope, true);
    assert.equal(saved.assistant.text, raw);
    const binding = await f.binding();
    const nativeBefore = JSON.parse(await readFile(binding.databasePath, "utf8")).find(row => row.id === binding.sessionId);
    const prompt = (await f.trace()).find(row => row.url?.endsWith("/prompt_async"));
    const authored = nativeBefore.messages.find(row => row.info.role === "user" && row.info.id === prompt.body.messageID);
    assert.ok(authored);
    const answer = nativeBefore.messages.find(row => row.info.role === "assistant" && row.info.parentID === authored.info.id);
    assert.ok(answer);
    assert.equal(answer.info.finish, "stop");
    assert.equal(answer.parts[0].text, raw);
    assert.equal(saved.assistant.messageId, `${receipt.turnId}:${answer.info.id}:assistant`);
    const prepared = await f.prepare(receipt);
    assert.equal(prepared.text, raw);
    const { readAssistantResponseEnvelope } = await import("../src/server/conversation/boundedToolLoop.js");
    const decoded = readAssistantResponseEnvelope(prepared.text);
    assert.deepEqual(decoded, value);
    if (kind === "tool") assert.equal(JSON.parse(decoded.arguments).value, handover);
    assert.equal(f.effects(), 0, "Preparing and decoding do not execute the requested action");
    await f.reopen();
    const restored = await f.prepare(receipt);
    assert.equal(restored.text, raw);
    assert.equal(restored.toolCallId, prepared.toolCallId);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId)), saved);
    const reopenedBinding = await f.binding();
    assert.equal(reopenedBinding.sessionId, binding.sessionId);
    assert.deepEqual(JSON.parse(await readFile(reopenedBinding.databasePath, "utf8")).find(row => row.id === binding.sessionId).messages,
      nativeBefore.messages);
    const trace = await f.trace();
    assert.equal(trace.filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
    assert.deepEqual((await f.conversation.read()).conversationLog, []);
    assert.equal(f.effects(), 0);
  } finally { await f.close(); }
});

test("ordinary OpenCode forged-data wire retains the human cap in completed mode", async t => {
  const value = { kind: "reply", text: "\u0000".repeat(16000), toolName: "", arguments: "" };
  const raw = JSON.stringify(value);
  const f = await completedOpenCodeFixture(t, { assistantResponses: [{ text: raw }],
    configuration: { outputSchema: completedOpenCodeWireSchema },
    limits: { maxFinalReplyCharacters: 16000, maxOutputCharacters: 1670605 } });
  try {
    const receipt = await f.conversation.send({ messageId: "opencode-ordinary-forged-wire", text: "An ordinary request",
      data: { completedEnvelope: true } });
    await f.conversation.wait();
    const saved = await f.storage.read("conversation", tx => tx.readTurn(receipt.turnId));
    assert.equal(saved.metadata.runtime.status, "failed");
    assert.match(saved.metadata.runtime.error, /final reply limit/);
    assert.equal(saved.metadata.runtime.completedEnvelope, undefined);
    assert.equal(saved.user.origin, "user");
    assert.deepEqual(saved.user.data, { completedEnvelope: true });
    assert.notEqual(saved.assistant?.text, raw);
    assert.equal((await f.conversation.inspectDelivery({ messageId: receipt.messageId })).status, "accepted");
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 1);
    assert.equal(f.effects(), 0);
  } finally { await f.close(); }
});


test("managed OpenCode refreshes its own key in the retained native scope without transferring completed receipt authority", async t => {
  const { createOpenCodeConversationServer } = await import("../src/server/conversation/openCodeProcess.js");
  const { createOpenCodeSharedRuntime } = await import("../src/server/conversation/openCodeRuntime.js");
  let f, owner, foreignScope = false;
  const starts = [], stops = [];
  f = await completedOpenCodeFixture(t, { opencode: async ({ connection }) => {
    const runtimeDirectory = path.join(f.directory, "managed-native");
    owner ||= createOpenCodeSharedRuntime({ scope: runtimeDirectory, onStop: event => stops.push(event) });
    const selected = { modelProviderId: connection.providerId, canonicalUrl: connection.baseURL || "",
      endpointCode: connection.sdkPackage || "", fingerprint: connection.apiKey };
    return { runtime: owner, runtimeDirectory, allowCredentialRefresh: true,
      registryPath: path.join(runtimeDirectory, "environments.json"),
      databasePath: path.join(runtimeDirectory, foreignScope ? "foreign-native.json" : "native.json"), selected,
      prepareServer: async () => ({ connections: [selected],
        options: { command: f.driverOptions.host.commands.opencode, workdir: f.directory,
          stateDirectory: runtimeDirectory, databasePath: path.join(runtimeDirectory, "native.json"),
          sessionEnvironmentRegistry: path.join(runtimeDirectory, "environments.json"),
          connection, env: f.driverOptions.host.env },
        create: async options => {
          const server = await createOpenCodeConversationServer(options);
          starts.push({ options, server });
          return server;
        }
      }) };
  } });
  try {
    const first = await f.complete("managed-first");
    const firstCanonical = await f.storage.read("conversation", tx => tx.readTurn(first.turnId));
    const before = await f.binding();
    const prior = JSON.parse(await readFile(before.databasePath, "utf8"));
    const prepared = await f.prepare(first);
    f.setKey("managed-replacement-key");
    await assert.rejects(f.prepare(first), /different account binding/);
    await assert.rejects(executeCompletedOpenCode(prepared), /different account binding/);
    assert.deepEqual(await f.binding(), before);
    assert.equal(f.effects(), 0);
    const second = await f.complete("managed-second");
    const secondCanonical = await f.storage.read("conversation", tx => tx.readTurn(second.turnId));
    const after = await f.binding();
    assert.equal(after.sessionId, before.sessionId);
    assert.equal(starts.length, 2);
    assert.equal(starts[0].options.databasePath, starts[1].options.databasePath);
    assert.equal(starts[0].options.workdir, starts[1].options.workdir);
    assert.equal(starts[0].options.connection.apiKey, "test-key");
    assert.equal(starts[1].options.connection.apiKey, "managed-replacement-key");
    assert.ok(stops.some(event => event.reason === "opencode-connection-changed"));
    await assert.rejects(starts[0].server.client.health({ signal: AbortSignal.timeout(1000) }));
    const trace = await f.trace();
    assert.equal(trace.filter(row => row.url === "/api/session").length, 1);
    assert.equal(trace.filter(row => row.url?.endsWith("/prompt_async")).length, 2);
    const current = JSON.parse(await readFile(after.databasePath, "utf8")).find(row => row.id === after.sessionId);
    const original = prior.find(row => row.id === before.sessionId);
    assert.deepEqual(current.messages.slice(0, original.messages.length), original.messages);
    assert.equal(f.appendedRows.length, 2);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(first.turnId)), firstCanonical);
    foreignScope = true;
    await assert.rejects(f.conversation.send({ messageId: "foreign-store", text: "Again" }), /another native history store or runtime/);
    const refused = await f.binding();
    assert.deepEqual(refused, { ...after, executionId: "", processDirectory: "" });
    await assert.rejects(starts[1].server.client.health({ signal: AbortSignal.timeout(1000) }));
    assert.deepEqual(JSON.parse(await readFile(after.databasePath, "utf8")).find(row => row.id === after.sessionId), current);
    assert.equal(starts.length, 2);
    assert.equal(f.appendedRows.length, 2);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(first.turnId)), firstCanonical);
    assert.deepEqual(await f.storage.read("conversation", tx => tx.readTurn(second.turnId)), secondCanonical);
    assert.equal((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length, 2);
    assert.equal(f.effects(), 0);
  } finally {
    await f.close();
    await owner?.stop("managed-fixture-close");
  }
});


test("opted bound OpenCode re-enters supplied callback context after admission ends", async t => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const context = new AsyncLocalStorage();
  const admission = { scope: "admission" }, control = { scope: "control" };
  const released = Promise.withResolvers();
  t.after(() => released.resolve());
  let reentries = 0;
  const f = await boundToolFixture(t, { runInContext(operation) {
    reentries++;
    return context.run(control, operation);
  } });
  const calls = [];
  const main = await f.open("delayed-context-main", async call => {
    await released.promise;
    assert.equal(context.getStore(), control, "A retained callback must re-enter the supplied context");
    calls.push(call.name);
    return {};
  });
  const running = context.run(admission, () => main.send("delayed-context-words", "tools"));
  await running.accepted;
  assert.equal(context.getStore(), undefined, "The authored admission callback has ended");
  released.resolve();
  await running.completion;
  assert.deepEqual(calls, ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"]);
  assert.equal(reentries, 3);
  assert.equal(main.receipts.length, 1);
  assert.equal(main.receipts[0].turn.messages[0].text, "tools");
  assert.equal(f.owner.turns.get(main.key).active, false);
});


test("opted bound OpenCode retains supplied control through delayed monitor publication and retirement", async t => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const context = new AsyncLocalStorage();
  const admission = { scope: "admission" }, control = { scope: "control" };
  const released = Promise.withResolvers();
  t.after(() => released.resolve());
  const phases = [];
  const f = await boundToolFixture(t, {
    runInContext: operation => context.run(control, operation),
    monitorRunInContext: async operation => context.run(control, operation),
    async monitorContext(phase) {
      if (phase !== "onRetired") {
        await released.promise;
        assert.equal(context.getStore(), control, "The retained monitor must inherit supplied CONTROL");
      }
      phases.push({ phase, context: context.getStore() });
    }
  });
  const calls = [];
  const main = await f.open("delayed-monitor-main", async call => { calls.push(call.name); return {}; });
  const running = context.run(admission, () => main.send("delayed-monitor-words", "tools"));
  await running.accepted;
  assert.equal(context.getStore(), undefined, "Send admission ended before delayed publication");
  const retainedMonitor = f.owner.monitors.get(main.key);
  assert.equal(f.owner.beginMessageMonitor(main.key, f.owner.processes.get(main.key), {}, {}, {
    runInContext: async operation => context.run(control, operation),
    prepare: () => assert.fail("An existing monitor must not be recreated")
  }), retainedMonitor, "An async scope wrapper must preserve the original monitor promise");
  const preparationFailure = new Error("Exact synchronous monitor preparation failure");
  const scopeErrors = [];
  assert.throws(() => f.owner.beginMessageMonitor("failed-monitor-preparation", {}, {}, {}, {
    runInContext: async operation => context.run(control, operation),
    prepare() { assert.equal(context.getStore(), control); throw preparationFailure; },
    onError: error => scopeErrors.push(error)
  }), error => error === preparationFailure);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(scopeErrors, [], "A synchronous creation failure is not reported again by the scope wrapper");
  released.resolve();
  await running.completion;
  assert.deepEqual(calls, ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"]);
  assert.ok(phases.some(value => value.phase === "writeRun"));
  assert.ok(phases.some(value => value.phase === "projectMessages"));
  assert.ok(phases.some(value => value.phase === "onRetired"));
  assert.ok(phases.every(value => value.context === control));
  assert.equal(main.receipts.length, 1);
  assert.equal(main.receipts[0].turn.messages[0].text, "tools");
  assert.equal(f.owner.turns.get(main.key).active, false);
  assert.equal(f.owner.turns.get(main.key).state, "completed");
});

test("an OpenCode conversation saved for another working directory or state directory is refused at open", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-other-directory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = createMemoryConversationStorage();
  const connections = createAiConnectionResolver({ authorize: actor => actor, configuration: { schemaVersion: 1, registrations: {}, integrations: {
    assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
  } } });
  // An inert binding: opening never starts OpenCode.
  const execution = { start() { assert.fail("Opening must not start OpenCode."); }, stop() { assert.fail("An inert binding has no process to stop."); } };
  const open = async host => {
    const runtime = createConversationRuntime({ engine: "opencode", storage, connections, authorize: () => true, host: { execution, ...host } });
    try { return await runtime.open({ id: "conversation", configuration }); }
    finally { await runtime.close(); }
  };
  const first = await mkdtemp(path.join(root, "first-"));
  const second = await mkdtemp(path.join(root, "second-"));
  await open({ workdir: first });
  const saved = await storage.read("conversation", transaction => transaction.readMetadata());
  const refusal = { messageCode: "assistant.opencode.otherWorkingDirectory",
    message: "This OpenCode conversation belongs to another working directory or native state directory. Restore its original host configuration." };
  await assert.rejects(open({ workdir: second }), refusal, "another working directory");
  await assert.rejects(open({ workdir: first, stateDirectory: path.join(root, "other-state") }), refusal, "another state directory");
  assert.deepEqual(await storage.read("conversation", transaction => transaction.readMetadata()), saved, "The saved binding is kept");
  await open({ workdir: first });
});

/** Sends a first turn, closes its runtime, changes the saved binding and opens the conversation in a new runtime. */
async function reopenedWithBinding(f, change) {
  await f.conversation.send(input);
  await f.conversation.wait();
  await f.first.close();
  const saved = await f.binding();
  await f.writeBinding(change);
  const changed = await f.binding();
  const conversation = await f.runtime().open({ id: "conversation" });
  return { saved, changed, conversation };
}

const promptsSent = async f => (await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length;

test("OpenCode refuses a saved conversation in the earlier private history layout or another native history store", async t => {
  const earlier = await fixture(t);
  const layout = await reopenedWithBinding(earlier, binding => ({ ...binding, databasePath: undefined }));
  await assert.rejects(layout.conversation.send({ messageId: "second", text: "Again" }), {
    message: "This OpenCode conversation uses the earlier private native history layout. Run the offline native-history upgrade before continuing; no history was changed."
  });
  assert.deepEqual(await earlier.binding(), layout.changed, "No history or binding was changed");
  assert.equal(await promptsSent(earlier), 1);

  const other = await fixture(t);
  const store = await reopenedWithBinding(other, binding => ({ ...binding, databasePath: path.join(other.directory, "other", "opencode.db") }));
  await assert.rejects(store.conversation.send({ messageId: "second", text: "Again" }), {
    messageCode: "assistant.opencode.otherHistoryStore",
    message: "This OpenCode conversation belongs to another native history store. Restore its original host configuration."
  });
  assert.equal((await other.binding()).databasePath, store.changed.databasePath, "The saved store is kept");
  assert.equal(await promptsSent(other), 1);
});

test("OpenCode refuses to remove a recorded process directory that does not belong to this host", async t => {
  const execution = createLocalConversationExecution();
  t.after(() => execution.close());
  const stopped = [];
  // The recorded execution is gone (its scope is empty), so only its directory is left to clean up.
  const f = await fixture(t, { execution: { start: execution.start,
    stop: (id, options) => id === "recorded" ? (stopped.push(id), { scopeEmpty: true }) : execution.stop(id, options) } });
  await f.conversation.send(input);
  await f.conversation.wait();
  await f.first.close();
  const saved = await f.binding();
  const driver = createOpenCodeConversationDriver(f.driverOptions);
  const refusal = { message: "OpenCode's private process directory does not belong to this host." };
  // Outside the runtime directory, and inside it without OpenCode's process- name.
  const foreign = path.join(f.directory, "elsewhere", "process-recorded");
  const unnamed = path.join(saved.runtimeDirectory, "not-a-process");
  for (const processDirectory of [foreign, unnamed]) {
    await mkdir(processDirectory, { recursive: true });
    const written = [];
    const provider = await driver.open({ binding: { ...saved, executionId: "recorded", processDirectory },
      writeBinding: async binding => { written.push(binding); }, onFailure() {} });
    await assert.rejects(provider.run({ configuration, input: { messageId: "second", text: "Again" }, signal: new AbortController().signal,
      beforeDispatch() { assert.fail("A refused cleanup must not dispatch."); },
      accept() { assert.fail("A refused cleanup must not admit the message."); },
      onMessage() {}, onEvent() {} }), refusal, processDirectory);
    // Its own stop refuses the same directory, so the recorded execution stays for its owner to clean up.
    await assert.rejects(provider.dispose(), refusal, processDirectory);
    assert.ok((await stat(processDirectory)).isDirectory(), `${processDirectory} is not removed`);
    assert.equal(written.some(binding => binding.executionId === ""), false, "The recorded execution is not released");
  }
  assert.ok(stopped.length >= 2);
  assert.deepEqual([...new Set(stopped)], ["recorded"]);
  assert.equal(await promptsSent(f), 1);
});

test("OpenCode refuses a send when its catalogue lacks the configured model or its native conversation is still working", async t => {
  const missing = await fixture(t, { modelMissing: true });
  await assert.rejects(missing.conversation.send(input), {
    messageCode: "assistant.opencode.modelDefinitionUnavailable",
    message: "OpenCode could not load the configured model definition. Check the selected integration before sending."
  });
  assert.equal(await promptsSent(missing), 0);

  const working = await fixture(t);
  await working.conversation.send(input);
  await working.conversation.wait();
  await working.markNativeBusy();
  await assert.rejects(working.conversation.send({ messageId: "second", text: "Again" }), {
    messageCode: "assistant.opencode.nativeStillWorking",
    message: "The native OpenCode conversation is still working. Stop or inspect it before sending another message."
  });
  assert.equal(await promptsSent(working), 1);
});

test("OpenCode refuses a saved conversation its native store answers with another conversation", async t => {
  const f = await fixture(t, { sessionAnswersAnother: true });
  const { conversation, saved } = await reopenedWithBinding(f, binding => binding);
  await assert.rejects(conversation.send({ messageId: "second", text: "Again" }), {
    messageCode: "assistant.opencode.savedConversationUnavailable",
    message: "The saved OpenCode conversation is unavailable. Restore its native history before continuing."
  });
  assert.equal((await f.binding()).sessionId, saved.sessionId, "The saved native conversation is kept");
  assert.equal(await promptsSent(f), 1);
});

test("an OpenCode conversation with no running turn refuses a steer", async t => {
  const f = await fixture(t);
  await f.first.close();
  const driver = createOpenCodeConversationDriver(f.driverOptions);
  const provider = await driver.open({ binding: await f.binding(), writeBinding: binding => f.writeBinding(() => binding), onFailure() {} });
  try {
    assert.throws(() => provider.steer({ input: { messageId: "steer", text: "Steer" } }), {
      messageCode: "assistant.opencode.noTurnToSteer", message: "OpenCode has no active turn to steer."
    });
  } finally { await provider.dispose(); }
  assert.equal((await f.trace().catch(() => [])).length, 0, "No OpenCode server was started");
});

test("a steer that native history places before a final-answer recovery fails its turn without being sent again", async t => {
  const f = await fixture(t, { holdPartialAnswer: true, earliestInput: "steer-before-recovery", assistantResponses: [{
    content: [{ id: "reasoning-only-part", text: "The result is 42.", type: "reasoning" }], text: ""
  }] });
  await f.conversation.send({ messageId: "reasoning-only", text: "Run the command and tell me its result." });
  // The reasoning-only answer starts the final-answer recovery, whose answer is held: the steer joins that recovery.
  while ((await f.trace()).filter(row => row.url?.endsWith("/prompt_async")).length < 2) {
    assert.equal((await f.conversation.read()).status, "working", "The turn ended before its final-answer recovery");
    await delay(20);
  }
  const recovery = (await f.trace()).filter(row => row.url?.endsWith("/prompt_async"))[1];
  assert.match(recovery.body.parts[0].text, /previous response ended without a user-facing final answer/u);
  await f.conversation.send({ messageId: "steer", text: "steer-before-recovery", steer: true });
  const state = await f.conversation.wait();
  assert.equal(state.error,
    "OpenCode could not confirm that the new input follows its final-answer recovery. The admitted message was not resent.");
  assert.equal(state.conversationLog.at(-1).metadata.runtime.status, "failed");
  assert.equal(await promptsSent(f), 3, "The admitted steer is not sent again");
  assert.equal((await f.conversation.inspectDelivery({ messageId: "steer" })).status, "accepted");
  assert.equal(await promptsSent(f), 3);
});
