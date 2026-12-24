import { APICallError, defaultSettingsMiddleware, extractReasoningMiddleware, wrapLanguageModel } from "ai";
import {
  LEAKED_MARKUP, REASONING_EFFORT, TOOL_CALL_LIMIT, checkTexts, compactMessages, createTool, reasoningAt, remindOnRepeat, reportsActions,
  runLoop, stoppedShort, stripNotes, toolRecord, unsupportedClaims, windowLimits, withinBudget, withoutClosingWords, withoutMarkup
} from "@jskit-ai/agent/server";
import { AI_REASONING_EFFORTS } from "../../lib/providers/common.js";
import { conversationRequestText } from "../continuity.js";
import { validateConversationConfiguration, validateConnectionModel } from "../configuration.js";
import { toolCallLimitError } from "../tools.js";

// The agent engine's account of a reply that stopped early, and its checks, speak for a
// generic assistant in an app.
const NAME = "the assistant";
const APP = "the app";
const CHECKS = checkTexts(APP);
// The engine's sizes are for a window of a million tokens (WINDOW_TOKENS). Many catalogue
// models (DeepSeek's chat models, Groq's, GPT-4o) have 128k: sized for 1M, their requests
// would fail long before compaction began, while sized for 128k a larger window only
// compacts sooner. The former character cap was about 64k tokens of history.
const CONTEXT_TOKENS = 128_000;
// A reply a check sent back whose rewrite has no words to show: the turn fails with this, rather than keep the draft.
const REWRITE_EMPTY = "The answer a check sent back was rewritten without any words to show.";
const OUTPUT_LIMIT = "The assistant exceeded the configured response limit.";
const PROGRESS_LIMIT = "Application tool progress text exceeds the configured API limit.";

// The model sees an action's result, or its error. The durable receipt keeps
// its full ok/result/error envelope in common storage.
const toolOutput = result => result.ok ? result.result ?? null : { error: result.error };

/** A turn whose caller follows no phase events. */
function ignoreEvent() {}

/**
 * Whether a model call asks its model to reason: every call at the conversation's or connection's effort (other
 * than "none"); without one, a reply's steps by default (REASONING.on's options, or the standard setting), never
 * its one-shot calls.
 */
function asksToReason(params, effort) {
  if (effort) return !["none", "provider-default"].includes(effort);
  const options = params.providerOptions || {};
  return (params.reasoning !== undefined && !["none", "provider-default"].includes(params.reasoning)) ||
    Boolean(options.deepseek?.reasoningEffort) || options.anthropic?.thinking?.type === "adaptive";
}

/**
 * A provider's refusal (400 or 422) of a call that asked its model to reason, as one that cannot refuses the
 * setting, fails the reply saying so and naming the setting that turns it off; any other error stays as it is.
 * Nothing is sent again without reasoning: whether a reply reasons is the application's choice.
 */
function refusedReasoning(error, { params, model, effort }) {
  if (!APICallError.isInstance(error) || ![400, 422].includes(error.statusCode) || !asksToReason(params, effort)) return error;
  const asked = effort ? `at the reasoning effort "${effort}" it is configured with` : `by default, at "${REASONING_EFFORT}" effort`;
  return new Error(`${model.provider} refused a request to ${model.modelId}: ${error.message} The assistant asked the model to ` +
    `reason ${asked}; if this model cannot reason, set its AI connection's reasoning effort to "provider-default", which ` +
    "sends no reasoning setting (an AI integration's settings.effort, or the assistant surface's effort).", { cause: error });
}

// OpenAI's and xAI's Responses APIs keep each request and its answer on their servers unless told
// not to. A reply that offers an unsaved tool asks them to keep nothing, so no copy of its calls outlives it.
function keepingNothing(params) {
  const options = params.providerOptions || {};
  return { ...params, providerOptions: { ...options,
    openai: { ...options.openai, store: false }, xai: { ...options.xai, store: false } } };
}

// The engine's state note: what the system knows for certain this turn. It carries
// the time, so no turn needs an extra action to learn it.
function stateNote() {
  const now = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: "UTC" }).format(new Date());
  return ["Current state, from the system. It is the truth; earlier messages may be out of date:",
    `- The time: ${now} UTC. The person may be in another time zone.`].join("\n");
}

const content = message => message.content?.length
  ? [...(message.text ? [{ type: "text", text: message.text }] : []), ...message.content] : message.text;

// A recorded action's receipt id is the provider's call id under its step (`reply-N:`). The
// model reads the provider's own id, as it does within a reply: providers restrict their ids
// (Anthropic's take only letters, digits, "_" and "-"; Mistral's are nine characters).
const providerCallId = id => id.replace(/^reply-\d+:/u, "");

// A saved turn as model messages: the authored request, its recorded application
// actions with their results (as the model read them, so the prompt cache matches), the answer.
function turnMessages(turn) {
  return [
    ...(turn.user ? [{ role: "user", content: content({ ...turn.user, text: conversationRequestText(turn.user) }) }] : []),
    ...(turn.system ? [{ role: "user", content: content({ ...turn.system, text: conversationRequestText({ ...turn.system, origin: "application" }) }) }] : []),
    ...(turn.metadata?.applicationTools || []).filter(call => call.result).flatMap(call => [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: providerCallId(call.id), toolName: call.name,
        input: call.arguments ? JSON.parse(call.arguments) : {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: providerCallId(call.id), toolName: call.name,
        output: { type: "json", value: toolOutput(call.result) } }] }
    ]),
    ...(turn.assistant ? [{ role: "assistant", content: turn.assistant.text }] : [])
  ];
}

/**
 * Direct API inference runs on the agent engine with the same authorized connection catalogue as other JSKIT services.
 * The application passes the conversation runtime its authorized AI connection resolver, or its own API client factory.
 * @param {object} dependencies
 * @param {{ resolve(request: { context: object, integrationId: string }): Promise<object> }} [dependencies.connections]
 * The client an API client factory resolves may carry `effort`, and `answerChecks: false` to show each reply as the
 * model wrote it, with no check that sends it back (they run when it is absent or true).
 * @param {{ resolveClient(request: { context: object, configuration: object }): Promise<{ enabled: boolean, model: object, defaultModel: string, effort?: string, answerChecks?: boolean }> }} [dependencies.apiClientFactory]
 * @param {typeof fetch} [dependencies.fetch]
 * @param {Record<string, number>} [dependencies.limits]
 */
export function createApiConversationDriver({ connections, apiClientFactory, fetch, limits = {} }) {
  // readable-check: allow method-probe - input validation: the API client factory an application passes the conversation runtime
  if (apiClientFactory !== undefined && (!apiClientFactory || typeof apiClientFactory.resolveClient !== "function")) {
    throw new TypeError("An API client factory requires resolveClient({ context, configuration }).");
  }
  // readable-check: allow method-probe - input validation: the AI connection resolver an application passes the conversation runtime
  if (!apiClientFactory && (!connections || typeof connections.resolve !== "function")) {
    throw new TypeError("API conversations require an authorized AI connection resolver.");
  }
  const maximumOutput = limits.maxOutputCharacters ?? 64_000;
  const maximumToolProgress = limits.maxApiToolProgressCharacters;
  // A turn's application tool calls, when its tools carry no limit of their own.
  const maximumToolCalls = limits.maxToolCalls ?? 32;
  const contextTokens = limits.contextTokens ?? CONTEXT_TOKENS;
  for (const limit of [maximumOutput, maximumToolCalls, contextTokens, limits.maxSteps ?? 1]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("Invalid API conversation limit.");
  }
  if (maximumToolProgress !== undefined && (!Number.isSafeInteger(maximumToolProgress) || maximumToolProgress < 1)) {
    throw new TypeError("Invalid API application tool progress limit.");
  }
  const window = windowLimits(contextTokens);
  const driver = Object.freeze({
    admissionBeforeDispatch: true,
    // The runtime owns this engine's whole history, so it keeps unsaved calls in the live reply.
    unsavedToolsRefusal: "",
    attachmentTypes: ["text", "image", "file"],
    capabilities: Object.freeze({ streaming: true, cancellation: true, instructions: true,
      configuration: true, history: true, steering: false, goals: false, attachments: true, tools: true, nativeTools: false, structuredOutput: false }),
    open() { return { run: driver.run, dispose: async () => {} }; },
    validateConfiguration(configuration) {
      validateConversationConfiguration(configuration, { engine: "API", connections, apiClientFactory, connectionRequired: true,
        efforts: AI_REASONING_EFFORTS });
    },
    // `summary` is the stored summary of the turns before `history`; `saveSummary`
    // stores a new one, so the next turn reads only the turns after it.
    async run({ configuration, context, input, history, requestHistory, continuity, tools, signal, accept, beforeDispatch,
      onMessage, onEvent = ignoreEvent, summary = "", saveSummary }) {
      const { createAiConnectionClient } = await import("../../lib/aiConnectionClient.js");
      // A broken receipt, a lost authorization or a limit ends the reply with its
      // own error: the engine ends at once with an aborted signal's reason.
      const stop = new AbortController();
      const stopped = AbortSignal.any([signal, stop.signal]);
      const fail = error => {
        if (!stop.signal.aborted) stop.abort(error);
        return stop.signal.reason;
      };

      // The model, the reasoning effort its connection (or the application's client) declares, and whether the
      // application's client turns the answer checks off.
      async function resolveModel() {
        if (apiClientFactory) {
          const client = await apiClientFactory.resolveClient({ context, configuration });
          if (!client?.enabled || !client.model) throw new Error("Assistant provider is not configured.");
          validateConnectionModel(configuration, { model: client.defaultModel });
          if (client.answerChecks !== undefined && typeof client.answerChecks !== "boolean") {
            throw new TypeError("An API client's answerChecks must be true or false.");
          }
          return { model: client.model, effort: client.effort, answerChecks: client.answerChecks !== false };
        }
        const connection = await connections.resolve({ context, integrationId: configuration.integrationId });
        validateConnectionModel(configuration, connection);
        return { model: createAiConnectionClient(connection, { fetch }).model, effort: connection.effort, answerChecks: true };
      }
      async function authorize() {
        const resolved = await resolveModel();
        if (resolved.effort != null && !AI_REASONING_EFFORTS.includes(resolved.effort)) {
          throw new TypeError("The AI connection declares a reasoning effort the API engine does not support.");
        }
        stopped.throwIfAborted();
        await beforeDispatch();
        return resolved;
      }

      // Admission precedes every model call. Each later call (steps, checks,
      // summaries, accounts) authorizes the same connection again. Reasoning a
      // model writes inline in <think> tags is reasoning, never reply text.
      // `stepWords` are the streaming step's words so far, without that reasoning: its
      // actions run only once its model call has ended, so they are all said by then.
      let admitted = false;
      let stepWords = "";
      // The tools whose calls and results stay in this reply alone.
      const unsavedTools = new Set((tools?.descriptors || []).filter(tool => tool.unsaved === true).map(tool => tool.name));
      const connected = await authorize();
      // The conversation's effort, else its connection's, reaches every call of the model, as a conversation's
      // effort always has; without either, the reply's steps reason by default (runLoop) and the one-shot calls
      // don't. A provider that refuses to reason fails the reply, saying how to turn it off.
      const effort = configuration.effort || connected.effort || "";
      const refusals = { model: connected.model, effort };
      const model = wrapLanguageModel({ model: connected.model, middleware: [
        { specificationVersion: "v4", async wrapGenerate({ doGenerate, params }) {
          try { return await doGenerate(); } catch (error) { throw refusedReasoning(error, { ...refusals, params }); }
        }, async wrapStream({ doStream, params }) {
          try { return await doStream(); } catch (error) { throw refusedReasoning(error, { ...refusals, params }); }
        } },
        { specificationVersion: "v4", async transformParams({ params }) {
          if (admitted) await authorize().catch(error => { throw fail(error); });
          admitted = true;
          return unsavedTools.size ? keepingNothing(params) : params;
        }, async wrapStream({ doStream }) {
          const result = await doStream();
          stepWords = "";
          return { ...result, stream: result.stream.pipeThrough(new TransformStream({ transform(part, controller) {
            if (part.type === "text-delta") stepWords += part.delta;
            controller.enqueue(part);
          } })) };
        } },
        extractReasoningMiddleware({ tagName: "think" }),
        ...(effort ? [defaultSettingsMiddleware({ settings: reasoningAt(effort) })] : [])
      ] });
      await accept();

      let step = 0;
      // The reply's messages and saved calls are numbered (reply-N) by step. A step that only ran
      // unsaved tools, showing no words and saving no call, takes no number, so no gap in the saved
      // ids tells that it happened.
      let numbered = 0;
      let stepShows = false;
      let stepRanUnsaved = false;
      const label = () => `reply-${numbered + 1}`;
      // An answer a check sends back is replaced on screen by its redo, never left beside it: the
      // redo's first message is shown under the sent-back answer's id, so the runtime replaces that
      // text where it is, instead of keeping it as progress once the redo answers under another id.
      // Each message shown there carries the words the person saw and the check, `withdrawn`, so the
      // answer is not replaced silently: the transcript folds them into a line the person can open.
      let replacing = { id: "", step: "", withdrawn: null };
      function shownId(step) {
        if (replacing.id && !replacing.step) replacing.step = step;
        return replacing.step === step ? replacing.id : step;
      }
      async function publish(message) {
        const id = shownId(message.id);
        await onMessage({ ...message, id, outputId: id, ...(id === replacing.id ? { withdrawn: replacing.withdrawn } : {}) });
      }
      async function say(message) {
        stepShows = true;
        await publish(message);
      }
      // The turn's call limit is its tools' own (a surface's maxToolCalls), counted in calls, not steps: a model may ask
      // for several at once. Near it, the engine's final step answers without tools (runLoop's maxToolCalls). The step
      // limit leaves room for a step a call and that final step, so the call limit is what ends a long turn.
      const callLimit = tools?.maximumCalls ?? maximumToolCalls;
      const stepLimit = limits.maxSteps ?? callLimit + 1;
      // The calls this turn has run, over all its passes: a check's redo has only the rest.
      let callsMade = 0;
      const repeats = {};
      async function runTool(call) {
        // A step's progress is shown and held to its limits before any of its actions
        // runs. Another action after an unknown outcome could repeat it.
        try {
          await stepProgress();
          return await tools.execute(call);
        } catch (error) { throw fail(error); }
      }
      /** One engine tool call, recorded under its step, with the model-facing result. */
      function runEngineTool(name, value, { toolCallId }) {
        if (unsavedTools.has(name)) stepRanUnsaved = true;
        else stepShows = true;
        callsMade += 1;
        return runTool({
          id: `${label()}:${toolCallId}`, name, arguments: JSON.stringify(value ?? {}) }).then(toolOutput);
      }
      const engineTools = Object.fromEntries((tools?.schemas || []).map(({ function: tool }) => {
        // The engine's copy of the frozen definition is the one its repeat reminder wraps.
        const engineTool = createTool(Object.freeze({ id: tool.name, description: tool.description, parameters: tool.parameters,
          execute: (value, options) => runEngineTool(tool.name, value, options) }));
        remindOnRepeat(engineTool, repeats);
        return [tool.name, engineTool];
      }));

      const request = { role: "user", content: content(input) };
      let earlier = summary;
      let recorded = requestHistory ?? history.flatMap(turnMessages);
      // The runtime's own history is compacted between turns; the summary and
      // its last turn are stored, so later turns read only what follows.
      if (!requestHistory && saveSummary) {
        let started = false;
        try {
          const compacted = await compactMessages({ model, app: APP, messages: recorded, previous: summary, limits: window.summaries,
            onCompacting: async () => { started = true; await onEvent({ type: "phase", phase: "compacting" }); } });
          if (compacted.saved) {
            // The summary ends where a turn starts.
            let covered = 0;
            let throughTurnId = "";
            for (const turn of history) {
              const size = turnMessages(turn).length;
              if (covered + size > compacted.saved.covers) break;
              covered += size;
              throughTurnId = turn.turnId;
            }
            await saveSummary({ text: compacted.summary, throughTurnId });
            ({ summary: earlier, messages: recorded } = compacted);
          }
        } catch (error) {
          stopped.throwIfAborted();
          // The engine's last-resort cut below still keeps the reply within its window.
          console.error(`Compacting a conversation: ${error?.message || error}`);
        }
        if (started) await onEvent({ type: "phase", phase: "working" });
      }
      const messages = withinBudget([...(continuity ? [{ role: "user", content: continuity }] : []), ...recorded, request], window.history);

      // Each step streams as reply-N. A step that also calls tools ends as
      // commentary; the reply's last words become the answer.
      // Output past its limit stops showing at once and fails the reply before the
      // step's actions run, or when it ends: aborting a stream mid-way leaves Node 26
      // an unhandled rejection.
      let answer = "";
      // The words the person sees under `answer`.
      let answerText = "";
      let overLimit = false;
      // The engine's reply joins every step's words; the answer leaves out those
      // already shown as commentary, unless they are all there is.
      const shown = [];
      const unsaid = text => shown.reduce((rest, said) => rest === said ? ""
        : rest.startsWith(`${said}\n\n`) ? rest.slice(said.length + 2) : rest, text) || text;
      // A step whose actions run completes as commentary before the first of them;
      // one whose calls don't run (an action it wasn't given) does when it ends.
      const NO_PROGRESS = Object.freeze({ id: "", words: "", shown: null });
      let progress = NO_PROGRESS;
      function stepProgress() {
        const id = label();
        if (progress.id !== id) progress = { id, words: stepWords, shown: showProgress(id, stepWords) };
        return progress.shown;
      }
      async function showProgress(id, words) {
        if (words.length > maximumOutput) throw new Error(OUTPUT_LIMIT);
        const text = withoutMarkup(words);
        if (maximumToolProgress !== undefined && text.length > maximumToolProgress) throw new Error(PROGRESS_LIMIT);
        if (answer === id) answer = "";
        if (text) await say({ id, role: "commentary", text, complete: true });
      }
      async function onText(text) {
        overLimit ||= text.length > maximumOutput;
        const visible = withoutMarkup(text);
        // Words streamed after their step's progress was shown are already in it.
        if (!visible || overLimit || progress.id === label()) return;
        answer = label();
        answerText = visible;
        await say({ id: answer, role: "assistant", text: visible, complete: false });
      }
      async function onStep(result) {
        // A step the provider's stream ended in an error (no finish reason, say) streamed words but never
        // completed: it is not something done, so a reply with only that step fails with its error.
        if (result.finishReason !== "error") step += 1;
        const id = label();
        try { return await settleStep(result, id); }
        finally {
          if (stepShows || !stepRanUnsaved) numbered += 1;
          // A step that only ran unsaved tools leaves its number, and a fresh progress, to the next one.
          else if (progress.id === id) progress = NO_PROGRESS;
          stepShows = false;
          stepRanUnsaved = false;
        }
      }
      async function settleStep(result, id) {
        if (overLimit) return fail(new Error(OUTPUT_LIMIT));
        if (result.finishReason === "length") return fail(new Error("The model reached its output token limit before completing the answer. Increase maxOutputTokens in the conversation limits."));
        if (!result.toolCalls.length) return;
        const text = withoutMarkup(result.text);
        if (maximumToolProgress !== undefined && text.length > maximumToolProgress) return fail(new Error(PROGRESS_LIMIT));
        if (answer === id) answer = "";
        if (!text) return;
        shown.push(...result.content.filter(part => part.type === "text").map(part => part.text.trim()).filter(Boolean));
        if (progress.id === id && progress.words === result.text) return;
        await say({ id, role: "commentary", text, complete: true });
      }
      const pass = async history => {
        let result;
        try {
          result = await runLoop({ model, name: NAME, instructions: configuration.systemPrompt, history, tools: engineTools,
            summary: earlier, state: stateNote(), maxSteps: stepLimit, maxToolCalls: Math.max(0, callLimit - callsMade), onText, onStep,
            signal: stopped, clean: text => stripNotes(unsaid(text)),
            // A long turn's old results give way within this model's window, not the largest one's.
            turnLimits: window.turn,
            // With no step completed yet, a failed call is the reply's error, not an account; so is a final step
            // that asks for tools again instead of answering. `step` counts completed steps only (onStep).
            throwIf: error => error?.code === TOOL_CALL_LIMIT || !step,
            // An effort reaches every provider (reasoningAt); without one, each step reasons by default.
            ...(effort ? { effort } : {}),
            ...(limits.maxOutputTokens ? { maxOutputTokens: limits.maxOutputTokens } : {}) });
        } catch (error) {
          throw error?.code === TOOL_CALL_LIMIT ? toolCallLimitError() : error;
        }
        stopped.throwIfAborted();
        return result;
      };

      let { text, transcript, unfinished, account } = await pass(messages);
      // A check sends the reply back once, carrying on from its own steps. Its streamed answer stays on
      // screen until the redo's first message takes its place, carrying it as the withdrawn draft.
      let check = "";
      // The reply's answer leaves the turn's answer the moment it is sent back, or when a stop or a failure ends its
      // check: the message shown in its place keeps it as the withdrawn draft and no words, so a turn no rewrite
      // completes saves its failure, never the draft as its answer, and no later model input reads it.
      async function withdraw(name) {
        if (!answer) return;
        replacing = { id: answer, step: "", withdrawn: Object.freeze({ text: answerText, check: name }) };
        answer = "";
        await onMessage({ id: replacing.id, outputId: replacing.id, role: "assistant", text: "", complete: false, withdrawn: replacing.withdrawn });
      }
      async function carryOn(name, note) {
        check = name;
        await withdraw(name);
        const steps = withoutClosingWords(transcript);
        const next = await pass([...messages, ...steps, { role: "user", content: note }]);
        ({ text, unfinished } = next);
        transcript = [...steps, ...next.transcript];
      }
      // The checks need the reply's tools to carry on with, and the application's leave to run.
      const working = connected.answerChecks && Object.keys(engineTools).length > 0;
      if (working && LEAKED_MARKUP.test(text)) await carryOn("markup", CHECKS.markup);
      // The engine's own account of a reply that stopped early already says where it got to.
      else if (working && !account && stoppedShort(text.trim())) await carryOn("stoppedShort", CHECKS.stoppedShort);
      if (!check && working && reportsActions(text)) {
        let claims;
        try {
          claims = await unsupportedClaims({ model, reply: text, record: toolRecord(transcript, [], APP), transcript });
          stopped.throwIfAborted();
        } catch (error) {
          // Stopped, or out of time, before its claims were checked: it is no answer the turn may keep.
          await withdraw("unchecked");
          throw error;
        }
        if (claims.length) await carryOn("unsupported", CHECKS.unsupported(claims));
      }
      text = withoutMarkup(text);
      if (text.length > maximumOutput) throw new Error(OUTPUT_LIMIT);
      if (check && !text) throw new Error(REWRITE_EMPTY);
      if (text) await publish({ id: answer || label(), role: "assistant", text, complete: true });
      return { metadata: { ...(unfinished ? { unfinished } : {}), ...(check ? { check } : {}) } };
    }
  });
  return driver;
}
