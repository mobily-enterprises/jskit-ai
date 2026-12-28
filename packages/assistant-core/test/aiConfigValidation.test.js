import test from "node:test";
import assert from "node:assert/strict";
import { createAiClient } from "../src/server/lib/aiClient.js";
import {
  createDisabledClient,
  createProviderRequestError,
  normalizeOptionalHttpUrl,
  normalizeProvider
} from "../src/server/lib/providers/common.js";

test("normalizeOptionalHttpUrl accepts empty values", () => {
  assert.equal(normalizeOptionalHttpUrl(""), "");
  assert.equal(normalizeOptionalHttpUrl("   "), "");
});

test("normalizeOptionalHttpUrl rejects non-http absolute values", () => {
  assert.throws(
    () => normalizeOptionalHttpUrl("cd ../89", { context: "assistant AI_BASE_URL" }),
    /assistant AI_BASE_URL must be an absolute http\(s\) URL\./
  );
});

function errorFields(error) {
  return { status: error.status, code: error.code, message: error.message, messageCode: error.messageCode };
}

test("a provider request error keeps a 4xx or 5xx status and the provider's own message", () => {
  assert.deepEqual(errorFields(createProviderRequestError({ status: 429, code: "rate_limit_error", message: "Slow down." })), {
    status: 429, code: "rate_limit_error", message: "Slow down.", messageCode: undefined
  });
  assert.deepEqual(errorFields(createProviderRequestError({ status: "502", code: " ", message: "Bad gateway." })), {
    status: 502, code: "assistant_provider_failed", message: "Bad gateway.", messageCode: undefined
  });
});

test("a provider request error without a message names JSKIT's fallback sentence", () => {
  assert.deepEqual(errorFields(createProviderRequestError({ status: 400 })), {
    status: 400, code: "assistant_provider_failed", message: "Request failed.", messageCode: "assistant.provider.requestRejected"
  });
  assert.deepEqual(errorFields(createProviderRequestError({ status: 503, message: "  " })), {
    status: 503, code: "assistant_provider_failed", message: "Assistant provider request failed.", messageCode: "assistant.provider.requestFailed"
  });
});

test("a provider request status outside 400 to 599 becomes 500", () => {
  for (const status of [200, 399, 600, 404.5, "nope"]) {
    assert.deepEqual(errorFields(createProviderRequestError({ status })), {
      status: 500, code: "assistant_provider_failed", message: "Assistant provider request failed.", messageCode: "assistant.provider.requestFailed"
    }, String(status));
  }
});

test("a disabled client refuses both completions with 503 assistant.provider.notConfigured", async () => {
  const client = createDisabledClient({ provider: "anthropic", model: "claude-test" });
  assert.equal(client.enabled, false);
  assert.equal(client.provider, "anthropic");
  assert.equal(client.defaultModel, "claude-test");
  const refusal = { status: 503, code: "assistant.provider.notConfigured", message: "Assistant provider is not configured." };
  await assert.rejects(client.createChatCompletion({}), refusal);
  await assert.rejects(client.createChatCompletionStream({}), refusal);
  assert.equal(createAiClient({ provider: "anthropic", apiKey: " " }).enabled, false);
});

test("an unsupported assistant provider is refused, and a blank one is openai", () => {
  const refusal = /^TypeError: Unsupported assistant provider: mistral\. Supported providers: openai, deepseek, anthropic\.$/u;
  assert.throws(() => normalizeProvider(" Mistral "), refusal);
  assert.throws(() => createAiClient({ provider: "mistral", apiKey: "key" }), refusal);
  assert.equal(normalizeProvider(""), "openai");
  assert.equal(normalizeProvider(" ANTHROPIC "), "anthropic");
});
