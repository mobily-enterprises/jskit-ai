import { isAbsolute } from "node:path";
import { prepareCopiedConversationAgentRun } from "./agentRun.js";

const engines = new Set(["api", "claude", "codex", "opencode"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
// A saved history cursor (seenThrough) is a storage revision.
const badCursor = value => Object.hasOwn(value, "seenThrough") && (!Number.isSafeInteger(value.seenThrough) || value.seenThrough < 0);
// The history cursor a segment or request keeps, as its own fields.
const cursorOf = value => value.seenThrough === undefined ? {} : { seenThrough: value.seenThrough };

function invalid(message) {
  throw Object.assign(new Error(message), { code: "conversation_runtime_upgrade_unavailable" });
}

export function hasUnfinishedConversationRewind(runtime) {
  const pending = runtime?.replacement;
  return pending?.reason === "rewind" || pending?.request?.reason === "rewind" ||
    object(pending?.request) && Object.hasOwn(pending.request, "throughTurnId") ||
    Array.isArray(pending?.supersededTurns) && pending.supersededTurns.length > 0;
}

// A segment's registry and, unless its continuity lives in a version 4 changeover record (`continuity: false`), its history cursor.
function validateSegment(segment, { continuity = true } = {}) {
  if (!object(segment) || !engines.has(segment.engine) || typeof segment.segmentId !== "string" ||
      !segment.segmentId || !object(segment.configuration) ||
      continuity && (!object(segment.seen) || Object.values(segment.seen).some(value => typeof value !== "string") || badCursor(segment)) ||
      Object.hasOwn(segment, "preparedAt") && typeof segment.preparedAt !== "string") {
    invalid("Conversation runtime has an unsupported segment. Inspect its saved state before upgrading.");
  }
  if (segment.engine !== "api" && !object(segment.binding)) {
    invalid("A native conversation has no saved binding. Restore its exact identity before upgrading.");
  }
  if (segment.engine === "opencode" && segment.binding.sessionId &&
      (typeof segment.binding.databasePath !== "string" || !segment.binding.databasePath)) {
    invalid("This OpenCode conversation uses an older private database binding. A complete offline native-history upgrade is required before this metadata upgrade; its database was not changed.");
  }
}

const nativeIdentityField = engine => engine === "codex" ? "threadId" : engine === "claude" ? "conversationId" : "sessionId";

/** The saved binding field that holds a native segment's conversation identity. */
export function conversationNativeIdentity(segment) {
  return segment.binding?.[nativeIdentityField(segment.engine)];
}

export function conversationNativeBinding(engine, id) {
  return { [nativeIdentityField(engine)]: id };
}

function inspectRequest(request, segment, version, warnings) {
  if (request === undefined) return;
  if (!object(request) || typeof request.messageId !== "string" || !request.messageId ||
      typeof request.text !== "string" || !Array.isArray(request.attachments) ||
      typeof request.at !== "string") {
    invalid("Conversation runtime has an unsupported pending request. Inspect it before upgrading.");
  }
  if (segment.engine === "api") return;
  const threadId = conversationNativeIdentity(segment);
  if (version === 3 && !Object.hasOwn(request, "inspectionOnly")) {
    if (typeof request.attempted !== "boolean" || request.attempted &&
        (typeof threadId !== "string" || !threadId || request.threadId !== threadId || typeof request.message !== "string") ||
        Object.hasOwn(request, "message") && (typeof request.message !== "string" || typeof request.displayMessage !== "string" ||
          !Array.isArray(request.displayAttachments) || !Array.isArray(request.attachmentIds) || !object(request.seen) || badCursor(request)) ||
        Object.hasOwn(request, "contextText") && (typeof request.contextText !== "string" || !Array.isArray(request.contextAttachments)) ||
        Object.hasOwn(request, "attachmentManifest") && typeof request.attachmentManifest !== "string") {
      invalid("A native delivery journal has an unsupported frozen prompt or identity. Inspect it before upgrading.");
    }
    return;
  }
  if (typeof threadId !== "string" || !threadId) {
    invalid("A pending native request has no exact saved conversation identity. Resolve its delivery with the previous candidate before upgrading; it cannot be replayed safely.");
  }
  if (version === 3) {
    if (request.inspectionOnly !== true || request.threadId !== threadId || Object.hasOwn(request, "message")) {
      invalid("An inspection-only request conflicts with its saved native identity or prompt. Inspect it before upgrading.");
    }
    return;
  }
  if (["message", "displayMessage", "displayAttachments", "attachmentIds", "attempted", "threadId", "turnMetadata", "inspectionOnly",
    "contextText", "contextAttachments", "attachmentManifest"]
    .some(name => Object.hasOwn(request, name))) {
    invalid("A version 2 pending request contains unknown native delivery fields. Inspect it before upgrading.");
  }
  // Version 2 saved authored content and a cursor, but never the rendered prompt.
  // The existing exact binding is enough for receipt inspection, never replay.
  request.inspectionOnly = true;
  request.threadId = threadId;
  warnings.push(`The retained ${segment.engine} request requires native receipt inspection. Its missing prompt was not reconstructed and will not be replayed.`);
}

/** Literal replacement state assembly shared by live and explicit offline callers. */
// A new API segment's history starts after the turn last saved when it was made (`historyAfterTurnId`): the turns
// before it reach the model only through the segment's briefing, so its turns never read them again.
const historyStartOf = value => value.historyAfterTurnId ? { historyAfterTurnId: value.historyAfterTurnId } : {};

export function createConversationRuntimeReplacement({ request, engine, configuration, reason, segmentId, continuity, seen, seenThrough, historyAfterTurnId, destination }) {
  return { request, engine, configuration, reason, segmentId,
    continuity: continuity.text, continuityAttachments: continuity.attachments, seen, ...cursorOf({ seenThrough }), ...historyStartOf({ historyAfterTurnId }),
    ...(destination ? { binding: destination.binding || null, submission: destination.request } : {}) };
}

// The fields of a pending native attempt, which version 4 keeps in its engine's changeover entry
// (`changeover.engines[engine].pending`): its message id and what its engine was given. The authored fields stay on `request`.
const pendingPromptFields = ["messageId", "message", "displayMessage", "displayAttachments", "attachmentIds", "data", "seen", "seenThrough",
  "attempted", "threadId", "turnMetadata", "contextText", "contextAttachments", "inspectionOnly"];
// The native delivery fields a version 3 request carries beside its authored ones; its message id and data are both.
const nativeRequestFields = pendingPromptFields.filter(name => !["messageId", "data"].includes(name));

// A version 3 request's pending prompt, as the changeover reads it: a frozen prompt, or a receipt to inspect.
function pendingPrompt(request) {
  if (typeof request?.message !== "string" && !request?.inspectionOnly) return undefined;
  const prompt = { ...request,
    ...(request.inspectionOnly ? { attempted: true, displayMessage: request.text, displayAttachments: request.attachments } : {}) };
  return structuredClone(Object.fromEntries(Object.entries(prompt).filter(([name]) => pendingPromptFields.includes(name))));
}

/** The changeover record of the replacement `predecessor` prepared, whose briefing waits for `engine`'s first delivery. */
function readyChangeoverReplacement(engine, predecessor) {
  return { engineId: engine, status: "ready", operationId: predecessor.replacement.operationId,
    handover: predecessor.replacement.briefing || "", previous: { engineId: predecessor.engine, conversationId: conversationNativeIdentity(predecessor) },
    ...(predecessor.preparedAt ? { preparedAt: predecessor.preparedAt } : {}) };
}

/**
 * The retained segments whose native replacement (`replace`) still waits for this native segment, its successor, to deliver
 * its briefing: one at most once a conversation runs on version 4. A selection's predecessor waits for nothing.
 */
export function conversationReplacementsAwaitingBriefing(state) {
  return state.engine === "api" ? [] : state.predecessors.filter(segment => segment.successorId === state.segmentId &&
    segment.segmentId !== state.segmentId && segment.replacement?.operation === "replace" && !segment.acceptedAt);
}

/** A request without its native delivery fields: the authored request version 4 keeps on `request`. */
export function authoredConversationRequest(request) {
  return Object.fromEntries(Object.entries(request).filter(([name]) => !nativeRequestFields.includes(name)));
}

/** The changeover entry of a version 4 runtime's current engine: its history cursor and its pending attempt. */
export function conversationRuntimeContinuity(runtime) {
  return runtime.changeover.engines[runtime.engine] ??= { seen: {} };
}

/**
 * The current request of a version 4 runtime as its engine left it: the authored request with its engine's
 * pending attempt of it, the one record a version 3 request was.
 */
export function conversationRuntimeRequest(runtime) {
  const pending = runtime.changeover.engines[runtime.engine]?.pending;
  return runtime.request && pending?.messageId === runtime.request.messageId ? { ...runtime.request, ...pending } : runtime.request;
}

/** Records that a version 4 runtime's current request was not sent: its engine's pending attempt of it, or else the request. */
export function markConversationRuntimeRequestNotSent(runtime) {
  const attempt = conversationRuntimeContinuity(runtime).pending;
  if (attempt?.messageId === runtime.request.messageId) attempt.attempted = false;
  else runtime.request.attempted = false;
}

/** Drops the current request of a version 4 runtime, with its engine's pending attempt of it. */
export function dropConversationRuntimeRequest(runtime) {
  const binding = runtime.changeover.engines[runtime.engine];
  if (binding?.pending && binding.pending.messageId === runtime.request?.messageId) delete binding.pending;
  delete runtime.request;
}

/**
 * The current segment as a retained predecessor keeps it: its registry, and as its restore snapshot the history
 * cursor of its engine's changeover entry and its request as its engine left it.
 */
export function retainedConversationRuntimeSegment(state) {
  const continuity = state.changeover.engines[state.engine] || { seen: {} };
  return { segmentId: state.segmentId, engine: state.engine, configuration: state.configuration, binding: state.binding,
    seen: continuity.seen, ...cursorOf(continuity), request: conversationRuntimeRequest(state) };
}

export function releaseConversationRuntimeBinding(state, pending, request, engine) {
  const preparing = state.changeover.replacement?.status === "preparing" ? state.changeover.replacement : null;
  const { request: retained, ...segment } = retainedConversationRuntimeSegment(state);
  state.predecessors.push({ ...segment, continuity: state.continuity, continuityAttachments: state.continuityAttachments, request: retained,
    successorId: pending.segmentId, replacement: request,
    ...(preparing?.preparedAt ? { preparedAt: preparing.preparedAt } : {}) });
  delete state.historyAfterTurnId;
  Object.assign(state, { engine, configuration: pending.configuration, binding: pending.binding,
    segmentId: pending.segmentId, continuity: pending.continuity, continuityAttachments: pending.continuityAttachments,
    ...historyStartOf(pending) });
  // The successor's engine entry is restored from the snapshot the replacement saved, with its pending attempt.
  const prompt = engine === "api" ? undefined : pendingPrompt(pending.submission);
  state.changeover.engines[engine] = { seen: pending.seen, ...cursorOf(pending), ...(prompt ? { pending: prompt } : {}) };
  if (pending.submission) state.request = prompt ? authoredConversationRequest(pending.submission) : pending.submission;
  else delete state.request;
}

export function finishConversationRuntimeReplacement(state, { engine, selection, retireNative, pending, value }) {
  if (value) {
    // An API successor keeps the history its replacement started from, and briefs nothing natively.
    if (engine === "api") {
      const { replacement: _briefed, ...record } = value;
      state.changeover = { ...record, engines: { ...value.engines, api: state.changeover.engines.api } };
    } else state.changeover = value;
  } else {
    if (engine !== "api" && (!selection || retireNative === true || engine === "opencode" && !pending.binding.sessionId)) {
      state.changeover.lastEngine = "";
    }
    // A native segment that succeeds a replacement no native conversation prepared, or that a selection returns to,
    // still delivers that replacement's briefing first; another one has no replacement waiting for it.
    const predecessor = conversationReplacementsAwaitingBriefing(state).at(-1);
    if (predecessor) state.changeover.replacement = readyChangeoverReplacement(engine, predecessor);
    else if (state.changeover.replacement?.status === "ready") delete state.changeover.replacement;
  }
  delete state.replacement;
}

/** Paths are resolved and authorized by the caller; this constructor performs no I/O. */
export function createInertCodexConversationBinding({ workdir, configRoot }) {
  return { threadId: "", workdir, configRoot, executionId: "" };
}

function retireCodexBinding(runtime, retirement) {
  const keys = ["operationId", "successorSegmentId", "expectedSegmentId", "expectedThreadId", "expectedToolSchemaIdentity", "workdir", "configRoot"];
  if (!object(retirement) || Object.keys(retirement).some(key => !keys.includes(key)) ||
      typeof retirement.operationId !== "string" || typeof retirement.successorSegmentId !== "string" ||
      !/^[\w-]{1,128}$/u.test(retirement.operationId || "") ||
      !/^[\w-]{1,128}$/u.test(retirement.successorSegmentId || "") ||
      typeof retirement.expectedSegmentId !== "string" || !retirement.expectedSegmentId ||
      typeof retirement.expectedThreadId !== "string" || !retirement.expectedThreadId ||
      typeof retirement.expectedToolSchemaIdentity !== "string" || !/^[a-f0-9]{64}$/u.test(retirement.expectedToolSchemaIdentity) ||
      typeof retirement.workdir !== "string" || !isAbsolute(retirement.workdir) ||
      typeof retirement.configRoot !== "string" || !isAbsolute(retirement.configRoot)) {
    invalid("Offline Codex retirement requires immutable operation/successor IDs, the exact old native tuple, and verified physical paths.");
  }
  if (runtime.version !== 4 || runtime.engine !== "codex" || !object(runtime.binding) ||
      runtime.request !== undefined || runtime.replacement !== undefined ||
      runtime.segmentId !== retirement.expectedSegmentId || runtime.binding.threadId !== retirement.expectedThreadId ||
      runtime.binding.toolSchemaIdentity !== retirement.expectedToolSchemaIdentity ||
      runtime.binding.workdir !== retirement.workdir || runtime.binding.configRoot !== retirement.configRoot ||
      retirement.successorSegmentId === runtime.segmentId ||
      runtime.predecessors.some(segment => segment.segmentId === retirement.successorSegmentId ||
        segment.successorId === retirement.successorSegmentId || segment.replacement?.operationId === retirement.operationId)) {
    invalid("Offline Codex retirement conflicts with its saved native identity, pending delivery, paths or retained replacement IDs.");
  }
  const request = { operationId: retirement.operationId, expectedSegmentId: runtime.segmentId,
    engine: "codex", configuration: structuredClone(runtime.configuration), retireNative: true, operation: "select" };
  const pending = createConversationRuntimeReplacement({ request, engine: "codex", configuration: structuredClone(runtime.configuration),
    reason: "model-change", segmentId: retirement.successorSegmentId, continuity: { text: undefined, attachments: [] }, seen: {} });
  pending.binding = createInertCodexConversationBinding(retirement);
  releaseConversationRuntimeBinding(runtime, pending, request, "codex");
  finishConversationRuntimeReplacement(runtime, { engine: "codex", selection: true, retireNative: true, pending });
}

/** Validates a saved runtime and its retained requests. A version 2 request is
 * marked inspection-only in place, so the upgrade passes its own copy. */
function validateConversationRuntimeState(runtime, warnings) {
  if (!object(runtime) || ![2, 3].includes(runtime.version) || !Array.isArray(runtime.predecessors)) {
    invalid("This conversation has an unsupported runtime version. Inspect its original format and provide an offline conversion before opening it.");
  }
  if (hasUnfinishedConversationRewind(runtime)) {
    invalid("This conversation has an unfinished Undo operation from an earlier runtime. Inspect its saved native and local history offline before upgrading; no history was changed.");
  }
  if (runtime.version === 3 && (typeof runtime.lastEngine !== "string" || runtime.lastEngine && !engines.has(runtime.lastEngine))) {
    invalid("Conversation runtime has an invalid last-delivered engine. Inspect it before upgrading.");
  }
  for (const segment of [...runtime.predecessors, runtime]) {
    validateSegment(segment);
    inspectRequest(segment.request, segment, runtime.version, warnings);
  }
  validateReplacementAllocation(runtime.replacement, runtime.version, warnings);
}

/** An unfinished replacement's allocation: its destination's registry and the request it restores. */
function validateReplacementAllocation(pending, version, warnings) {
  if (pending === undefined) return;
  if (!object(pending) || !engines.has(pending.engine) || typeof pending.segmentId !== "string" ||
      !pending.segmentId || !object(pending.configuration) ||
      Object.hasOwn(pending, "preparedAt") && typeof pending.preparedAt !== "string") {
    invalid("Conversation runtime has an unsupported unfinished replacement. Finish or inspect it before upgrading.");
  }
  if (pending.binding) {
    validateSegment(pending);
    inspectRequest(pending.submission, pending, version, warnings);
  } else if (pending.submission !== undefined) {
    invalid("An unfinished replacement has a request without its exact saved binding. Inspect it before upgrading.");
  }
}

const changeoverStatuses = new Set(["preparing", "ready", "accepted"]);

/** Version 3 to 4: stores the changeover projection version 3 records left to every read, and keeps the registry. */
function convertToVersion4(runtime) {
  const readyPredecessors = conversationReplacementsAwaitingBriefing(runtime);
  const preparing = runtime.replacement?.request?.operation === "replace" ? runtime.replacement : null;
  if (readyPredecessors.length > 1 || preparing && readyPredecessors.length) {
    invalid("This conversation has more than one unfinished replacement. Inspect which one its native engine accepted before upgrading.");
  }
  const [predecessor] = readyPredecessors;
  // The latest retained segment of each engine; a segment saved twice counts once, as its latest copy, at its first place.
  const retained = [...new Map([...runtime.predecessors, runtime].map(segment => [segment.segmentId, segment])).values()];
  // Version 3 read a later retained segment of the current engine (another OpenCode integration) as that engine's entry, while
  // the current segment kept its own history cursor and request. One entry per engine cannot keep both.
  if (retained.findLast(segment => segment.engine === runtime.engine) !== runtime) {
    invalid("This conversation's current segment shares its engine's delivery state with a later retained segment of that engine (another OpenCode integration). Select another engine or integration before upgrading, or inspect its saved state; it was not changed.");
  }
  const engines = Object.fromEntries(retained.map(segment => {
    const pending = segment.engine === "api" ? undefined : pendingPrompt(segment.request);
    return [segment.engine, { seen: structuredClone(segment.seen), ...cursorOf(segment), ...(pending ? { pending } : {}) }];
  }));
  const retiredConversations = runtime.predecessors.filter(segment => segment.acceptedAt).map(segment => ({
    engineId: segment.engine, conversationId: conversationNativeIdentity(segment), operationId: segment.replacement?.operationId,
    successorConversationId: segment.successorConversationId, acceptedAt: segment.acceptedAt }));
  const changeover = { lastEngine: runtime.lastEngine, engines,
    ...(preparing ? { replacement: { engineId: preparing.engine, status: "preparing",
      operationId: preparing.request.operationId, handover: preparing.request.briefing || "",
      bindingNames: ["binding"], previous: { engineId: runtime.engine, conversationId: conversationNativeIdentity(runtime) },
      ...(preparing.preparedAt ? { preparedAt: preparing.preparedAt } : {}) } }
      : predecessor ? { replacement: readyChangeoverReplacement(runtime.engine, predecessor) } : {}),
    ...(retiredConversations.length ? { retiredConversations } : {}) };
  // The current request's own pending prompt moves to its engine's entry, its authored fields stay.
  if (runtime.engine !== "api" && pendingPrompt(runtime.request)) runtime.request = authoredConversationRequest(runtime.request);
  delete runtime.seen;
  delete runtime.seenThrough;
  delete runtime.lastEngine;
  runtime.version = 4;
  runtime.changeover = changeover;
}

/** Whether a saved runtime is a version 4 record: its segment, its predecessors and its changeover record. */
export function isConversationRuntimeVersion4(runtime) {
  const changeover = runtime?.changeover;
  return object(runtime) && runtime.version === 4 && typeof runtime.segmentId === "string" && runtime.segmentId !== "" &&
    Array.isArray(runtime.predecessors) && object(changeover) && typeof changeover.lastEngine === "string" &&
    object(changeover.engines) && Object.values(changeover.engines).every(object) &&
    (changeover.replacement === undefined || object(changeover.replacement) && changeoverStatuses.has(changeover.replacement.status)) &&
    (changeover.retiredConversations === undefined || Array.isArray(changeover.retiredConversations));
}

function validateVersion4(runtime) {
  const changeover = runtime.changeover;
  if (!isConversationRuntimeVersion4(runtime)) {
    invalid("A version 4 conversation runtime has an unsupported changeover record. Inspect it before opening it.");
  }
  if (hasUnfinishedConversationRewind(runtime)) {
    invalid("This conversation has an unfinished Undo operation from an earlier runtime. Inspect its saved native and local history offline before upgrading; no history was changed.");
  }
  if (changeover.lastEngine && !engines.has(changeover.lastEngine)) {
    invalid("Conversation runtime has an invalid last-delivered engine. Inspect it before upgrading.");
  }
  // The registry is version 3's: retained segments keep their snapshots and requests as version 3 saved them, and the current
  // segment's request, read with its engine's pending attempt, is a version 3 request.
  for (const segment of runtime.predecessors) {
    validateSegment(segment);
    inspectRequest(segment.request, segment, 3, []);
  }
  validateSegment(runtime, { continuity: false });
  inspectRequest(conversationRuntimeRequest(runtime), runtime, 3, []);
  validateReplacementAllocation(runtime.replacement, 3, []);
}

/** Pure offline transform. The application owns enumeration, backups and publication.
 * It converts version 2 and 3 records to version 4 and returns version 4 records unchanged. An explicit Codex
 * `retirement` runs on the version 4 record, after its conversion. */
export function upgradeConversationRuntimeState({ metadata, conversationLog, retirement }) {
  if (!object(metadata) || !Array.isArray(conversationLog)) {
    invalid("Conversation runtime upgrade requires metadata and the complete stored transcript.");
  }
  if (metadata.runtime === undefined) {
    if (retirement !== undefined) invalid("Offline native retirement requires the exact saved runtime; it cannot create a historical binding.");
    return { metadata, changed: false, warnings: [] };
  }
  const source = metadata.runtime;
  if (retirement !== undefined && ![3, 4].includes(source?.version)) {
    invalid("Offline Codex retirement requires a version 3 or 4 runtime. Inspect its saved native identity before retiring it.");
  }
  const runtime = structuredClone(source);
  const warnings = [];
  if (source?.version === 4) {
    validateVersion4(source);
    if (retirement === undefined) return { metadata, changed: false, warnings };
  } else {
    validateConversationRuntimeState(runtime, warnings);
    if (Object.hasOwn(source, "changeover")) {
      invalid("A version 3 conversation runtime already has a changeover record. Inspect which one is current before upgrading.");
    }
    if (source.version === 2) runtime.lastEngine = lastDeliveredEngine(conversationLog);
    runtime.version = 3;
    convertToVersion4(runtime);
  }
  if (retirement !== undefined) retireCodexBinding(runtime, retirement);
  return { metadata: { ...metadata, runtime }, changed: true, warnings };
}

// Version 2 kept no delivered engine: it is the engine of the last accepted turn with authored input.
function lastDeliveredEngine(conversationLog) {
  let lastEngine = "";
  for (const turn of conversationLog) {
    if (!object(turn) || !Array.isArray(turn.messages)) invalid("Conversation history has an unsupported turn. Inspect it before upgrading.");
    const attribution = turn.metadata?.runtime;
    if (!attribution || attribution.supersededBy || !turn.messages.some(message => ["user", "system"].includes(message.role))) continue;
    if (!engines.has(attribution.engine)) invalid("An accepted conversation turn has an unknown engine. Inspect its attribution before upgrading.");
    lastEngine = attribution.engine;
  }
  return lastEngine;
}

/** Explicit destination-only operation. The caller first stops all copied
 * processes and pauses native goals through their owners; this makes their
 * saved projections inert without opening a provider or replaying requests.
 */
export async function prepareConversationRuntimeCopy(transaction, { at }) {
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw new TypeError("A copy timestamp is required.");
  const metadata = structuredClone(await transaction.readMetadata());
  const turns = await Promise.all((await transaction.listTurnIds()).map(id => transaction.readTurn(id)));
  const runtime = metadata.runtime;
  if (runtime) {
    if (runtime.version !== 4) invalid("Upgrade the parent conversation before copying its runtime state.");
    validateVersion4(runtime);
    if (runtime.replacement || runtime.changeover.replacement?.status === "preparing") invalid("Finish the parent conversation changeover before copying it.");
    for (const segment of [...runtime.predecessors, runtime]) {
      if (segment.binding) {
        // Native history identity and paths remain valid in the identical guest
        // layout; process handles belong exclusively to the original machine.
        if (Object.hasOwn(segment.binding, "executionId")) segment.binding.executionId = "";
        if (Object.hasOwn(segment.binding, "processDirectory")) segment.binding.processDirectory = "";
        if (segment.binding.codexAppServerRun) {
          segment.binding.codexAppServerRun = prepareCopiedConversationAgentRun(segment.binding.codexAppServerRun, { at });
        }
      }
      if (segment.nativeTurn) {
        if (segment.nativeTurn.active) Object.assign(segment.nativeTurn, {
          active: false, state: "interrupted", status: "interrupted", runState: "interrupted", phase: "", completedAt: at, updatedAt: at
        });
        if (segment.nativeTurn.goalStatus === "active") segment.nativeTurn.goalStatus = "paused";
      }
      if (segment.request) segment.request.error = "Copied pending input was not replayed. Check its delivery before submitting again.";
    }
    await transaction.writeMetadata(metadata);
  }
  for (const turn of turns) {
    if (turn.metadata?.runtime?.status === "running") {
      await transaction.updateTurnMetadata(turn.turnId, { runtime: { ...turn.metadata.runtime,
        status: "interrupted", error: "Copied into a stopped development environment. This request was not replayed." } });
    }
  }
}
