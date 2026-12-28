import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  codexProviderCatalogPath,
  codexProviderFileConfiguration,
  copyCodexProviderHome,
  verifyCodexProviderKey
} from "../src/server/conversation/codexConfiguration.js";

const provider = {
  id: "fixture",
  label: "Fixture",
  baseUrl: "https://provider.invalid/v1",
  webSearch: false,
  models: [{ id: "fixture-model", defaultThinking: "medium" }]
};

async function homes(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-provider-home-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sourceHome = path.join(root, "source");
  const targetHome = path.join(root, "target");
  await Promise.all([mkdir(sourceHome), mkdir(targetHome)]);
  return { sourceHome, targetHome };
}

test("a copied provider home names its own catalogue", async t => {
  const { sourceHome, targetHome } = await homes(t);
  await writeFile(path.join(sourceHome, "config.toml"), codexProviderFileConfiguration(provider, "secret", sourceHome));
  await writeFile(codexProviderCatalogPath(sourceHome), "{\"models\":[]}");

  await copyCodexProviderHome(sourceHome, targetHome);

  assert.equal(
    await readFile(path.join(targetHome, "config.toml"), "utf8"),
    codexProviderFileConfiguration(provider, "secret", targetHome)
  );
  assert.equal(await readFile(codexProviderCatalogPath(targetHome), "utf8"), "{\"models\":[]}");
});

test("a provider config that does not name its own catalogue is refused, not copied", async t => {
  const { sourceHome, targetHome } = await homes(t);
  const elsewhere = path.join(path.dirname(sourceHome), "elsewhere");
  await writeFile(path.join(sourceHome, "config.toml"), codexProviderFileConfiguration(provider, "secret", elsewhere));
  await writeFile(codexProviderCatalogPath(sourceHome), "{}");

  await assert.rejects(copyCodexProviderHome(sourceHome, targetHome), /does not name its own model catalogue/);
  await assert.rejects(readFile(path.join(targetHome, "config.toml")), { code: "ENOENT" });
});

test("a Codex provider key is saved only after a real Responses API answer, and no refusal shows the provider's own words", async () => {
  const keyed = { label: "Fixture AI", baseUrl: "https://fixture.example.test/v1/", models: [{ id: "fixture-model" }] };
  const requests = [];
  const reply = (status, body) => {
    const response = { ok: status < 300, status, json: async () => body, cancelled: false,
      body: { cancel: async () => { response.cancelled = true; } } };
    return response;
  };
  const answering = (response) => async (url, options) => { requests.push({ url, options }); return response; };

  for (const status of ["completed", "incomplete"]) {
    await verifyCodexProviderKey(keyed, "fixture-key", answering(reply(200, { id: "resp_1", status, output: [] })));
  }
  assert.equal(requests[0].url, "https://fixture.example.test/v1/responses", "the trailing slash is not doubled");
  assert.equal(requests[0].options.headers.Authorization, "Bearer fixture-key");
  assert.equal(requests[0].options.redirect, "error");
  assert.deepEqual(JSON.parse(requests[0].options.body), { model: "fixture-model", input: "Reply with OK.", reasoning: { effort: "low" },
    max_output_tokens: 64, store: false });

  const secret = "upstream detail: org-1234 request req_secret";
  const refusals = [];
  const refused = async (fetchImpl, message) => {
    const error = await verifyCodexProviderKey(keyed, "fixture-key", fetchImpl).then(() => assert.fail("the key is refused"), (failure) => failure);
    assert.equal(error.message, message);
    refusals.push(error.message);
  };
  await refused(async () => { throw new Error(secret); }, "Fixture AI could not be reached. Your previous connection is unchanged; try again.");
  for (const status of [401, 403]) {
    const response = reply(status, { error: { message: secret } });
    await refused(answering(response), "Fixture AI rejected this key. Check the key and the required account plan.");
    assert.equal(response.cancelled, true, "a refused answer's body is not left open");
  }
  await refused(answering(reply(500, { error: { message: secret } })),
    "Fixture AI could not complete a test request (HTTP 500). Check your plan or API credit.");
  for (const body of [null, {}, { id: "resp_1", status: "failed", output: [] }, { id: "resp_1", status: "completed", output: "OK" },
    { id: "resp_1", status: "completed", output: [], error: { message: secret } }]) {
    await refused(answering(reply(200, body)), "Fixture AI did not return a usable Responses API result. The key was not saved.");
  }
  await refused(answering({ ok: true, status: 200, json: async () => { throw new SyntaxError(secret); } }),
    "Fixture AI did not return a usable Responses API result. The key was not saved.");
  assert.equal(refusals.some((message) => message.includes("secret")), false, "the provider's raw answer never reaches the person");
});
