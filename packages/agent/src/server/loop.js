import { ToolChoiceViolationError, generateText, stepCountIs, streamText } from "ai";
import { assertCallbacks } from "./callbacks.js";
import { LOOP_OUTPUT_TOKENS, MODEL_RETRIES, generateOnce, reasoningAt, reasoningOn } from "./model.js";
import { TURN_LIMITS, summaryNote, trimOldResults } from "./context.js";
import { sameGist, stripNotes } from "./text.js";
import { modelTools } from "./tool.js";

// How long one reply may run before it stops and reports (AGENT_REPLY_MINUTES, default 15).
export const REPLY_DEADLINE_MS = (Number(process.env.AGENT_REPLY_MINUTES) || 15) * 60 * 1000;
/** The code of the error a run ends with when its final step, without tools, asks for tools again (maxToolCalls). */
export const TOOL_CALL_LIMIT = "agent_tool_call_limit";
// What the model reads as the result of a call past the reply's tool-call limit, which does not run.
const CALL_NOT_RUN = "Not run: this reply has made all the tool calls it may make. Answer the person from what you have gathered, and say what you could not check.";
// The note the final step ends with, once it withholds the tools.
const ANSWER_NOW = "You have made all the tool calls this reply may make, so no tool runs now: answer the person from what you have gathered so far, and say plainly what you could not check.";
const CALLS_SPENT = "I reached the most tool calls I make in one go";

/**
 * The agent loop: call the model, run the tools it asks for, feed the results back, until it
 * answers without a tool call, runs out of steps or reaches its deadline. Every step reasons; old
 * tool results give way inside a long turn; each finished step can be saved. A reply always ends
 * with a message: one that stops early ends with the model's own account of where it got to.
 *
 * `history` is the conversation as model messages. The summary and any other system messages in it
 * go into the system prompt, after the instructions, in that order. The state note, which changes
 * every turn (it carries the time), is sent after the history as the last message, so the
 * provider's prompt cache keeps the whole history from one turn to the next. The returned
 * transcript replays the turn as the model read and wrote it (the note, the reasoning, the model's
 * own tool arguments, the results as sent), so the next turn's prompt matches through its end.
 * Returns { text, transcript, unfinished?, account? }; `unfinished` (out of steps or time, or stopped by the output limit before any words) means the
 * job can carry on from here, and `account` is the account the reply ends with, when it ends with
 * one, so a check that sends a reply back can leave the engine's own words alone. With `onText(text)` the reply streams: each step's words so far, as they
 * come. `onStep(step)` hears each finished step. Aborting `signal` (the person pressed Stop, or a
 * tool's outcome is unknown) ends the run at once with the signal's reason, without an account.
 * When `throwIf(error, steps)` says so, a failed call ends the run with its error instead of an
 * account (an app that shows errors itself, when nothing was done yet). Each step reasons: at `effort` when it is
 * given, for every provider (reasoningAt); else with `reasoning` as its provider options when they are given;
 * else by default (reasoningOn: REASONING.on for the models it names, the standard setting for any other). Each callback option is a
 * function, or left out for its named default; anything else is refused with a TypeError naming it.
 * With `maxToolCalls`, the reply runs at most that many tool calls, counted one by one, since a model may ask for several in
 * one step: once the calls left cannot cover another step as wide as the widest so far, or none are left, one final step
 * withholds the tools (toolChoice "none") and tells the model to answer from what it has gathered and say what it could not
 * check. A call past the limit never runs; its result tells the model so. A final step that asks for tools again ends the
 * run with an error whose code is TOOL_CALL_LIMIT, which `throwIf` decides on like any other (else the reply ends with an account).
 */
export async function runLoop({
  model, name, instructions, history, tools = {}, summary = "", state = "", maxSteps, maxToolCalls = Infinity,
  onSteps = saveNoSteps, onStep = ignoreStep, onText = null, signal = null, carriesOn = false, quietIfEmpty = false, clean = stripNotes, throwIf = neverThrow,
  reasoning = null, effort = "", maxOutputTokens = LOOP_OUTPUT_TOKENS, turnLimits = TURN_LIMITS, deadlineMs = REPLY_DEADLINE_MS
}) {
  assertCallbacks("runLoop", { onSteps, onStep, clean, throwIf });
  if (maxToolCalls !== Infinity && !(Number.isSafeInteger(maxToolCalls) && maxToolCalls >= 0)) {
    throw new TypeError("runLoop: maxToolCalls must be a whole number of calls from 0, or left out for no limit.");
  }
  const messages = [...history];
  // A transcript cut mid-way must not start with a tool result.
  while (messages.length && messages[0].role === "tool") messages.shift();
  if (summary) messages.unshift({ role: "system", content: summaryNote(summary) });
  const system = [instructions, ...messages.filter((message) => message.role === "system").map((message) => message.content)];
  const conversation = messages.filter((message) => message.role !== "system");
  // The note comes last: a prompt cache only reuses an unchanged start. The account still reads
  // the person's request from `conversation`.
  const sent = state ? [...conversation, { role: "user", content: state }] : conversation;

  // Each step reports only its own messages; the run's transcript is all of them, in order, after
  // the state note they were generated after: replayed next turn, the prompt matches this one's.
  const done = [];
  const generated = state ? [{ role: "user", content: state }] : [];
  const left = new Set();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  let result = null;
  let stopped = "";
  // Tool calls are counted one by one: a step may ask for several at once. `widest` is the most one step asked for.
  let calls = 0;
  let widest = 0;
  let final = false;
  const offered = Object.fromEntries(Object.entries(modelTools(tools)).map(([key, tool]) => [key, { ...tool,
    execute: (input, context) => {
      if (calls >= maxToolCalls) return { error: CALL_NOT_RUN };
      calls += 1;
      return tool.execute(input, context);
    } }]));
  try {
    const call = {
      model,
      instructions: systemPrompt(model, system),
      messages: sent,
      tools: offered,
      stopWhen: [stepCountIs(maxSteps), () => final],
      ...(effort ? reasoningAt(effort) : reasoning ? { providerOptions: reasoning } : reasoningOn(model)),
      maxOutputTokens,
      maxRetries: MODEL_RETRIES,
      abortSignal: signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal,
      prepareStep: ({ messages: current }) => {
        const trimmed = trimOldResults(current, left, turnLimits);
        const remaining = maxToolCalls - calls;
        if (remaining > 0 && remaining >= widest) return trimmed === current ? {} : { messages: trimmed };
        // The calls left cannot cover another step like the widest so far: this one answers without tools.
        final = true;
        // The note stays in the transcript, where the model read it.
        generated.push({ role: "user", content: ANSWER_NOW });
        return { toolChoice: "none", messages: [...trimmed, generated.at(-1)] };
      },
      onStepFinish: async (step) => {
        done.push(step);
        widest = Math.max(widest, step.toolCalls.length);
        generated.push(...(step.response?.messages || []));
        await onStep(step);
        await onSteps(cleanTranscript(generated)).catch((error) => console.error(`Saving ${name}'s steps: ${error?.message || error}`));
      }
    };
    result = onText ? await streamed(call, onText) : await generateText(call);
    if (final && result.finishReason === "tool-calls") throw callsSpent();
  } catch (caught) {
    if (signal?.aborted) throw signal.reason ?? caught;
    // The final step asked for tools again instead of answering: the AI SDK refuses a call toolChoice "none" forbids,
    // and a call it lets through does not run.
    const error = final && ToolChoiceViolationError.isInstance(caught) ? callsSpent() : caught;
    if (throwIf(error, done)) throw error;
    stopped = error?.code === TOOL_CALL_LIMIT ? CALLS_SPENT : deadline.signal.aborted ? "it was taking too long" : "something went wrong on my side";
    console.error(`${name}'s reply stopped: ${error?.message || error}`);
  } finally {
    clearTimeout(timer);
  }
  const transcript = result ? cleanTranscript(generated) : [];
  let text = result ? clean(replyText(transcript) || result.text) : "";
  // A final step that answered is the reply's end, whatever its number.
  const outOfSteps = result && (result.finishReason === "tool-calls" || (done.length >= maxSteps && !final));
  if (outOfSteps) stopped ||= "I reached the most steps I take in one go";
  // A last step the output limit stopped while still thinking, before any words of its own, is unfinished too, not an
  // empty answer, whatever an earlier step said before its tool calls.
  const cutShort = result?.finishReason === "length" && !String(result.text || "").trim();
  if (cutShort) stopped ||= "my thinking ran past the most I write in one go";
  if (result && deadline.signal.aborted) stopped = "it was taking too long";
  const resumable = Boolean(outOfSteps || cutShort || deadline.signal.aborted);
  // One that may only chime in (a group follow-up) may say nothing at all.
  let account = "";
  if (stopped || (!text && !quietIfEmpty)) {
    account = await sumUp({ model, name, conversation, steps: done, reason: stopped || "I didn't write anything at the end", carriesOn: carriesOn && resumable, clean });
    text = [text, account].filter(Boolean).join("\n\n");
    transcript.push({ role: "assistant", content: account });
  }
  return { text, transcript, ...(resumable ? { unfinished: stopped } : {}), ...(account ? { account } : {}) };
}

/** The error a run ends with when its final step, without tools, asks for tools again. */
function callsSpent() {
  return Object.assign(new Error("The reply reached its tool-call limit, and its final step asked for tools again instead of answering."), {
    code: TOOL_CALL_LIMIT
  });
}

/** A run whose steps nobody saves. */
async function saveNoSteps() {}

/** A run whose finished steps nobody hears. */
function ignoreStep() {}

/** A run whose failed call always ends with an account, never with its error. */
function neverThrow() {
  return false;
}

/** A streamed run: each step's words go to `onText` as they come; the result is read at the end. */
async function streamed(call, onText) {
  const stream = streamText({ ...call, onError: () => {} });
  let text = "";
  for await (const part of stream.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "start-step") text = "";
    if (part.type === "text-delta" && part.text) await onText((text += part.text));
  }
  return { finishReason: await stream.finishReason, text: await stream.text };
}

/**
 * The system prompt as each format takes it: one message in the OpenAI style, parts joined by a
 * blank line; separate blocks in the Anthropic format.
 */
function systemPrompt(model, parts) {
  const present = parts.filter(Boolean);
  return String(model.provider || "").startsWith("anthropic") ? present.map((content) => ({ role: "system", content })) : present.join("\n\n");
}

/**
 * A reply's stored transcript replays what the model read and wrote: the state note, its reasoning
 * (with the provider's options a reasoning part needs, such as Anthropic's signature), its tool calls
 * and results. Other provider bookkeeping is dropped.
 */
export function cleanTranscript(messages = []) {
  return messages.map((message) => ({
    role: message.role,
    content: Array.isArray(message.content)
      ? message.content.map((part) => (part.type === "reasoning" ? part : withoutProviderOptions(part)))
      : message.content
  }));
}

function withoutProviderOptions({ providerOptions, ...part }) {
  return part;
}

/**
 * The words of a reply: each step's text a paragraph, leaving out a step that repeats an earlier
 * one's opening, or says again in other words what a later one says (the later one is the answer).
 */
function replyText(transcript) {
  const opening = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 60);
  return transcript
    .filter((message) => message.role === "assistant")
    .flatMap((message) => (Array.isArray(message.content) ? message.content.filter((part) => part.type === "text").map((part) => part.text) : [message.content]))
    .map((text) => String(text || "").trim())
    .filter(Boolean)
    .filter((text, index, all) => all.findIndex((other) => opening(other) === opening(text)) === index)
    .filter((text, index, all) => !all.slice(index + 1).some((later) => sameGist(text, later)))
    .join("\n\n");
}

/** What the steps did, briefly, for the account of a reply that stopped early. */
function stepLog(steps) {
  const brief = (value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  };
  return steps.slice(-20).flatMap((step) => [
    ...(step.toolCalls || []).map((call) => `- called ${call.toolName}(${brief(call.input ?? call.args)})`),
    ...(step.toolResults || []).map((answer) => `  → ${brief(answer.output ?? answer.result)}`),
    ...(String(step.text || "").trim() ? [`- said: ${brief(step.text)}`] : [])
  ]).join("\n") || "(no steps finished)";
}

async function sumUp({ model, name, conversation, steps, reason, carriesOn, clean }) {
  const asked = [...conversation].reverse().find((message) => message.role === "user");
  // With no step finished there is nothing to account for: given only the request, the model said it back as if it
  // were a finding. The plain line below says what happened.
  if (steps.length > 0) try {
    const text = clean(await generateOnce({
      model,
      system: [
        `You are ${name}, a personal assistant bot. You were working on the person's request but stopped early because ${reason}.`,
        carriesOn
          ? "Write one short chat message: what you did, where things stand now, and what's left, which you're carrying on with by yourself in the background now (they don't need to do anything)."
          : "Write one short chat message: what you did, where things stand now, what's left, and that they can ask you to carry on.",
        "Only mention what the log shows actually happened. Never claim a step the log doesn't show, and never ask for passwords."
      ].join("\n"),
      messages: [{ role: "user", content: `The request: ${typeof asked?.content === "string" ? asked.content.slice(0, 1500) : "(see the log)"}\n\nWhat happened:\n${stepLog(steps)}` }]
    }));
    if (text) return text;
  } catch {
    // The plain account below still tells the person.
  }
  return carriesOn
    ? `I paused because ${reason}, and I'm carrying on from where things are by myself now.`
    : `I stopped before finishing, because ${reason}. Ask me to carry on and I'll pick it up from where things are.`;
}
