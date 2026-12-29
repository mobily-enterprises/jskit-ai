import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexProviderAuth } from "../src/server/conversation/codexProviderAuth.js";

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
