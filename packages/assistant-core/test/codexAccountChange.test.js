import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { ensureCodexAppServerThread } from "../src/server/conversation/codexProviderThreads.js";
import { writeCodexAppServerMetadata } from "../src/server/conversation/codexProcess.js";
import { createCodexAppServerProviderOwner } from "../src/server/conversation/codexProviderOwner.js";
import { codexAppServerOwnedRuntimeKey, releaseSupersededCodexRuntime, runningNativeThreads } from "../src/server/conversation/codexRuntimeInventory.js";
import { createCodexProviderSelection } from "../src/server/conversation/codexProviderSelection.js";
import { createCodexRuntimeLifecycle } from "../src/server/conversation/codexRuntimeLifecycle.js";

// A native runtime whose loaded threads report the given status. Codex reads
// its credentials once, so the account change must leave a running turn alone.
function nativeRuntime({ threads, goals = {} }) {
  const requests = [];
  const provider = {
    stale: false,
    stopped: 0,
    closed: 0,
    client: {
      isOpen: () => true,
      async request(method, params) {
        requests.push(method === "thread/goal/set" ? `${method}:${params.status}` : method);
        if (method === "thread/loaded/list") return { data: Object.keys(threads) };
        if (method === "thread/read") return { thread: { id: params.threadId, status: { type: threads[params.threadId] } } };
        if (method === "thread/goal/get") return { goal: goals[params.threadId] || null };
        if (method === "thread/goal/set") {
          goals[params.threadId] = { ...goals[params.threadId], status: params.status };
          return { goal: goals[params.threadId] };
        }
        throw new Error(`Unexpected ${method}`);
      }
    },
    markStale() { this.stale = true; },
    stopOptions: [],
    async stopRuntime(options) { this.stopped += 1; this.stopOptions.push(options); return { stopped: true, processExitVerified: true }; },
    close() { this.closed += 1; }
  };
  return { provider, requests, threads, goals };
}

// The invalidation the runtime lifecycle requests for an account change.
const ACCOUNT_CHANGE = Object.freeze({ deferBusy: true, includeOwned: true, requireVerifiedExit: true, stopOwnedRuntimes: true });

function ownerWith(t, runtimes, options = {}) {
  const root = path.join(os.tmpdir(), `jskit-codex-account-change-${randomUUID()}`);
  const owner = createCodexAppServerProviderOwner({ runtimeRoot: root, ...options });
  const keys = {};
  for (const [name, runtime] of Object.entries(runtimes)) {
    const providerOptions = { runtimeDir: path.join(root, name) };
    owner.createProvider({ providerKey: name, providerOptions, preserveProcessExitProof: true, create: () => runtime.provider });
    owner.rememberOwnedRuntime({ provider: runtime.provider, providerKey: name, providerOptions });
    keys[name] = codexAppServerOwnedRuntimeKey(name, providerOptions);
  }
  t.after(() => owner.beginShutdown());
  return { owner, keys, root };
}

test("an account change stops an idle Codex runtime at once and leaves a running turn on its runtime", async t => {
  const idle = nativeRuntime({ threads: { "idle-thread": "idle" } });
  const busy = nativeRuntime({ threads: { "busy-thread": "active" }, goals: { "busy-thread": { status: "active" } } });
  const { owner, keys } = ownerWith(t, { idle, busy });

  const result = await owner.invalidateRuntimes(ACCOUNT_CHANGE);

  assert.equal(result.ok, true);
  assert.equal(idle.provider.stopped, 1, "An idle runtime stops at once");
  assert.equal(busy.provider.stopped, 0, "A running turn is never stopped by an account change");
  assert.equal(busy.provider.stale, true);
  assert.deepEqual(result.deferred.map(({ runtimeKey, threadIds, pausedGoals }) => ({ runtimeKey, threadIds, pausedGoals })),
    [{ runtimeKey: keys.busy, threadIds: ["busy-thread"], pausedGoals: ["busy-thread"] }]);
  assert.ok(busy.requests.includes("thread/goal/set:paused"), "An active goal is paused so the old runtime starts no further turn");
  assert.equal(owner.providers.get("busy"), busy.provider);

  assert.equal((await owner.retireStaleRuntime(keys.busy)).busy, true, "It keeps running while its turn runs");
  assert.equal(busy.provider.stopped, 0);

  busy.threads["busy-thread"] = "idle";
  const retired = await owner.retireStaleRuntime(keys.busy);
  assert.equal(retired.stopped, true);
  assert.equal(busy.provider.stopped, 1, "The stale runtime stops through the verified stop once idle");
  assert.equal(owner.providers.get("busy"), undefined);
  assert.equal(await owner.retireStaleRuntime(keys.busy), null);
});

// A stop whose app-server process group had not exited by its deadline, as a logout's had not on a loaded host.
const UNVERIFIED_STOP = Object.freeze({
  error: "The owned native process group has not exited. Cleanup must finish before replacing it.",
  executionId: "boot-1:execution-1", processExitVerified: false, runtimeDirCleanupError: "", runtimeDirCleanupSkipped: false,
  runtimeDirPreserved: false, runtimeDirRemoved: false, scopeEmpty: false, stopped: false
});

test("an invalidation whose stop could not verify the app-server's exit fails, never reports success while it may run", async t => {
  for (const [name, input, remembered] of [
    ["a logout's invalidation", { includeOwned: true, reason: "logout" }, true],
    ["an account change's, for a provider with no owned record", ACCOUNT_CHANGE, false]
  ]) {
    await t.test(name, async t => {
      const runtime = nativeRuntime({ threads: {} });
      runtime.provider.stopRuntime = async function (options) {
        this.stopped += 1;
        this.stopOptions.push(options);
        return { ...UNVERIFIED_STOP };
      };
      const root = path.join(os.tmpdir(), `jskit-codex-account-change-${randomUUID()}`);
      const owner = createCodexAppServerProviderOwner({ runtimeRoot: root });
      const providerOptions = { runtimeDir: path.join(root, "old") };
      owner.createProvider({ providerKey: "old", providerOptions, preserveProcessExitProof: true, create: () => runtime.provider });
      if (remembered) owner.rememberOwnedRuntime({ provider: runtime.provider, providerKey: "old", providerOptions });
      t.after(() => owner.beginShutdown());

      const result = await owner.invalidateRuntimes(input);

      assert.equal(runtime.provider.stopped, 1);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.deepEqual(result.failed, [{
        code: "codex_runtime_exit_unverified",
        error: "Codex app-server process exit could not be verified.",
        providerKey: "old",
        retryable: true
      }]);
      assert.deepEqual([result.results, result.stopped], [[], 0]);
    });
  }
});

test("an account change stops a Codex runtime whose control connection closed while its turns were read", async t => {
  const closing = nativeRuntime({ threads: { "busy-thread": "active" }, goals: { "busy-thread": { status: "active" } } });
  let open = true;
  const read = closing.provider.client.request;
  closing.provider.client = {
    isOpen: () => open,
    async request(method, params) {
      const response = await read(method, params);
      if (method === "thread/read") open = false;
      return response;
    }
  };
  const idle = nativeRuntime({ threads: { "idle-thread": "idle" } });
  const { owner } = ownerWith(t, { closing, idle });

  const result = await owner.invalidateRuntimes(ACCOUNT_CHANGE);

  assert.equal(result.ok, true);
  assert.deepEqual(result.deferred, [], "A closed connection leaves no running turn to keep");
  assert.equal(closing.provider.stale, false);
  assert.equal(closing.requests.some(request => request.startsWith("thread/goal/")), false);
  assert.equal(closing.provider.stopped, 1, "It takes the verified stop of a runtime with no running turn");
  assert.equal(idle.provider.stopped, 1, "The other runtimes still change account");
});

test("a session's next Codex runtime starts only after its finished stale runtime stopped", async t => {
  const old = nativeRuntime({ threads: { "thread-1": "active" } });
  const current = { client: null, close() {} };
  const { owner, root } = ownerWith(t, { old }, { providerFactory: () => current });
  await owner.invalidateRuntimes(ACCOUNT_CHANGE);
  assert.equal(old.provider.stale, true);
  old.threads["thread-1"] = "idle";

  const provider = await owner.providerForSession({
    providerKey: "current",
    providerOptions: { runtimeDir: path.join(root, "current") },
    assertAdmission() {},
    keyFields: () => ({ sessionId: "s1", executionMode: "", executionRoot: "/work", runtimeInstanceId: "", workdir: "/work" }),
    prepare: async () => ({ parameters: {}, runInContext: operation => operation(), controls: { available: false, subscribe: () => () => {} } })
  });

  assert.equal(provider, current);
  assert.equal(old.provider.stopped, 1, "The previous account's runtime stops before the thread loads in the new one");
  assert.equal(owner.providers.get("old"), undefined);
});

test("a stale Codex runtime is retired after its turn completes and its paused goal continues", async () => {
  const subscribers = new Set();
  const provider = { subscribe(callback) { subscribers.add(callback); return () => subscribers.delete(callback); } };
  const stale = { runtimeKey: "runtime:/old", providerKeys: ["old-key"], threadIds: ["thread-1"], pausedGoals: ["thread-1"] };
  const calls = [];
  const invalidations = [];
  let busy = true;
  const notificationTask = Promise.withResolvers();
  const lifecycle = createCodexRuntimeLifecycle({
    pendingWork: { notificationTasks: new Map([["turn", notificationTask.promise]]), resultFinalizations: new Map() },
    observer: { eventSubscriptions: new Map() },
    providerSessions: {
      managed: new Map([["old-key", { sessionId: "session-1", threadId: "thread-1", projectContext: "project-a" }]]),
      owner: {
        providers: new Map([["old-key", provider]]),
        async invalidateRuntimes(input) {
          calls.push(`invalidate:${input.deferBusy}`);
          invalidations.push(input);
          return { deferred: [stale], failed: [], providerCount: 1, results: [], stopped: 0 };
        },
        async retireStaleRuntime(runtimeKey) {
          calls.push(`retire:${runtimeKey}:${busy ? "busy" : "idle"}`);
          return busy ? { ...stale, busy: true } : { ...stale, stopped: true };
        }
      }
    },
    captureContext: () => null,
    runInContext: (context, operation) => { calls.push(`context:${context}`); return operation(); },
    continueGoalAfterAccountChange: async (sessionId, { threadId }) => calls.push(`continue:${sessionId}:${threadId}`),
    debugLog() {},
    debugError: error => error
  });

  await lifecycle.invalidateRuntimes({ includeOwned: true, reason: "codex-connected" }, { enabled: true });
  assert.deepEqual(calls, ["invalidate:true"], "The account change returns without waiting for the running turn");
  // The owner-level tests below pass ACCOUNT_CHANGE themselves: this ties it to what the lifecycle really asks for.
  assert.deepEqual(invalidations, [{ ...ACCOUNT_CHANGE, reason: "codex-connected" }]);

  busy = false;
  notificationTask.resolve();
  for (const callback of subscribers) callback({ method: "turn/completed", params: { threadId: "thread-1" } });
  // The idle runtime retires, then the goal continues: wait for that last step.
  for (const deadline = Date.now() + 2_000; !calls.includes("continue:session-1:thread-1");) {
    assert.ok(Date.now() < deadline, `the goal never continued after the turn completed: ${calls.join(", ")}`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.deepEqual(calls.slice(-3), ["retire:runtime:/old:idle", "context:project-a", "continue:session-1:thread-1"]);
  assert.equal(subscribers.size, 0, "A retired runtime leaves no observer behind");
});

test("a stale Codex provider keeps its runtime and the current account through an auth generation change", async t => {
  const stops = [];
  const marked = [];
  const provider = new CodexAppServerAgentProvider({ runtimeDir: "/tmp/old" }, {
    credentials: {
      async assertCurrent() { throw Object.assign(new Error("Codex authentication changed."), { code: "auth_generation_changed" }); },
      async markInvalid(input) { marked.push(input); },
      reconnectError: () => new Error("reconnect")
    },
    runtime: {
      async ensure() { throw new Error("A stale provider must not restart its runtime"); },
      async stop() { stops.push("stop"); return { processExitVerified: true }; }
    },
    parameters: {}
  });
  t.after(() => provider.close());
  provider.runtime = { runtimeDir: "/tmp/old", authStateSignature: "v1:old" };
  let rejected = false;
  provider.client = { isOpen: () => true, close() {}, async request() {
    if (rejected) throw new Error("unexpected status 401 Unauthorized: Incorrect API key provided");
    return { turn: { id: "turn-1" } };
  } };
  provider.markStale();

  assert.equal((await provider.steerTurn("thread-1", "turn-1", "more")).id, "turn-1");
  assert.deepEqual(stops, [], "A steer on the running turn keeps its runtime after the account changed");
  rejected = true;
  await assert.rejects(provider.steerTurn("thread-1", "turn-1", "more"), /401/u);
  assert.deepEqual(stops, [], "The running turn's runtime is not stopped");
  assert.deepEqual(marked, [], "The previous account's rejection never marks the current account");

  provider.client = null;
  await assert.rejects(provider.ensureAvailable(), error => error.code === "codex_account_changed");
  assert.deepEqual(stops, []);
});

test("a stale Codex provider serves its running turn and not the session's next message", async () => {
  const stale = { stale: true, isAvailable: () => true };
  const ensured = [];
  let active = true;
  const selection = createCodexProviderSelection({
    providerSessions: {
      managed: new Map([["old-key", { sessionId: "s1", threadId: "thread-1", workdir: "/work", providerOptions: { old: true } }]]),
      keyFields: () => ({ sessionId: "s1", executionRoot: "/work", workdir: "/work" }),
      owner: {
        providers: new Map([["old-key", stale]]),
        async ensureSession(connection) { ensured.push(connection.providerOptions); return stale; }
      },
      context: (sessionId, providerOptions) => ({ sessionId, providerOptions, providerKey: "old-key" })
    },
    turnState: () => ({ active, threadId: "thread-1" }),
    helperOwnershipError: null,
    modelCatalogCacheMs: 1,
    errorPrefix: ""
  });
  const session = { sessionId: "s1" };

  assert.equal((await selection.ensureCodexAppServerProviderForActiveTurn(session, { workdir: "/work" }))?.provider, stale);
  assert.equal(selection.managedProviderKeyForThread("s1", "/work", "thread-1", { turnActive: true }), "old-key");
  active = false;
  const context = selection.codexAppServerMessageContext("s1", {
    managedIdentity: () => ({ workdir: "/work" }),
    providerOptions: async () => ({ current: true })
  });
  assert.equal((await context.acquireProvider(session)).reused, false, "A new message goes to the current account's provider");
  assert.deepEqual(ensured.at(-1), { current: true });
  assert.equal(selection.managedProviderKeyForThread("s1", "/work", "thread-1"), null);
});

async function runtimeDirectory(root, name, processState) {
  const runtimeDir = path.join(root, `codex-app-server-${name}`);
  await mkdir(runtimeDir, { recursive: true });
  await writeCodexAppServerMetadata(runtimeDir, {
    runtimeDir, processState, pid: 4242,
    ...(processState === "stopped" ? { processExitVerifiedAt: new Date().toISOString() } : {})
  });
  return runtimeDir;
}
const exists = target => stat(target).then(() => true, () => false);

test("recording a session's runtime for a new sign-in removes the previous sign-in's stopped runtime directory", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-codex-superseded-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stopped = await runtimeDirectory(root, "stopped", "stopped");
  const running = await runtimeDirectory(root, "running", "running");
  const bind = superseded => ensureCodexAppServerThread({
    observeThread: async () => {},
    provider: { ensureAvailable: async () => ({}), ensureRuntime: async () => ({ runtimeDir: path.join(root, "codex-app-server-current") }),
      startThread: async () => ({ id: "thread-1" }) },
    settings: async () => ({ threadSettings: {}, threadStartSettings: {} }),
    identity: { read: () => "", write: async () => ({ supersededRuntimeDir: superseded }) },
    workdir: "/work"
  });

  await bind(running);
  assert.equal(await exists(running), true, "A runtime that has not verifiably stopped keeps its directory");
  await bind(stopped);
  assert.equal(await exists(stopped), false, "The previous sign-in's stopped runtime directory goes");
});

test("a stale Codex runtime its session no longer records keeps no exit proof when it stops", async t => {
  const busy = nativeRuntime({ threads: { "thread-1": "active" } });
  const { owner, keys, root } = ownerWith(t, { busy });
  await owner.invalidateRuntimes(ACCOUNT_CHANGE);

  assert.deepEqual(await releaseSupersededCodexRuntime(path.join(root, "busy")), { deferred: true, removed: false });
  busy.threads["thread-1"] = "idle";
  assert.equal((await owner.retireStaleRuntime(keys.busy)).stopped, true);
  assert.deepEqual(busy.provider.stopOptions, [{ preserveProcessExitProof: false }],
    "Its verified stop removes the directory instead of keeping the proof");
});

test("a stale Codex runtime whose running turns cannot be read stays running until a later read shows it idle", async t => {
  const busy = nativeRuntime({ threads: { "busy-thread": "active" } });
  const { owner, keys } = ownerWith(t, { busy });
  await owner.invalidateRuntimes(ACCOUNT_CHANGE);
  const request = busy.provider.client.request;
  busy.provider.client.request = async (method, params) => {
    if (method === "thread/loaded/list") throw new Error("thread/loaded/list timed out");
    return request(method, params);
  };
  const unread = await owner.retireStaleRuntime(keys.busy);
  assert.equal(unread.busy, true, "An unreadable inventory is no proof that the turn ended");
  assert.equal(busy.provider.stopped, 0, "The turn it may still run is not stopped");

  busy.provider.client.request = request;
  busy.threads["busy-thread"] = "idle";
  assert.equal((await owner.retireStaleRuntime(keys.busy)).stopped, true);
  assert.equal(busy.provider.stopped, 1);
});

// A runtime's control client whose loaded-thread pages list `pageCount` pages of 100 threads, `active` among them.
function loadedThreadClient(pageCount, { active = [], endless = false } = {}) {
  const reads = { inFlight: 0, most: 0, total: 0 };
  const client = {
    isOpen: () => true,
    async request(method, params) {
      if (method === "thread/loaded/list") {
        const page = params.cursor ? Number(params.cursor) : 0;
        const data = Array.from({ length: 100 }, (_, index) => `thread-${page}-${index}`);
        return { data, nextCursor: endless || page + 1 < pageCount ? String(page + 1) : null };
      }
      assert.equal(method, "thread/read");
      reads.total += 1;
      reads.inFlight += 1;
      reads.most = Math.max(reads.most, reads.inFlight);
      await new Promise(resolve => setImmediate(resolve));
      reads.inFlight -= 1;
      return { thread: { id: params.threadId, status: { type: active.includes(params.threadId) ? "active" : "idle" } } };
    }
  };
  return { peers: [{ provider: { client } }], reads };
}

test("the running-turn inventory reads a runtime's loaded threads several at a time, and refuses a listing that never ends", async () => {
  const { peers, reads } = loadedThreadClient(3, { active: ["thread-1-7", "thread-2-99"] });
  assert.deepEqual((await runningNativeThreads(peers)).sort(), ["thread-1-7", "thread-2-99"]);
  assert.equal(reads.total, 300);
  assert.ok(reads.most > 1, `${reads.most} thread read at a time: 300 loaded threads take 300 sequential reads`);
  assert.ok(reads.most <= 8, `${reads.most} thread reads at once, more than the inventory's bound of 8`);

  const endless = loadedThreadClient(0, { endless: true });
  await assert.rejects(runningNativeThreads(endless.peers), /loaded-thread inventory did not finish/u);
});
