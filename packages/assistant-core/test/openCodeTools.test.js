import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOpenCodeToolBridge } from "../src/server/conversation/openCodeTools.js";
import conversationInstructions from "../src/server/conversation/openCodePlugin.js";
import { createOpenCodeSharedRuntime } from "../src/server/conversation/openCodeRuntime.js";
import { openCodeConversationAgents } from "../src/server/conversation/openCodeProcess.js";
import { executeOpenCodeApplicationTool } from "../src/server/conversation/providers/opencodeStandalone.js";
import { createConversationTools } from "../src/server/conversation/tools.js";

test("native OpenCode tools and shell environment require the bound conversation's host grant", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-native-tools-"));
  const file = path.join(directory, "instructions.json");
  const names = ["JSKIT_OPENCODE_ENV_REGISTRY"];
  const previous = names.map(name => process.env[name]);
  t.after(async () => {
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(directory, { recursive: true, force: true });
  });
  process.env.JSKIT_OPENCODE_ENV_REGISTRY = file;
  const binding = { upstreamSessionId: "owned", env: { PROJECT_VALUE: "application-owned" },
    conversation: { nativeTools: true, systemPrompt: "Current instructions" } };
  await writeFile(file, JSON.stringify({ sessions: [binding] }));
  const plugin = await conversationInstructions();
  await plugin["tool.execute.before"]({ sessionID: "owned", tool: "bash" });
  const output = { env: {} };
  await plugin["shell.env"]({ sessionID: "owned" }, output);
  assert.deepEqual(output.env, { PROJECT_VALUE: "application-owned" });
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "foreign", tool: "bash" }), /no instruction owner/);
  await assert.rejects(plugin["shell.env"]({ sessionID: "foreign" }, { env: {} }), /no instruction owner/);
  binding.conversation.nativeTools = false;
  await writeFile(file, JSON.stringify({ sessions: [binding] }));
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "owned", tool: "bash" }), /no authorization/);
  const revoked = { env: {} };
  await plugin["shell.env"]({ sessionID: "owned" }, revoked);
  assert.deepEqual(revoked.env, {});
});

test("the native tool connection requires its private credential and bounds incoming arguments", async t => {
  const calls = [];
  const bridge = await createOpenCodeToolBridge({ schemas: [], maxArgumentBytes: 16,
    execute: async value => { calls.push(value); return { ok: true }; } });
  t.after(() => bridge.close());
  const { url, token } = bridge.configuration;
  const request = { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{}' };
  assert.equal((await fetch(url, { ...request, headers: { "content-type": "application/json" } })).status, 403);
  assert.equal((await fetch(url, { ...request, headers: { ...request.headers, origin: "https://another.invalid" } })).status, 403);
  assert.equal((await fetch(url, { ...request, body: "{" })).status, 400);
  const tooLarge = await fetch(url, { ...request, body: '"' + "x".repeat(5000) + '"' });
  assert.equal(tooLarge.status, 400);
  assert.match((await tooLarge.json()).error, /size limit/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await (await fetch(url, request)).json(), { ok: true });
  assert.deepEqual(calls, [{}]);
});

test("arguments up to the limit reach the application through the native tool connection with the longest call identity", async t => {
  const limit = 128 * 1024;
  const sizes = [];
  const bridge = await createOpenCodeToolBridge({ schemas: [], maxArgumentBytes: limit,
    execute: async value => { sizes.push(Buffer.byteLength(JSON.stringify(value.input))); return { ok: true }; } });
  t.after(() => bridge.close());
  const { url, token } = bridge.configuration;
  // The plugin's request: the call's identities, each at most 256 characters, around its input.
  const identity = { sessionId: "s".repeat(256), messageId: "m".repeat(256), id: "c".repeat(256), name: "n".repeat(256) };
  const send = text => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ ...identity, input: { text } }) });
  assert.deepEqual(await (await send("x".repeat(limit - 11))).json(), { ok: true });
  assert.deepEqual(sizes, [limit]);
  const tooLarge = await send("x".repeat(limit + 4096));
  assert.equal(tooLarge.status, 400);
  assert.match((await tooLarge.json()).error, /size limit/);
  assert.deepEqual(sizes, [limit]);
});

test("native plugin definitions retain exact schemas and native identity without enabling built-in tools", async t => {
  const schema = { type: "object", properties: { query: { type: "string" } }, additionalProperties: false };
  const calls = [];
  const bridge = await createOpenCodeToolBridge({ schemas: [{ type: "function", function: {
    name: "assistant_action_search", description: "Search operations", parameters: schema
  } }], maxArgumentBytes: 1024, execute: async value => { calls.push(value); return { ok: true, result: [] }; } });
  t.after(() => bridge.close());
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-tool-binding-"));
  const file = path.join(directory, "environments.json");
  const names = ["JSKIT_OPENCODE_ENV_REGISTRY", "JSKIT_OPENCODE_TOOL_SCHEMAS"];
  const previous = names.map(name => process.env[name]);
  process.env.JSKIT_OPENCODE_ENV_REGISTRY = file;
  process.env.JSKIT_OPENCODE_TOOL_SCHEMAS = JSON.stringify(bridge.configuration.schemas);
  await writeFile(file, JSON.stringify({ sessions: [{ upstreamSessionId: "session",
    conversation: { tools: bridge.configuration, nativeTools: false } }] }));
  t.after(async () => {
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(directory, { recursive: true, force: true });
  });
  const plugin = await conversationInstructions();
  const output = {};
  plugin["tool.definition"]({ toolID: "assistant_action_search" }, output);
  assert.deepEqual(output.jsonSchema, schema);
  await assert.rejects(plugin["tool.execute.before"]({ tool: "bash", sessionID: "session" }), /no authorization/);
  const tool = plugin.tool.assistant_action_search;
  await assert.rejects(tool.execute({}, { sessionID: "session", messageID: "message" }), /tool identity/);
  assert.equal(await tool.execute({}, { sessionID: "session", messageID: "message", callID: "call", abort: new AbortController().signal }),
    '{"ok":true,"result":[]}');
  assert.deepEqual(calls, [{ sessionId: "session", messageId: "message", id: "call", name: "assistant_action_search", input: {} }]);
});

test("a native tool call the busy connection refuses with no body rejects with the refusal, not a parse error", async t => {
  const release = Promise.withResolvers();
  const entered = [];
  const bridge = await createOpenCodeToolBridge({ schemas: [{ type: "function", function: {
    name: "assistant_action_search", description: "Search operations", parameters: { type: "object", properties: {} }
  } }], maxArgumentBytes: 1024, execute: async () => { entered.push(true); await release.promise; return { ok: true }; } });
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-tool-busy-"));
  const file = path.join(directory, "environments.json");
  const names = ["JSKIT_OPENCODE_ENV_REGISTRY", "JSKIT_OPENCODE_TOOL_SCHEMAS"];
  const previous = names.map(name => process.env[name]);
  process.env.JSKIT_OPENCODE_ENV_REGISTRY = file;
  process.env.JSKIT_OPENCODE_TOOL_SCHEMAS = JSON.stringify(bridge.configuration.schemas);
  await writeFile(file, JSON.stringify({ sessions: [{ upstreamSessionId: "session",
    conversation: { tools: bridge.configuration, nativeTools: false } }] }));
  t.after(async () => {
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(directory, { recursive: true, force: true });
  });
  const { url, token } = bridge.configuration;
  const pending = Array.from({ length: 32 }, () => fetch(url, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }));
  try {
    while (entered.length < 32) await new Promise(resolve => setTimeout(resolve, 5));
    const plugin = await conversationInstructions();
    const refused = plugin.tool.assistant_action_search.execute({}, {
      sessionID: "session", messageID: "message", callID: "call", abort: new AbortController().signal });
    await assert.rejects(refused, error => !(error instanceof SyntaxError) &&
      error.message === "The application tool request failed.");
  } finally {
    release.resolve();
    await Promise.all(pending);
    await bridge.close();
  }
});

test("closing the private connection aborts native work and waits for the invoked operation", async () => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  let signal;
  const bridge = await createOpenCodeToolBridge({ schemas: [], maxArgumentBytes: 1024,
    async execute(_input, incoming) { signal = incoming; entered.resolve(); return complete.promise; } });
  const { url, token } = bridge.configuration;
  const request = fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{}' });
  const rejected = assert.rejects(request, /fetch failed/);
  await entered.promise;
  let stopped = false;
  const stopping = bridge.close().then(() => { stopped = true; });
  try {
    assert.equal(signal.aborted, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
  } finally { complete.resolve({ ok: true }); await stopping; }
  await rejected;
  await assert.rejects(fetch(url), /fetch failed/);
});

test("one native plugin routes current instructions, command policy and tools by registered conversation", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-shared-plugin-"));
  const registry = path.join(directory, "environments.json");
  const names = ["JSKIT_OPENCODE_ENV_REGISTRY", "JSKIT_OPENCODE_TOOL_SCHEMAS"];
  const previous = names.map(name => process.env[name]);
  t.after(async () => {
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(directory, { recursive: true, force: true });
  });
  const schemas = [{ type: "function", function: { name: "assistant_action_search", description: "Search",
    parameters: { type: "object", properties: { query: { type: "string" } } } } }];
  process.env.JSKIT_OPENCODE_ENV_REGISTRY = registry;
  process.env.JSKIT_OPENCODE_TOOL_SCHEMAS = JSON.stringify(schemas);
  const owner = createOpenCodeSharedRuntime({});
  const calls = [];
  const bindings = [];
  for (const id of ["first", "second"]) {
    const bridge = await createOpenCodeToolBridge({ schemas, maxArgumentBytes: 1024,
      execute: async input => { calls.push({ owner: id, ...input }); return { owner: id }; } });
    t.after(() => bridge.close());
    bindings.push({ upstreamSessionId: id, workdir: path.join(directory, id), env: { OWNER: id },
      conversation: { systemPrompt: `${id} instructions`, nativeTools: id === "first",
        commandWrapper: `/host/${id}`, tools: bridge.configuration } });
  }
  const [first, second] = bindings;
  await owner.writeBindings(registry, "first", [first]);
  const plugin = await conversationInstructions({ client: { session: { get: async ({ path: { id } }) => ({
    data: { parentID: id === "child" ? "second" : "" }
  }) } } });
  const firstSystem = { system: ["native default"] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "first" }, firstSystem);
  assert.deepEqual(firstSystem.system, ["first instructions"]);
  await owner.writeBindings(registry, "second", [second]);
  const secondSystem = { system: ["native default"] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "child" }, secondSystem);
  assert.deepEqual(secondSystem.system, ["second instructions"]);
  for (const id of ["first", "second"]) {
    await plugin["tool.execute.before"]({ tool: "assistant_action_search", sessionID: id });
    assert.deepEqual(JSON.parse(await plugin.tool.assistant_action_search.execute({ query: id }, {
      sessionID: id, messageID: `message-${id}`, callID: `call-${id}`, abort: new AbortController().signal
    })), { owner: id });
  }
  assert.deepEqual(calls, ["first", "second"].map(id => ({ owner: id, sessionId: id,
    messageId: `message-${id}`, id: `call-${id}`, name: "assistant_action_search", input: { query: id } })));
  const command = { args: { command: "pwd" } };
  await plugin["tool.execute.before"]({ tool: "bash", sessionID: "first" }, command);
  assert.equal(command.args.command, "'/host/first' 'pwd'");
  await assert.rejects(plugin["tool.execute.before"]({ tool: "bash", sessionID: "second" }, { args: { command: "pwd" } }), /no authorization/);
  const environment = { env: {} };
  await plugin["shell.env"]({ cwd: first.workdir }, environment);
  assert.deepEqual(environment.env, { OWNER: "first" });
  const ungranted = { env: {} };
  await plugin["shell.env"]({ sessionID: "second" }, ungranted);
  assert.deepEqual(ungranted.env, {});
  first.conversation.systemPrompt = "updated first instructions";
  await owner.writeBindings(registry, "first", [first]);
  await plugin["experimental.chat.system.transform"]({ sessionID: "first" }, firstSystem);
  assert.deepEqual(firstSystem.system, ["updated first instructions"]);
  delete second.conversation.tools;
  await owner.writeBindings(registry, "second", [second]);
  await assert.rejects(plugin.tool.assistant_action_search.execute({}, {
    sessionID: "second", messageID: "later", callID: "later", abort: new AbortController().signal
  }), /no authorization/);
  await owner.writeBindings(registry, "first", []);
  await assert.rejects(plugin["experimental.chat.system.transform"]({ sessionID: "first" }, { system: [] }), /no instruction owner/);
  await plugin["experimental.chat.system.transform"]({ sessionID: "second" }, secondSystem);
  assert.deepEqual(secondSystem.system, ["second instructions"]);
  assert.equal(calls.length, 2);
});

test("the shared plugin retains host instruction routing, repeated resolution and compaction invalidation", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-host-instructions-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = path.join(directory, "environments.json");
  await writeFile(registry, JSON.stringify({ sessions: [{ upstreamSessionId: "shared",
    conversation: { systemPrompt: "Native instructions from the captured registry" } }] }));
  let route = "host", revision = "first", reads = 0, changeDuringSelection = false;
  const resolutions = [];
  const plugin = await conversationInstructions({ registryPath: registry,
    async resolveHostInstructions(id) {
      resolutions.push(id);
      const selectedRoute = route;
      const selectedRevision = revision;
      if (changeDuringSelection) {
        changeDuringSelection = false;
        route = "native";
        revision = "changed between reads";
      }
      return {
        conversation: selectedRoute === "native" ? { systemPrompt: "Outer selection is not the native prompt" } : undefined,
        instructions: id === "unknown" ? null : { identity: selectedRevision, placement: "append",
          read: () => { reads++; return `Host ${selectedRevision}`; } }
      };
    }
  });
  const output = { system: ["Native default"] };
  const system = output.system;
  await plugin["experimental.chat.system.transform"]({ sessionID: "shared" }, output);
  await plugin["experimental.chat.system.transform"]({ sessionID: "shared" }, output);
  assert.deepEqual(resolutions, ["shared", "shared", "shared", "shared"]);
  assert.equal(reads, 1);
  assert.equal(output.system, system);
  assert.deepEqual(output.system, ["Native default", "Host first"]);
  plugin.event({ event: { type: "session.compacted", properties: { sessionID: "shared" } } });
  await plugin["experimental.chat.system.transform"]({ sessionID: "shared" }, output);
  assert.equal(reads, 2);
  assert.deepEqual(output.system, ["Native default", "Host first"]);

  resolutions.length = 0;
  route = "native";
  await plugin["experimental.chat.system.transform"]({ sessionID: "shared" }, output);
  assert.deepEqual(resolutions, ["shared"]);
  assert.deepEqual(output.system, ["Native instructions from the captured registry"]);
  assert.equal(reads, 2);

  resolutions.length = 0;
  route = "host";
  changeDuringSelection = true;
  await plugin["experimental.chat.system.transform"]({ sessionID: "shared" }, output);
  assert.deepEqual(resolutions, ["shared", "shared"]);
  assert.deepEqual(output.system, ["Native instructions from the captured registry", "Host changed between reads"]);
  assert.equal(reads, 3);
  route = "host";
  const unknown = { system: ["Unowned native guidance"] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "unknown" }, unknown);
  assert.deepEqual(unknown.system, ["Unowned native guidance"]);
});

test("the plugin's chat parameters refuse another AI account's model and keep the output within the model's limit", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-chat-params-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = path.join(directory, "environments.json");
  await writeFile(registry, JSON.stringify({ sessions: [
    { upstreamSessionId: "selected", modelProviderId: "jskit-account", conversation: { systemPrompt: "Rules" } },
    { upstreamSessionId: "any", conversation: { systemPrompt: "Rules" } }
  ] }));
  const parents = new Map([["child", { data: { parentID: "selected" } }], ["orphan", { error: { name: "NotFoundError" } }]]);
  const client = { session: { get: async ({ path: { id } }) => parents.get(id) ?? { data: {} } } };
  const plugin = await conversationInstructions({ registryPath: registry, client });
  const params = async (sessionID, model, maxOutputTokens) => {
    const output = { maxOutputTokens };
    await plugin["chat.params"]({ sessionID, model }, output);
    return output.maxOutputTokens;
  };
  for (const model of [{ providerID: "other-account" }, {}, undefined]) {
    await assert.rejects(params("selected", model, 100), { message: "Assistants must use the session's selected AI account." }, JSON.stringify(model));
  }
  await assert.rejects(params("child", { providerID: "other-account" }, 100), { message: "Assistants must use the session's selected AI account." },
    "a subagent is held to its parent's account");
  assert.equal(await params("selected", { providerID: "jskit-account", limit: { output: 8000 } }, 50_000), 8000);
  assert.equal(await params("child", { providerID: "jskit-account", limit: { output: 8000 } }, 4000), 4000, "a lower request is kept");
  assert.equal(await params("any", { providerID: "anything", limit: { output: 0 } }, 50_000), 32_000, "without a usable limit, 32,000");
  assert.equal(await params("any", { providerID: "anything" }, 50_000), 32_000);
  assert.equal(await params("any", { providerID: "anything" }, undefined), undefined, "no requested limit is added");
  await assert.rejects(params("orphan", { providerID: "jskit-account" }, 100), { message: "The subagent's parent session could not be verified.",
    code: "assistant_opencode_parent_unverified" });
});

// Original non-project agent policy and denial cases from Vibe64's server/plugin
// tests. Common bindings replace promptContext; assertion semantics are retained.
test("non-project common OpenCode tools stay behind approval and require the execution guard", () => {
  const unguarded = openCodeConversationAgents();
  assert.equal(unguarded["jskit-assistant"].permission, "deny");
  assert.equal(unguarded["jskit-assistant-actions"].permission["*"], "deny");
  const guarded = openCodeConversationAgents({ sessionEnvironmentRegistry: "/private/sessions.json" });
  assert.equal(guarded["jskit-assistant"].permission["*"], "ask");
  assert.equal(guarded["jskit-assistant-actions"].permission["*"], "ask");
  // OpenCode applies the agent's last matching rule: an agent without application
  // tools must not be offered them, and no agent waits on a repeated-call approval.
  for (const name of ["assistant_action_search", "assistant_action_contract", "assistant_action_execute"]) {
    assert.equal(guarded["jskit-assistant"].permission[name], "deny");
    assert.equal(guarded["jskit-assistant-actions"].permission[name], "allow");
    assert.equal(Object.keys(guarded["jskit-assistant"].permission).indexOf(name) > 0, true);
  }
  assert.equal(guarded["jskit-assistant"].permission.doom_loop, "deny");
  assert.equal(guarded["jskit-assistant-actions"].permission.doom_loop, "deny");
  assert.equal(guarded["jskit-assistant-coding"].permission["*"], "deny");
});

test("common non-project OpenCode calls retain the original fail-closed execution guard", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-opencode-original-guard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registryPath = path.join(directory, "sessions.json");
  const sessions = [{ upstreamSessionId: "private-conversation", conversation: {
    systemPrompt: "You have no tools or shell. Trusted host snapshot: active.", nativeTools: false
  } }];
  await writeFile(registryPath, JSON.stringify({ sessions }));
  const plugin = await conversationInstructions({ registryPath });
  for (const tool of ["bash", "shell", "read", "glob", "grep", "edit", "write", "apply_patch", "task", "webfetch", "websearch", "skill", "todowrite", "question", "future-tool"]) {
    const output = { args: { command: "ls -la /private/conversation", subagent_type: "general" } };
    const before = structuredClone(output);
    await assert.rejects(
      plugin["tool.execute.before"]({ sessionID: "private-conversation", tool }, output),
      /no authorization/u
    );
    assert.deepEqual(output, before);
  }
  const childPlugin = await conversationInstructions({ registryPath, client: { session: {
    async get() { return { data: { parentID: "private-conversation" } }; }
  } } });
  await assert.rejects(
    childPlugin["tool.execute.before"]({ sessionID: "native-child", tool: "read" }, {}),
    /no authorization/u
  );
  for (const sessionID of ["unregistered-conversation", ""]) {
    await assert.rejects(
      plugin["tool.execute.before"]({ sessionID, tool: "read" }, {}),
      /no instruction owner/u
    );
  }
  const absent = await conversationInstructions({ registryPath: "" });
  await assert.rejects(absent["tool.execute.before"]({ sessionID: "private-conversation", tool: "read" }, {}), /no instruction owner/u);
  const missing = await conversationInstructions({ registryPath: path.join(directory, "missing.json") });
  await assert.rejects(missing["tool.execute.before"]({ sessionID: "private-conversation", tool: "read" }, {}), { code: "ENOENT" });
  delete sessions[0].conversation;
  await writeFile(registryPath, JSON.stringify({ sessions }));
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "private-conversation", tool: "read" }, {}), /no authorization/u);
  await writeFile(registryPath, "unreadable registry");
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "private-conversation", tool: "read" }, {}), SyntaxError);
});

test("OpenCode's calls past the tool-call limit are refused within the message that went past it; a later message's call ends the turn", async () => {
  const executed = [];
  const tool = { name: "numbers_add", description: "Add two numbers.", parameters: { type: "object", properties: {} } };
  const catalog = {
    resolveToolSet: () => ({ tools: [tool], limits: { maxToolCalls: 1 } }),
    toOpenAiToolSchema: ({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } }),
    async executeToolCall({ argumentsText }) { executed.push(argumentsText); return { ok: true, result: { total: 5 } }; }
  };
  const tools = createConversationTools({ catalog, context: { surface: "app" }, signal: new AbortController().signal, transient: true });
  const part = callID => ({ type: "tool", callID, tool: tool.name, state: { input: { left: 2, right: 3 } } });
  // Each OpenCode assistant message is one step: its tool parts are the calls the model asked for at once.
  const rows = [
    { id: "native-request", type: "user", time: { created: 1 }, content: [] },
    { id: "step-1", type: "assistant", time: { created: 2 }, content: [part("first"), part("second")] },
    { id: "step-2", type: "assistant", time: { created: 3 }, content: [part("third")] }
  ];
  const active = { tools, messageIds: new Map([["native-request", { messageId: "authored", committed: Promise.resolve() }]]) };
  const turn = { abortController: new AbortController() };
  const target = { server: { client: { messages: async () => ({ data: rows }) } } };
  const execute = (id, messageId) => executeOpenCodeApplicationTool({ active, turn, target, sessionId: "session" },
    { sessionId: "session", id, name: tool.name, messageId, input: { left: 2, right: 3 } }, new AbortController().signal);
  assert.equal((await execute("first", "step-1")).ok, true);
  const refused = await execute("second", "step-1");
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "assistant_tool_call_limit");
  assert.equal(executed.length, 1, "No call past the limit runs");
  assert.equal(turn.abortController.signal.aborted, false);
  await assert.rejects(execute("third", "step-2"), { messageCode: "assistant.conversation.toolCallLimit" });
  assert.equal(turn.abortController.signal.aborted, true);
  assert.equal(executed.length, 1);
});

test("OpenCode's application call runs only for the active conversation's admitted, durably authored native tool use", async () => {
  const executed = [];
  const tools = { async execute(call) { executed.push(call.id); return { ok: true }; } };
  const call = { type: "tool", callID: "call-1", tool: "numbers_add", state: { input: { left: 2, right: 3 } } };
  const rows = [
    { id: "native-request", type: "user", time: { created: 1 }, content: [] },
    { id: "step-1", type: "assistant", time: { created: 2 }, content: [call] }
  ];
  const target = { server: { client: { messages: async () => ({ data: structuredClone(rows) }) } } };
  const authored = (committed = Promise.resolve()) => ({ tools, messageIds: new Map([["native-request", { messageId: "authored", committed }]]) });
  const input = { sessionId: "session", id: "call-1", name: "numbers_add", messageId: "step-1", input: { left: 2, right: 3 } };
  const execute = ({ active = authored(), turn = { abortController: new AbortController() } } = {}, request = input) =>
    executeOpenCodeApplicationTool({ active, turn, target, sessionId: "session" }, request, new AbortController().signal);
  const foreign = "This OpenCode tool call does not belong to the active conversation.";
  for (const [label, options, request] of [
    ["no active tools", { active: { messageIds: new Map() } }, input],
    ["another session", {}, { ...input, sessionId: "other-session" }],
    ["a blank call id", {}, { ...input, id: "" }],
    ["a tool name over 256 characters", {}, { ...input, name: "n".repeat(257) }],
    ["a message id that is not text", {}, { ...input, messageId: 7 }]
  ]) {
    await assert.rejects(execute(options, request), { message: foreign }, label);
  }
  await assert.rejects(execute({ turn: {} }), { message: "This OpenCode tool call does not belong to an admitted conversation." });
  await assert.rejects(execute({ active: authored(null) }), { message: "This OpenCode tool call has no durable authored admission." });
  await assert.rejects(execute({}, { ...input, input: { left: 2, right: 4 } }),
    { message: "OpenCode's application call does not match an admitted native tool use." });
  assert.deepEqual(executed, [], "No refused call runs");
  assert.deepEqual(await execute(), { ok: true });
  assert.deepEqual(executed, ["call-1"]);
});
