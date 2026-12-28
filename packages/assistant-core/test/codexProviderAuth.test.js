import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexAccountReader } from "../src/server/conversation/codexAccountReader.js";
import { codexAppServerHelperRequestError, createCodexProviderAuth } from "../src/server/conversation/codexProviderAuth.js";

const PREFIX = "app_";

const CHATGPT = Object.freeze({
  authMode: "chatgpt",
  accountId: "acct-1",
  planType: "plus",
  accessToken: "token-1",
  identitySignature: "identity-1",
  secretSignature: "secret-1"
});

/**
 * A helper provider whose selected account the test sets, signed in through a client that answers Codex's
 * account/login/start and account/read as `answers` says.
 */
function helperProvider({ selected = CHATGPT, answers = {} } = {}) {
  const requests = [];
  const client = {
    isOpen: () => true,
    async request(method, params) {
      requests.push({ method, params });
      const answer = answers[method];
      return typeof answer === "function" ? answer(params) : answer;
    }
  };
  const state = { selected };
  const provider = {
    errorPrefix: PREFIX,
    isHelperProvider: () => true,
    host: { parameters: {} },
    options: {},
    accountReader: { readSelected: async () => state.selected, error: createCodexAccountReader({ errorPrefix: PREFIX }).error },
    client
  };
  return { auth: createCodexProviderAuth({ provider }), client, provider, requests, state };
}

const SIGNED_IN = {
  "account/login/start": { type: "chatgptAuthTokens" },
  "account/read": { requiresOpenaiAuth: true, account: { type: "chatgpt" } }
};

async function signedInHelper() {
  const helper = helperProvider({ answers: SIGNED_IN });
  assert.equal(await helper.auth.authenticateHelperClient(helper.client, { accountIdentitySignature: "identity-1" }), CHATGPT);
  return helper;
}

const CHANGED = { code: `${PREFIX}codex_helper_auth_changed`, messageCode: "assistant.codex.helperAccountChanged" };

test("a provider's request failure is wrapped with its provider code and operation; its own and abort errors pass through", () => {
  const wrapped = codexAppServerHelperRequestError(Object.assign(new Error("boom"), { code: -32603 }), "codex-app-server-model-list", PREFIX);
  assert.equal(wrapped.message, "Codex isolated helper execution failed. Retry the task.");
  assert.equal(wrapped.code, `${PREFIX}codex_helper_provider_request_failed`);
  assert.equal(wrapped.messageCode, "assistant.codex.helperExecutionFailed");
  assert.equal(wrapped.providerCode, -32603);
  assert.equal(wrapped.operation, "codex-app-server-model-list");
  const plain = codexAppServerHelperRequestError(new Error("socket closed"), "x".repeat(129), PREFIX);
  assert.equal(plain.code, `${PREFIX}codex_helper_provider_request_failed`);
  assert.equal("providerCode" in plain, false, "a provider error without a numeric code names none");
  assert.equal("operation" in plain, false, "an operation over 128 characters is not named");
  for (const passed of [
    Object.assign(new Error("aborted"), { name: "AbortError" }),
    Object.assign(new Error("aborted"), { code: "ABORT_ERR" }),
    Object.assign(new Error("changed"), { code: `${PREFIX}codex_helper_auth_changed` }),
    Object.assign(new Error("catalog"), { code: `${PREFIX}codex_model_catalog_invalid` })
  ]) {
    assert.equal(codexAppServerHelperRequestError(passed, "op", PREFIX), passed, passed.message);
  }
  assert.equal(codexAppServerHelperRequestError(Object.assign(new Error("other"), { code: "codex_helper_auth_changed" }), "op", PREFIX).code,
    `${PREFIX}codex_helper_provider_request_failed`, "another prefix's helper error is wrapped");
});

test("a helper whose account cannot be activated is refused, as is a runtime started for another account", async () => {
  const unavailable = { code: `${PREFIX}codex_helper_auth_unavailable`, messageCode: "assistant.codex.helperAccountActivationFailed",
    message: "Codex could not activate the selected account for isolated helper work. Reconnect Codex and retry." };
  const wrongLogin = helperProvider({ answers: { ...SIGNED_IN, "account/login/start": { type: "apiKey" } } });
  await assert.rejects(wrongLogin.auth.authenticateHelperClient(wrongLogin.client, { accountIdentitySignature: "identity-1" }), unavailable);
  assert.deepEqual(wrongLogin.requests, [{ method: "account/login/start", params: {
    accessToken: "token-1", chatgptAccountId: "acct-1", chatgptPlanType: "plus", type: "chatgptAuthTokens"
  } }]);
  const wrongAccount = helperProvider({ answers: { ...SIGNED_IN, "account/read": { requiresOpenaiAuth: true, account: { type: "apiKey" } } } });
  await assert.rejects(wrongAccount.auth.authenticateHelperClient(wrongAccount.client, { accountIdentitySignature: "identity-1" }), unavailable);
  const unsupported = helperProvider({ selected: { authMode: "device", identitySignature: "identity-1" }, answers: SIGNED_IN });
  await assert.rejects(unsupported.auth.authenticateHelperClient(unsupported.client, { accountIdentitySignature: "identity-1" }), unavailable);
  assert.deepEqual(unsupported.requests, [], "an unsupported authentication mode is never sent to Codex");
  const other = helperProvider({ answers: SIGNED_IN });
  await assert.rejects(other.auth.authenticateHelperClient(other.client, { accountIdentitySignature: "identity-2" }), {
    code: `${PREFIX}codex_helper_auth_changed`, messageCode: "assistant.codex.helperAccountChangedStarting"
  });
  assert.deepEqual(other.requests, []);
});

test("a helper's ChatGPT token refresh is refused for another reason, another account, a changed identity or an unchanged secret", async () => {
  const rejected = { code: `${PREFIX}codex_helper_auth_refresh_rejected`, messageCode: "assistant.codex.helperAuthRefreshRejected" };
  for (const params of [
    { reason: "expired", previousAccountId: "acct-1" },
    { reason: "unauthorized", previousAccountId: "acct-2" },
    { reason: "unauthorized", previousAccountId: "" },
    { reason: "unauthorized" }
  ]) {
    const helper = await signedInHelper();
    await assert.rejects(helper.auth.refreshHelperChatgptAuth(params), rejected, JSON.stringify(params));
    await assert.rejects(helper.auth.assertHelperAccountIdentityCurrent(), CHANGED, "later helper work is refused");
  }
  const changed = await signedInHelper();
  changed.state.selected = { ...CHATGPT, identitySignature: "identity-2", secretSignature: "secret-2" };
  await assert.rejects(changed.auth.refreshHelperChatgptAuth({ reason: "unauthorized", previousAccountId: "acct-1" }), CHANGED);
  await assert.rejects(changed.auth.assertHelperAccountIdentityCurrent(), CHANGED);
  const stale = await signedInHelper();
  await assert.rejects(stale.auth.refreshHelperChatgptAuth({ reason: "unauthorized", previousAccountId: "acct-1" }), {
    code: `${PREFIX}codex_helper_auth_refresh_pending`, messageCode: "assistant.codex.helperAccessTokenStale"
  });
  await assert.rejects(stale.auth.assertHelperAccountIdentityCurrent(), CHANGED);
});

test("an accepted refresh returns the account's newer token and keeps helper work going", async () => {
  const helper = await signedInHelper();
  helper.state.selected = { ...CHATGPT, accessToken: "token-2", secretSignature: "secret-2" };
  assert.deepEqual(await helper.auth.refreshHelperChatgptAuth({ reason: "unauthorized", previousAccountId: "acct-1" }), {
    accessToken: "token-2", chatgptAccountId: "acct-1", chatgptPlanType: "plus"
  });
  await helper.auth.assertHelperAccountIdentityCurrent();
  await assert.rejects(helper.auth.refreshHelperChatgptAuth({ reason: "unauthorized", previousAccountId: "acct-1" }),
    { code: `${PREFIX}codex_helper_auth_refresh_pending` }, "the refreshed secret is now the current one");
});

/** A connected provider whose client answers the plan usage reads; `answers` may hold functions. */
function planProvider(answers) {
  const requests = [];
  const client = {
    isOpen: () => true,
    async request(method) {
      requests.push(method);
      const answer = answers[method];
      return typeof answer === "function" ? answer() : answer;
    }
  };
  const provider = { client };
  return { auth: createCodexProviderAuth({ provider }), provider, requests };
}

test("the Codex plan usage reports each window's remaining share, and is read again only after a minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { auth, requests } = planProvider({
    "account/read": { account: { type: "chatgpt" } },
    "account/rateLimits/read": { rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 130, windowDurationMins: 300, resetsAt: 1_700_000_000 },
      secondary: { usedPercent: 25.5, windowDurationMins: 0, resetsAt: -1 }
    } }, rateLimits: { primary: { usedPercent: 99 } } }
  });
  const expected = { status: "available", checkedAt: 1_000_000, windows: [
    { id: "primary", remainingPercent: 0, windowDurationMins: 300, resetsAt: 1_700_000_000 },
    { id: "secondary", remainingPercent: 74.5, windowDurationMins: null, resetsAt: null }
  ] };
  assert.deepEqual(await auth.readPlanUsage(), expected);
  t.mock.timers.tick(59_999);
  assert.deepEqual(await auth.readPlanUsage(), expected);
  assert.deepEqual(requests, ["account/read", "account/rateLimits/read"]);
  t.mock.timers.tick(1);
  await auth.readPlanUsage();
  assert.equal(requests.length, 4, "a minute later Codex is asked again");
});

test("the Codex plan usage takes live updates, ignores other limits, and discards a read an account change overtook", async () => {
  const unsupported = planProvider({ "account/read": { account: { type: "apiKey" } } });
  assert.deepEqual({ ...(await unsupported.auth.readPlanUsage()), checkedAt: 0 }, { status: "unsupported", windows: [], checkedAt: 0 });

  const other = planProvider({ "account/read": { account: { type: "chatgpt" } },
    "account/rateLimits/read": { rateLimits: { limitId: "other", primary: { usedPercent: 10 } } } });
  assert.deepEqual({ ...(await other.auth.readPlanUsage()), checkedAt: 0 }, { status: "unavailable", windows: [], checkedAt: 0 });

  const live = planProvider({ "account/read": { account: { type: "chatgpt" } },
    "account/rateLimits/read": { rateLimits: { primary: { usedPercent: 50 } } } });
  assert.equal((await live.auth.readPlanUsage()).windows[0].remainingPercent, 50);
  live.auth.observeAccountNotification({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "other", primary: { usedPercent: 1 } } } });
  assert.equal((await live.auth.readPlanUsage()).windows[0].remainingPercent, 50, "another limit's update is ignored");
  live.auth.observeAccountNotification({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 80 } } } });
  assert.deepEqual((await live.auth.readPlanUsage()).windows.map(({ id, remainingPercent }) => [id, remainingPercent]), [["primary", 20]]);
  assert.deepEqual(live.requests, ["account/read", "account/rateLimits/read"], "live updates answer without asking Codex");

  let releaseAccount;
  const overtaken = planProvider({
    "account/read": () => new Promise((resolve) => { releaseAccount = resolve; }),
    "account/rateLimits/read": { rateLimits: { primary: { usedPercent: 10 } } }
  });
  const reading = overtaken.auth.readPlanUsage();
  overtaken.auth.observeAccountNotification({ method: "account/updated" });
  releaseAccount({ account: { type: "chatgpt" } });
  assert.deepEqual(await reading, { status: "unavailable", windows: [] });
  assert.deepEqual(overtaken.requests, ["account/read"], "the old account's limits are never read");

  const closed = planProvider({});
  closed.provider.client = { isOpen: () => false };
  assert.deepEqual(await closed.auth.readPlanUsage(), { status: "unavailable", windows: [] });
});
