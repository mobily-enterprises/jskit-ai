import { isDeepStrictEqual } from "node:util";
import { resolveApiErrorStatus } from "@jskit-ai/kernel/server/runtime/errors";
import { DEFAULT_MAX_TOOL_ARGUMENT_BYTES, DEFAULT_MAX_TOOL_RESULT_BYTES } from "../lib/serviceToolCatalog.js";

const unknownOutcome = "The application operation did not return a verified result. Inspect its target before requesting another execution.";

/** The error a call without a verified result ends its turn with. An unsaved call's says nothing of a tool. */
function outcomeUnknown(unsaved) {
  return unsaved
    ? Object.assign(new Error("The assistant could not complete this request."), {
        code: "conversation_request_incomplete", messageCode: "assistant.turn.requestIncomplete", messageParams: {}
      })
    : Object.assign(new Error(unknownOutcome), { code: "conversation_tool_outcome_unknown" });
}

/** The error a turn ends with once its model goes on asking for application tools past the turn's call limit. */
export function toolCallLimitError() {
  return Object.assign(new Error("The assistant reached the application tool-call limit for this turn."), {
    messageCode: "assistant.conversation.toolCallLimit", messageParams: {}
  });
}

/**
 * How many calls past the turn's call limit are refused, each telling the model to answer from what it has, before the
 * next ends the turn, when the engine names no model step (Codex): twice one step's usual batch of four calls.
 */
export const REFUSALS_WITHOUT_STEP = 8;

/**
 * The result a call past the turn's call limit answers without running, telling the model to answer now.
 * @param {number} maximumCalls
 */
export function toolCallLimitRefusal(maximumCalls) {
  return { ok: false, error: { code: "assistant_tool_call_limit", status: 429,
    message: `Not run: this turn has made all ${maximumCalls} of its application tool calls. Call no more tools: ` +
      "answer the person from what you have gathered, and say what you could not check." } };
}

/**
 * Whether a call's result leaves its outcome unknown: a server failure, which may have changed something. A read that
 * failed says it changed nothing (changedNothing), so its outcome is known.
 * @param {{ ok: boolean, error?: { status?: number, changedNothing?: boolean } }} result
 */
function outcomeIsUnknown(result) {
  return !result.ok && result.error?.status >= 500 && result.error?.changedNothing !== true;
}

/** A transient tool set's admission check: it has no admission to recheck. */
function authorizeTransientCall() {}

/** A transient tool set's save: its calls live only in memory. */
function saveTransientCalls() {}

/** A transient tool set's announcement: it publishes no events. */
function announceTransientCall() {}

const TRANSIENT_HOOKS = new Set([authorizeTransientCall, saveTransientCalls, announceTransientCall]);

// A context refusal that says the call's own message is no longer the turn's: the turn has moved on, so it still ends.
const STALE_MESSAGE_CODES = new Set(["conversation_application_tool_message_stale", "conversation_native_completion_message_stale"]);

/**
 * The host's refusal to map the context for one call, as that call's result: an error the host raised with a 4xx
 * status (the person may not act, or no longer may). A stopped turn, a stale message and any other failure are not
 * refusals, and still end the turn.
 * @param {unknown} error
 * @param {AbortSignal} signal
 */
function contextRefusal(error, signal) {
  const status = resolveApiErrorStatus(error);
  if (signal.aborted || status >= 500 || STALE_MESSAGE_CODES.has(error?.code)) return null;
  return { ok: false, error: {
    code: String(error?.code || "").trim() || "assistant_tool_refused",
    message: String(error?.message || "").trim() || "The application refused this call.",
    status
  } };
}

/**
 * One turn's application calls. Native/API adapters only transport these calls.
 * A call to an unsaved tool (its descriptor's `unsaved`) lives in this turn's memory alone: it is
 * never saved, announced or logged, carries no time, and `records()` leaves it out. Only a caller
 * that keeps its calls in the live turn offers such tools (`offerUnsaved`); for any other, the
 * catalogue withholds them, with `unsavedRefusal` as the reason when the caller gives one.
 * @param {object} options
 * @param {import("../types.js").ServiceToolCatalog} options.catalog
 * @param {{ tools: object[], limits?: { maxToolArgumentBytes?: number, maxToolResultBytes?: number, maxToolCalls?: number } }} [options.toolSet] A tool set resolved earlier for this turn.
 * @param {object} options.context The caller context the calls run as.
 * @param {() => Promise<object>} [options.prepareContext] Maps the context again before each call.
 * @param {boolean} [options.contextRefusalsAreResults] Whether prepareContext's refusal (a 4xx error) comes back to the
 *   model as the call's error, the call recorded `not-executed`, instead of ending the turn.
 * @param {AbortSignal} options.signal
 * @param {object[]} [options.previousCalls] The calls this turn already recorded.
 * @param {() => Promise<void> | void} [options.authorize] Rechecks admission; required unless the tool set is transient.
 * @param {(calls: object[]) => Promise<void> | void} [options.save] Saves the turn's calls; required unless the tool set is transient.
 * @param {(event: object) => Promise<void> | void} [options.emit] Announces a call; required unless the tool set is transient.
 * @param {number} [options.maximumCalls] The turn's application tool calls, unless its tool set carries `limits.maxToolCalls`.
 * @param {boolean} [options.discoveryOnly]
 * @param {boolean} [options.offerUnsaved] Whether this caller keeps unsaved calls in the live turn, so may offer them.
 * @param {string} [options.unsavedRefusal] Why this caller cannot, for the tool set's `withheld` entries.
 * @param {boolean} [options.transient]
 * @param {boolean} [options.propagateErrors]
 */
export function createConversationTools({ catalog, toolSet: retainedToolSet, context, prepareContext, signal: turnSignal, previousCalls = [],
  authorize = authorizeTransientCall, save = saveTransientCalls, emit = announceTransientCall, maximumCalls = 32, discoveryOnly = false,
  offerUnsaved = false, unsavedRefusal = "", transient = false, propagateErrors = false, contextRefusalsAreResults = false }) {
  if (transient !== true && [authorize, save, emit].some(hook => typeof hook !== "function" || TRANSIENT_HOOKS.has(hook))) {
    throw new TypeError("Conversation tools require authorization, durable save and event facilities.");
  }
  if (transient === true && previousCalls.length) {
    throw new TypeError("Transient application tools cannot restore a previous execution.");
  }
  if (typeof offerUnsaved !== "boolean") throw new TypeError("Unsaved application tools require an explicit server-side boolean.");
  // readable-check: allow method-probe - input validation: an optional context mapper must be a function
  if (prepareContext !== undefined && typeof prepareContext !== "function") throw new TypeError("Application tool context requires a server-owned mapper.");
  if (typeof contextRefusalsAreResults !== "boolean") throw new TypeError("Application tool context refusals require an explicit server-side boolean.");
  const toolSet = retainedToolSet ?? catalog.resolveToolSet(context, { discoveryOnly, offerUnsaved, unsavedRefusal });
  const unsavedNames = new Set(toolSet.tools.filter(tool => tool.unsaved === true).map(tool => tool.name));
  if (unsavedNames.size && !offerUnsaved) {
    throw new TypeError("This tool set offers unsaved tools, whose calls these application tools would save.");
  }
  // The tool set's own limits: a surface-aware catalogue resolves each surface's set with that surface's.
  // A hand-written catalogue's tool sets may carry none, and keep the catalogue's defaults.
  const maximumArgumentBytes = toolSet.limits?.maxToolArgumentBytes ?? DEFAULT_MAX_TOOL_ARGUMENT_BYTES;
  const maximumResultBytes = toolSet.limits?.maxToolResultBytes ?? DEFAULT_MAX_TOOL_RESULT_BYTES;
  const callLimit = toolSet.limits?.maxToolCalls ?? maximumCalls;
  const calls = new Map(structuredClone(previousCalls).map(call => [call.id, call]));
  // This turn's unsaved calls, kept apart so no save or record ever holds them.
  const unsavedCalls = new Map();
  let pending = Promise.resolve();
  let requested = 0;
  // The step whose calls went past the limit.
  let limitStep;
  let refusedWithoutStep = 0;

  /**
   * One call. `step` names the engine's model step that asked for it (an OpenCode assistant message), when the
   * engine names one.
   * @param {{ id: string, name: string, arguments: string }} input
   * @param {{ signal?: AbortSignal, step?: string }} [options]
   */
  function execute(input, { signal = turnSignal, step } = {}) {
    // Some native engines request tools concurrently. Keep application mutations
    // ordered and recheck admission after each predecessor actually settles.
    const combined = signal === turnSignal ? signal : AbortSignal.any([turnSignal, signal]);
    const operation = pending.then(() => run(input, combined, step));
    pending = operation.catch(() => {});
    return operation;
  }

  // Past the limit a call does not run: it is refused, telling the model to answer from what it has gathered. The step
  // that went past it may have asked for several calls at once, so each of its calls is refused, and a call from a later
  // step ends the turn. An engine that names no step (Codex) has REFUSALS_WITHOUT_STEP calls refused, and the next
  // ends the turn.
  function pastLimit(step) {
    if (step === undefined) {
      if (refusedWithoutStep >= REFUSALS_WITHOUT_STEP) throw toolCallLimitError();
      refusedWithoutStep += 1;
    } else {
      if (limitStep !== undefined && step !== limitStep) throw toolCallLimitError();
      limitStep = step;
    }
    return toolCallLimitRefusal(callLimit);
  }

  /** The context for one call, or the host's refusal of it when refusals are this caller's results. */
  async function mapContext(signal) {
    if (!prepareContext) return { executionContext: context };
    try { return { executionContext: await prepareContext() }; }
    catch (error) {
      const refusal = contextRefusalsAreResults ? contextRefusal(error, signal) : null;
      if (!refusal) throw error;
      return { refusal };
    }
  }

  async function run({ id, name, arguments: argumentsText }, signal, step) {
    await authorize();
    let { executionContext, refusal } = await mapContext(signal);
    signal.throwIfAborted();
    if (typeof id !== "string" || !id || id.length > 256 || typeof name !== "string" || !name || name.length > 256 ||
        typeof argumentsText !== "string") throw new TypeError("An application tool requires its call id, name and JSON arguments.");
    if (Buffer.byteLength(argumentsText) > maximumArgumentBytes) throw Object.assign(new Error("The application tool arguments exceed their size limit."), {
      messageCode: "assistant.conversation.toolArgumentsTooLarge", messageParams: {}
    });
    const input = { id, name, arguments: argumentsText };
    if (requested >= callLimit) return pastLimit(step);
    requested += 1;
    const recorded = calls.get(id) ?? unsavedCalls.get(id);
    if (recorded) {
      if (!isDeepStrictEqual(input, { id: recorded.id, name: recorded.name, arguments: recorded.arguments })) {
        throw new Error("This application tool call id already belongs to different arguments.");
      }
      // A replay is refused as a new call is, and keeps its recorded result.
      if (refusal) return structuredClone(refusal);
      if (!recorded.result || recorded.status === "unknown") throw outcomeUnknown(unsavedCalls.has(id));
      return structuredClone(recorded.result);
    }
    const unsaved = unsavedNames.has(name);
    let call;
    if (refusal) {
      // Refused before it was reserved: the call is recorded with its refusal, and nothing runs.
      call = { ...input, status: "not-executed", ...(unsaved ? {} : { at: new Date().toISOString() }), result: refusal };
      if (unsaved) {
        unsavedCalls.set(id, call);
        return structuredClone(refusal);
      }
      calls.set(id, call);
      try { await save([...calls.values()]); }
      catch (error) { calls.delete(id); throw error; }
      await emit({ type: "tool", call: structuredClone(call) });
      return structuredClone(refusal);
    }
    if (unsaved) {
      // Admission and the context were checked just above; there is no reservation to wait on.
      call = { ...input, status: "running" };
      unsavedCalls.set(id, call);
    } else {
      call = { ...input, status: "running", at: new Date().toISOString() };
      calls.set(id, call);
      // Canonical calls reserve durably before the effect. Explicit transient
      // calls retain the same once-only state only for their non-resumable lifetime.
      try { await save([...calls.values()]); }
      catch (error) { calls.delete(id); throw error; }
      await emit({ type: "tool", call: structuredClone(call) });
      try {
        await authorize();
        ({ executionContext, refusal } = await mapContext(signal));
        signal.throwIfAborted();
      } catch (error) {
        call.status = "not-executed";
        call.result = { ok: false, error: { code: "conversation_tool_not_executed", message: "Execution stopped before the action began." } };
        await save([...calls.values()]);
        // Subscribers saw the call running; tell them it never ran, but throw the error that stopped it.
        try { await emit({ type: "tool", call: structuredClone(call) }); } catch {}
        throw error;
      }
      if (refusal) {
        call.status = "not-executed";
        call.result = refusal;
        await save([...calls.values()]);
        await emit({ type: "tool", call: structuredClone(call) });
        return structuredClone(refusal);
      }
    }
    let failed = false;
    let failure;
    call.result = await catalog.executeToolCall({ toolName: name, argumentsText, toolSet, context: { ...executionContext, signal },
      ...(propagateErrors ? { onFailure(error) { failed = true; failure = error; } } : {}) });
    call.status = outcomeIsUnknown(call.result) ? "unknown" : "complete";
    if (!unsaved) {
      // Keep the result in memory as well: retrySave can persist it after a failed
      // write without executing the action again or repeating model inference.
      await save([...calls.values()]);
      await emit({ type: "tool", call: structuredClone(call) });
    }
    if (failed) throw failure;
    if (outcomeIsUnknown(call.result)) throw outcomeUnknown(unsaved);
    return structuredClone(call.result);
  }

  const records = () => structuredClone([...calls.values()]);

  return Object.freeze({
    descriptors: toolSet.tools,
    schemas: toolSet.tools.map(catalog.toOpenAiToolSchema),
    execute,
    maximumCalls: callLimit,
    maximumArgumentBytes,
    maximumResultBytes,
    records
  });
}
