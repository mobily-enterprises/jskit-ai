import { isDeepStrictEqual } from "node:util";
import { resolveActor } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError, createValidationError, hideDatabaseError } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { normalizeObject, normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { resolveWorkspaceSlug } from "@jskit-ai/assistant-core/server";
import { conversationAttachmentIds, conversationStop } from "@jskit-ai/assistant-core/server/conversation";
import { ASSISTANT_STREAM_EVENT_TYPES, MAX_INPUT_CHARS } from "@jskit-ai/assistant-core/shared";
import { errorMessageFields, exposedAppErrorDetails, errorStatus } from "../support/assistantErrors.js";
import { requireAssistantSurface } from "../support/assistantSurface.js";
import { pageContextNote } from "../support/pageContext.js";
import { createTurnLeases } from "../support/turnLeases.js";
import { resolveTurnTimeoutMs } from "../../shared/assistantRuntimeConfig.js";
import { ASSISTANT_CONVERSATION_CHANGED } from "../../shared/conversationRealtime.js";

// A conversation the workspace's members share: each person's message names its speaker (conversationRequestText).
const SHARED_CONVERSATION_INSTRUCTION = "This conversation is shared: every member of the workspace can read everything said in it. " +
  "Each person's message begins with the name of who sent it. Act only with the permissions of the person who sent the current message, " +
  "and never repeat secrets, credentials or private data.";

const CLOCK_INSTRUCTION = "For current or relative date and time questions, use the current time in the system's state note, or an available authoritative workspace clock action for another time zone; never infer the current date or time from model knowledge.";

function normalizeStreamInput(payload = {}) {
  const source = normalizeObject(payload);
  const messageId = normalizeText(source.messageId);
  const input = normalizeText(source.input).slice(0, MAX_INPUT_CHARS);
  if (!messageId || messageId.length > 128) {
    throw createValidationError({
      messageId: { code: "assistant.runtime.request.messageIdInvalid", message: "messageId is required and must be at most 128 characters." }
    });
  }
  if (!input) {
    throw createValidationError({
      input: { code: "assistant.runtime.request.inputRequired", message: "input is required." }
    });
  }

  return {
    messageId,
    conversationId: normalizeRecordId(source.conversationId, { fallback: null }),
    input,
    attachmentIds: source.attachmentIds
  };
}

// A saved failure keeps its translation fields, except where the kernel would
// withhold them, so a replay shows the same message in the user's language.
function savedMessageFields(error) {
  if (!error?.message) return { messageCode: "assistant.runtime.request.failed", messageParams: {} };
  const { params, ...fields } = errorMessageFields(error, { expose: error.code !== "ACTION_PERMISSION_DENIED" });
  return { ...(Object.keys(params).length ? { params } : {}), ...fields };
}

function streamErrorMessageFields(error) {
  return error?.message ? errorMessageFields(error) : { params: {}, messageCode: "assistant.runtime.request.failed", messageParams: {} };
}

// A stopped turn's last error: its person's Stop, which says who stopped it, with who and when as its `stopped` field
// (its abort reason), or its time limit.
const STOPPED_TURN = Object.freeze({ code: "assistant_stream_aborted", message: "Assistant request was cancelled.",
  params: {}, messageCode: "assistant.runtime.request.cancelled", messageParams: {}, status: 499 });

function stoppedTurn(reason) {
  return reason?.stop ? { ...STOPPED_TURN, message: reason.stop.message, messageCode: reason.stop.messageCode,
    messageParams: reason.stop.messageParams, stopped: reason.stop.stopped } : STOPPED_TURN;
}
// The saved end of a turn whose server stopped before it ended, set by the server that took over its conversation's
// lease once it ran out.
const SERVER_STOPPED_TURN = Object.freeze({ code: "assistant_turn_server_stopped",
  message: "The server writing this answer stopped before it finished. Send your message again.",
  params: {}, messageCode: "assistant.runtime.request.serverStopped", messageParams: {}, status: 503 });
const TIMED_OUT_TURN = Object.freeze({ code: "assistant_turn_time_limit",
  message: "The assistant's turn reached its time limit, so it was stopped.",
  params: {}, messageCode: "assistant.runtime.request.timeLimit", messageParams: {}, status: 504 });

/** Waits for `previous` unless `signal` aborts first, which throws its reason. */
async function waitUnlessAborted(previous, signal) {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([previous, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function isAbortError(error) {
  if (!error) {
    return false;
  }

  return String(error.name || "").trim() === "AbortError";
}

function toCompactJson(value, fallback = "{}") {
  try {
    if (!value || typeof value !== "object") {
      return fallback;
    }
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function buildToolContractLine(toolDescriptor = {}) {
  const name = normalizeText(toolDescriptor.name);
  if (!name) {
    return "";
  }

  const inputSchema = toolDescriptor.parameters;
  const outputSchema = toolDescriptor.outputSchema;
  return `${name}: input=${toCompactJson(inputSchema)} output=${toCompactJson(outputSchema, "null")}`;
}

/**
 * The system prompt of a surface's turn: the surface, its workspace, the tools it
 * offers and the surface's own instructions.
 * @param {{ targetSurfaceId?: string, toolDescriptors: Array<{ name: string, parameters?: unknown, outputSchema?: unknown }>, workspaceSlug?: string }} prompt
 */
function buildSystemPrompt({ targetSurfaceId = "", toolDescriptors, workspaceSlug = "", sharedConversation = false }) {
  const toolSummary = toolDescriptors.length > 0
    ? `Available tools: ${toolDescriptors.map((entry) => entry.name).join(", ")}.`
    : "No tools are currently available for this user/session.";
  const toolContracts = toolDescriptors.length > 0
    ? `Tool contracts: ${toolDescriptors.map((entry) => buildToolContractLine(entry)).filter(Boolean).join(" | ")}.`
    : "Tool contracts: none.";
  const normalizedWorkspaceSlug = normalizeText(workspaceSlug).toLowerCase();
  const workspaceLine = normalizedWorkspaceSlug
    ? `Current workspace slug: ${normalizedWorkspaceSlug}.`
    : "No workspace context is active for this assistant.";

  const promptSegments = [
    `You are the assistant for the ${normalizeText(targetSurfaceId) || "assistant"} surface.`,
    "Use tools when they are necessary and only when available.",
    "Do not mention tools that are not available.",
    "When answering schema questions, rely only on tool contracts and tool results.",
    CLOCK_INSTRUCTION,
    ...(sharedConversation ? [SHARED_CONVERSATION_INSTRUCTION] : []),
    workspaceLine,
    toolSummary,
    toolContracts
  ];
  if (toolDescriptors.length > 0) {
    promptSegments.push(
      "For counts or summaries, first look for a suitable count, aggregate, or report action before reading individual records. Use collection reads when no such action can answer the request. For requests to read several records, compare records, or examine all records, look for a collection action such as list, search, or query.",
      "Match the user's current scope. When the user broadens a request, find the underlying collection and remove earlier date or other filters that no longer apply; a previous result subset is not the full collection.",
      "Inspect the action's input and output contracts, use supported filters and field selection, and follow returned pagination until the requested number or scope is covered. For all records or a comparison across the whole collection, cover every relevant page unless a suitable aggregate action answers the request. Never present a partial page or sample as complete; state any incomplete coverage."
    );
  }
  if (toolDescriptors.some((tool) => tool.name === "assistant_action_search")) {
    promptSegments.push(
      "The directly exposed tools are entry points into a larger authorized action catalog. Additional application capabilities are available through assistant_action_search, assistant_action_contract, and assistant_action_execute.",
      "Before claiming an operation or dataset is unavailable or asking the user for access, discover relevant actions with assistant_action_search. Search for the resource and the requested operation: list/search/query for reading records, count/aggregate/report for totals or summaries. Search matches literal words, not meanings: use short resource or operation terms, try broader terms such as list or query when wording differs, or omit query to browse. Continue through catalog nextCursor pages when needed to find a relevant action; one empty search or unrelated page does not establish that a capability is absent.",
      "Choose an action by its returned description and input line, and execute it with assistant_action_execute; load assistant_action_contract first only when its input line does not say enough. Input the action refuses comes back with its exact contract. Use discovered action IDs and input fields; do not invent them. Catalog pagination discovers actions; a collection action's pagination retrieves records."
    );
  }
  return promptSegments.join(" ");
}

function buildAssistantActionContext(context = {}, assistantSurface = {}) {
  return {
    ...normalizeObject(context),
    surface: assistantSurface.targetSurfaceId
  };
}

/** @typedef {import("../types.js").AssistantAiClientFactory} AssistantAiClientFactory */
/** @typedef {import("../types.js").AssistantAttachments} AssistantAttachments */
/** @typedef {import("../types.js").AssistantConfigService} AssistantConfigService */
/** @typedef {import("../types.js").ConversationRuntime} ConversationRuntime */
/** @typedef {import("../types.js").PersonContextPrompt} PersonContextPrompt */
/** @typedef {import("../types.js").SqlConversationStorage} SqlConversationStorage */
/** @typedef {import("../types.js").SurfaceAwareToolCatalog} SurfaceAwareToolCatalog */
/** @typedef {import("../types.js").TranscriptService} TranscriptService */
/** @typedef {import("../types.js").TurnAdmission} TurnAdmission */
/** @typedef {import("../types.js").TurnRequestsRepository} TurnRequestsRepository */
/** @typedef {import("../types.js").TurnLeasesRepository} TurnLeasesRepository */
/** @typedef {import("../types.js").WorkspaceScopeSupport} WorkspaceScopeSupport */

/**
 * The chat stream and transcripts of the package's own tables. Each chat turn is
 * recorded once per message id, so a repeated request replays its saved outcome.
 * @param {object} dependencies
 * @param {ConversationRuntime} dependencies.conversationRuntime
 * @param {SqlConversationStorage} dependencies.conversationStorage The storage under the conversation runtime.
 * @param {AssistantAiClientFactory} dependencies.aiClientFactory
 * @param {TurnRequestsRepository} dependencies.turnRequests
 * @param {TurnLeasesRepository} dependencies.turnLeases Each conversation's turn lease, which every server shares.
 * @param {AssistantAttachments | null} [dependencies.attachments]
 * @param {TranscriptService} dependencies.transcriptService
 * @param {SurfaceAwareToolCatalog} dependencies.serviceToolCatalog
 * @param {AssistantConfigService} dependencies.assistantConfigService
 * @param {PersonContextPrompt} dependencies.personContextPrompt The prompt composer: the person-context prompt, or, on a
 *   surface that keeps the workspace assistant memory, that prompt with the memory after it (createAssistantMemoryPrompt),
 *   which has the same compose(systemPrompt, request, options).
 * @param {TurnAdmission} dependencies.turnAdmission
 * @param {Record<string, any>} dependencies.appConfig
 * @param {WorkspaceScopeSupport | null} [dependencies.workspaceScopeSupport]
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} dependencies.events Tells a shared conversation's
 *   readers when it changed; a surface that shares no conversations never uses it.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [dependencies.logger]
 * @param {() => number} [dependencies.now] The time in milliseconds since the epoch, which the turn leases use.
 * @param {{ heartbeatMs?: number, leaseMs?: number, pollMs?: number }} [dependencies.turnLease] The turn leases' timing
 *   (turnLeases.js' TURN_LEASE_TIMING when left out).
 */
function createChatService({
  conversationRuntime,
  conversationStorage,
  aiClientFactory,
  turnRequests,
  turnLeases,
  attachments,
  transcriptService,
  serviceToolCatalog,
  assistantConfigService,
  personContextPrompt,
  turnAdmission,
  appConfig,
  workspaceScopeSupport,
  events,
  logger = silentLogger,
  now = () => Date.now(),
  turnLease
}) {
  const turnTimeoutMs = resolveTurnTimeoutMs(appConfig);
  const leases = createTurnLeases({ repository: turnLeases, now, timing: turnLease, logger });

  /** Fails the receipt of a turn whose server stopped before it ended (see SERVER_STOPPED_TURN). */
  async function abandonTurn(turnRequestId) {
    if (!turnRequestId) return;
    await turnRequests.abandon(turnRequestId, SERVER_STOPPED_TURN);
  }

  /**
   * Tells everyone in a shared conversation's workspace that it changed (a person's message was saved, or an answer
   * ended), so the readers who have it open read it again. The notice carries ids only, never text; a failed notice
   * is logged and never fails or repeats the turn. A private conversation sends none.
   */
  function announceConversationChange({ assistantSurface, workspace, actor, conversationId }) {
    if (!assistantSurface.sharedConversations) return;
    // readable-check: allow no-dual-shape - data: the workspace scope resolves the workspace from the action input or context, which may carry the record or its id
    const workspaceId = normalizeRecordId(workspace?.id || workspace, { fallback: null });
    const actorId = normalizeRecordId(actor?.id, { fallback: null });
    Promise.try(() => events.publish({
      type: "entity.changed", source: "assistant", entity: "conversation", operation: "updated",
      entityId: String(conversationId), ...(actorId ? { actorId } : {}), scope: { kind: "workspace", id: workspaceId },
      realtime: { event: ASSISTANT_CONVERSATION_CHANGED, audience: "all_workspace_users",
        payload: { conversationId: String(conversationId), surfaceId: assistantSurface.targetSurfaceId, ...(actorId ? { actorId } : {}) } }
    })).catch(error => logger.warn({ err: error, conversationId }, "A shared conversation's change notice could not be sent."));
  }

  function resolveRuntimeWorkspace(assistantSurface, context = {}, input = {}) {
    if (assistantSurface?.runtimeSurfaceRequiresWorkspace !== true) {
      return null;
    }

    if (!workspaceScopeSupport) {
      throw new Error("assistant.chat.service requires workspace server scope support for workspace-scoped assistant surfaces.");
    }

    const workspace = workspaceScopeSupport.resolveWorkspace(context, input);
    // A shared conversation is its workspace's members'. A surface may let someone outside the workspace in (its
    // access policy's requireWorkspaceMembership: false); they are told the workspace is not found, as workspaces do.
    if (assistantSurface.sharedConversations && !(context.membership || context.requestMeta?.resolvedWorkspaceContext?.membership)) {
      throw new AppError(404, "Workspace not found.", { code: "workspaces.workspace.notFound" });
    }
    return workspace;
  }

  function replayRequest(record, request, writer) {
    if (!isDeepStrictEqual(record.request, JSON.parse(JSON.stringify(request)))) {
      throw new AppError(409, "This message ID belongs to a different request.", { code: "assistant.runtime.request.messageIdConflict" });
    }
    const response = record.response || {};
    if (record.status === "running") {
      if (response.meta) writer.sendMeta(response.meta);
      writer.sendError({ type: ASSISTANT_STREAM_EVENT_TYPES.ERROR, code: "assistant_request_unconfirmed",
        message: "This message was already submitted. Its completion is not confirmed; check conversation history before sending new work.",
        messageCode: "assistant.runtime.request.unconfirmed", messageParams: {} });
      writer.sendDone({ type: ASSISTANT_STREAM_EVENT_TYPES.DONE, messageId: request.messageId, status: "unconfirmed" });
      return { conversationId: response.meta?.conversationId, messageId: request.messageId, status: "unconfirmed" };
    }
    if (response.failure && !response.meta) throw new AppError(response.failure.status, response.failure.message, {
      code: response.failure.code, params: response.failure.params, details: response.failure.details,
      messageCode: response.failure.messageCode, messageParams: response.failure.messageParams
    });
    if (response.meta) writer.sendMeta(response.meta);
    // A browser that lost the stream mid-turn holds the tools it saw start; each saved tool settles one.
    for (const { toolCallId, name, ok } of response.tools || []) {
      writer.sendToolCall({ type: ASSISTANT_STREAM_EVENT_TYPES.TOOL_CALL, toolCallId, name, arguments: "" });
      writer.sendToolResult({ type: ASSISTANT_STREAM_EVENT_TYPES.TOOL_RESULT, toolCallId, name, ok });
    }
    if (response.answer) writer.sendAssistantMessage(response.answer);
    if (response.error) writer.sendError(response.error);
    if (response.failure) writer.sendError({ type: ASSISTANT_STREAM_EVENT_TYPES.ERROR, ...response.failure });
    writer.sendDone(response.done || { type: ASSISTANT_STREAM_EVENT_TYPES.DONE, messageId: request.messageId, status: record.status });
    return { conversationId: response.meta?.conversationId, messageId: request.messageId, status: record.status };
  }

  // Turns on one conversation share its runtime entry. The last of them to
  // settle disposes it, so a finished chat keeps no runtime state; a turn that
  // starts while that disposal runs waits for it and opens the entry again.
  const conversationTurns = new Map();
  async function openConversationTurn(conversationId, open) {
    while (conversationTurns.get(conversationId)?.releasing) await conversationTurns.get(conversationId).releasing;
    const turns = conversationTurns.get(conversationId) || { count: 0, handle: null, releasing: null };
    conversationTurns.set(conversationId, turns);
    turns.count += 1;
    try {
      turns.handle = await open();
      return turns.handle;
    } catch (error) {
      await releaseConversationTurn(conversationId);
      throw error;
    }
  }
  async function releaseConversationTurn(conversationId) {
    const turns = conversationTurns.get(conversationId);
    turns.count -= 1;
    if (turns.count > 0) return;
    // A failed disposal, thrown or rejected, leaves the runtime entry open: the
    // next turn reuses it and runtime close retries its save.
    turns.releasing = Promise.try(() => turns.handle?.dispose()).catch(() => {})
      .finally(() => conversationTurns.delete(conversationId));
    await turns.releasing;
  }

  // A conversation's turns in this process, in the order they came. The API engine cannot steer, so a turn waits
  // for the one before it to end instead of being refused: a message sent while a turn runs (from another tab, or
  // after a Stop the server has not finished) is answered next. Each entry's `turns` are its waiting and running
  // turns, each with its person's scope and its stop; `tail` settles when the last of them has ended. `waits` says
  // whether an earlier turn has yet to end. This queue only orders this process's own turns and stops them at once;
  // the conversation's turn lease (turnLeases.js), in the database, is what keeps one turn at a time across servers.
  const conversationQueues = new Map();
  // Ends a queued turn's work with `stop` (conversationStop's) as its reason, which its saved turn records.
  function stopTurn(turn, stop) {
    turn.stop.abort(Object.assign(new Error(stop.message), { name: "AbortError", stop }));
  }
  function enterConversationQueue(conversationId, scope, stop) {
    const queue = conversationQueues.get(conversationId) || { tail: Promise.resolve(), turns: new Set() };
    conversationQueues.set(conversationId, queue);
    const ended = Promise.withResolvers();
    // `running` once the turns before it have ended and it runs.
    const turn = { scope, scopeKey: JSON.stringify(scope), stop, ended: ended.promise, running: false };
    const previous = queue.tail;
    const earlier = [...queue.turns];
    const waits = earlier.length > 0;
    queue.tail = previous.then(() => ended.promise);
    queue.turns.add(turn);
    return {
      previous,
      waits,
      earlier,
      turn,
      leave() {
        queue.turns.delete(turn);
        ended.resolve();
        if (!queue.turns.size && conversationQueues.get(conversationId) === queue) conversationQueues.delete(conversationId);
      }
    };
  }

  // The surface, action context, workspace and person of a request, and the scope its turns are recorded under.
  function turnScope(payload, options) {
    const assistantSurface = requireAssistantSurface(appConfig, payload.targetSurfaceId);
    const context = normalizeObject(options.context);
    const assistantContext = buildAssistantActionContext(context, assistantSurface);
    const workspace = resolveRuntimeWorkspace(assistantSurface, assistantContext, payload);
    const actor = resolveActor(context);
    const actorUserId = normalizeRecordId(actor?.id, { fallback: null });
    if (!actorUserId) throw new AppError(401, "Authentication required.", { code: "assistant.runtime.authenticationRequired" });
    const scope = { actorUserId, surfaceId: assistantSurface.targetSurfaceId,
      // readable-check: allow no-dual-shape - data: the workspace scope resolves the workspace from the action input or context, which may carry the record or its id
      workspaceId: normalizeRecordId(workspace?.id || workspace, { fallback: null }) };
    return { assistantSurface, assistantContext, workspace, actor, scope };
  }

  /**
   * Stops the person's turns of a conversation (their Stop), the one running and any waiting for it, on whichever
   * server runs them, whether or not their streams are still open: a stream that closes never stops its turn. The
   * Stop is marked on the conversation's turn lease, which the running turn reads at its next beat and the waiting
   * ones before they run; this process's own turns stop at once. On a surface whose workspace shares its
   * conversations, any member's Stop stops every turn of the conversation, whoever sent it, and the stop names who
   * pressed it; on any other, only the conversation's own person may stop it. Answers once the running turn has
   * ended, so the next message never meets it, or once its lease ran out, its server having stopped, which fails
   * that turn; `cancelled` says whether there was one.
   * @param {{ targetSurfaceId: string, conversationId: string }} payload
   * @param {{ context: object }} options
   */
  async function cancelTurn(payload, options) {
    const { assistantSurface, workspace, actor, scope } = turnScope(payload, options);
    const conversationId = normalizeRecordId(payload.conversationId, { fallback: "" });
    const scopeKey = JSON.stringify(scope);
    // A conversation belongs to one workspace and surface, which the caller's workspace context proved them a member of.
    const stops = assistantSurface.sharedConversations
      ? turn => turn.scope.surfaceId === scope.surfaceId && turn.scope.workspaceId === scope.workspaceId
      : turn => turn.scopeKey === scopeKey;
    const stopping = [...(conversationQueues.get(conversationId)?.turns || [])].filter(stops);
    // The Stop request's own signed-in person, from its context.
    const stop = conversationStop(options.context);
    // Only a conversation the person may read is marked, as only their own turns are stopped here.
    const conversation = conversationId
      ? await transcriptService.findConversationForUser(assistantSurface, workspace, actor, conversationId) : null;
    const holder = conversation ? await leases.requestStop(conversationId, stop) : null;
    for (const turn of stopping) stopTurn(turn, stop);
    const [abandoned] = await Promise.all([holder ? leases.awaitRelease(conversationId, holder) : null,
      ...stopping.map(turn => turn.ended)]);
    await abandonTurn(abandoned);
    return { conversationId: payload.conversationId, cancelled: stopping.length > 0 || Boolean(holder) };
  }

  /**
   * Streams one chat turn through its writer, or replays the saved turn with the same message id.
   * @param {object} payload The validated chat stream input.
   * @param {{ context: object, streamWriter: import("../support/assistantStreamWriter.js").AssistantStreamWriter }} options
   */
  async function streamChat(payload, options) {
    const { assistantSurface, assistantContext, workspace, actor, scope } = turnScope(payload, options);
    const source = normalizeStreamInput(payload);
    // The turn stops only when its person's Stop reaches cancelTurn, or at its time limit: its stream closing leaves
    // it running to its end.
    const stop = new AbortController();
    const signal = stop.signal;
    const request = { ...source, integrationId: normalizeText(payload.integrationId) };
    const existing = await turnRequests.find(scope, source.messageId);
    if (existing) return replayRequest(existing, request, options.streamWriter);
    // The application's turn guard decides each new turn before anything is saved or sent. Its
    // fixed reply answers the turn without the model, so that turn needs no AI connection.
    const fixedReply = await turnAdmission.fixedReply({ targetSurfaceId: assistantSurface.targetSurfaceId, context: assistantContext,
      input: source.input, conversationId: source.conversationId, messageId: source.messageId });
    const aiClient = fixedReply === null ? await resolveEnabledClient() : null;
    const claim = await turnRequests.claim(scope, request);
    if (!claim.acquired) return replayRequest(claim, request, options.streamWriter);
    const response = {};
    const output = options.streamWriter;
    const streamWriter = {
      sendToolCall: event => output.sendToolCall(event),
      // Each tool's outcome, without its arguments or result, is saved for a replay.
      sendToolResult(event) {
        response.tools = [...(response.tools || []), { toolCallId: event.toolCallId, name: event.name, ok: event.ok }];
        output.sendToolResult(event);
      },
      sendMeta(event) { response.meta = event; output.sendMeta(event); },
      // A replay shows the answer as the stream left it, with the withdrawn draft it carried.
      sendAssistantDelta(event) {
        response.answer = { type: ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_MESSAGE,
          text: `${response.answer?.text || ""}${event.delta || ""}`, status: "streaming",
          ...(response.answer?.withdrawn ? { withdrawn: response.answer.withdrawn } : {}) };
        output.sendAssistantDelta(event);
      },
      sendAssistantMessage(event) {
        const withdrawn = event.withdrawn || response.answer?.withdrawn;
        response.answer = { ...event, ...(withdrawn ? { withdrawn } : {}) };
        output.sendAssistantMessage(event);
      },
      sendError(event) { response.error = event; output.sendError(event); },
      sendDone(event) { response.done = event; }
    };
    // The turn's place in its conversation's queue, which it leaves once its request is saved and its stream done.
    let queued = null;
    let result;
    // The turn's time limit stops it as Stop does, from its claim, whether or not its browser is still there: a turn
    // whose tab is gone ends too.
    let timedOut = false;
    const timeLimit = setTimeout(() => {
      timedOut = true;
      stop.abort();
    }, turnTimeoutMs);
    try {
      try {
        result = fixedReply === null ? await executeTurn() : await executeFixedReply(fixedReply);
      } catch (thrown) {
        // A database error is saved, so replayed, only as its stand-in; the route answers and logs the error itself.
        const error = hideDatabaseError(thrown);
        response.failure = { message: String(error?.message || "Assistant request failed."),
          status: errorStatus(error),
          ...(error instanceof AppError ? { code: error.code,
            ...(exposedAppErrorDetails(error) ? { details: error.details } : {}) } : {}),
          ...savedMessageFields(error) };
        await turnRequests.update(claim, response, "failed");
        throw thrown;
      }
      await turnRequests.update(claim, response, result.status);
      if (response.done) output.sendDone(response.done);
      return result;
    } finally {
      clearTimeout(timeLimit);
      queued?.leave();
    }

    async function resolveEnabledClient() {
      const client = await aiClientFactory.resolveClient(assistantSurface.targetSurfaceId, {
        context: assistantContext, integrationId: payload.integrationId
      });
      if (!client.enabled) throw new AppError(503, "Assistant provider is not configured.", { code: "assistant.runtime.provider.notConfigured" });
      return client;
    }

    // The turn's conversation: the one the request names, or a new one.
    async function openTurnConversation({ provider, model }) {
      const conversationResult = await transcriptService.createConversationForTurn(
        assistantSurface,
        workspace,
        actor,
        {
          conversationId: source.conversationId,
          provider,
          model,
          surfaceId: assistantSurface.targetSurfaceId,
          messageId: source.messageId
        },
        {
          context: assistantContext
        }
      );

      const conversation = conversationResult.conversation;
      if (!conversation?.id) {
        throw new AppError(500, "Assistant failed to create conversation.", { code: "assistant.runtime.conversation.createFailed" });
      }
      return conversation;
    }

    // A completed turn's answer and its end, which names the turn's two saved messages.
    async function sendCompletedAnswer(conversationId, text) {
      const storedMessageIds = await conversationStorage.storedMessageIds(conversationId, source.messageId);
      streamWriter.sendAssistantMessage({ type: ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_MESSAGE, text });
      streamWriter.sendDone({ type: ASSISTANT_STREAM_EVENT_TYPES.DONE, messageId: source.messageId, status: "completed", storedMessageIds });
      return { conversationId, messageId: source.messageId, status: "completed" };
    }

    // The turn guard's reply answers the turn: the message and the reply are saved as one
    // completed turn, and the model is never called.
    async function executeFixedReply(reply) {
      const { id: conversationId } = await openTurnConversation({ provider: "", model: "" });
      await conversationStorage.recordReply(conversationId, { messageId: source.messageId, text: source.input, reply });
      await transcriptService.completeConversation(assistantSurface, conversationId, { status: "completed" },
        { context: assistantContext, workspace });
      announceConversationChange({ assistantSurface, workspace, actor, conversationId });
      streamWriter.sendMeta({ type: ASSISTANT_STREAM_EVENT_TYPES.META, messageId: source.messageId, conversationId });
      return sendCompletedAnswer(conversationId, reply);
    }

    // The turn's stream starts with its meta, saved first so that a replay names the turn's conversation.
    async function startStream(meta) {
      await turnRequests.update(claim, { meta });
      streamWriter.sendMeta(meta);
    }

    // A started stream's last events: the turn's failure, its stop or its time limit, then its end.
    function endStream(conversationId, error, status) {
      const ending = status !== "aborted" ? { code: String(error?.code || "assistant_stream_failed"),
        message: String(error?.message || "Assistant request failed."), ...streamErrorMessageFields(error),
        status: errorStatus(error) } : timedOut ? TIMED_OUT_TURN : stoppedTurn(signal.reason);
      streamWriter.sendError({ type: ASSISTANT_STREAM_EVENT_TYPES.ERROR, messageId: source.messageId, ...ending });
      streamWriter.sendDone({ type: ASSISTANT_STREAM_EVENT_TYPES.DONE, messageId: source.messageId, status });
      return { conversationId, messageId: source.messageId, status };
    }

    async function executeTurn() {
      const conversation = await openTurnConversation({ provider: aiClient.provider, model: aiClient.defaultModel });
      const conversationId = conversation.id;
      const meta = { type: ASSISTANT_STREAM_EVENT_TYPES.META, messageId: source.messageId, conversationId,
        provider: aiClient.provider, model: aiClient.defaultModel };
      queued = enterConversationQueue(normalizeRecordId(conversationId, { fallback: "" }), scope, stop);
      const entered = await leases.enter(conversationId);
      // On a surface that interrupts (whileAnswering, "interrupt" unless the surface says "wait"), this message stops
      // the answer being written, naming its sender, on whichever server writes it, and is answered after it with the
      // whole conversation in view. Messages already waiting behind that answer are answered in turn, never dropped:
      // their words are not saved until their turn runs.
      if (assistantSurface.whileAnswering === "interrupt") {
        const interruption = conversationStop(options.context, { byMessage: true });
        for (const turn of queued.earlier.filter(earlier => earlier.running)) stopTurn(turn, interruption);
        await leases.interrupt(conversationId, interruption);
      }
      // A message that waits for its conversation's running turn starts its stream now: its browser holds the turn
      // at once, and the stream's heartbeat keeps a proxy from closing it during the wait.
      if (queued.waits) await startStream(meta);
      let held;
      try {
        await waitUnlessAborted(queued.previous, signal);
        // Then the conversation's lease, which a turn on another server may hold.
        const acquired = await leases.acquire(conversationId, { token: claim.token, messageSid: source.messageId,
          turnRequestId: claim.id, entered, signal,
          onWait: () => (response.meta ? undefined : startStream(meta)),
          onStop: marked => stopTurn(queued.turn, marked),
          // Another server took the lease over, this server's beats having stopped long enough for it to run out,
          // and failed this turn: it stops.
          onLost: () => stopTurn(queued.turn, conversationStop({})) });
        if (acquired.stop) stopTurn(queued.turn, acquired.stop);
        signal.throwIfAborted();
        held = acquired.held;
        await abandonTurn(acquired.abandoned);
        queued.turn.running = true;
      } catch (error) {
        await held?.release();
        if (!signal.aborted) {
          // The lease could not be read or taken: a stream already started ends as failed, a database error only as its
          // stand-in, with its detail in the log.
          if (!response.meta) throw error;
          const shown = hideDatabaseError(error);
          if (shown !== error) logger.error({ err: error }, "Assistant turn failed on a database error.");
          return endStream(conversationId, shown, "failed");
        }
        // Stopped before it ran: it ends as stopped, and leaves its conversation to the turn before it.
        if (!response.meta) await startStream(meta);
        return endStream(conversationId, error, "aborted");
      }
      try {
        return await runTurn(conversation, meta);
      } finally {
        await held.release();
      }
    }

    async function runTurn(conversation, meta) {
      const conversationId = conversation.id;

      const resolvedAttachments = [];
      async function prepareAttachments(attachmentIds) {
        if (attachmentIds === undefined || (Array.isArray(attachmentIds) && !attachmentIds.length)) return;
        try { conversationAttachmentIds(attachmentIds); }
        catch { throw new AppError(400, "Invalid attachment identifiers.", { code: "assistant.runtime.attachments.invalidIds" }); }
        if (!attachments?.resolve || !aiClient.supportsAttachments) {
          throw new AppError(400, "File attachments are not configured for this assistant.", {
            code: "assistant.runtime.attachments.notConfigured"
          });
        }
        // Attachments are authorized before admission, as the facade orders it.
        // Only these server-resolved materials reach the common file reader.
        const files = await attachments.resolve({ attachmentIds, context: assistantContext, workspace, conversation });
        resolvedAttachments.push({ attachmentIds: [...attachmentIds], files });
      }
      await prepareAttachments(source.attachmentIds);
      // The tools this surface's API conversation offers, its unsaved ones among them: the
      // runtime owns that engine's whole history.
      const toolSet = serviceToolCatalog.resolveToolSet(assistantContext, { offerUnsaved: true });
      const customSystemPrompt = await assistantConfigService.resolveSystemPrompt(
        assistantSurface, workspace, { surface: assistantSurface.targetSurfaceId },
        { context: assistantContext, input: payload }
      );
      // The application's instructions follow JSKIT's own lines, then come the saved
      // prompt and the facts about the person. Unchanged text gives the same
      // configuration, so only a real change reconfigures the conversation below.
      const savedPrompt = String(customSystemPrompt || "").trim();
      const systemPrompt = await personContextPrompt.compose(buildSystemPrompt({
        targetSurfaceId: assistantSurface.targetSurfaceId, toolDescriptors: toolSet.tools,
        workspaceSlug: resolveWorkspaceSlug(assistantContext, payload), sharedConversation: assistantSurface.sharedConversations
      }), { conversationId, targetSurfaceId: assistantSurface.targetSurfaceId, context: assistantContext, workspace },
      { savedPrompt: savedPrompt ? `Additional instructions for this surface: ${savedPrompt}` : "" });
      const configuration = { systemPrompt, ...(request.integrationId ? { integrationId: request.integrationId } : {}) };
      // The page the person had open reaches the model with this turn's message alone: it is in
      // neither the saved message, the turn request nor the conversation's instructions.
      const runtimeContext = { ...assistantContext, assistantRequest: {
        conversation, workspace, resolvedAttachments, pageNote: pageContextNote(payload.pageContext)
      } };
      const handle = await openConversationTurn(conversationId, async () => {
        try { return await conversationRuntime.open({ id: conversationId, context: runtimeContext, configuration }); }
        catch (error) {
          if (error.code !== "conversation_configuration_mismatch") throw error;
          const opened = await conversationRuntime.open({ id: conversationId, context: runtimeContext });
          await opened.configure(configuration);
          return opened;
        }
      });
      try {
        let turnId = null;
        let displayedId = null;
        let displayedText = "";
        let shownDraft = false;
        const release = await handle.subscribe(event => {
          if (event.type === "accepted" && event.messageId === source.messageId) {
            turnId = event.turnId;
            announceConversationChange({ assistantSurface, workspace, actor, conversationId });
          }
          if (!turnId || event.turnId !== turnId) return;
          if (event.type === "message" && ["assistant", "commentary"].includes(event.role)) {
            if (displayedId !== event.messageId) {
              if (displayedText) streamWriter.sendAssistantMessage({ type: ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_MESSAGE, text: "", status: "streaming" });
              displayedId = event.messageId;
              displayedText = "";
            }
            // The message shown in place of an answer a check sent back brings that answer as its withdrawn draft.
            if (event.withdrawn && !shownDraft) {
              shownDraft = true;
              streamWriter.sendAssistantMessage({ type: ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_MESSAGE, text: event.text, status: "streaming",
                withdrawn: event.withdrawn });
              displayedText = event.text;
              return;
            }
            if (event.text === displayedText) return;
            if (event.text.startsWith(displayedText)) streamWriter.sendAssistantDelta({ type: ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_DELTA, delta: event.text.slice(displayedText.length) });
            else streamWriter.sendAssistantMessage({ type: ASSISTANT_STREAM_EVENT_TYPES.ASSISTANT_MESSAGE, text: event.text, status: "streaming" });
            displayedText = event.text;
          } else if (event.type === "tool") {
            const call = event.call;
            if (call.status === "running") streamWriter.sendToolCall({ type: ASSISTANT_STREAM_EVENT_TYPES.TOOL_CALL,
              toolCallId: call.id, name: call.name, arguments: call.arguments });
            else if (call.result) streamWriter.sendToolResult({ type: ASSISTANT_STREAM_EVENT_TYPES.TOOL_RESULT,
              toolCallId: call.id, name: call.name, ok: call.result.ok === true,
              ...(call.result.ok ? { result: call.result.result } : { error: call.result.error }) });
          }
        });
        let cancellation;
        // The conversation's turn says who stopped it, or that its time limit did.
        // The saved turn names who stopped it: their Stop or their new message (signal.reason.stop), else this turn's own
        // person, or the time limit.
        const cancel = () => {
          cancellation ||= handle.cancel(undefined, { timeLimit: timedOut, stop: signal.reason?.stop });
          cancellation.catch(() => {});
        };
        let streamed = false;
        try {
          if (!response.meta) await startStream(meta);
          streamed = true;
          signal.addEventListener("abort", cancel, { once: true });
          signal.throwIfAborted();
          const receipt = await handle.send({ messageId: source.messageId, text: source.input,
            ...(source.attachmentIds !== undefined ? { attachmentIds: source.attachmentIds } : {}) });
          turnId = receipt.turnId;
          // The finished turn alone: waiting never reads the rest of the conversation.
          const snapshot = await handle.wait({ turnId });
          const turn = snapshot.conversationLog.find(entry => entry.turnId === turnId);
          const status = turn?.metadata?.runtime?.status;
          if (status !== "complete") {
            const reason = turn?.metadata?.runtime?.error || snapshot.error;
            const error = reason ? new Error(reason) : Object.assign(new Error("Assistant request failed."), {
              messageCode: "assistant.runtime.request.failed", messageParams: {} });
            if (status === "cancelled") error.name = "AbortError";
            throw error;
          }
          const text = normalizeText(turn.assistant?.text);
          if (!text) throw new AppError(502, "Assistant returned no output.", { code: "assistant.runtime.request.noOutput" });
          await transcriptService.completeConversation(assistantSurface, conversationId,
            { status: "completed", metadata: turn.metadata?.completion || {} }, { context: assistantContext, workspace });
          announceConversationChange({ assistantSurface, workspace, actor, conversationId });
          return await sendCompletedAnswer(conversationId, text);
        } catch (thrown) {
          const aborted = isAbortError(thrown) || signal.aborted;
          const status = aborted ? "aborted" : "failed";
          if (!streamed) throw thrown;
          // A database error streams only as its stand-in (a generic 409 or 500), and its detail goes to the log.
          const error = hideDatabaseError(thrown);
          if (error !== thrown) logger.error({ err: thrown }, "Assistant turn failed on a database error.");
          await transcriptService.completeConversation(assistantSurface, conversationId, { status }, { context: assistantContext, workspace });
          announceConversationChange({ assistantSurface, workspace, actor, conversationId });
          return endStream(conversationId, error, status);
        } finally {
          signal.removeEventListener("abort", cancel);
          release();
          await cancellation;
        }
      } finally {
        await releaseConversationTurn(conversationId);
      }
    }
  }

  async function listConversations(query = {}, options = {}) {
    const assistantSurface = requireAssistantSurface(appConfig, options.input?.targetSurfaceId);
    const context = normalizeObject(options.context);
    const assistantContext = buildAssistantActionContext(context, assistantSurface);
    const workspace = resolveRuntimeWorkspace(assistantSurface, assistantContext, options.input || {});
    return transcriptService.listConversationsForUser(assistantSurface, workspace, assistantContext.actor, query, {
      context: assistantContext
    });
  }

  async function getConversationMessages(conversationId, query = {}, options = {}) {
    const assistantSurface = requireAssistantSurface(appConfig, options.input?.targetSurfaceId);
    const context = normalizeObject(options.context);
    const assistantContext = buildAssistantActionContext(context, assistantSurface);
    const workspace = resolveRuntimeWorkspace(assistantSurface, assistantContext, options.input || {});
    return transcriptService.getConversationMessagesForUser(
      assistantSurface,
      workspace,
      assistantContext.actor,
      conversationId,
      query,
      {
        context: assistantContext
      }
    );
  }

  function close() {
    return conversationRuntime.close();
  }

  return Object.freeze({
    close,
    streamChat,
    cancelTurn,
    listConversations,
    getConversationMessages
  });
}

export { createChatService };
