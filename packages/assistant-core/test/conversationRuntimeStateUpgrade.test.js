import assert from "node:assert/strict";
import test from "node:test";
import { conversationRuntimeRequest, upgradeConversationRuntimeState, prepareConversationRuntimeCopy } from "../src/server/conversation/runtimeStateUpgrade.js";
import { createMemoryConversationStorage } from "../src/server/conversation/memoryStorage.js";
import { codexAppServerTurnStateFromAgentRun } from "../src/server/conversation/codexTurnState.js";

const configuration = { systemPrompt: "Retained instructions", model: "saved-model" };
const request = { messageId: "uncertain", text: "Authored text", origin: "user", attachments: [{ attachmentId: "file" }],
  at: "2026-10-02T00:00:00.000Z", seen: { "old/user/": "native-version" }, data: { retained: true } };
const bindings = {
  api: undefined,
  codex: { threadId: "saved-thread", workdir: "/workspace", configRoot: "/codex", executionId: "saved-execution" },
  claude: { conversationId: "saved-conversation", workdir: "/workspace", configRoot: "/claude", sent: true },
  opencode: { sessionId: "saved-session", workdir: "/workspace", directory: "/private/session", databasePath: "/shared/opencode.db" }
};
const segment = (engine, extra = {}) => ({ segmentId: `${engine}-segment`, engine, configuration,
  seen: { "old/user/": "native-version" }, ...(bindings[engine] ? { binding: bindings[engine] } : {}), ...extra });
const record = (engine = "claude", extra = {}) => ({
  metadata: { application: { retained: true }, runtime: { ...segment(engine), version: 2, predecessors: [], ...extra } },
  conversationLog: [{ turnId: "old", metadata: { runtime: { engine: "codex", segmentId: "codex-segment", status: "interrupted" } },
    messages: [{ role: "user", text: "Accepted before model selection", messageId: "old-message" }] }]
});
// The same record as a version 4 runtime stores it, through the offline upgrade every runtime record runs before opening.
const upgraded = value => ({ ...value, metadata: upgradeConversationRuntimeState(value).metadata });

test("a stopped development copy preserves native identity, history and uncertain input without retaining active execution", async () => {
  const at = "2026-10-15T00:00:00.000Z";
  for (const engine of ["api", "codex", "claude", "opencode"]) {
    const value = upgraded(record(engine, { version: 3, lastEngine: engine,
      ...(engine === "api" ? {} : { request: { ...request, inspectionOnly: true,
        threadId: engine === "codex" ? "saved-thread" : engine === "claude" ? "saved-conversation" : "saved-session" } }),
      nativeTurn: { active: true, state: "active", phase: "working", goalStatus: "active" } }));
    if (value.metadata.runtime.binding) Object.assign(value.metadata.runtime.binding = { ...value.metadata.runtime.binding }, {
      executionId: "parent-process", processDirectory: "/parent/process" });
    if (engine === "codex") value.metadata.runtime.binding.codexAppServerRun = {
      id: "codex_app_server", state: "active", providerThreadId: "saved-thread", providerTurnId: "native-turn",
      providerStatus: "inProgress", providerGoalStatus: "active", pendingUserMessageClientIds: ["pending"], events: []
    };
    const before = structuredClone(value);
    const storage = createMemoryConversationStorage();
    await storage.write("copy", async transaction => {
      await transaction.writeMetadata(value.metadata);
      await transaction.appendMessage("turn", { role: "user", text: "Existing question", messageId: "authored", at,
        turnMetadata: { runtime: { engine, segmentId: `${engine}-segment`, status: "running" } } });
    });
    await storage.write("copy", transaction => prepareConversationRuntimeCopy(transaction, { at }));
    const copied = await storage.read("copy", async transaction => ({
      metadata: await transaction.readMetadata(), turn: await transaction.readTurn("turn")
    }));
    const saved = copied.metadata.runtime;
    assert.deepEqual(value, before, "The parent input is never mutated");
    assert.equal(saved.version, 4);
    assert.equal(saved.segmentId, before.metadata.runtime.segmentId);
    assert.deepEqual(saved.configuration, configuration);
    assert.equal(saved.nativeTurn.active, false);
    assert.equal(saved.nativeTurn.goalStatus, "paused");
    assert.equal(copied.turn.metadata.runtime.status, "interrupted");
    assert.equal(copied.turn.messages[0].text, "Existing question");
    if (engine !== "api") {
      assert.equal(saved.binding.executionId, "");
      assert.equal(saved.binding.processDirectory, "");
      assert.equal(saved.request.text, request.text);
      assert.equal(saved.changeover.engines[engine].pending.inspectionOnly, true);
      assert.deepEqual(saved.request.attachments, request.attachments);
      assert.match(saved.request.error, /not replayed/);
    }
    if (engine === "codex") {
      assert.equal(saved.binding.threadId, "saved-thread");
      const turn = codexAppServerTurnStateFromAgentRun(saved.binding.codexAppServerRun);
      assert.equal(turn.active, false);
      assert.equal(turn.goalStatus, "paused");
      assert.equal(turn.turnId, "native-turn");
      assert.deepEqual(saved.binding.codexAppServerRun.pendingUserMessageClientIds, []);
    }
    await storage.write("copy", transaction => prepareConversationRuntimeCopy(transaction, { at }));
    assert.deepEqual(await storage.read("copy", transaction => transaction.readMetadata()), copied.metadata);
  }
});

test("development copy rejects incomplete changeover and older runtime before writing", async () => {
  const replacing = record("claude", {
    version: 3, lastEngine: "claude", replacement: { ...segment("claude"), request: { operationId: "pending" } }
  });
  for (const metadata of [record().metadata, record("claude", { version: 3, lastEngine: "claude" }).metadata,
    replacing.metadata, upgraded(replacing).metadata]) {
    let wrote = false;
    await assert.rejects(prepareConversationRuntimeCopy({
      readMetadata: async () => metadata, listTurnIds: async () => [],
      writeMetadata: async () => { wrote = true; }
    }, { at: "2026-10-15T00:00:00Z" }), /Upgrade the parent|Finish the parent/);
    assert.equal(wrote, false);
  }
});

test("offline conversion preserves exact native bindings and authored requests without inventing a prompt", () => {
  const value = record("claude", { predecessors: [segment("codex", { request: structuredClone(request) })] });
  const before = structuredClone(value);
  const result = upgradeConversationRuntimeState(value);
  assert.equal(result.changed, true);
  assert.equal(result.metadata.runtime.version, 4);
  assert.equal(result.metadata.runtime.changeover.lastEngine, "codex", "Selection alone is not delivery");
  assert.deepEqual(result.metadata.application, before.metadata.application);
  assert.deepEqual(result.metadata.runtime.binding, before.metadata.runtime.binding);
  assert.deepEqual(result.metadata.runtime.changeover.engines.claude.seen, before.metadata.runtime.seen);
  assert.deepEqual(result.metadata.runtime.predecessors[0], { ...before.metadata.runtime.predecessors[0],
    request: { ...request, inspectionOnly: true, threadId: "saved-thread" } });
  assert.equal(Object.hasOwn(result.metadata.runtime.predecessors[0].request, "message"), false);
  assert.equal(Object.hasOwn(result.metadata.runtime.predecessors[0].request, "attempted"), false);
  assert.match(result.warnings[0], /not reconstructed.*not be replayed/);
  assert.deepEqual(value, before, "The transformer does not mutate its source");
});

test("pre-runtime transcripts gain no binding and current converted records are no-ops", () => {
  const metadata = { application: "retained" };
  assert.deepEqual(upgradeConversationRuntimeState({ metadata, conversationLog: [] }), { metadata, changed: false, warnings: [] });
  const value = record("codex", { request: structuredClone(request) });
  const first = upgradeConversationRuntimeState(value);
  const second = upgradeConversationRuntimeState({ ...value, metadata: first.metadata });
  assert.equal(second.changed, false);
  assert.equal(second.metadata, first.metadata);
  assert.deepEqual(second.warnings, []);
});

test("unfinished replacements retain their operation and inspect the destination's exact identity", () => {
  const replacement = { ...segment("opencode"), request: { operationId: "selection", expectedSegmentId: "claude-segment", operation: "select" },
    reason: "engine-change", submission: structuredClone(request), continuity: "Retained context", supersededTurns: [] };
  const value = record("claude", { replacement });
  const result = upgradeConversationRuntimeState(value);
  assert.deepEqual(result.metadata.runtime.replacement, { ...replacement,
    submission: { ...request, inspectionOnly: true, threadId: "saved-session" } });
  assert.deepEqual(value.metadata.runtime.replacement, replacement);
});

test("replacement preparation timestamps stay on the existing operation without backfilling older records", () => {
  for (const preparation of [{}, { preparedAt: "2026-10-03T00:00:00.000Z" }]) {
    const value = record("claude", { replacement: { ...segment("claude", { segmentId: "successor" }),
      request: { operationId: "renewal", expectedSegmentId: "claude-segment", operation: "replace" },
      reason: "renewal", ...preparation }, predecessors: [segment("codex", preparation)] });
    const before = structuredClone(value);
    const result = upgradeConversationRuntimeState(value);
    assert.deepEqual(result.metadata.runtime.replacement, before.metadata.runtime.replacement);
    assert.deepEqual(result.metadata.runtime.predecessors, before.metadata.runtime.predecessors);
    assert.equal(upgradeConversationRuntimeState({ ...value, metadata: result.metadata }).changed, false);
    assert.deepEqual(value, before);
  }
  for (const extra of [{ replacement: { ...segment("claude"), preparedAt: 1 } },
    { predecessors: [segment("codex", { preparedAt: null })] }]) {
    assert.throws(() => upgradeConversationRuntimeState(record("claude", extra)), { code: "conversation_runtime_upgrade_unavailable" });
  }
});

test("private OpenCode database bindings block preflight in current, retained and replacement state", () => {
  const unsupported = segment("opencode", { binding: { ...bindings.opencode, databasePath: undefined } });
  for (const value of [record("opencode", unsupported), record("claude", { predecessors: [unsupported] }),
    record("claude", { replacement: { ...unsupported, request: { operationId: "pending" } } })]) {
    const before = structuredClone(value);
    assert.throws(() => upgradeConversationRuntimeState(value), /complete offline native-history upgrade.*database was not changed/);
    assert.deepEqual(value, before);
  }
});

test("unfinished historical Undo journals block offline conversion while completed markers remain intact", () => {
  for (const version of [2, 3]) {
    for (const patch of [{ reason: "rewind" }, { request: { operationId: "old", reason: "rewind" } },
      { request: { operationId: "old", throughTurnId: null } }, { supersededTurns: ["old"] }]) {
      const value = record("api", { version, lastEngine: "api", replacement: { ...segment("api"),
        request: { operationId: "old", reason: "renewal" }, reason: "renewal", ...patch } });
      const before = structuredClone(value);
      assert.throws(() => upgradeConversationRuntimeState(value), /unfinished Undo.*offline.*no history was changed/);
      assert.deepEqual(value, before);
    }
  }
  const completed = record("api", { version: 3, lastEngine: "api", predecessors: [segment("api", {
    segmentId: "previous", successorId: "api-segment", replacement: { operationId: "done", reason: "rewind", throughTurnId: null }
  })] });
  completed.conversationLog[0].metadata.runtime.supersededBy = "api-segment";
  const before = structuredClone(completed);
  const result = upgradeConversationRuntimeState(completed);
  assert.equal(result.metadata.runtime.version, 4);
  assert.deepEqual(result.metadata.runtime.predecessors, before.metadata.runtime.predecessors);
  assert.equal(Object.hasOwn(result.metadata.runtime, "replacement"), false);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(completed, before);
});

test("unknown formats and ambiguous pending identities fail without guessing or modifying input", () => {
  for (const value of [record("codex", { version: 1 }),
    record("codex", { binding: { ...bindings.codex, threadId: "" }, request: structuredClone(request) }),
    record("codex", { request: { ...request, message: "Unknown partially converted prompt" } }),
    record("codex", { request: { ...request, attachmentManifest: "Unknown partially converted paths" } })]) {
    const before = structuredClone(value);
    assert.throws(() => upgradeConversationRuntimeState(value), { code: "conversation_runtime_upgrade_unavailable" });
    assert.deepEqual(value, before);
  }
});

test("API reservations keep their admission contract and unattributed history is not native delivery proof", () => {
  const value = record("api", { request: structuredClone(request) });
  value.conversationLog[0].metadata = { application: "legacy" };
  const result = upgradeConversationRuntimeState(value);
  assert.equal(result.metadata.runtime.changeover.lastEngine, "");
  assert.deepEqual(result.metadata.runtime.request, request);
  assert.deepEqual(result.warnings, []);
});

test("current journals distinguish an unsent reservation from a frozen attempted native prompt", () => {
  const reserved = record("codex", { version: 3, lastEngine: "codex", binding: { ...bindings.codex, threadId: "" },
    request: { ...request, attempted: false } });
  const unsent = upgradeConversationRuntimeState(reserved).metadata.runtime;
  assert.deepEqual(unsent.request, reserved.metadata.runtime.request, "An unsent reservation stays on its authored request");
  assert.equal(Object.hasOwn(unsent.changeover.engines.codex, "pending"), false);
  const frozen = record("codex", { version: 3, lastEngine: "codex", request: { ...request, attempted: true,
    threadId: "saved-thread", message: "The exact rendered native prompt", displayMessage: request.text,
    displayAttachments: request.attachments, attachmentIds: ["file"], contextText: "The exact private history",
    contextAttachments: [{ attachmentId: "earlier-file" }], attachmentManifest: "\n\nAttached files:\n@file \"name\": \"/authorized/file\"" } });
  const attempted = upgradeConversationRuntimeState(frozen).metadata.runtime;
  // The pending attempt holds the frozen prompt's native fields exactly, and the request its authored ones.
  const { text: _text, origin: _origin, attachments: _attachments, at: _at, attachmentManifest: _manifest, ...native } = frozen.metadata.runtime.request;
  assert.deepEqual(attempted.changeover.engines.codex.pending, native, "The frozen prompt is kept exactly");
  assert.deepEqual(conversationRuntimeRequest(attempted), frozen.metadata.runtime.request);
  assert.equal(Object.hasOwn(attempted.request, "message"), false);
  for (const patch of [{ attempted: undefined }, { message: undefined }, { threadId: "another-thread" },
    { inspectionOnly: false }, { contextAttachments: undefined }, { attachmentManifest: null }]) {
    assert.throws(() => upgradeConversationRuntimeState({ ...frozen,
      metadata: { ...frozen.metadata, runtime: { ...frozen.metadata.runtime,
        request: { ...frozen.metadata.runtime.request, ...patch } } } }), { code: "conversation_runtime_upgrade_unavailable" });
  }
});

test("a version 4 copy, retirement or upgrade refuses an invalid binding, database binding or request, as version 3 did", async () => {
  const unsupportedOpenCode = segment("opencode", { segmentId: "earlier-segment", binding: { ...bindings.opencode, databasePath: undefined } });
  const cases = [
    ["a current native segment without its binding", runtime => { delete runtime.binding; }],
    ["a retained native segment without its binding", runtime => { delete runtime.predecessors[0].binding; }],
    ["a retained older OpenCode database binding", runtime => { runtime.predecessors[0] = unsupportedOpenCode; },
      /complete offline native-history upgrade.*database was not changed/],
    ["a retained unsupported request", runtime => { runtime.predecessors[0].request = { messageId: "earlier", text: 1 }; }]
  ];
  for (const [name, mutate, message] of cases) {
    const value = codexRetirementRecord();
    mutate(value.metadata.runtime);
    const before = structuredClone(value);
    const refusal = { code: "conversation_runtime_upgrade_unavailable", ...(message ? { message } : {}) };
    assert.throws(() => upgradeConversationRuntimeState(value), refusal, `${name}: retirement`);
    const { retirement: _retirement, ...withoutRetirement } = value;
    assert.throws(() => upgradeConversationRuntimeState(withoutRetirement), refusal, `${name}: upgrade`);
    let wrote = false;
    await assert.rejects(prepareConversationRuntimeCopy({ readMetadata: async () => structuredClone(value.metadata), listTurnIds: async () => [],
      writeMetadata: async () => { wrote = true; } }, { at: "2026-10-15T00:00:00Z" }), refusal, `${name}: copy`);
    assert.equal(wrote, false, name);
    assert.deepEqual(value, before, name);
  }
});

function codexRetirementRecord({ version = 4 } = {}) {
  const value = record("codex", { version: 3, lastEngine: "codex",
    continuity: "Retained discussion", continuityAttachments: [{ attachmentId: "earlier" }],
    binding: { ...bindings.codex, accountIdentity: "retained-account", toolSchemaIdentity: "a".repeat(64),
      run: { turnId: "retained-native-turn", status: "running" }, goal: { status: "active", objective: "Retained native goal" } },
    predecessors: [segment("claude", { segmentId: "earlier-segment" })] });
  value.metadata.application.effects = [{ toolCallId: "already-invoked", status: "unknown" }];
  if (version === 4) Object.assign(value, upgraded(value));
  return { ...value, retirement: { operationId: "retire-old-manifest", successorSegmentId: "inert-successor",
    expectedSegmentId: value.metadata.runtime.segmentId, expectedThreadId: value.metadata.runtime.binding.threadId,
    expectedToolSchemaIdentity: value.metadata.runtime.binding.toolSchemaIdentity,
    workdir: value.metadata.runtime.binding.workdir, configRoot: value.metadata.runtime.binding.configRoot } };
}

test("explicit Codex retirement only transforms metadata and preserves the exact predecessor and history", () => {
  const value = codexRetirementRecord();
  const before = structuredClone(value);
  const { retirement, ...withoutRetirement } = value;
  const unchanged = upgradeConversationRuntimeState(withoutRetirement);
  assert.equal(unchanged.changed, false, "Known metadata alone must not activate retirement");
  assert.equal(unchanged.metadata, value.metadata);
  assert.deepEqual(unchanged.warnings, []);

  const result = upgradeConversationRuntimeState(value);
  const old = before.metadata.runtime;
  const current = result.metadata.runtime;
  assert.equal(old.version, 4);
  assert.equal(result.changed, true);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.metadata.application, before.metadata.application);
  assert.deepEqual(current.predecessors[0], old.predecessors[0]);
  assert.deepEqual(current.predecessors[1], { segmentId: old.segmentId, engine: old.engine,
    configuration: old.configuration, binding: old.binding, seen: old.changeover.engines.codex.seen,
    continuity: old.continuity, continuityAttachments: old.continuityAttachments, request: undefined,
    successorId: retirement.successorSegmentId, replacement: { operationId: retirement.operationId,
      expectedSegmentId: old.segmentId, engine: "codex", configuration: old.configuration,
      retireNative: true, operation: "select" } });
  assert.deepEqual(current.binding, { threadId: "", workdir: old.binding.workdir,
    configRoot: old.binding.configRoot, executionId: "" });
  assert.equal(current.segmentId, retirement.successorSegmentId);
  assert.equal(current.engine, "codex");
  assert.equal(current.version, 4);
  assert.deepEqual(current.configuration, old.configuration);
  assert.deepEqual(current.changeover, { lastEngine: "", engines: { claude: old.changeover.engines.claude, codex: { seen: {} } } });
  assert.equal(current.continuity, undefined);
  assert.deepEqual(current.continuityAttachments, []);
  assert.equal(Object.hasOwn(current, "request"), false);
  assert.equal(Object.hasOwn(current, "replacement"), false);
  assert.equal(Object.hasOwn(current.predecessors[1], "preparedAt"), false);
  assert.deepEqual(value, before, "Native activity and effect facts are retained, not certified or mutated");
  assert.deepEqual(upgradeConversationRuntimeState(structuredClone(before)), result,
    "Verified before metadata and stable IDs yield the same pure result");
  const repeated = { ...before, metadata: result.metadata };
  const repeatedBefore = structuredClone(repeated);
  assert.throws(() => upgradeConversationRuntimeState(repeated), { code: "conversation_runtime_upgrade_unavailable" });
  assert.deepEqual(repeated, repeatedBefore, "A converted tuple is not silently retired a second time");
  const version3 = codexRetirementRecord({ version: 3 });
  const version3Before = structuredClone(version3);
  assert.deepEqual(upgradeConversationRuntimeState(version3), result, "A version 3 record is retired after its version 4 upgrade");
  assert.deepEqual(version3, version3Before);
});

test("explicit Codex retirement refuses malformed IDs, changed identity and unresolved metadata without mutation", () => {
  const cases = [
    ["numeric operation ID", value => { value.retirement.operationId = 1; }],
    ["numeric successor ID", value => { value.retirement.successorSegmentId = 1; }],
    ["unknown input field", value => { value.retirement.idle = true; }],
    ["changed segment", value => { value.retirement.expectedSegmentId = "other-segment"; }],
    ["changed native thread", value => { value.retirement.expectedThreadId = "other-thread"; }],
    ["changed tool schema", value => { value.retirement.expectedToolSchemaIdentity = "b".repeat(64); }],
    ["changed workdir", value => { value.retirement.workdir = "/other-workspace"; }],
    ["changed config root", value => { value.retirement.configRoot = "/other-account"; }],
    ["relative path", value => { value.retirement.workdir = "workspace"; }],
    ["current successor", value => { value.retirement.successorSegmentId = value.metadata.runtime.segmentId; }],
    ["retained successor", value => { value.retirement.successorSegmentId = "earlier-segment"; }],
    ["reserved successor", value => { value.metadata.runtime.predecessors[0].successorId = value.retirement.successorSegmentId; }],
    ["used operation", value => { value.metadata.runtime.predecessors[0].replacement = { operationId: value.retirement.operationId }; }],
    ["missing runtime", value => { delete value.metadata.runtime; }],
    ["old runtime version", value => { value.metadata.runtime.version = 2; }],
    ["other engine", value => { value.metadata.runtime.engine = "claude"; value.metadata.runtime.binding = bindings.claude; }],
    ["pending delivery", value => { value.metadata.runtime.request = { ...request, attempted: false }; }],
    ["pending replacement", value => { value.metadata.runtime.replacement = { ...segment("codex"), segmentId: "pending",
      request: { operationId: "pending-selection", expectedSegmentId: value.metadata.runtime.segmentId, operation: "select" } }; }],
    ["unfinished Undo", value => { value.metadata.runtime.replacement = { ...segment("codex"), reason: "rewind" }; }]
  ];
  for (const [reason, mutate, version] of cases.flatMap(([name, change]) => [[name, change, 4], [`${name} (version 3)`, change, 3]])) {
    const value = codexRetirementRecord({ version });
    mutate(value);
    const before = structuredClone(value);
    assert.throws(() => upgradeConversationRuntimeState(value), { code: "conversation_runtime_upgrade_unavailable" }, reason);
    assert.deepEqual(value, before, reason);
  }
});
