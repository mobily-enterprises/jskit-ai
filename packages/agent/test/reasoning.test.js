import assert from "node:assert/strict";
import test from "node:test";
import { REASONING, chatModel, generateOnce, runLoop } from "../src/server/index.js";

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

test("the OpenAI-style client asks for reasoning on every loop step, at the host DeepSeek or another", async () => {
  for (const host of [{}, { baseURL: "https://api.deepinfra.example/v1/openai", model: "deepseek-ai/DeepSeek-V4-Flash" }]) {
    const f = stubbed(host);
    assert.equal((await reply(f.model)).text, "Done.");
    assert.deepEqual(asked(f.bodies[0]), { thinking: { type: "enabled" }, effort: "high" }, JSON.stringify(host));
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

test("an effort replaces the default level on the loop's steps, in each format's own field", async () => {
  const deepseek = stubbed();
  await reply(deepseek.model, { reasoning: {}, effort: "low" });
  assert.deepEqual(asked(deepseek.bodies[0]), { thinking: { type: "enabled" }, effort: "low" });
  // A model the Anthropic adapter doesn't know thinks within a budget the level sets.
  const anthropic = stubbed({ anthropic: true });
  await reply(anthropic.model, { reasoning: {}, effort: "low" });
  const { thinking } = anthropic.bodies[0];
  assert.equal(thinking.type, "enabled");
  assert.ok(Number.isSafeInteger(thinking.budget_tokens) && thinking.budget_tokens > 0, JSON.stringify(thinking));
});

test("REASONING.on names each format's own options, and off turns both off", () => {
  assert.deepEqual(Object.keys(REASONING.on).sort(), ["anthropic", "deepseek"]);
  assert.deepEqual(Object.keys(REASONING.off).sort(), ["anthropic", "deepseek"]);
});
