import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { generateText } from "ai";

/**
 * A provider's chat model. With an Anthropic-style address (DeepSeek's own API) it's called in
 * that format, as Claude Code calls it, so signed reasoning goes back on every step; otherwise in
 * the OpenAI style (Together AI, DeepSeek), where reasoning goes back as reasoning_content.
 */
export function chatModel({ apiKey, model, baseURL, anthropicURL = "", fetch: fetchImpl }) {
  const client = anthropicURL
    ? createAnthropic({ apiKey, baseURL: anthropicURL, fetch: fetchImpl })
    : createDeepSeek({ apiKey, baseURL, fetch: fetchImpl });
  return client(model);
}

// Reasoning, written for both formats (each reads only its own options). On asks for it in each: adaptive
// thinking at high effort in the Anthropic format, so the model spends a lot on a hard step and almost nothing
// on "hi"; `reasoning_effort: "high"` alone in the OpenAI style, which DeepSeek's API, Together and DeepInfra
// all take for DeepSeek V4, and without which DeepInfra's DeepSeek V4.1 Flash does not reason. No host documents
// a `thinking` field, so none is sent. Off: for quick one-shot calls. A model of any other provider reasons at
// REASONING_EFFORT through the AI SDK's standard setting instead (reasoningOn).
export const REASONING_EFFORT = "high";
export const REASONING = {
  on: { anthropic: { thinking: { type: "adaptive", display: "summarized" }, effort: REASONING_EFFORT },
    deepseek: { reasoningEffort: REASONING_EFFORT } },
  off: { deepseek: { thinking: { type: "disabled" } }, anthropic: { thinking: { type: "disabled" } } }
};

/**
 * A call's options asking every provider to reason at `effort` (one of the AI SDK's levels, "none" to "xhigh", or
 * "provider-default", which asks nothing):
 * the AI SDK's standard reasoning setting, which each provider's adapter sends in its own field (`reasoning_effort`
 * for OpenAI's chat API, OpenAI-compatible hosts, Groq, Mistral and xAI, OpenAI's Responses `reasoning`, Google's
 * `thinkingConfig`, Anthropic's thinking), and OpenRouter's own `reasoning` option, as its adapter reads no other.
 * An adapter that knows its models leaves it out for one that cannot reason; the others send it.
 * @param {string} effort
 */
export function reasoningAt(effort) {
  // "provider-default" sends no setting, so it asks nothing of OpenRouter either.
  return effort === "provider-default" ? { reasoning: effort }
    : { reasoning: effort, providerOptions: { openrouter: { reasoning: { effort } } } };
}

// OpenAI's chat completions adapter sends a reasoning setting to every model, and OpenAI refuses it for a model that
// cannot reason (gpt-4.1-mini, an assistant's default `provider: "openai"` model); its Responses adapter, which AI
// connections use, knows which models reason. So that adapter's models reason only at an effort they are given.
const ASKS_EVERY_MODEL = "openai.chat";

/**
 * A loop step's default reasoning for `model`: REASONING.on where its options name the model's adapter (each
 * adapter reads the options under its own name, its model's `provider` up to the first "."), so Anthropic's models
 * keep adaptive thinking and DeepSeek's `reasoning_effort` alone; any other model, whatever its provider is called,
 * asks for REASONING_EFFORT through reasoningAt, except one of OpenAI's chat completions adapter (ASKS_EVERY_MODEL).
 * @param {{ provider?: string }} model
 */
export function reasoningOn(model) {
  const provider = String(model?.provider || "");
  if (Object.hasOwn(REASONING.on, provider.split(".")[0])) return { providerOptions: REASONING.on };
  return provider === ASKS_EVERY_MODEL ? {} : reasoningAt(REASONING_EFFORT);
}

// A loop step may write a long answer: the Anthropic format needs a cap, and its default is small.
export const LOOP_OUTPUT_TOKENS = 32000;

// Failed model calls are tried again with growing waits (2, 4, 8… seconds), about two minutes in
// all, before a reply gives up and says so.
export const MODEL_RETRIES = 6;

/** One call without tools, such as a summary or a short label; returns its text. */
export async function generateOnce({ model, system, messages, reasoning = REASONING.off, maxOutputTokens }) {
  const result = await generateText({
    model,
    ...(system ? { system } : {}),
    messages,
    providerOptions: reasoning,
    maxRetries: MODEL_RETRIES,
    ...(maxOutputTokens ? { maxOutputTokens } : {})
  });
  return result.text;
}
