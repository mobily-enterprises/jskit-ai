import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { openCodeAssistantMessageText as assistantMessageText } from "./openCodeClient.js";
import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeNullableText } from "./normalize.js";

export const OPENCODE_INTERRUPT_TIMEOUT_MS = 5_000;
const OPENCODE_EVENT_READY_TIMEOUT_MS = 120_000;
// The pause between reads of a native conversation's history while its turn or a message's admission is awaited. A
// caller's `pollMs` is shorter only in tests that run many turns.
const OPENCODE_HISTORY_POLL_MS = 250;

/** A final-answer recovery whose caller keeps no projection of the reasoning-only completion. */
export function recoverWithoutProjection() {}

/** A detached turn whose caller keeps no state after observation closes. */
function ignoreObservationClose() {}

/** An observation that does nothing once its session's context is compacted. */
function ignoreCompaction() {}

// A host note's native message id starts with this. Messages the application sends for the person never do, so the
// note's row in native history reads as the application's and stays part of the turn it was steered into.
const OPENCODE_HOST_NOTE_ID_PREFIX = "msg_jskit_note_";

/** A new native message id for a host note. */
function openCodeHostNoteId() {
  return `${OPENCODE_HOST_NOTE_ID_PREFIX}${randomUUID().replaceAll("-", "")}`;
}

/** Whether a native history row is a host note the application steered into a turn. */
function openCodeHostNote(message) {
  return message?.type === "user" && normalizeNullableText(message.id).startsWith(OPENCODE_HOST_NOTE_ID_PREFIX);
}

export function openCodeDetachedPrompt(input = {}) {
  const prompt = normalizeNullableText(input.prompt || input.message);
  if (!input.outputSchema) {
    return prompt;
  }
  return [
    prompt,
    "",
    "Return only one JSON value matching this JSON Schema. Do not wrap it in Markdown code fences:",
    JSON.stringify(input.outputSchema)
  ].join("\n");
}

export function openCodeStructuredOutput(value = "") {
  const original = String(value ?? "");
  const match = /^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(original.trim());
  return match ? match[1].trim() : original;
}


function openCodeEventSummary(event = {}) {
  const payload = normalizeObject(event.data);
  const properties = normalizeObject(payload.properties);
  const data = Object.keys(properties).length ? properties : normalizeObject(payload.data);
  const info = normalizeObject(data.info);
  const part = normalizeObject(data.part);
  const model = normalizeObject(info.model || data.model);
  return {
    agent: normalizeNullableText(info.agent || data.agent),
    at: Number(data.timestamp || part.time?.start || part.time?.created) || Date.now(),
    eventId: normalizeNullableText(event.id || payload.id || part.id),
    messageId: normalizeNullableText(part.messageID || data.messageID || info.id),
    modelId: normalizeNullableText(model.id || model.modelID || info.modelID),
    modelProviderId: normalizeNullableText(model.providerID || info.providerID),
    partId: normalizeNullableText(part.id || data.partID),
    ...(part.type === "text" && typeof part.text === "string" ? { textSnapshot: part.text } : {}),
    ...(payload.type === "message.part.delta" && data.field === "text" && typeof data.delta === "string"
      ? { textDelta: data.delta } : {}),
    partType: normalizeNullableText(part.type) || (
      normalizeNullableText(payload.type) === "session.next.reasoning.ended"
        ? "reasoning"
        : normalizeNullableText(payload.type) === "session.next.text.ended"
          ? "text"
          : ""
    ),
    text: ["reasoning", "text"].includes(normalizeNullableText(part.type))
      ? normalizeNullableText(part.text || data.delta).slice(0, 32_000)
      : ["session.next.text.ended", "session.next.reasoning.ended"].includes(normalizeNullableText(payload.type))
        ? normalizeNullableText(data.text).slice(0, 32_000)
        : "",
    tool: normalizeNullableText(part.tool || data.tool),
    type: normalizeNullableText(payload.type || event.event)
  };
}

async function consumeOpenCodeEvents(client, conversationId, {
  eventStartedAt = null, onEvent = null, onError = null, onCompacted = ignoreCompaction, onReady,
  readError = openCodeMessageError, signal
} = {}) {
  for await (const event of client.events(conversationId, { onReady, signal })) {
    signal?.throwIfAborted();
    const summary = openCodeEventSummary(event);
    const current = eventStartedAt === null || Number(summary.at) >= Number(eventStartedAt);
    if (
      current && summary.type === "session.error" &&
      normalizeNullableText(event.data?.properties?.sessionID) === conversationId &&
      typeof onError === "function"
    ) {
      const failure = normalizeObject(event.data?.properties?.error);
      onError(Object.assign(new Error(readError({ error: failure }) || "OpenCode turn failed."), {
        name: normalizeNullableText(failure.name) || "Error", messageCode: "assistant.opencode.turnFailed", messageParams: {}
      }));
    }
    // OpenCode publishes session.compacted once a compaction of the session's context has finished.
    if (current && summary.type === "session.compacted" &&
        normalizeNullableText(event.data?.properties?.sessionID) === conversationId) {
      onCompacted(normalizeObject(event.data.properties));
    }
    if (summary.type && current && typeof onEvent === "function") {
      await onEvent(summary, event);
    }
  }
  throw new AppError(503, "OpenCode's event connection ended before observation was closed.", {
    code: "assistant_opencode_observation_lost", details: {}
  });
}

/**
 * Observes a native session's events until closed. `onCompacted(properties)` is called, without being awaited, for
 * each session.compacted event of this session.
 */
export function observeOpenCodeEvents(client, conversationId, {
  abortController, signal = abortController.signal, ...options
} = {}) {
  const eventAbort = new AbortController();
  const eventReady = Promise.withResolvers();
  eventReady.promise.catch(() => {});
  let eventFailure = null;
  const events = consumeOpenCodeEvents(client, conversationId, {
    ...options,
    onError: error => { eventFailure = error; },
    onReady: eventReady.resolve,
    signal: AbortSignal.any([signal, eventAbort.signal])
  }).catch(error => {
    eventReady.reject(error);
    if (!eventAbort.signal.aborted && !signal.aborted) {
      eventFailure = error;
      abortController.abort(error);
    }
  });
  return {
    completion: events,
    readFailure: () => eventFailure,
    waitUntilReady({ timeoutMs = OPENCODE_EVENT_READY_TIMEOUT_MS, timeoutError } = {}) {
      const timeout = setTimeout(() => eventReady.reject(timeoutError || new AppError(504,
        "OpenCode's event connection did not become ready.",
        { code: "assistant_opencode_events_timeout", details: {} }
      )), timeoutMs);
      void eventReady.promise.then(() => clearTimeout(timeout), () => clearTimeout(timeout));
      return eventReady.promise;
    },
    async close() {
      eventAbort.abort();
      await events;
    }
  };
}

export function openCodeMessageError(message) {
  return normalizeNullableText(message?.error?.message || message?.error?.data?.message || message?.error?.name || message?.error);
}

export async function inspectOpenCodeMessageAdmission(client, conversationId, inputMessageId, {
  signal = AbortSignal.timeout(OPENCODE_INTERRUPT_TIMEOUT_MS), wait = false, readFailure = () => null,
  pollMs = OPENCODE_HISTORY_POLL_MS
} = {}) {
  do {
    if (wait) signal.throwIfAborted();
    try {
      // Do not create a missing native session or submit another prompt.
      const readSignal = wait
        ? AbortSignal.any([signal, AbortSignal.timeout(OPENCODE_INTERRUPT_TIMEOUT_MS)])
        : signal;
      const messages = await readOpenCodeMessagesUntil(client, conversationId, hasMessage(inputMessageId), { signal: readSignal });
      if (wait) signal.throwIfAborted();
      const accepted = openCodeMessageRows(messages).some((message) =>
        message.type === "user" && normalizeNullableText(message.id) === inputMessageId);
      if (accepted || !wait) return { accepted, messages };
    } catch {
      if (!wait) return null;
      signal.throwIfAborted();
    }
    const failure = readFailure();
    if (failure && (await client.sessionStatus(conversationId, { signal: AbortSignal.any([
      signal, AbortSignal.timeout(OPENCODE_INTERRUPT_TIMEOUT_MS)
    ]) })).type === "idle") throw failure;
    await delay(pollMs, undefined, { signal });
  } while (wait);
}

export async function steerOpenCodeTurn(client, conversationId, turn, input, { signal } = {}) {
  const previousMessageId = turn.inputMessageId;
  // The existing observer follows the latest admitted prompt in this conversation.
  turn.inputMessageId = input.id;
  try {
    return await client.prompt(conversationId, {
      ...input,
      delivery: "steer",
      resume: true
    }, { signal });
  } catch (error) {
    turn.inputMessageId = previousMessageId;
    throw error;
  }
}

/**
 * Steers a host note (see afterCompaction.js) into a session's running turn. The note joins the turn's current input
 * rather than becoming it: the turn, its tools and its answer stay the person's input's.
 */
export async function steerOpenCodeHostNote(client, conversationId, input, { signal }) {
  return client.prompt(conversationId, {
    ...input,
    id: openCodeHostNoteId(),
    delivery: "steer",
    resume: true
  }, { signal });
}

// options.client and options.conversationId are read at each use, so callers can
// pass getters that follow a replaced server.
export async function dispatchOpenCodeTurn(turn, input, options = {}) {
  const { events, beforeDispatch, readiness, promptTimeoutMs } = options;
  turn.promptAttempted = false;
  if (events) await events.waitUntilReady(readiness);
  const signal = options.signal;
  signal.throwIfAborted();
  await beforeDispatch?.();
  if (options.authorizeAttachments) {
    signal.throwIfAborted();
    if (input.attachments?.length) {
      await options.client.allowConversationAttachments(options.conversationId, input.attachments);
    }
    signal.throwIfAborted();
  }
  turn.promptAttempted = true;
  turn.mayBeRunning = true;
  return options.client.prompt(options.conversationId, {
    ...input,
    delivery: input.delivery === "steer" ? "steer" : "queue",
    resume: true
  }, { signal: promptTimeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(promptTimeoutMs)]) : signal });
}

const OPENCODE_MESSAGE_PAGE_SIZE = 100;

// Native history pages run newest first. A long tool-using turn can outgrow one
// page, so continue with older pages until `found` sees the rows it needs (or
// history ends). The result keeps the client's `{ data }` message shape.
export async function readOpenCodeMessagesUntil(client, conversationId, found, { signal } = {}) {
  let rows = [];
  let before = "";
  const cursors = new Set();
  for (;;) {
    const page = await client.messages(conversationId, {
      limit: OPENCODE_MESSAGE_PAGE_SIZE, ...(before ? { before } : {})
    }, { signal });
    signal?.throwIfAborted();
    rows = openCodeMessageRows([...openCodeMessageRows(page), ...rows]);
    if (found(rows) || !page?.nextCursor) return { data: rows };
    if (cursors.has(page.nextCursor)) throw new Error("OpenCode repeated a native history cursor.");
    cursors.add(page.nextCursor);
    before = page.nextCursor;
  }
}

const hasMessage = id => rows => rows.some(message => normalizeNullableText(message?.id) === normalizeNullableText(id));

export function openCodeMessageRows(value = null) {
  const rows = Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
  return rows
    .map((message, index) => ({ index, message }))
    .sort((left, right) => (
      (Number(left.message?.time?.created) || 0) - (Number(right.message?.time?.created) || 0) ||
      left.index - right.index
    ))
    .map(({ message }) => message);
}

export function openCodePersistentConversationMessages(rows, conversationMessageId) {
  return rows.filter((row) => row.type === "assistant").flatMap((row) => {
    const complete = Boolean(row.time?.completed || row.finish || row.error);
    const reasoning = (row.content || []).filter((part) => part.type === "reasoning" && normalizeNullableText(part.text))
      .map((part, index) => ({ id: conversationMessageId(row.id, part.id || index, "reasoning"), role: "thinking", text: part.text, complete }));
    const answer = assistantMessageText(row);
    return [...reasoning, ...(answer ? [{ id: conversationMessageId(row.id, "assistant"), role: "assistant", text: answer, complete }] : [])];
  });
}

// The plugin refuses every native call this conversation was not granted. OpenCode
// returns each refusal to the model, which can keep retrying without ever answering.
export const OPENCODE_REFUSED_TOOL_ERROR = "This conversation has no authorization for that native tool.";
const OPENCODE_REFUSED_TOOL_LIMIT = 5;

export async function projectOpenCodeConversationMessages(messages, expectedId, {
  maximumOutput, outputSchema, previous, onMessage
}) {
  const rows = openCodeRowsForInput(messages, expectedId);
  const refused = rows.flatMap(message => message.content || []).filter(part =>
    part.type === "tool" && part.state?.status === "error" && part.state.error === OPENCODE_REFUSED_TOOL_ERROR).length;
  if (refused >= OPENCODE_REFUSED_TOOL_LIMIT) {
    throw new Error("The model kept calling tools that this conversation does not provide and gave no answer. No tool ran. Your message is kept; retry or choose another model.");
  }
  for (const message of rows) {
    if (message.type !== "assistant" || message.summary || message.error) continue;
    const text = assistantMessageText(message);
    const thinking = (message.content || []).filter(part => part.type === "reasoning").map(part => part.text || "").join("\n\n");
    if (text.length > maximumOutput || thinking.length > 4 * 1024 * 1024) throw new Error("OpenCode output exceeded the configured limit.");
    const complete = Boolean(message.time?.completed || message.finish);
    const progress = message.finish === "tool-calls" || (message.content || []).some(part => part.type === "tool");
    const answer = outputSchema && complete && !progress ? openCodeStructuredOutput(text) : text;
    for (const [role, value] of [["thinking", thinking], ["assistant", answer]]) {
      const key = `${message.id}:${role}`;
      if (value && (previous.get(key)?.text !== value || previous.get(key)?.complete !== complete)) {
        const item = { id: key, outputId: key, role: role === "assistant" && progress ? "commentary" : role, text: value, complete };
        await onMessage(item);
        previous.set(key, item);
      }
    }
  }
  const result = openCodeLastAssistantResult(rows);
  return { failure: result.error, providerApiFailure: normalizeNullableText(result.message?.error?.name) === "APIError" };
}

// Native automatic compaction and its continuation belong to the admitted turn.
export function openCodeRowsForInput(value = null, inputMessageId = "") {
  const rows = openCodeMessageRows(value);
  const index = rows.findIndex((message) => normalizeNullableText(message?.id) === normalizeNullableText(inputMessageId));
  if (index < 0) {
    return [];
  }
  const turnRows = [];
  let compactionFollowup = false;
  for (const message of rows.slice(index + 1)) {
    if (openCodeHostNote(message)) {
      // A host note steered into the turn, after a compaction, is part of it.
      turnRows.push(message);
      continue;
    }
    if (message?.type === "user") {
      if (message.content?.some((part) => part.type === "compaction" && part.auto === true)) {
        compactionFollowup = true;
      } else {
        // Native automatic compaction emits one continuation or replays the
        // original prompt. Both remain part of this already admitted request.
        if (!compactionFollowup) break;
        compactionFollowup = false;
      }
    }
    turnRows.push(message);
  }
  return turnRows;
}

/**
 * Whether OpenCode's history shows the turn for `inputMessageId` answered: the
 * history's last message is that input's assistant answer, which OpenCode
 * completed (finish "stop") without an error and with the answer's text. An
 * answer that finished with tool calls is one step of a turn that goes on,
 * which only the live turn's idle session tells apart, and a later input (a
 * steer, another prompt) means the turn went on; neither is an answer here.
 */
export function openCodeInputAnswered(value = null, inputMessageId = "") {
  const answer = openCodeRowsForInput(value, inputMessageId).at(-1);
  return Boolean(answer) && answer === openCodeMessageRows(value).at(-1) && answer.type === "assistant" &&
    !answer.summary && !openCodeMessageError(answer) && answer.finish === "stop" && Boolean(answer.time?.completed) &&
    Boolean(normalizeNullableText(assistantMessageText(answer)));
}

function openCodeMessageResultForInput(value = null, inputMessageId = "", { readError = openCodeMessageError } = {}) {
  const rows = openCodeRowsForInput(value, inputMessageId);
  if (!rows.length && !openCodeMessageRows(value).some((message) => (
    normalizeNullableText(message?.id) === normalizeNullableText(inputMessageId)
  ))) {
    return null;
  }
  if (rows.at(-1)?.type !== "assistant") {
    return { admitted: true, complete: false, error: "", text: "", turnId: "" };
  }
  const result = openCodeLastAssistantResult(rows, { readError });
  return {
    admitted: true,
    complete: Boolean(result.error || (!result.message?.summary &&
      (result.message?.time?.completed || result.message?.finish))),
    error: result.error,
    text: result.text,
    turnId: normalizeNullableText(result.message?.id)
  };
}

export function openCodeLastAssistantResult(value = null, { readError = openCodeMessageError } = {}) {
  const message = [...openCodeMessageRows(value)]
    .reverse()
    .find((candidate) => candidate?.type === "assistant");
  return {
    error: readError(message),
    message,
    text: message?.summary ? "" : assistantMessageText(message)
  };
}

function latestOpenCodeMessageResult(value, readError) {
  const result = openCodeLastAssistantResult(value, { readError });
  if (!result.message) {
    return null;
  }
  return {
    admitted: true,
    complete: Boolean(result.error || (!result.message.summary &&
      (result.message.time?.completed || result.message.finish))),
    error: result.error,
    text: result.text,
    turnId: normalizeNullableText(result.message.id)
  };
}

export async function waitForOpenCodeMessages(client, conversationId = "", inputMessageId = "", {
  onMessages = null,
  readFailure = () => null,
  readError = openCodeMessageError,
  signal,
  pollMs = OPENCODE_HISTORY_POLL_MS
} = {}) {
  const resolveInputMessageId = typeof inputMessageId === "function"
    ? inputMessageId
    : () => normalizeNullableText(inputMessageId);
  let completedInputMessageId = null;
  while (true) {
    signal?.throwIfAborted();
    const expectedInputMessageId = normalizeNullableText(resolveInputMessageId());
    const messages = await readOpenCodeMessagesUntil(client, conversationId,
      expectedInputMessageId ? hasMessage(expectedInputMessageId) : () => true, { signal });
    if (expectedInputMessageId !== normalizeNullableText(resolveInputMessageId())) continue;
    if (typeof onMessages === "function") {
      await onMessages(messages, expectedInputMessageId);
    }
    if (expectedInputMessageId !== normalizeNullableText(resolveInputMessageId())) continue;
    const result = expectedInputMessageId
      ? openCodeMessageResultForInput(messages, expectedInputMessageId, { readError })
      : latestOpenCodeMessageResult(messages, readError);
    const failure = readFailure();
    if (failure && (await client.sessionStatus(conversationId, { signal })).type === "idle") {
      throw failure;
    }
    // An assistant message can finish with tool calls while the native turn
    // continues. Only an idle session acknowledges the final answer.
    if (result?.complete && (await client.sessionStatus(conversationId, { signal })).type === "idle" &&
        expectedInputMessageId === normalizeNullableText(resolveInputMessageId())) {
      if (completedInputMessageId === expectedInputMessageId) {
        return { messages, result, inputMessageId: expectedInputMessageId };
      }
      completedInputMessageId = expectedInputMessageId;
    } else {
      completedInputMessageId = null;
    }
    await delay(pollMs, undefined, { signal });
  }
}

export async function waitForOpenCodeFinalResponse(client, conversationId, turn, {
  agent, model, recoveryMessageId, beforeRecovery = recoverWithoutProjection, ...options
} = {}) {
  const waitForCompletion = async () => {
    for (;;) {
      const completion = await waitForOpenCodeMessages(
        client, conversationId, () => turn.inputMessageId, options
      );
      // Keep native polling/progress live while an admitted input's local
      // commit is pending, but do not accept its terminal result yet.
      const admission = turn.admission;
      await admission?.promise;
      options.signal?.throwIfAborted();
      if (admission !== turn.admission || completion.inputMessageId !== normalizeNullableText(turn.inputMessageId)) {
        continue;
      }
      return completion;
    }
  };
  for (;;) {
    const completion = await waitForCompletion();
    // Work around https://github.com/anomalyco/opencode/issues/37073. Some
    // reasoning models complete successfully without a user-facing text part.
    if (turn.interruptRequested || completion.result?.error || normalizeNullableText(completion.result?.text)) return completion;
    await beforeRecovery(completion);
    const admission = turn.admission;
    await admission?.promise;
    options.signal?.throwIfAborted();
    if (admission !== turn.admission || completion.inputMessageId !== normalizeNullableText(turn.inputMessageId)) {
      continue;
    }
    // The async native prompt ACK does not acknowledge user-row creation.
    // A later authored input joins this exact receipt before its own dispatch.
    const recoveryAdmission = Promise.withResolvers();
    void recoveryAdmission.promise.catch(() => {});
    turn.recoveryAdmission = recoveryAdmission;
    const receiptAbort = new AbortController();
    const receiptSignal = AbortSignal.any([...(options.signal ? [options.signal] : []), receiptAbort.signal]);
    const receipt = inspectOpenCodeMessageAdmission(client, conversationId, recoveryMessageId, {
      signal: receiptSignal, wait: true, readFailure: options.readFailure, pollMs: options.pollMs
    }).then(observation => {
      const message = openCodeMessageRows(observation.messages).find(message =>
        message.type === "user" && normalizeNullableText(message.id) === recoveryMessageId);
      recoveryAdmission.resolve(message);
      return message;
    }, error => {
      recoveryAdmission.reject(error);
      throw error;
    });
    void receipt.catch(() => {});
    try {
      const admitted = await client.prompt(conversationId, {
        agent,
        delivery: "queue",
        id: recoveryMessageId,
        model,
        prompt: {
          text: "Your previous response ended without a user-facing final answer. Do not call tools or repeat your reasoning. Return the concise final answer to the user's latest request now."
        },
        resume: true
      }, { signal: options.signal });
      await receipt;
      options.signal?.throwIfAborted();
      if (admission === turn.admission && completion.inputMessageId === normalizeNullableText(turn.inputMessageId)) {
        turn.inputMessageId = normalizeNullableText(admitted?.id) || recoveryMessageId;
        turn.updatedAt = new Date().toISOString();
      }
    } catch (error) {
      recoveryAdmission.reject(error);
      throw error;
    } finally {
      receiptAbort.abort();
    }
    return waitForCompletion();
  }
}

/**
 * Production detached-turn lifetime. Applications project the completed native
 * result before observation is closed, then publish/checkpoint their own state.
 * A turn the server's shutdown stopped (`turn.stoppedByShutdown`), or that
 * ends on its own once shutdown has begun, ends interrupted however its wait
 * ended, and `afterClose` is told so: the application leaves its checkpoint to
 * the next server.
 * @param {import("./openCodeProcessOwner.js").OpenCodeProcessOwner} processOwner
 */
export async function observeOpenCodeTurnCompletion(processOwner, target, conversationId, turn, {
  events, signal, timeoutMs, finalResponse, projectResult = value => value, afterClose = ignoreObservationClose, ...waitOptions
} = {}) {
  const turnAbort = turn.abortController;
  let stopped = true;
  let outcome = "completed";
  const leftToNextServer = () => {
    if (processOwner.closed) turn.stoppedByShutdown = true;
    return turn.stoppedByShutdown === true;
  };
  try {
    const options = { ...waitOptions, signal: AbortSignal.any([
      signal, ...(timeoutMs ? [AbortSignal.timeout(timeoutMs)] : [])
    ]) };
    const completion = finalResponse
      ? await waitForOpenCodeFinalResponse(target.server.client, conversationId, turn, { ...finalResponse, ...options })
      : await waitForOpenCodeMessages(target.server.client, conversationId, () => turn.inputMessageId, options);
    if (leftToNextServer()) {
      outcome = "interrupted";
      return { interrupted: true };
    }
    return await projectResult(completion);
  } catch (error) {
    const failure = signal.aborted ? signal.reason : error;
    outcome = leftToNextServer() || turn.interrupted ? "interrupted" : "failed";
    if (outcome === "interrupted") return { interrupted: true };
    if (!target.abortController.signal.aborted) {
      try {
        await processOwner.stopUnobservedSession(target, conversationId);
      } catch (stopError) {
        stopped = false;
        throw Object.assign(new Error(`${failure.message} ${stopError.message}`, { cause: failure }), { cleanupFailed: true });
      }
    }
    throw failure;
  } finally {
    await events.close();
    if (turn.abortController === turnAbort) {
      turn.active = !stopped;
      turn.mayBeRunning = !stopped;
    }
    await afterClose({ stopped, outcome, stoppedByShutdown: turn.stoppedByShutdown === true });
  }
}

// Production native receipt/wait sequence used for an idempotent bounded turn.
// The host supplies its approved input and keeps its renewal presentation.
export async function runOpenCodeConversationTurn(client, conversationId, input = {}, {
  expectedThreadId = "", forbiddenThreadId = "", requireFreshHistory = false,
  completeResult, close
} = {}) {
  const { inputMessageId, readError,
    createError = (reason, message, details) => new AppError(
      ["thread_mismatch", "fresh_thread_required", "unrelated_history"].includes(reason) ? 409 : 502,
      message || (reason === "unreadable" ? "The exact OpenCode turn did not produce a readable result." : "OpenCode did not finish the turn."),
      { code: `assistant_opencode_turn_${reason}`, details,
        ...(message ? {} : reason === "unreadable" ? { messageCode: "assistant.opencode.turnUnreadable" } : { messageCode: "assistant.opencode.turnNotFinished" }) })
  } = input;
  if (
    (expectedThreadId && expectedThreadId !== conversationId) ||
    (requireFreshHistory && forbiddenThreadId && forbiddenThreadId === conversationId)
  ) {
    throw createError(
      requireFreshHistory ? "fresh_thread_required" : "thread_mismatch",
      requireFreshHistory
        ? "The renewed OpenCode conversation does not own the expected fresh native history."
        : "The OpenCode predecessor history changed before handover generation.",
      { actualThreadId: conversationId, expectedThreadId, ...(requireFreshHistory ? { forbiddenThreadId } : {}) }
    );
  }
  let existingMessages;
  if (requireFreshHistory) {
    existingMessages = openCodeMessageRows(await readOpenCodeMessagesUntil(client, conversationId, rows => rows.some(
      message => message?.type === "user" && normalizeNullableText(message.id) !== inputMessageId
    )));
    const unrelatedUserMessage = existingMessages.find((message) => (
      message?.type === "user" && normalizeNullableText(message.id) !== inputMessageId
    ));
    if (unrelatedUserMessage) {
      throw createError(
        "unrelated_history",
        "The successor OpenCode history contains unrelated conversation and cannot be used for renewal.",
        { threadId: conversationId }
      );
    }
  }
  // Hosts may build the approved prompt lazily, after the original identity and
  // freshness checks. The bounded turn keeps its separate receipt-history read.
  const { prompt, agent, model, timeoutMs = 180_000 } = input;
  let messages = await readOpenCodeMessagesUntil(client, conversationId, hasMessage(inputMessageId));
  let result = openCodeMessageResultForInput(messages, inputMessageId, { readError });
  let admitted = null;
  if (!result) {
    admitted = await client.prompt(conversationId, {
      agent,
      delivery: "queue",
      id: inputMessageId,
      model,
      prompt: { text: String(prompt || "") },
      resume: true
    });
  }
  if (!result?.complete) {
    try {
      const completion = await waitForOpenCodeMessages(
        client,
        conversationId,
        inputMessageId,
        {
          readError, signal: AbortSignal.timeout(timeoutMs)
        }
      );
      messages = completion.messages;
      result = completion.result;
    } catch (error) {
      let inputAccepted = Boolean(result);
      if (!inputAccepted && admitted) {
        try {
          inputAccepted = Boolean(openCodeMessageResultForInput(
            await readOpenCodeMessagesUntil(client, conversationId, hasMessage(inputMessageId)),
            inputMessageId, { readError }
          ));
        } catch {
          // The exact provider history remains the admission proof. If it
          // cannot be read, renewal must leave the predecessor available.
        }
      }
      throw createError(
        "failed",
        normalizeNullableText(error?.message),
        {
          inputAccepted,
          threadId: conversationId
        }
      );
    }
  }
  if (!result?.complete || (!result.text && !result.error)) {
    throw createError(
      "unreadable",
      "",
      {
        inputAccepted: true,
        threadId: conversationId
      }
    );
  }
  if (result.error) {
    throw createError(
      "failed",
      result.error,
      {
        inputAccepted: true,
        threadId: conversationId,
        turnId: result.turnId
      }
    );
  }
  const completion = {
    admitted,
    reconciled: !admitted,
    text: result.text,
    threadId: conversationId,
    turnId: result.turnId || normalizeNullableText(admitted?.id)
  };
  if (completeResult) await completeResult(completion);
  const proof = close ? await close() : undefined;
  return {
    ...completion,
    ...(requireFreshHistory ? { freshThread: existingMessages.length === 0 } : {}),
    ...(close ? { processExitProof: proof } : {})
  };
}
