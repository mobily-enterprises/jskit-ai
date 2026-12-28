import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codexAuthOutputRequiresReconnect, createCodexAccountReader } from "../src/server/conversation/codexAccountReader.js";

const reader = createCodexAccountReader({ errorPrefix: "fixture_" });

/** A Codex home of this test's own, holding `record` as its .codex/auth.json. */
async function codexHome(t, record) {
  const home = await mkdtemp(path.join(os.tmpdir(), "codex-account-reader-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".codex"));
  if (record !== undefined) await writeFile(path.join(home, ".codex", "auth.json"), typeof record === "string" ? record : JSON.stringify(record));
  return home;
}

const refusal = (code, message, messageCode) => ({ code: `fixture_codex_helper_auth_${code}`, message, ...(messageCode ? { messageCode, messageParams: {} } : {}) });

test("the selected Codex account reads a ChatGPT sign-in or an API key, and keeps the same identity for the same account", async (t) => {
  const chatgpt = await reader.readSelected({ toolHomeSource: await codexHome(t, { auth_mode: "ChatGPT",
    tokens: { account_id: "account-1", access_token: "access-1", chatgpt_plan_type: "pro" } }) });
  assert.deepEqual(Object.keys(chatgpt).sort(), ["accessToken", "accountId", "authMode", "identitySignature", "planType", "secretSignature"]);
  assert.deepEqual([chatgpt.authMode, chatgpt.accountId, chatgpt.accessToken, chatgpt.planType], ["chatgpt", "account-1", "access-1", "pro"]);
  assert.equal(chatgpt.identitySignature, reader.identitySignature("chatgpt", "account-1"));
  assert.match(chatgpt.identitySignature, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(Object.isFrozen(chatgpt), true);

  const renewed = await reader.readSelected({ toolHomeSource: await codexHome(t, { auth_mode: "chatgpt",
    tokens: { account_id: "account-1", access_token: "access-2", plan_type: "plus" } }) });
  assert.equal(renewed.identitySignature, chatgpt.identitySignature, "a renewed token is the same account");
  assert.notEqual(renewed.secretSignature, chatgpt.secretSignature, "but a changed secret");
  assert.equal(renewed.planType, "plus");
  const planless = await reader.readSelected({ toolHomeSource: await codexHome(t, { auth_mode: "chatgpt",
    tokens: { account_id: "account-2", access_token: "access-3", chatgpt_plan_type: "" } }) });
  assert.equal(planless.planType, "");

  for (const auth_mode of ["apikey", "api_key"]) {
    const key = await reader.readSelected({ toolHomeSource: await codexHome(t, { auth_mode, OPENAI_API_KEY: "sk-fixture" }) });
    assert.deepEqual(Object.keys(key).sort(), ["apiKey", "authMode", "identitySignature", "secretSignature"]);
    assert.deepEqual([key.authMode, key.apiKey, key.identitySignature], ["apiKey", "sk-fixture", reader.identitySignature("apiKey", "sk-fixture")]);
  }
});

test("a selected Codex account that is missing, unreadable, oversized, unsupported or incomplete is refused with its reason", async (t) => {
  for (const toolHomeSource of [undefined, "", "relative/home"]) {
    await assert.rejects(reader.readSelected({ toolHomeSource }), refusal("unavailable",
      "The selected Codex account is unavailable. Reconnect Codex and retry.", "assistant.codex.accountUnavailable"), String(toolHomeSource));
  }
  const unreadable = refusal("unavailable", "The selected Codex authentication record could not be read. Reconnect Codex and retry.",
    "assistant.codex.authRecordUnreadable");
  await assert.rejects(reader.readSelected({ toolHomeSource: await codexHome(t) }), unreadable, "no auth.json");
  await assert.rejects(reader.readSelected({ toolHomeSource: await codexHome(t, "{not json") }), unreadable, "not JSON");
  await assert.rejects(reader.readSelected({ toolHomeSource: await codexHome(t, "[]") }), unreadable, "not a record");
  await assert.rejects(reader.readSelected({ toolHomeSource: await codexHome(t, `{"auth_mode":"apikey","pad":"${"x".repeat(1024 * 1024)}"}`) }),
    refusal("invalid", "The selected Codex authentication record is invalid. Reconnect Codex and retry.", "assistant.codex.authRecordInvalid"),
    "a record over 1 MiB");
  const directory = await codexHome(t);
  await mkdir(path.join(directory, ".codex", "auth.json"));
  await assert.rejects(reader.readSelected({ toolHomeSource: directory }), refusal("invalid",
    "The selected Codex authentication record is invalid. Reconnect Codex and retry.", "assistant.codex.authRecordInvalid"), "a directory");

  await assert.rejects(reader.readSelected({ toolHomeSource: await codexHome(t, { auth_mode: "device" }) }), refusal("invalid",
    "The selected Codex authentication mode is unsupported. Reconnect Codex and retry.", "assistant.codex.authModeUnsupported"));
  for (const [record, label] of [
    [{ auth_mode: "chatgpt", tokens: { access_token: "access-1" } }, "Codex account identity"],
    [{ auth_mode: "chatgpt", tokens: { account_id: "x".repeat(513), access_token: "access-1" } }, "Codex account identity"],
    [{ auth_mode: "chatgpt", tokens: { account_id: "account-1" } }, "Codex access token"],
    [{ auth_mode: "chatgpt", tokens: { account_id: "account-1", access_token: "access-1", plan_type: 3 } }, "Codex plan type"],
    [{ auth_mode: "apikey", OPENAI_API_KEY: "" }, "Codex API key"]
  ]) {
    await assert.rejects(reader.readSelected({ toolHomeSource: await codexHome(t, record) }),
      refusal("invalid", `${label} is missing or invalid. Reconnect Codex and retry.`), JSON.stringify(record).slice(0, 120));
  }
  const fallback = reader.error();
  assert.deepEqual([fallback.code, fallback.message, fallback.messageCode], ["fixture_codex_helper_auth_unavailable",
    "Codex helper authentication is unavailable. Reconnect Codex and retry.", "assistant.codex.helperAuthUnavailable"]);
});

test("Codex output that says its sign-in was invalidated asks for a reconnect, and other failures do not", () => {
  for (const output of ["error: token_invalidated", "refresh_token_invalidated", "Your authentication token has been invalidated.",
    "HTTP error: 401 Unauthorized", "unexpected status 401 Unauthorized"]) {
    assert.equal(codexAuthOutputRequiresReconnect(output), true, output);
  }
  for (const output of ["", undefined, "HTTP error: 500 Internal Server Error", "rate limit reached", "token_invalidatedX"]) {
    assert.equal(codexAuthOutputRequiresReconnect(output), false, String(output));
  }
});
