import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import test from "node:test";

// Every module this process loads from here on; assistant-core is imported after the hook.
const loadedUrls = [];
registerHooks({
  load(url, context, nextLoad) {
    loadedUrls.push(url);
    return nextLoad(url, context);
  }
});
const openAiSdkModules = () => loadedUrls.filter((url) => /\/node_modules\/openai\//u.test(url));

test("the OpenAI SDK loads with an OpenAI-compatible client's first completion, not with the server", async () => {
  await import("../src/server/index.js");
  const { createOpenAiCompatibleClient } = await import("../src/server/lib/providers/openAiCompatibleClient.js");
  const client = createOpenAiCompatibleClient({ apiKey: "test-only-key", baseUrl: "http://127.0.0.1:9/v1", model: "gpt-test" });
  assert.equal(client.enabled, true);
  assert.deepEqual(openAiSdkModules(), []);

  const aborted = AbortSignal.abort();
  const refusal = await client.createChatCompletion({ messages: [{ role: "user", content: "Hello" }], signal: aborted })
    .then(() => assert.fail("an aborted completion resolved"), error => error);
  assert.ok(openAiSdkModules().some((url) => url.endsWith("/node_modules/openai/index.mjs")), "the SDK's own entry module loaded");
  // The SDK itself refused the aborted request: the error is its own abort, not one raised before it loaded.
  const { APIUserAbortError } = await import("openai");
  assert.ok(refusal instanceof APIUserAbortError, String(refusal));
  assert.equal(refusal.message, "Request was aborted.");
});

test("an OpenAI-compatible stream with no tools sends no tools field, as a completion without tools does", async t => {
  const bodies = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      bodies.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { createOpenAiCompatibleClient } = await import("../src/server/lib/providers/openAiCompatibleClient.js");
  const client = createOpenAiCompatibleClient({ apiKey: "test-only-key", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: "gpt-test" });
  const stream = await client.createChatCompletionStream({ messages: [{ role: "user", content: "Hello" }] });
  for await (const chunk of stream) assert.fail(`no chunk expected, got ${JSON.stringify(chunk)}`);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].stream, true);
  assert.equal("tools" in bodies[0], false);
});
