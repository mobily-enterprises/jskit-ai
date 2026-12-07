import assert from "node:assert/strict";
import test from "node:test";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";
import { createAssistantAiClientFactory, createAssistantConversationRuntime } from "../src/server/createAssistantRuntime.js";
import { createChatService } from "../src/server/services/chatService.js";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { NO_PERSON_CONTEXT, createPersonContextPrompt } from "../src/server/support/personContext.js";
import { NO_TURN_GUARD, createTurnAdmission } from "../src/server/support/turnGuard.js";
import { createMemoryAssistantRows } from "./support/memoryAssistantRows.js";
import { createMemoryTurnRequests } from "./support/memoryTurnRequests.js";
import { createMemoryTurnLeases } from "./support/memoryTurnLeases.js";

const SURFACES = Object.freeze({
  surfaceDefinitions: { assistant: { id: "assistant", enabled: true, requiresWorkspace: false, accessPolicyId: "public" } },
  assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "global" } }
});
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const encoder = new TextEncoder();
// The reply claims an action, so the engine's claims check, a one-shot call, runs after it.
const REPLY = "I've sent the note to the captain.";

/**
 * One chat turn through the application's own AI client factory, its conversation runtime and its chat
 * service, with every provider request answered by an OpenAI-compatible stub in place of `fetch`.
 * Returns each request's body: the reply's streamed steps and the engine's one-shot calls.
 */
async function chatTurn(t, { assistantServer, env = {}, settings, checked = true }) {
  const bodies = { steps: [], oneShot: [] };
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const body = JSON.parse(request.body);
    if (!body.stream) {
      bodies.oneShot.push(body);
      return Response.json({ id: "stub", object: "chat.completion", created: 0, model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }
    bodies.steps.push(body);
    const frame = chunk => `data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", created: 0, model: body.model, ...chunk })}\n\n`;
    return new Response(encoder.encode([frame({ choices: [{ index: 0, delta: { role: "assistant", content: REPLY } }] }),
      frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"].join("")),
    { headers: { "content-type": "text/event-stream" } });
  });
  const aiConnections = settings ? createAiConnectionResolver({
    configuration: { schemaVersion: 1, registrations: {}, integrations: {
      coach: { provider: "ai", accountMode: "shared", scopes: [], settings, authentication: { method: "api-key", secretRef: "env:COACH_KEY" } }
    } },
    authorize: () => ({ applicationId: "example", subjectId: "1" }),
    resolveReference: () => "test-key"
  }) : null;
  const appConfig = { ...SURFACES, assistantServer: { assistant: assistantServer } };
  const aiClientFactory = createAssistantAiClientFactory({ appConfig, env, aiConnections });
  const tools = ["action_search", "action_contract", "action_execute"].map(name => ({ name, parameters: { type: "object" }, outputSchema: { type: "object" } }));
  const toolCatalog = {
    resolveToolSet: () => ({ tools, limits: { maxToolArgumentBytes: 64 * 1024 } }),
    toOpenAiToolSchema: tool => ({ type: "function", function: { name: tool.name, parameters: tool.parameters } }),
    executeToolCall: async () => ({ ok: true, result: {} })
  };
  const rows = createMemoryAssistantRows();
  const conversationStorage = createSqlConversationStorage(rows);
  const conversationRuntime = createAssistantConversationRuntime({ storage: conversationStorage,
    conversationsRepository: rows.conversationsRepository, aiClientFactory, toolCatalog });
  t.after(() => conversationRuntime.close());
  const chatService = createChatService({ conversationRuntime, conversationStorage, aiClientFactory, serviceToolCatalog: toolCatalog,
    turnRequests: createMemoryTurnRequests(),
    turnLeases: createMemoryTurnLeases(),
    transcriptService: { createConversationForTurn: async () => ({ conversation: { id: "conversation_1" } }), completeConversation: async () => {} },
    assistantConfigService: { resolveSystemPrompt: async () => "Coach the person." },
    personContextPrompt: createPersonContextPrompt({ personContext: NO_PERSON_CONTEXT, logger }),
    turnAdmission: createTurnAdmission({ turnGuard: NO_TURN_GUARD, logger }), appConfig, logger });
  const streamWriter = Object.fromEntries(["sendMeta", "sendAssistantDelta", "sendAssistantMessage", "sendToolCall", "sendToolResult",
    "sendError", "sendDone"].map(method => [method, () => {}]));
  await chatService.streamChat({ targetSurfaceId: "assistant", messageId: "message_1", input: "Tell the captain.", history: [] },
    { context: { actor: { id: "1" } }, streamWriter });
  assert.ok(bodies.steps.length > 0 && bodies.oneShot.length > 0 === checked,
    `The turn streamed its reply and ${checked ? "checked" : "did not check"} it: ${JSON.stringify(bodies)}`);
  return bodies;
}

const reasoningOf = ({ thinking, reasoning_effort: effort }) => ({ thinking, effort });
// A one-shot call (the claims check) keeps the reasoning it had: thinking off, and a configured effort where the
// provider's adapter sends one alongside (`effort`).
function oneShotAsBefore(bodies, effort = undefined) {
  for (const body of bodies.oneShot) assert.deepEqual(reasoningOf(body), { thinking: { type: "disabled" }, effort });
}

// DeepSeek V4.1 Flash on an OpenAI-compatible host that reasons only when asked (DeepInfra), through
// the surface's own configuration: `provider: "deepseek"` with that host's base URL.
const DEEPINFRA = Object.freeze({ provider: "deepseek", apiKey: "test-key", baseUrl: "https://deepinfra.example/v1/openai",
  model: "deepseek-ai/DeepSeek-V4-Flash" });

test("a surface's DeepSeek model asks its OpenAI-compatible host for reasoning on every step, with no effort configured", async t => {
  const bodies = await chatTurn(t, { assistantServer: { aiConfigPrefix: "COACH", ...DEEPINFRA } });
  for (const body of bodies.steps) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: "high" });
  oneShotAsBefore(bodies);
});

test("a surface's configured effort, in its config or its environment, is the level its reply's steps ask for", async t => {
  for (const [assistantServer, env] of [[{ aiConfigPrefix: "COACH", ...DEEPINFRA, effort: "low" }, {}],
    [{ aiConfigPrefix: "COACH", ...DEEPINFRA, effort: "high" }, { COACH_AI_EFFORT: "low" }]]) {
    const bodies = await chatTurn(t, { assistantServer, env });
    // A configured effort is the AI SDK's standard setting, which the DeepSeek adapter sends with thinking on.
    for (const body of bodies.steps) assert.deepEqual(reasoningOf(body), { thinking: { type: "enabled" }, effort: "low" }, JSON.stringify(env));
    oneShotAsBefore(bodies);
  }
});

test("an AI integration's DeepSeek model reasons by default, and at the effort the integration declares", async t => {
  const asked = await chatTurn(t, { assistantServer: { aiIntegrationId: "coach" }, settings: { model: "deepseek/deepseek-v4-flash" } });
  for (const body of asked.steps) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: "high" });
  oneShotAsBefore(asked);
  const declared = await chatTurn(t, { assistantServer: { aiIntegrationId: "coach" }, settings: { model: "deepseek/deepseek-v4-flash", effort: "low" } });
  for (const body of declared.steps) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: "low" });
  oneShotAsBefore(declared, "low");
});

test("an AI integration's OpenAI-compatible model under any provider name reasons by default too, at the effort it declares", async t => {
  // OpenCode Zen's DeepSeek: an OpenAI-compatible connection whose provider is not called deepseek.
  const asked = await chatTurn(t, { assistantServer: { aiIntegrationId: "coach" }, settings: { model: "opencode/deepseek-v4-flash" } });
  for (const body of asked.steps) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: "high" });
  for (const body of asked.oneShot) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: undefined });
  const declared = await chatTurn(t, { assistantServer: { aiIntegrationId: "coach" }, settings: { model: "opencode/deepseek-v4-flash", effort: "low" } });
  for (const body of [...declared.steps, ...declared.oneShot]) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: "low" });
});

// OpenAI's chat completions adapter would send a reasoning setting to any model, and OpenAI refuses it for one that
// cannot reason, such as the assistant's default OpenAI model.
test("an OpenAI chat model is sent no reasoning request it did not ask for", async t => {
  const bodies = await chatTurn(t, { assistantServer: { aiConfigPrefix: "COACH", provider: "openai", apiKey: "test-key", model: "gpt-4.1-mini" } });
  for (const body of [...bodies.steps, ...bodies.oneShot]) assert.deepEqual(reasoningOf(body), { thinking: undefined, effort: undefined });
});

test("a reasoning effort outside the engine's levels is refused where it is configured", async t => {
  await assert.rejects(chatTurn(t, { assistantServer: { aiConfigPrefix: "COACH", ...DEEPINFRA, effort: "extreme" } }),
    { message: /assistantServer\.assistant\.effort must be one of none, minimal, low, medium, high, xhigh, provider-default/u });
  await assert.rejects(chatTurn(t, { assistantServer: { aiConfigPrefix: "COACH", ...DEEPINFRA }, env: { COACH_AI_EFFORT: "extreme" } }),
    { message: /COACH_AI_EFFORT must be one of/u });
  await assert.rejects(chatTurn(t, { assistantServer: { aiIntegrationId: "coach" }, settings: { model: "deepseek/deepseek-v4-flash", effort: "extreme" } }),
    { code: "integration_configuration_invalid" });
});

test("a surface's answerChecks: false, with its own client or an AI integration, runs no check and makes no call but the reply's", async t => {
  for (const assistantServer of [{ aiConfigPrefix: "COACH", ...DEEPINFRA, answerChecks: false },
    { aiIntegrationId: "coach", answerChecks: false }]) {
    const bodies = await chatTurn(t, { assistantServer, settings: { model: "deepseek/deepseek-v4-flash" }, checked: false });
    assert.deepEqual([bodies.steps.length, bodies.oneShot.length], [1, 0], JSON.stringify(assistantServer));
  }
  const checked = await chatTurn(t, { assistantServer: { aiIntegrationId: "coach", answerChecks: true }, settings: { model: "deepseek/deepseek-v4-flash" } });
  assert.equal(checked.oneShot.length, 1, "Turned on, the claims check runs");
});
