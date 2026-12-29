import assert from "node:assert/strict";
import test from "node:test";
import { conversationNativeIdentity, conversationRuntimeRequest, releaseConversationRuntimeBinding,
  upgradeConversationRuntimeState } from "../src/server/conversation/runtimeStateUpgrade.js";

// The offline upgrade to version 4 stores, as `runtime.changeover`, exactly what the version 3 runtime projected
// from a version 3 record (its delivery's changeover state, kept below as that release read it). Version 4 also
// keeps the API segment's history and the retired native conversations there, which the version 3 projection leaves out.

const at = "2026-10-02T00:00:00.000Z";
const acceptedAt = "2026-10-03T00:00:00.000Z";
const configuration = { model: "gpt-test" };
const conversationLog = [{ turnId: "turn-1", metadata: { runtime: { engine: "codex", segmentId: "segment-1" } },
  messages: [{ role: "user", text: "Hi", messageId: "m-1" }] }];

const midDelivery = { version: 3, segmentId: "segment-1", engine: "codex", configuration, binding: { threadId: "t-1" },
  seen: { "turn-1/user/": "v1" }, seenThrough: 41, lastEngine: "codex", predecessors: [],
  request: { messageId: "m-7", text: "Hi", attachments: [], at, origin: "user", message: "Earlier context\n\nHi", displayMessage: "Hi",
    displayAttachments: [], attachmentIds: [], seen: {}, seenThrough: 41, attempted: true, threadId: "t-1",
    turnMetadata: { runtime: { engine: "codex" } } } };

const reservation = { version: 3, segmentId: "segment-1", engine: "codex", configuration, binding: { threadId: "t-1" },
  seen: { "turn-1/user/": "v1" }, lastEngine: "codex", predecessors: [],
  request: { messageId: "m-8", text: "With a file", attachments: [{ attachmentId: "file-1" }], at, origin: "user",
    attempted: false, attachmentManifest: "manifest-1" } };

const preparing = { version: 3, segmentId: "segment-1", engine: "codex", configuration, binding: { threadId: "t-1" },
  seen: { "turn-1/user/": "v1" }, seenThrough: 41, lastEngine: "codex", predecessors: [],
  replacement: { segmentId: "segment-2", engine: "claude", configuration, reason: "renewal", preparedAt: at,
    request: { operationId: "op-1", expectedSegmentId: "segment-1", operation: "replace", briefing: "Handover" },
    continuity: "Earlier context", continuityAttachments: [], seen: {} } };

const replacedPredecessor = { segmentId: "segment-1", engine: "codex", configuration, binding: { threadId: "t-1" },
  seen: { "turn-1/user/": "v1" }, seenThrough: 40, successorId: "segment-2", preparedAt: at,
  replacement: { operationId: "op-1", expectedSegmentId: "segment-1", operation: "replace", briefing: "Handover" } };

const ready = { version: 3, segmentId: "segment-2", engine: "claude", configuration, binding: { conversationId: "c-2" },
  seen: {}, lastEngine: "codex", continuity: "Earlier context", continuityAttachments: [], predecessors: [replacedPredecessor] };

const accepted = { version: 3, segmentId: "segment-2", engine: "claude", configuration, binding: { conversationId: "c-2" },
  seen: { "turn-2/user/": "v2" }, seenThrough: 44, lastEngine: "claude",
  predecessors: [{ ...replacedPredecessor, acceptedAt, successorConversationId: "c-2" }] };

const opencode = { version: 3, segmentId: "segment-2", engine: "opencode", configuration,
  binding: { sessionId: "s-2", databasePath: "/shared/second.db", workdir: "/workspace" },
  seen: { "turn-2/user/": "v2" }, seenThrough: 9, lastEngine: "opencode",
  predecessors: [{ segmentId: "segment-1", engine: "opencode", configuration,
    binding: { sessionId: "s-1", databasePath: "/shared/first.db", workdir: "/workspace" }, seen: { "turn-1/user/": "v1" }, seenThrough: 4,
    request: { messageId: "m-3", text: "Shadowed", attachments: [], at, origin: "user", inspectionOnly: true, threadId: "s-1" },
    successorId: "segment-2", replacement: { operationId: "op-2", expectedSegmentId: "segment-1", operation: "select" } }] };

const { version: _version, lastEngine: _lastEngine, predecessors: _predecessors, ...codexSegment } = midDelivery;
const api = { version: 3, segmentId: "segment-3", engine: "api", configuration, seen: { "turn-2/user/": "v2" }, seenThrough: 12,
  lastEngine: "codex", historyAfterTurnId: "turn-1",
  predecessors: [{ ...codexSegment, successorId: "segment-3",
    replacement: { operationId: "op-3", expectedSegmentId: "segment-1", operation: "select" } }] };

const fixtures = { midDelivery, reservation, preparing, ready, accepted, opencode, api };

/**
 * The version 3 runtime's projection of a version 3 record, as its delivery's changeover state read it: each engine's
 * latest retained segment, its pending prompt, and the replacement preparing or waiting for its briefing.
 */
async function todaysChangeover(state) {
  const copy = value => structuredClone(value);
  const retained = [...new Map([...state.predecessors, state].map(segment => [segment.segmentId, segment])).values()];
  const engines = Object.fromEntries(retained.filter(segment => segment.engine !== "api").map(segment => {
    const pending = segment.request;
    return [segment.engine, { seen: copy(segment.seen),
      ...(segment.seenThrough !== undefined ? { seenThrough: segment.seenThrough } : {}),
      ...(typeof pending?.message === "string" || pending?.inspectionOnly ? { pending: copy({ ...pending,
        ...(pending.inspectionOnly ? { attempted: true, displayMessage: pending.text, displayAttachments: pending.attachments } : {}) }) } : {}) }];
  }));
  const predecessor = state.engine !== "api" && state.predecessors.findLast(segment => segment.successorId === state.segmentId &&
    segment.segmentId !== state.segmentId && segment.replacement?.operation === "replace" && !segment.acceptedAt);
  const preparing = state.replacement?.request?.operation === "replace" ? state.replacement : null;
  return { lastEngine: state.lastEngine, engines,
    ...(preparing ? { replacement: { engineId: preparing.engine, status: "preparing",
      operationId: preparing.request.operationId, handover: preparing.request.briefing || "",
      bindingNames: ["binding"], previous: { engineId: state.engine, conversationId: conversationNativeIdentity(state) },
      ...(preparing.preparedAt ? { preparedAt: preparing.preparedAt } : {}) } }
      : predecessor ? { replacement: { engineId: state.engine, status: "ready",
        operationId: predecessor.replacement.operationId, handover: predecessor.replacement.briefing || "",
        previous: { engineId: predecessor.engine, conversationId: conversationNativeIdentity(predecessor) },
        ...(predecessor.preparedAt ? { preparedAt: predecessor.preparedAt } : {}) } } : {}) };
}

const upgrade = (runtime, options = {}) => upgradeConversationRuntimeState({ metadata: { application: { retained: true }, runtime },
  conversationLog, ...options });

// Version 4 keeps, beside today's projection, the API segment's history and the retired native conversations.
function projectionOf(changeover) {
  const { retiredConversations: _retired, engines: { api: _api, ...engines }, ...rest } = changeover;
  return { ...rest, engines };
}

// A version 4 pending attempt holds its message id and what its engine was given; the authored fields (text, attachments,
// at, origin, error, attachmentManifest and the rest) stay on `request` alone, so no second copy of them can go stale.
const pendingFields = ["messageId", "message", "displayMessage", "displayAttachments", "attachmentIds", "data", "seen", "seenThrough",
  "attempted", "threadId", "turnMetadata", "contextText", "contextAttachments", "inspectionOnly"];
const nativeOf = pending => Object.fromEntries(Object.entries(pending).filter(([name]) => pendingFields.includes(name)));

// Today's projection without the authored fields its pending attempts repeated from their request.
function withoutAuthoredFields(changeover) {
  return { ...changeover, engines: Object.fromEntries(Object.entries(changeover.engines).map(([engine, entry]) =>
    [engine, entry.pending ? { ...entry, pending: nativeOf(entry.pending) } : entry])) };
}

// The property: version 4's changeover is today's projection, less the API entry and the retired conversations (checked on their
// own below) and less the authored fields each pending attempt repeated; the current request read with its pending attempt
// is the request today's runtime read.
test("every version 3 record's changeover is exactly what today's runtime reads from it", async () => {
  for (const [name, runtime] of Object.entries(fixtures)) {
    const before = structuredClone(runtime);
    const result = upgrade(runtime);
    assert.equal(result.changed, true, name);
    assert.equal(result.metadata.runtime.version, 4, name);
    assert.deepEqual(result.metadata.application, { retained: true }, name);
    assert.deepEqual(projectionOf(result.metadata.runtime.changeover), withoutAuthoredFields(await todaysChangeover(before)), name);
    assert.deepEqual(conversationRuntimeRequest(result.metadata.runtime), before.request, name);
    assert.deepEqual(runtime, before, `${name}: the source is not mutated`);
  }
});

test("version 4 keeps the registry and moves continuity, the native prompt and the delivered engine into changeover", () => {
  const { runtime } = upgrade(midDelivery).metadata;
  const { seen: _seen, seenThrough: _seenThrough, lastEngine: _lastEngine, request, ...registry } = midDelivery;
  assert.deepEqual(runtime, { ...registry, version: 4,
    request: { messageId: "m-7", text: "Hi", attachments: [], at, origin: "user" },
    changeover: { lastEngine: "codex", engines: { codex: { seen: { "turn-1/user/": "v1" }, seenThrough: 41, pending: { messageId: "m-7",
      message: "Earlier context\n\nHi", displayMessage: "Hi", displayAttachments: [], attachmentIds: [], seen: {}, seenThrough: 41,
      attempted: true, threadId: "t-1", turnMetadata: { runtime: { engine: "codex" } } } } } } });
  assert.deepEqual(conversationRuntimeRequest(runtime), request, "The request read with its pending attempt is the version 3 request");
  assert.notEqual(runtime.changeover.engines.codex.seen, midDelivery.seen, "Seen maps are copied, not shared");
});

test("an unsent reservation stays on the authored request", () => {
  const { runtime } = upgrade(reservation).metadata;
  assert.deepEqual(runtime.request, reservation.request);
  assert.deepEqual(runtime.changeover, { lastEngine: "codex", engines: { codex: { seen: { "turn-1/user/": "v1" } } } });
});

test("a preparing replacement keeps its allocation and a ready successor is recorded as ready", () => {
  const prepared = upgrade(preparing).metadata.runtime;
  assert.deepEqual(prepared.replacement, preparing.replacement);
  assert.deepEqual(prepared.changeover.replacement, { engineId: "claude", status: "preparing", operationId: "op-1",
    handover: "Handover", bindingNames: ["binding"], previous: { engineId: "codex", conversationId: "t-1" }, preparedAt: at });

  const successor = upgrade(ready).metadata.runtime;
  assert.deepEqual(successor.predecessors, ready.predecessors);
  assert.deepEqual(successor.continuity, ready.continuity);
  assert.deepEqual(successor.changeover, { lastEngine: "codex",
    engines: { codex: { seen: { "turn-1/user/": "v1" }, seenThrough: 40 }, claude: { seen: {} } },
    replacement: { engineId: "claude", status: "ready", operationId: "op-1", handover: "Handover",
      previous: { engineId: "codex", conversationId: "t-1" }, preparedAt: at } });
});

test("accepted predecessors become retired conversations, in predecessor order", () => {
  const second = { ...replacedPredecessor, segmentId: "segment-0", engine: "claude", binding: { conversationId: "c-0" },
    successorId: "segment-1", acceptedAt: at, successorConversationId: "t-1",
    replacement: { operationId: "op-0", expectedSegmentId: "segment-0", operation: "replace" } };
  const { runtime } = upgrade({ ...accepted, predecessors: [second, ...accepted.predecessors] }).metadata;
  assert.deepEqual(runtime.changeover.retiredConversations, [
    { engineId: "claude", conversationId: "c-0", operationId: "op-0", successorConversationId: "t-1", acceptedAt: at },
    { engineId: "codex", conversationId: "t-1", operationId: "op-1", successorConversationId: "c-2", acceptedAt }]);
  assert.equal(Object.hasOwn(runtime.changeover, "replacement"), false);
  assert.deepEqual(runtime.predecessors, [second, ...accepted.predecessors]);
});

test("each OpenCode integration keeps its binding and a shadowed predecessor keeps its own pending request", () => {
  const { runtime } = upgrade(opencode).metadata;
  assert.deepEqual(runtime.binding, opencode.binding);
  assert.deepEqual(runtime.predecessors, opencode.predecessors);
  assert.deepEqual(runtime.changeover.engines, { opencode: { seen: { "turn-2/user/": "v2" }, seenThrough: 9 } });
});

test("an API segment keeps its history in changeover and its predecessor's pending prompt stays readable", () => {
  const { runtime } = upgrade(api).metadata;
  assert.equal(Object.hasOwn(runtime, "seen"), false);
  assert.equal(runtime.historyAfterTurnId, "turn-1");
  assert.deepEqual(runtime.predecessors, api.predecessors);
  assert.deepEqual(runtime.changeover.engines, { api: { seen: { "turn-2/user/": "v2" }, seenThrough: 12 },
    codex: { seen: { "turn-1/user/": "v1" }, seenThrough: 41, pending: nativeOf(api.predecessors[0].request) } });
});

test("a version 2 inspection-only request becomes a pending receipt inspection in the same call", async () => {
  const request = { messageId: "m-2", text: "Old", attachments: [{ attachmentId: "file-2" }], at, origin: "user" };
  const version2 = { version: 2, segmentId: "segment-1", engine: "codex", configuration, binding: { threadId: "t-1" },
    seen: { "turn-1/user/": "v1" }, predecessors: [], request };
  const before = structuredClone(version2);
  const result = upgrade(version2);
  assert.match(result.warnings[0], /not reconstructed.*not be replayed/);
  assert.deepEqual(result.metadata.runtime.request, request);
  assert.deepEqual(result.metadata.runtime.changeover, { lastEngine: "codex", engines: { codex: { seen: { "turn-1/user/": "v1" },
    pending: { messageId: "m-2", inspectionOnly: true, threadId: "t-1", attempted: true, displayMessage: "Old", displayAttachments: request.attachments } } } });
  // The version 3 record the earlier upgrade made of it: the request marked for receipt inspection, the delivered engine from the log.
  const version3 = { ...version2, version: 3, lastEngine: "codex", request: { ...request, inspectionOnly: true, threadId: "t-1" } };
  assert.deepEqual(result.metadata.runtime.changeover, withoutAuthoredFields(await todaysChangeover(version3)));
  assert.deepEqual(version2, before);
});

// OpenCode integration A, then integration B, then Claude, then back to A: version 3 read integration B's segment as OpenCode's
// changeover entry, though A is current and keeps its own history cursor and request. Version 4 has one entry per engine, so it
// cannot store today's read without losing A's own continuity.
const integration = name => ({ ...configuration, integrationId: name });
const shadowed = request => ({ version: 3, segmentId: "oc-a", engine: "opencode", configuration: integration("a"),
  binding: { sessionId: "s-a", databasePath: "/shared/a.db", workdir: "/workspace" }, seen: { "turn-1/user/": "v1", "turn-3/user/": "v3" },
  seenThrough: 12, lastEngine: "claude", ...(request.a ? { request: request.a } : {}),
  predecessors: [{ segmentId: "oc-a", engine: "opencode", configuration: integration("a"),
    binding: { sessionId: "s-a", databasePath: "/shared/a.db", workdir: "/workspace" }, seen: { "turn-1/user/": "v1" }, seenThrough: 4,
    successorId: "oc-b", replacement: { operationId: "to-b", expectedSegmentId: "oc-a", operation: "select" } },
  { segmentId: "oc-b", engine: "opencode", configuration: integration("b"),
    binding: { sessionId: "s-b", databasePath: "/shared/b.db", workdir: "/workspace" }, seen: { "turn-2/user/": "v2" }, seenThrough: 8,
    ...(request.b ? { request: request.b } : {}),
    successorId: "claude-1", replacement: { operationId: "to-claude", expectedSegmentId: "oc-b", operation: "select" } },
  { segmentId: "claude-1", engine: "claude", configuration, binding: { conversationId: "c-1" }, seen: {}, seenThrough: 10,
    successorId: "oc-a", replacement: { operationId: "back-to-a", expectedSegmentId: "claude-1", operation: "select" } }] });
const attemptOn = (messageId, threadId) => ({ messageId, text: "Hello", attachments: [], at, origin: "user", message: "Hello",
  displayMessage: "Hello", displayAttachments: [], attachmentIds: [], seen: {}, attempted: true, threadId });

test("a current segment whose engine entry another retained segment shadows is refused, in each request state", () => {
  for (const [name, requests] of [["B pending, A without a request", { b: attemptOn("m-b", "s-b") }],
    ["A and B each pending", { a: attemptOn("m-a", "s-a"), b: attemptOn("m-b", "s-b") }],
    ["A pending, B without a request", { a: attemptOn("m-a", "s-a") }]]) {
    const metadata = { runtime: shadowed(requests) };
    const before = structuredClone(metadata);
    assert.throws(() => upgradeConversationRuntimeState({ metadata, conversationLog }),
      { code: "conversation_runtime_upgrade_unavailable" }, name);
    assert.deepEqual(metadata, before, name);
  }
});

test("a selection's restored engine entry holds only its pending attempt's native fields", () => {
  const attempt = attemptOn("m-c", "c-1");
  const state = upgrade(midDelivery).metadata.runtime;
  delete state.request;
  delete state.changeover.engines.codex.pending;
  const request = { operationId: "to-claude", expectedSegmentId: "segment-1", engine: "claude", operation: "select" };
  releaseConversationRuntimeBinding(state, { segmentId: "claude-1", engine: "claude", configuration, binding: { conversationId: "c-1" },
    seen: {}, continuity: undefined, continuityAttachments: [], submission: attempt }, request, "claude");
  assert.deepEqual(state.changeover.engines.claude, { seen: {}, pending: nativeOf(attempt) });
  assert.deepEqual(state.request, { messageId: "m-c", text: "Hello", attachments: [], at, origin: "user" });
  assert.deepEqual(conversationRuntimeRequest(state), attempt);
});

test("a version 4 record is returned unchanged", () => {
  const metadata = upgrade(ready).metadata;
  const before = structuredClone(metadata);
  const result = upgradeConversationRuntimeState({ metadata, conversationLog });
  assert.deepEqual(result, { metadata, changed: false, warnings: [] });
  assert.equal(result.metadata, metadata);
  assert.deepEqual(metadata, before);
});

test("ambiguous or malformed records are refused without being changed", () => {
  const version4 = upgrade(ready).metadata.runtime;
  const refused = {
    "a preparing replacement beside a ready successor": { ...ready, replacement: { ...preparing.replacement, segmentId: "segment-3",
      request: { ...preparing.replacement.request, expectedSegmentId: "segment-2" } } },
    "two ready predecessors": { ...ready, predecessors: [replacedPredecessor, { ...replacedPredecessor, segmentId: "segment-0" }] },
    "a version 3 record that already has changeover": { ...midDelivery, changeover: { lastEngine: "codex", engines: {} } },
    "a version 4 engine that is not an object": { ...version4, changeover: { ...version4.changeover, engines: { codex: "seen" } } },
    "a version 4 replacement with an unknown status": { ...version4,
      changeover: { ...version4.changeover, replacement: { ...version4.changeover.replacement, status: "done" } } },
    "a version 4 record without changeover": { ...version4, changeover: undefined },
    "an unfinished Undo": { ...midDelivery, request: undefined, replacement: { ...preparing.replacement, reason: "rewind" } },
    "an older OpenCode database binding": { ...opencode, binding: { sessionId: "s-2", workdir: "/workspace" } }
  };
  for (const [name, runtime] of Object.entries(refused)) {
    const metadata = { runtime };
    const before = structuredClone(metadata);
    assert.throws(() => upgradeConversationRuntimeState({ metadata, conversationLog }),
      { code: "conversation_runtime_upgrade_unavailable" }, name);
    assert.deepEqual(metadata, before, name);
  }
});
