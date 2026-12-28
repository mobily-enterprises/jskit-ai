import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { REASONING, chatModel, generateOnce, runLoop, summaryNote } from "../src/server/index.js";

// What each format's request body asks of the model's reasoning, read from a stub that answers every
// call at once: the OpenAI style (DeepSeek's own API, and a host such as DeepInfra serving DeepSeek, that
// reasons only when asked) and the Anthropic format (DeepSeek's Anthropic address). No provider is called.
function stubbed({ anthropic = false, baseURL = "https://api.deepseek.com", model = "deepseek-v4-flash" } = {}) {
  const bodies = [];
  const fetch = async (_url, request) => {
    bodies.push(JSON.parse(request.body));
    return Response.json(anthropic
      ? { id: "msg_stub", type: "message", role: "assistant", model, content: [{ type: "text", text: "Done." }],
        stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      : { id: "stub", object: "chat.completion", created: 0, model,
        choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  };
  const options = anthropic ? { anthropicURL: "https://api.deepseek.com/anthropic" } : { baseURL };
  return { bodies, model: chatModel({ apiKey: "test", model, ...options, fetch }) };
}

const reply = (model, options = {}) => runLoop({ model, name: "Helper", instructions: "Help.",
  history: [{ role: "user", content: "Hello" }], maxSteps: 2, ...options });
const oneShot = model => generateOnce({ model, system: "Label it.", messages: [{ role: "user", content: "Hello" }] });
// The body's reasoning fields, in either format.
const asked = ({ thinking, reasoning_effort: effort, output_config: output }) => ({ thinking, effort: effort ?? output?.effort });

// DeepSeek's API, Together and DeepInfra all take `reasoning_effort` (DeepInfra reasons only with it); none of the
// hosts documents a `thinking` field, so the default sends none.
test("the OpenAI-style client asks for reasoning on every loop step with reasoning_effort alone, at DeepSeek or another host", async () => {
  for (const host of [{}, { baseURL: "https://api.deepinfra.example/v1/openai", model: "deepseek-ai/DeepSeek-V4-Flash" }]) {
    const f = stubbed(host);
    assert.equal((await reply(f.model)).text, "Done.");
    assert.deepEqual(asked(f.bodies[0]), { thinking: undefined, effort: "high" }, JSON.stringify(host));
  }
});

test("the Anthropic format keeps adaptive thinking at high effort on every loop step", async () => {
  const f = stubbed({ anthropic: true });
  await reply(f.model);
  assert.deepEqual(asked(f.bodies[0]), { thinking: { type: "adaptive", display: "summarized" }, effort: "high" });
});

test("a one-shot call does not reason, in either format", async () => {
  for (const anthropic of [false, true]) {
    const f = stubbed({ anthropic });
    assert.equal(await oneShot(f.model), "Done.");
    assert.deepEqual(asked(f.bodies[0]), { thinking: { type: "disabled" }, effort: undefined }, `anthropic: ${anthropic}`);
  }
});

test("REASONING.on names each format's own options, and off turns both off", () => {
  assert.deepEqual(Object.keys(REASONING.on).sort(), ["anthropic", "deepseek"]);
  assert.deepEqual(Object.keys(REASONING.off).sort(), ["anthropic", "deepseek"]);
});

// A model of a provider REASONING.on does not name (an application's own, or any other adapter), answering at once.
function otherProvider(provider) {
  return new MockLanguageModelV4({ provider, doGenerate: async () => ({ content: [{ type: "text", text: "Done." }],
    finishReason: { unified: "stop", raw: "stop" }, warnings: [],
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } }) });
}

test("a loop step asks a model of any other provider to reason, through the AI SDK's standard setting and OpenRouter's own", async () => {
  for (const provider of ["together.chat", "openai.responses", "openrouter.chat", "google.generative-ai"]) {
    const model = otherProvider(provider);
    assert.equal((await reply(model)).text, "Done.");
    const [call] = model.doGenerateCalls;
    assert.equal(call.reasoning, "high", provider);
    assert.deepEqual(call.providerOptions, { openrouter: { reasoning: { effort: "high" } } }, provider);
  }
});

test("a loop given an effort asks every provider for it in place of the default, and provider-default asks nothing", async () => {
  const f = stubbed();
  await reply(f.model, { effort: "low" });
  // The standard setting, which the DeepSeek adapter sends with thinking on, as a configured effort always has.
  assert.deepEqual(asked(f.bodies[0]), { thinking: { type: "enabled" }, effort: "low" });
  const model = otherProvider("together.chat");
  await reply(model, { effort: "provider-default" });
  // Adapters send nothing for provider-default, whether or not the AI SDK passes it on.
  assert.ok([undefined, "provider-default"].includes(model.doGenerateCalls[0].reasoning));
  assert.equal(model.doGenerateCalls[0].providerOptions, undefined);
});

// OpenAI's chat completions adapter sends a reasoning setting to every model, and OpenAI refuses it for one that
// cannot reason: a loop step sends none to that adapter's models.
test("a loop step asks a model of OpenAI's chat completions adapter for no reasoning", async () => {
  const model = otherProvider("openai.chat");
  assert.equal((await reply(model)).text, "Done.");
  const [call] = model.doGenerateCalls;
  assert.equal(call.reasoning, undefined);
  assert.equal(call.providerOptions, undefined);
});

// The instructions, then the summary, then any other system message in the history: one system message joined by
// blank lines in the OpenAI style, and separate system blocks in the Anthropic format.
test("the system prompt carries the instructions, the summary and the history's system notes, in each format's form", async () => {
  const history = [{ role: "system", content: "The earliest part isn't shown." }, { role: "user", content: "Hello" }];
  const parts = ["Help.", summaryNote("They asked for a report."), "The earliest part isn't shown."];

  const openai = stubbed();
  await reply(openai.model, { history, summary: "They asked for a report." });
  assert.deepEqual(openai.bodies[0].messages.filter((message) => message.role === "system"), [{ role: "system", content: parts.join("\n\n") }]);
  assert.deepEqual(openai.bodies[0].messages.filter((message) => message.role !== "system").map((message) => message.content), ["Hello"]);

  const anthropic = stubbed({ anthropic: true });
  await reply(anthropic.model, { history, summary: "They asked for a report." });
  assert.deepEqual(anthropic.bodies[0].system.map((block) => [block.type, block.text]), parts.map((text) => ["text", text]));

  const plain = stubbed();
  await reply(plain.model);
  assert.deepEqual(plain.bodies[0].messages.filter((message) => message.role === "system"), [{ role: "system", content: "Help." }], "with no summary, the instructions alone");
});
