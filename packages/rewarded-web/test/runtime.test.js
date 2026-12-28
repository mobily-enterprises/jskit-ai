import assert from "node:assert/strict";
import test from "node:test";

import { launchGoogleRewardedAd } from "../patterns/google-rewarded/example/googlePublisherTag.js";
import { createRewardedRuntime } from "../src/client/runtime/rewardedRuntime.js";
import en from "../locales/en.json" with { type: "json" };

function waitForAsyncTurn() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function createJsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type"
          ? "application/json"
          : "";
      }
    },
    async json() {
      return data;
    }
  };
}

function createFetchStub({
  currentResponse,
  startResponse,
  grantResponse,
  closeResponse
} = {}) {
  const calls = [];

  async function fetchStub(url, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const serializedBody = typeof options.body === "string" ? options.body : "";
    const parsedBody = serializedBody ? JSON.parse(serializedBody) : null;

    calls.push({
      url: String(url),
      method,
      body: parsedBody
    });

    if (String(url) === "/api/session") {
      return createJsonResponse({
        csrfToken: "csrf-token"
      });
    }

    if (String(url).includes("/rewarded/current")) {
      return createJsonResponse(currentResponse);
    }
    if (String(url).includes("/rewarded/start")) {
      return createJsonResponse(startResponse);
    }
    if (String(url).includes("/rewarded/grant")) {
      return createJsonResponse(grantResponse);
    }
    if (String(url).includes("/rewarded/close")) {
      return createJsonResponse(closeResponse);
    }

    throw new Error(`Unexpected fetch call: ${method} ${String(url)}`);
  }

  return {
    calls,
    fetchStub
  };
}

// A Google Publisher Tag double. `mode` picks what display does: "grant" (ready, granted, closed), "close" (ready,
// closed), "silent" (nothing, as when no ad fills the slot) or "unavailable" (no slot is defined). It records the slots
// destroyed and the listeners still registered, so a test sees the pattern clean up.
function installBrowserGlobals({ mode = "grant" } = {}) {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;

  const listenerMap = new Map();
  const destroyedSlots = [];
  const slot = {
    addService() {
      return this;
    }
  };
  const pubads = {
    addEventListener(name, handler) {
      if (!listenerMap.has(name)) {
        listenerMap.set(name, new Set());
      }
      listenerMap.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      listenerMap.get(name)?.delete(handler);
    }
  };

  function emit(name, event) {
    for (const handler of listenerMap.get(name) || []) {
      handler(event);
    }
  }

  const googletag = {
    apiReady: true,
    cmd: {
      push(handler) {
        handler();
      }
    },
    enums: {
      OutOfPageFormat: {
        REWARDED: "REWARDED"
      }
    },
    pubads() {
      return pubads;
    },
    defineOutOfPageSlot() {
      return mode === "unavailable" ? null : slot;
    },
    enableServices() {},
    display() {
      if (mode === "silent") {
        return;
      }
      emit("rewardedSlotReady", {
        slot,
        makeRewardedVisible() {}
      });

      if (mode === "grant") {
        emit("rewardedSlotGranted", {
          slot
        });
      }

      emit("rewardedSlotClosed", {
        slot
      });
    },
    destroySlots(slots) {
      destroyedSlots.push(...slots);
    }
  };

  globalThis.window = {
    setTimeout,
    clearTimeout,
    googletag
  };
  globalThis.document = {};

  return {
    slot,
    destroyedSlots,
    listening() {
      return [...listenerMap.values()].reduce((count, handlers) => count + handlers.size, 0);
    },
    restore() {
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
      globalThis.fetch = originalFetch;
    }
  };
}

const PROVIDER_CONFIG = Object.freeze({
  id: "21",
  surface: "app",
  enabled: true,
  placement: "/123456/rewarded",
  provider: "google-publisher-tag"
});

// The gate the server answers for a person who must watch an ad first.
function blockedGate() {
  return {
    gateKey: "progress-logging",
    workspaceSlug: "alpha",
    surface: "app",
    enabled: true,
    available: true,
    blocked: true,
    reason: "reward-required",
    rule: null,
    providerConfig: PROVIDER_CONFIG,
    unlock: null,
    cooldownUntil: null,
    dailyLimitRemaining: null
  };
}

function watchSession(status, times = {}) {
  return {
    id: "41",
    gateKey: "progress-logging",
    providerConfigId: "21",
    status,
    startedAt: new Date().toISOString(),
    rewardedAt: null,
    completedAt: null,
    closedAt: null,
    ...times
  };
}

// The server's answers to a watch: start opens a session, grant rewards it, close ends it unrewarded.
function watchResponses() {
  const now = new Date().toISOString();
  return {
    currentResponse: blockedGate(),
    startResponse: { ...blockedGate(), session: watchSession("started") },
    grantResponse: {
      unlocked: true,
      workspaceSlug: "alpha",
      gateKey: "progress-logging",
      unlock: {
        id: "51",
        gateKey: "progress-logging",
        providerConfigId: "21",
        watchSessionId: "41",
        grantedAt: now,
        unlockedUntil: new Date(Date.now() + 30 * 60_000).toISOString()
      },
      session: watchSession("rewarded", { rewardedAt: now, completedAt: now })
    },
    closeResponse: {
      closed: true,
      workspaceSlug: "alpha",
      gateKey: "progress-logging",
      session: watchSession("closed", { closedAt: now }),
      reason: null
    }
  };
}

test("google rewarded runtime resolves immediately when the gate is already unlocked", async () => {
  const originalFetch = globalThis.fetch;
  const { calls, fetchStub } = createFetchStub({
    currentResponse: {
      gateKey: "progress-logging",
      workspaceSlug: "alpha",
      surface: "app",
      enabled: true,
      available: true,
      blocked: false,
      reason: "already-unlocked",
      rule: null,
      providerConfig: {
        id: "21",
        surface: "app",
        enabled: true,
        placement: "/123456/rewarded",
        provider: "google-publisher-tag"
      },
      unlock: {
        id: "31",
        gateKey: "progress-logging",
        providerConfigId: "21",
        watchSessionId: "41",
        grantedAt: new Date().toISOString(),
        unlockedUntil: new Date(Date.now() + 60_000).toISOString()
      },
      cooldownUntil: null,
      dailyLimitRemaining: null
    }
  });
  globalThis.fetch = fetchStub;

  try {
    const runtime = createRewardedRuntime({ launchReward: launchGoogleRewardedAd });
    const result = await runtime.requireUnlock({
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    });

    assert.equal(result.granted, true);
    assert.equal(result.state.reason, "already-unlocked");
    assert.equal(runtime.state.open, false);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/current")).length, 1);
    assert.doesNotMatch(
      calls.find((entry) => entry.url.includes("/rewarded/current"))?.url || "",
      /surface=/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("google rewarded runtime rejects when the current gate state is malformed", async () => {
  const originalFetch = globalThis.fetch;
  const { fetchStub } = createFetchStub({
    currentResponse: {
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    }
  });
  globalThis.fetch = fetchStub;

  try {
    const runtime = createRewardedRuntime({ launchReward: launchGoogleRewardedAd });
    await assert.rejects(
      () => runtime.requireUnlock({
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      }),
      /invalid state/i
    );
    assert.equal(runtime.state.open, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("google rewarded runtime rejects reasonless non-blocking gate states", async () => {
  const originalFetch = globalThis.fetch;
  const { fetchStub } = createFetchStub({
    currentResponse: {
      gateKey: "progress-logging",
      workspaceSlug: "alpha",
      enabled: false,
      blocked: false
    }
  });
  globalThis.fetch = fetchStub;

  try {
    const runtime = createRewardedRuntime({ launchReward: launchGoogleRewardedAd });
    await assert.rejects(
      () => runtime.requireUnlock({
        gateKey: "progress-logging",
        workspaceSlug: "alpha"
      }),
      /invalid state/i
    );
    assert.equal(runtime.state.open, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("google rewarded runtime completes a rewarded watch flow and grants unlock state", async () => {
  const globals = installBrowserGlobals({
    mode: "grant"
  });
  const { calls, fetchStub } = createFetchStub(watchResponses());
  globalThis.fetch = fetchStub;

  try {
    const runtime = createRewardedRuntime({ launchReward: launchGoogleRewardedAd });
    const unlockPromise = runtime.requireUnlock({
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    });

    await waitForAsyncTurn();
    assert.equal(runtime.state.phase, "prompt");

    await runtime.beginWatch();
    const result = await unlockPromise;

    assert.equal(result.granted, true);
    assert.equal(result.state.unlock.watchSessionId, "41");
    assert.equal(runtime.state.open, false);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/start")).length, 1);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/grant")).length, 1);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/close")).length, 0);
    assert.deepEqual(calls.find((entry) => entry.url.includes("/rewarded/start"))?.body, {
      gateKey: "progress-logging"
    });
    assert.deepEqual(globals.destroyedSlots, [globals.slot], "the slot is destroyed once the ad closes");
    assert.equal(globals.listening(), 0, "and its listeners are removed");
  } finally {
    globals.restore();
  }
});

test("google rewarded runtime closes a started session when the ad is dismissed without reward", async () => {
  const globals = installBrowserGlobals({
    mode: "close"
  });
  const { calls, fetchStub } = createFetchStub(watchResponses());
  globalThis.fetch = fetchStub;

  try {
    const runtime = createRewardedRuntime({ launchReward: launchGoogleRewardedAd });
    const unlockPromise = runtime.requireUnlock({
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    });

    await waitForAsyncTurn();
    await runtime.beginWatch();
    const result = await unlockPromise;

    assert.equal(result.granted, false);
    assert.equal(result.state.closed, true);
    assert.equal(runtime.state.open, false);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/grant")).length, 0);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/close")).length, 1);
    assert.deepEqual(globals.destroyedSlots, [globals.slot], "the slot is destroyed once the ad closes");
    assert.equal(globals.listening(), 0, "and its listeners are removed");
  } finally {
    globals.restore();
  }
});

test("google rewarded runtime exposes an error state when no rewarded slot is available and cleans up on dismiss", async () => {
  const globals = installBrowserGlobals({
    mode: "unavailable"
  });
  const { calls, fetchStub } = createFetchStub(watchResponses());
  globalThis.fetch = fetchStub;

  try {
    const runtime = createRewardedRuntime({ launchReward: launchGoogleRewardedAd });
    const unlockPromise = runtime.requireUnlock({
      gateKey: "progress-logging",
      workspaceSlug: "alpha"
    });

    await waitForAsyncTurn();
    await runtime.beginWatch();

    assert.equal(runtime.state.phase, "error");
    assert.equal(runtime.state.errorMessage, en.jskit.rewarded.gate.adUnavailable);

    await runtime.dismissError();
    const result = await unlockPromise;

    assert.equal(result.granted, false);
    assert.equal(runtime.state.open, false);
    assert.equal(calls.filter((entry) => entry.url.includes("/rewarded/close")).length, 1);
  } finally {
    globals.restore();
  }
});


test("reward orchestration accepts non-Google configuration", async () => {
  const originalFetch = globalThis.fetch;
  const providerConfig = { id: "custom", placement: "bonus" };
  const { calls, fetchStub } = createFetchStub({
    currentResponse: { enabled: true, blocked: true, reason: "reward-required", providerConfig },
    startResponse: { session: { id: "session-custom" }, providerConfig },
    grantResponse: { unlocked: true, unlock: { id: "receipt-custom" } }
  });
  globalThis.fetch = fetchStub;
  let deliveries = 0;
  try {
    const runtime = createRewardedRuntime({
      async launchReward({ providerConfig: received, onReady, onGranted, onClosed }) {
        deliveries += 1;
        assert.deepEqual(received, providerConfig);
        await onReady();
        await onGranted();
        await onClosed();
      }
    });
    const resultPromise = runtime.requireUnlock({ gateKey: "bonus", workspaceSlug: "alpha" });
    await waitForAsyncTurn();
    await runtime.beginWatch();
    const result = await resultPromise;
    assert.equal(deliveries, 1);
    assert.equal(result.granted, true);
    assert.equal(result.state.unlock.id, "receipt-custom");
    assert.equal(calls.filter((entry) => entry.url.includes("/grant")).length, 1);
    assert.equal(runtime.state.open, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// A delivery that records each launch and never shows an ad: the tests below stop before or at the prompt.
function recordingDelivery() {
  const launches = [];
  return { launches, launchReward: async (launch) => { launches.push(launch); } };
}

test("requireUnlock refuses a request without a gate key or a workspace, asking the server nothing", async (t) => {
  const { calls, fetchStub } = createFetchStub(watchResponses());
  t.mock.method(globalThis, "fetch", fetchStub);
  const runtime = createRewardedRuntime(recordingDelivery());

  await assert.rejects(runtime.requireUnlock({ gateKey: "  ", workspaceSlug: "alpha" }), { message: "requireUnlock requires gateKey." });
  await assert.rejects(runtime.requireUnlock({ gateKey: "progress-logging", workspaceSlug: " " }), { message: "requireUnlock requires workspaceSlug." });
  assert.deepEqual(calls, []);
  assert.equal(runtime.state.open, false);
});

test("a second gate while one is open is refused, and the open one still settles", async (t) => {
  const { fetchStub } = createFetchStub(watchResponses());
  t.mock.method(globalThis, "fetch", fetchStub);
  const runtime = createRewardedRuntime(recordingDelivery());
  const first = runtime.requireUnlock({ gateKey: "progress-logging", workspaceSlug: "alpha" });
  await waitForAsyncTurn();
  assert.equal(runtime.state.phase, "prompt");

  await assert.rejects(runtime.requireUnlock({ gateKey: "progress-logging", workspaceSlug: "alpha" }), {
    message: "A Rewarded gate is already active.",
    messageCode: "rewarded.gate.alreadyActive"
  });
  assert.equal(runtime.state.phase, "prompt", "the open gate keeps its prompt");

  await runtime.cancelPrompt();
  assert.deepEqual(await first, { granted: false, state: blockedGate() });
});

test("Not now on the prompt settles the gate not granted, closing no session as none started", async (t) => {
  const { calls, fetchStub } = createFetchStub(watchResponses());
  t.mock.method(globalThis, "fetch", fetchStub);
  const delivery = recordingDelivery();
  const runtime = createRewardedRuntime(delivery);
  const unlock = runtime.requireUnlock({ gateKey: "progress-logging", workspaceSlug: "alpha" });
  await waitForAsyncTurn();

  await runtime.cancelPrompt();

  assert.deepEqual(await unlock, { granted: false, state: blockedGate() });
  assert.deepEqual({ open: runtime.state.open, phase: runtime.state.phase, request: runtime.state.request }, { open: false, phase: "idle", request: null });
  assert.deepEqual(calls.map((entry) => entry.url).filter((url) => url.includes("/rewarded/")), ["/api/w/alpha/rewarded/current?gateKey=progress-logging"]);
  assert.equal(delivery.launches.length, 0);
});

test("a start answer with no session or no provider settles the gate not granted, showing no ad", async (t) => {
  let answer = null;
  t.mock.method(globalThis, "fetch", (...request) => answer(...request));
  for (const startResponse of [{ ...blockedGate(), reason: "cooldown-active" }, { ...blockedGate(), providerConfig: null, session: watchSession("started") }]) {
    answer = createFetchStub({ ...watchResponses(), startResponse }).fetchStub;
    const delivery = recordingDelivery();
    const runtime = createRewardedRuntime(delivery);
    const unlock = runtime.requireUnlock({ gateKey: "progress-logging", workspaceSlug: "alpha" });
    await waitForAsyncTurn();

    await runtime.beginWatch();

    assert.deepEqual(await unlock, { granted: false, state: startResponse });
    assert.equal(runtime.state.open, false);
    assert.equal(delivery.launches.length, 0);
  }
});

test("the Google pattern refuses another provider and a missing placement before loading anything", () => {
  const callbacks = { onReady() {}, onGranted() {}, onClosed() {}, onUnavailable() {} };
  assert.throws(() => launchGoogleRewardedAd({ ...callbacks, providerConfig: { ...PROVIDER_CONFIG, provider: "other-network" } }), {
    name: "TypeError",
    message: "Google delivery requires provider google-publisher-tag."
  });
  assert.throws(() => launchGoogleRewardedAd({ ...callbacks, providerConfig: { ...PROVIDER_CONFIG, placement: "  " } }), {
    name: "TypeError",
    message: "Rewarded delivery requires placement."
  });
});

test("the Google pattern gives up on a slot that is never ready after 10 seconds: it cleans up, reports unavailable and rejects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const globals = installBrowserGlobals({ mode: "silent" });
  t.after(() => globals.restore());
  const reported = [];
  const launched = launchGoogleRewardedAd({
    providerConfig: PROVIDER_CONFIG,
    onReady: () => reported.push("ready"),
    onGranted: () => reported.push("granted"),
    onClosed: () => reported.push("closed"),
    onUnavailable: () => reported.push("unavailable")
  });
  let settled = false;
  launched.catch(() => {}).finally(() => { settled = true; });
  await waitForAsyncTurn();
  assert.equal(globals.listening(), 3, "the slot listens for ready, granted and closed");

  t.mock.timers.tick(9_999);
  await waitForAsyncTurn();
  assert.deepEqual(reported, []);
  assert.equal(settled, false);

  t.mock.timers.tick(1);
  await assert.rejects(launched, { message: "No rewarded ad was available." });
  assert.deepEqual(reported, ["unavailable"]);
  assert.deepEqual(globals.destroyedSlots, [globals.slot]);
  assert.equal(globals.listening(), 0);
});
