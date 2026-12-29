import assert from "node:assert/strict";
import test from "node:test";
import { createCodexConversationCommands } from "../src/server/conversation/codexConversations.js";
import { createCodexRuntimeLifecycle } from "../src/server/conversation/codexRuntimeLifecycle.js";
import { createCodexSessionCleanup } from "../src/server/conversation/codexSessionCleanup.js";
import { createCodexSessionReconciliation } from "../src/server/conversation/codexSessionReconciliation.js";
import { codexAppServerTurnState } from "../src/server/conversation/codexTurnState.js";

// A resolved helper profile as a host passes it to a scoped turn.
function helperProfile() {
  return {
    limits: { maxInputCharacters: 100_000, maxOutputCharacters: 32_000, timeoutMs: 180_000 },
    model: "gpt-5.6-luna",
    policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
    profileId: "helper",
    providerId: "codex",
    request: { allowProviderModelFallback: false, reasoning: true, summary: false },
    revision: "codex-helper-luna-low-v2",
    thinking: "low",
    workloadId: "source_explanation"
  };
}

test("closing a Codex session stops its live work before releasing its provider", async () => {
  const events = [];
  const cleanup = createCodexSessionCleanup({
    namespace: (id) => `codex:${id}`,
    runOwner: {},
    providerSessions: { owner: {
      async drainThreadEnvironmentTasks() {},
      async releaseSession(sessionKey) { events.push(`release:${sessionKey}`); return { exitFailure: null }; }
    } },
    sessionClosures: new Map(),
    journal: { clearSessionRecoveryTimers() {} },
    conversations: {
      codexAppServerConversations: new Map(),
      async closeCodexAppServerConversations(sessionId) { events.push(`conversations:${sessionId}`); }
    },
    debugLog() {},
    debugError: (error) => error?.message
  });
  await cleanup.closeSession("session-1", {
    sessionKey: "codex:session-1",
    async read() {
      return {
        session: {},
        async complete(exitFailure) { events.push(`complete:${exitFailure}`); }
      };
    }
  });
  assert.deepEqual(events, [
    "conversations:session-1",
    "release:codex:session-1",
    "complete:null"
  ]);
});

test("closing a Codex project stops its sessions' live work, then its providers", async () => {
  const events = [];
  const cleanup = createCodexSessionCleanup({
    namespace: (id) => `codex:${id}`,
    runOwner: {},
    providerSessions: { managed: new Map(), keyFields: () => ({}), owner: {
      async stopProvidersForProject(input) {
        events.push(`stop:${input.projectContextRoot}`);
        return { failed: [], ok: true, projectContextRoot: input.projectContextRoot, providerCount: 1, results: [], stopped: 1 };
      }
    } },
    sessionClosures: new Map(),
    journal: { clearSessionRecoveryTimers() {} },
    conversations: {
      codexAppServerConversations: new Map([["codex:session-1", new Map()]]),
      async closeCodexAppServerConversations(sessionId) { events.push(`conversations:${sessionId}`); }
    },
    debugLog() {},
    debugError: (error) => error?.message
  });
  const result = await cleanup.closeProject({ projectContextRoot: "/project" }, {});
  assert.deepEqual(events, ["conversations:session-1", "stop:/project"]);
  assert.equal(result.ok, true);
  assert.equal(result.stopped, 1);
});

function conversationCommands({ context = async () => ({ result: { ok: false, code: "vibe64_session_closing", error: "The session is closing." } }),
  scope = context,
  ensureSessionProvider = async () => assert.fail("closing or deleting must not open a Codex provider"),
  providerSessions = {} } = {}) {
  return createCodexConversationCommands({
    checkpoint: async () => {},
    // Outside shutdown, with no request contexts.
    isClosing: () => false, captureContext: () => null, runInContext: (_context, operation) => operation(),
    conversationPreparation: {
      context,
      scope,
      control(_sessionId, input) {
        return { admission: { release() {} }, threadId: String(input.threadId || ""), turnId: "", unavailable: () => null };
      },
      failure(error) { return { ok: false, error: error.message }; },
      isolation: { assertCompatibility() {} }
    },
    errorPrefix: "vibe64_",
    namespace: (sessionId) => `codex:${String(sessionId || "").trim()}`,
    providerSessions,
    ensureSessionProvider,
    turnOutcomes: { USER_CANCELLED: "cancelled" }
  });
}

function observingProvider(name, calls, { failStop = false } = {}) {
  return {
    observationFailure: null,
    isAvailable: () => true,
    subscribe() { return () => calls.push(`unsubscribe:${name}`); },
    async readThreadStatus(threadId) { calls.push(`read:${name}:${threadId}`); return { status: { type: "active" } }; },
    async stopThreadForObservationLoss(threadId) {
      calls.push(`stop:${name}:${threadId}`);
      if (failStop) throw new Error("Codex did not confirm that its turn stopped.");
      return { goal: null };
    }
  };
}

test("closing a session stops each Temporary chat through the provider that observes it", async () => {
  const calls = [];
  const providers = new Map([
    ["main", observingProvider("shared", calls)],
    ["main-2", observingProvider("shared", calls, { failStop: true })],
    ["main-3", observingProvider("shared", calls)]
  ]);
  const closedByOwner = observingProvider("closed", calls);
  // The provider owner's own surface: lookups and [key, provider] iteration, no values().
  const ownerProviders = { get: (key) => providers.get(key), keys: () => providers.keys(),
    *entries() { yield* providers.entries(); }, [Symbol.iterator]() { return this.entries(); } };
  const commands = conversationCommands({ providerSessions: { owner: { providers: ownerProviders } } });
  const first = commands.observeCodexConversation("session-1", "chat-1", providers.get("main"));
  const second = commands.observeCodexConversation("session-1", "chat-2", providers.get("main-2"));
  const third = commands.observeCodexConversation("session-1", "chat-3", providers.get("main-3"));
  const detached = commands.observeCodexConversation("session-1", "chat-4", closedByOwner);
  for (const state of [first, second, third, detached]) state.status = "inProgress";

  await assert.rejects(commands.closeCodexAppServerConversations("session-1"), (error) => {
    assert.equal(error.code, "vibe64_codex_conversation_close_failed");
    assert.deepEqual(error.details.failed.map((failure) => failure.conversationId), ["chat-2"]);
    assert.match(error.message, /chat-2/u);
    return true;
  });
  assert.deepEqual(calls.filter((call) => call.startsWith("stop:")), [
    "stop:shared:chat-1", "stop:shared:chat-2", "stop:shared:chat-3"
  ], "one conversation's failure does not skip the others");
  assert.equal(first.status, "interrupted");
  assert.equal(third.status, "interrupted");
  assert.equal(commands.codexAppServerConversation("session-1", "chat-1"), null);
  assert.equal(commands.codexAppServerConversation("session-1", "chat-2"), second, "the unconfirmed one stays for a retry");
  assert.equal(commands.codexAppServerConversation("session-1", "chat-3"), null);
  assert.equal(commands.codexAppServerConversation("session-1", "chat-4"), null,
    "a provider its owner closed is not reconnected to be stopped");
  assert.equal(calls.some((call) => call.includes(":closed:")), false);
  await commands.closeCodexAppServerConversations("session-without-conversations");
});

test("closing a session tells a running Temporary turn's waiter it closed even when its thread could not be deleted", async () => {
  // The default context refuses: the session is closing, so the delete reports ok: false.
  const commands = conversationCommands();
  const failures = [];
  const conversations = new Map([["temp-1", {
    conversationId: "temp-1", provider: { isAvailable: () => true }, runId: "turn-1", status: "inProgress",
    watcher: { failNow: (error) => failures.push(error.messageCode) }
  }]]);
  commands.codexAppServerConversations.set("codex:session-1", conversations);

  // A temporary thread lives only in its Codex process, which the session's release stops.
  await commands.closeCodexAppServerConversations("session-1");

  assert.deepEqual(failures, ["assistant.codex.temporaryConversationClosed"],
    "a waiter on the temporary turn is not left waiting for a conversation that was closed");
  assert.equal(commands.codexAppServerConversation("session-1", "temp-1"), null);
  assert.equal(commands.codexAppServerConversations.has("codex:session-1"), false);
});

test("deleting an expired ephemeral helper receipt starts no Codex app-server and still requires verified exit", async () => {
  const calls = [];
  let failRetainedStop = false;
  const sessionKey = "codex:explanation_job";
  // A runtime whose earlier stop could not prove exit, one another provider shares, and another session's.
  const retained = { provider: { name: "retained" }, providerKey: "codex-helper:retained",
    providerOptions: { runtimeDir: "/runtime/retained" }, sessionKey };
  const shared = { provider: { name: "shared" }, providerKey: "codex-helper:shared", providerOptions: {}, sessionKey };
  const elsewhere = { provider: { name: "elsewhere" }, providerKey: "codex-helper:other", providerOptions: {}, sessionKey: "codex:other" };
  const commands = conversationCommands({
    context: async () => assert.fail("an expired helper has no native thread to delete"),
    scope: async () => assert.fail("deleting needs no account, tool home or workdir"),
    providerSessions: { owner: {
      providers: new Map(),
      providerOwners: { get: () => undefined },
      ownedRuntimes: { *values() { yield retained; yield shared; yield elsewhere; } },
      async stopCachedProvidersForSession(key, options) {
        calls.push(`live:${key}:${options.requireStopped}`);
        return { failed: [], ok: true, providerCount: 0, results: [], stopped: 0 };
      },
      runtimeIsShared: (providerKey) => providerKey === shared.providerKey,
      withLifecycle(operation, providerKey, providerOptions) {
        // The owner locks a runtime by its options' runtime directory when it has them.
        calls.push(`lock:${providerKey}:${providerOptions?.runtimeDir || "provider"}`);
        return operation();
      },
      async stopOwnedRuntime(record) {
        calls.push(`retained:${record.provider.name}`);
        if (failRetainedStop) {
          throw Object.assign(new Error("Codex app-server process exit could not be verified."),
            { code: "codex_runtime_exit_unverified", retryable: true });
        }
        return { providerKey: record.providerKey, stopped: true };
      }
    } }
  });
  const scope = { id: "explanation_job", workdir: "/source-that-was-removed" };
  const input = { ephemeral: true, executionProfile: helperProfile(), conversationId: "helper-thread" };
  failRetainedStop = true;
  await assert.rejects(commands.deleteScopedCodexAppServerConversation(scope.id, input, { assistantScope: scope }), (error) => {
    assert.equal(error.code, "codex_runtime_exit_unverified");
    assert.equal(error.retryable, true);
    return true;
  });
  failRetainedStop = false;
  calls.length = 0;
  const result = await commands.deleteScopedCodexAppServerConversation(scope.id, input, { assistantScope: scope });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.conversationExpired, true);
  assert.equal(result.providerExit.stopped, true);
  assert.deepEqual(calls, [`live:${sessionKey}:true`, "lock:codex-helper:retained:/runtime/retained", "retained:retained"],
    "only this session's unshared retained runtime is stopped, in its own runtime lifecycle queue, and nothing is started");
});

test("an account-change invalidation stops runtimes", async () => {
  const calls = [];
  const lifecycle = createCodexRuntimeLifecycle({
    pendingWork: {},
    observer: { eventSubscriptions: new Map() },
    checkManagedConnection: async () => {},
    providerSessions: { managed: new Map(), assertOpen() {}, owner: {
      beginShutdown() {},
      async invalidateRuntimes(input) { calls.push(`invalidate:${input.reason}`); return { failed: [], providerCount: 1, results: [], stopped: 1 }; }
    } },
    captureContext: () => null,
    runInContext: (_context, operation) => operation(),
    debugLog() {},
    debugError: (error) => error?.message
  });
  const result = await lifecycle.invalidateRuntimes({ reason: "account-change" }, { enabled: true });
  assert.equal(result.stopped, 1);
  assert.deepEqual(calls, ["invalidate:account-change"]);
});

test("reconciliation keeps every session and prune retires past one failed provider", async () => {
  const retired = [];
  const managed = new Map([
    ["provider-a", { sessionId: "stale-a", projectContext: { targetRoot: "/project" } }],
    ["provider-b", { sessionId: "stale-b", projectContext: { targetRoot: "/project" } }]
  ]);
  let generation = 0;
  const reconciliation = createCodexSessionReconciliation({
    readiness: {
      async reconcileThread(sessionId) { return { ok: true, sessionId, status: "reconciled" }; },
      async waitForThreadReconciliations() {}
    },
    recoverSessionObservationLoss: async () => null,
    providerSessions: { assertOpen() {}, managed, owner: { providers: new Map() } },
    lifecycle: {
      nextReconcileGeneration: () => ++generation,
      get reconcileGeneration() { return generation; },
      reconcileTasks: new Set(),
      async retireProvider(providerKey) {
        retired.push(providerKey);
        if (providerKey === "provider-a") throw Object.assign(new Error("Codex did not confirm deletion."), { retryable: true });
      }
    },
    createRuntime: async () => ({ projectContextRoot: "/project" }),
    namespace: (id) => `codex:${id}`,
    turnState: () => ({ status: "idle" }),
    sessionIdRequiredError: "A session is required.",
    debugLog() {},
    debugError: (error) => error?.message
  });
  const result = await reconciliation.reconcileSessions(["good-a", "good-b"], {}, {
    enabled: true,
    runtimeBusyCode: "vibe64_codex_runtime_busy",
    failureMessage: "Codex reconciliation failed.",
    async session(sessionId) { return { context: { session: { sessionId } }, thread: {} }; }
  });
  assert.deepEqual(result.results.map((entry) => entry.sessionId), ["good-a", "good-b"]);
  assert.deepEqual(retired, ["provider-a", "provider-b"]);
  assert.deepEqual(result.failed.map((failure) => failure.providerKey), ["provider-a"]);
  assert.equal(result.ok, false);
});

// A reconciliation over one project's managed providers, whose stale ones it retires.
function projectReconciliation({ managed = new Map(), reconcileThread, retired = [] } = {}) {
  let generation = 0;
  return createCodexSessionReconciliation({
    readiness: {
      reconcileThread: reconcileThread || (async (sessionId) => ({ ok: true, sessionId, status: "reconciled" })),
      async waitForThreadReconciliations() {}
    },
    recoverSessionObservationLoss: async () => null,
    providerSessions: { assertOpen() {}, managed, owner: { providers: new Map() } },
    lifecycle: {
      nextReconcileGeneration: () => ++generation,
      get reconcileGeneration() { return generation; },
      reconcileTasks: new Set(),
      async retireProvider(providerKey) { retired.push(providerKey); }
    },
    createRuntime: async () => ({ projectContextRoot: "/project" }),
    namespace: (id) => `codex:${id}`,
    turnState: codexAppServerTurnState,
    sessionIdRequiredError: "A session is required.",
    debugLog() {},
    debugError: (error) => error?.message
  });
}

const reconcilePreparation = (session) => ({
  enabled: true,
  runtimeBusyCode: "vibe64_codex_runtime_busy",
  failureMessage: "Codex reconciliation failed.",
  session
});

const codexRun = (run) => ({ agentRuns: [{ id: "codex_app_server", providerThreadId: "thread-1", providerTurnId: "turn-1", ...run }] });

test("reconciling a session whose Codex observation was lost reports whether its turn's stop was proved", async () => {
  for (const [recoveredState, status] of [["active", "stopUnverified"], ["interrupted", "stopped"]]) {
    const recovered = codexRun({ state: recoveredState, providerStatus: recoveredState === "active" ? "observation_lost" : "interrupted" });
    const reconciliation = projectReconciliation({
      reconcileThread: async () => assert.fail("A lost observation is recovered, not reconciled as a ready thread") });
    const recoveries = [];
    const result = await reconciliation.reconcileSessions(["session-1"], {}, reconcilePreparation(async () => ({
      context: { session: codexRun({ state: "active", providerStatus: "observation_lost" }) },
      async recover(recover) { recoveries.push(recover); return recovered; },
      stopped: (value, session) => ({ ...value, recoveredRun: session.agentRuns[0].state })
    })));
    assert.equal(recoveries.length, 1, status);
    assert.deepEqual(result.results, [{
      ok: status === "stopped", sessionId: "session-1", status, threadId: "thread-1", recoveredRun: recoveredState }]);
    assert.deepEqual(result.failed, status === "stopped" ? [] : [result.results[0]]);
  }
});

test("an older reconciliation that ends after a newer one started does not prune the providers the newer one keeps", async () => {
  const managed = new Map([["provider-new", { sessionId: "session-new", projectContext: { targetRoot: "/project" } }]]);
  const retired = [];
  const older = Promise.withResolvers();
  const olderReading = Promise.withResolvers();
  const reconciliation = projectReconciliation({ managed, retired,
    async reconcileThread(sessionId) {
      if (sessionId === "session-old") { olderReading.resolve(); await older.promise; }
      return { ok: true, sessionId, status: "reconciled", providerKey: sessionId === "session-new" ? "provider-new" : "" };
    } });
  const session = async () => ({ context: { session: codexRun({ state: "completed", providerStatus: "completed" }) }, thread: {} });
  const first = reconciliation.reconcileSessions(["session-old"], {}, reconcilePreparation(session));
  await olderReading.promise;
  const second = await reconciliation.reconcileSessions(["session-new"], {}, reconcilePreparation(session));
  assert.equal(second.ok, true);
  assert.deepEqual(retired, [], "The newer reconciliation keeps its own provider");
  older.resolve();
  const stale = await first;
  assert.equal(stale.ok, true);
  assert.deepEqual(retired, [], "The older reconciliation, which never saw provider-new, prunes nothing");
  // The newest reconciliation alone prunes: one that keeps nothing retires the stale provider.
  await reconciliation.reconcileSessions(["session-old"], {}, reconcilePreparation(session));
  assert.deepEqual(retired, ["provider-new"]);
});
