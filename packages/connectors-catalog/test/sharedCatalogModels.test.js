import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Every module this process loads, in order: the browser catalog must not pull in the whole AI model snapshot.
const loaded = [];
registerHooks({ load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); } });
const loads = (file) => loaded.some((url) => url.endsWith(`/src/shared/${file}`));

test("the browser catalog carries the configurable AI providers without the framework-metadata snapshot", async () => {
  const shared = await import("../src/shared/english-definitions.js");
  assert.ok(shared.connectorDefinitions.some((definition) => definition.id === "ai"));
  assert.ok(shared.aiDefinition.settingsFields[0].items.length > 0);
  assert.equal(loads("ai-models.json"), true);
  assert.equal(loads("ai-framework-models.json"), false);

  // The whole catalogue (./shared/ai) still loads both files and sees every provider.
  const { aiCatalogue } = await import("../src/shared/english-ai.js");
  assert.equal(loads("ai-framework-models.json"), true);
  assert.equal(aiCatalogue.providers.length, 213);
});

// Display names the models.dev snapshot has truncated or wrong, corrected here (docs/ai.md lists them for a refresh).
const correctedNames = [
  ["vercel", "openai/gpt-5.2-pro", "GPT 5.2 Pro"],
  ["frogbot", "grok-code-fast-1", "Grok Code Fast 1"],
  ["kilo", "openai/gpt-5.6-luna-pro", "GPT-5.6 Luna Pro"],
  ["kilo", "openai/gpt-5.6-sol-pro", "GPT-5.6 Sol Pro"],
  ["kilo", "openai/gpt-5.6-terra-pro", "GPT-5.6 Terra Pro"]
];

test("the snapshot's truncated or wrong display names are corrected", async () => {
  const { aiCatalogue } = await import("../src/shared/english-ai.js");
  for (const [providerId, modelId, name] of correctedNames) {
    const provider = aiCatalogue.providers.find((entry) => entry.id === providerId);
    assert.equal(provider.models.find((model) => model.id === modelId).name, name, `${providerId} ${modelId}`);
  }
});

// Display names that one provider uses for two or more models, exactly as the models.dev snapshot carries them.
// Each entry gives its reason. The test requires the duplicates it finds to match this list exactly, so a new
// duplicate fails, and so does an entry that is fixed but still listed.
const knownDuplicateNames = new Map([
  // The same model listed twice: a dated or preview release, or an alias of the same model.
  ["google:Nano Banana Pro", "upstream: gemini-3-pro-image and its -preview release"],
  ["google:Nano Banana 2", "upstream: gemini-3.1-flash-image and its -preview release"],
  ["mistral:Devstral 2", "upstream: devstral-2512 and the devstral-latest alias (both deprecated)"],
  ["amazon-bedrock:gpt-oss-120b", "upstream: openai.gpt-oss-120b and its -1:0 version"],
  ["amazon-bedrock:gpt-oss-20b", "upstream: openai.gpt-oss-20b and its -1:0 version"],
  ["helicone:OpenAI GPT-4.1 Mini", "upstream: gpt-4.1-mini and its 2025-04-14 snapshot"],
  ["sakana:Fugu Ultra", "upstream: fugu-ultra and its 20260615 snapshot"],
  ["llmgateway:Grok 4.20 (Non-Reasoning)", "upstream: the beta-0309 build and the release"],
  ["llmgateway:Grok 4.20 (Reasoning)", "upstream: the beta-0309 build and the release"],
  ["xpersona:GPT-5.5", "upstream: gpt-5.5 and xpersona-gpt-5.5"],
  // One model served through different hosts; only the id names the host.
  ["ambient:GLM-5.2", "upstream: z-ai/glm-5.2 and zai-org/GLM-5.2-FP8"],
  ["impossibl:GPT OSS 120B", "upstream: the cerebras, fireworks and groq hosts"],
  ["impossibl:GPT OSS 20B", "upstream: the fireworks and groq hosts"],
  ["impossibl:GLM-5.2", "upstream: the fireworks and zai hosts"],
  ["nano-gpt:Gemma 4 31B", "upstream: TEE/gemma4-31b and google/gemma-4-31b-it"],
  // A variant (fast, free or thinking) whose name upstream does not mark; only the id differs.
  ["aihubmix:Claude Opus 4.8", "upstream: claude-opus-4-8 and claude-opus-4-8-think"],
  ["llmgateway:GLM-5.2", "upstream: glm-5.2 and glm-5.2-fast"],
  ["llmgateway:Kimi K3", "upstream: kimi-k3 and kimi-k3-fast"],
  ["merge-gateway:DeepSeek V4 Flash 0731", "upstream: deepseek-v4-flash-0731 and its -fast variant"],
  ["unorouter:DeepSeek V4 Flash", "upstream: deepseek-v4-flash and its :free variant"],
  ["unorouter:DeepSeek V4 Pro", "upstream: deepseek-v4-pro and its :free variant"],
  ["unorouter:GLM-5.2", "upstream: glm-5.2 and its :free variant"],
  ["unorouter:GPT-5.4", "upstream: gpt-5.4 and its :free variant"],
  ["unorouter:GPT-5.5", "upstream: gpt-5.5 and its :free variant"],
  ["unorouter:MiniMax-M2.7", "upstream: minimax-m2.7 and its :free variant"]
]);

test("each provider gives every model its own display name, apart from the listed snapshot duplicates", async () => {
  const { aiCatalogue } = await import("../src/shared/english-ai.js");
  const found = [];
  for (const provider of aiCatalogue.providers) {
    const seen = new Set();
    for (const model of provider.models) {
      const key = `${provider.id}:${model.name}`;
      if (seen.has(key) && !found.includes(key)) found.push(key);
      seen.add(key);
    }
  }
  assert.deepEqual(found.sort(), [...knownDuplicateNames.keys()].sort());
});
