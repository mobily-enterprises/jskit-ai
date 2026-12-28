import assert from "node:assert/strict";
import test from "node:test";
import {
  defineCodexRenewalThreadIds,
  resumeExactCodexAppServerThread,
  startFreshCodexAppServerThread
} from "../src/server/conversation/codexRenewalThreads.js";

const workdir = "/work/project";

// A refusal from the Codex app-server, as its client raises it.
function codexRequestError(code, method, message) {
  return Object.assign(new Error(message), { code, method });
}

// A Codex app-server provider over a set of threads in one working directory, recording each request.
function codexProvider({ threads = ["old-thread"], cwd = workdir, started = "new-thread", resumed = id => id,
  readErrors = {}, statusCwd = cwd, inventoryCwd = workdir, resumeError = null } = {}) {
  const calls = [];
  const known = new Set(threads);
  return {
    calls,
    async ensureRuntime() { calls.push(["ensureRuntime"]); return { runtimeId: "runtime-1" }; },
    async listAppServerThreadsForCwd(request) { calls.push(["list", request.cwd]); return { cwd: inventoryCwd, threadIds: [...known] }; },
    async resumeThread(id, settings) {
      calls.push(["resume", id, settings]);
      if (resumeError) throw resumeError;
      return { response: { thread: { id: resumed(id) } } };
    },
    async startThread(settings) {
      calls.push(["start", settings]);
      if (started) known.add(started);
      return { id: started };
    },
    async readThread(id) {
      calls.push(["read", id]);
      const error = readErrors[id];
      if (error) throw error;
      return { id, cwd };
    },
    async readThreadStatus(id) { calls.push(["readStatus", id]); return { id, raw: { cwd: statusCwd } }; }
  };
}

async function settings(cwd, config) {
  return { threadSettings: { cwd, config, resume: true }, threadStartSettings: { cwd, config, start: true } };
}

// The renewal's saved identity: its baseline inventory and the thread it adopted.
function renewalIdentity(baseline = null) {
  const saved = { baseline, writes: [] };
  return {
    saved,
    async readBaseline() { return saved.baseline; },
    async writeBaseline(value) { saved.baseline = value; },
    async write(value) { saved.writes.push(value); }
  };
}

const refused = (code, message, extra = {}) => ({ code, message, ...extra });
const fresh = "codex_renewal_fresh_thread_required";

test("a renewal thread inventory is a bounded list of distinct printable identities, sorted", () => {
  assert.deepEqual(defineCodexRenewalThreadIds([" b ", "a"]), ["a", "b"]);
  assert.equal(Object.isFrozen(defineCodexRenewalThreadIds([])), true);
  const invalid = "The successor assistant thread inventory is invalid.";
  const identity = "The successor assistant thread inventory contains an invalid identity.";
  for (const [label, value, message] of [
    ["not a list", "thread-1", invalid],
    ["over 1000 threads", Array.from({ length: 1001 }, (_, index) => `thread-${index}`), invalid],
    ["a blank id", ["thread-1", " "], identity],
    ["an id over 512 characters", ["x".repeat(513)], identity],
    ["a control character", ["thread\n1"], identity],
    ["a duplicate", ["thread-1", " thread-1"], identity]
  ]) {
    assert.throws(() => defineCodexRenewalThreadIds(value), refused(fresh, message, { retryable: false }), label);
  }
  assert.equal(defineCodexRenewalThreadIds(Array.from({ length: 1000 }, (_, index) => `t${index}`)).length, 1000);
  assert.deepEqual(defineCodexRenewalThreadIds(["x".repeat(512)]), ["x".repeat(512)]);
  assert.throws(() => defineCodexRenewalThreadIds(null, { errorCode: "custom_code" }), refused("custom_code", invalid));
});

test("resuming the exact retained thread refuses a missing provider, a different thread and an unreadable one", async () => {
  const unreadable = "codex_renewal_thread_unreadable";
  await assert.rejects(resumeExactCodexAppServerThread({ expectedThreadId: "old-thread", settings, workdir }),
    refused(unreadable, "The old assistant provider cannot read its exact main thread.", { details: { expectedThreadId: "old-thread", retryable: false } }));
  await assert.rejects(resumeExactCodexAppServerThread({ expectedThreadId: "old-thread", settings, workdir,
    provider: codexProvider({ resumed: () => "other-thread" }) }),
  refused(unreadable, "The old assistant provider resumed a different thread.",
    { details: { expectedThreadId: "old-thread", resumedThreadId: "other-thread", retryable: false } }));
  for (const error of [codexRequestError(-32600, "thread/resume", "no rollout found"), codexRequestError(-32600, "thread/read", "thread not found")]) {
    const provider = codexProvider(error.method === "thread/resume" ? { resumeError: error } : { readErrors: { "old-thread": error } });
    await assert.rejects(resumeExactCodexAppServerThread({ expectedThreadId: "old-thread", settings, workdir, provider }),
      refused(unreadable, "The old assistant thread cannot be read. Write or edit the handover manually instead.", {
        messageCode: "assistant.codex.oldThreadUnreadable",
        details: { expectedThreadId: "old-thread", providerError: error.message, retryable: false } }), error.method);
  }
  // Any other failure is the provider's own, kept as it is: the old thread is never replaced.
  const lost = new Error("The Codex app-server connection closed.");
  await assert.rejects(resumeExactCodexAppServerThread({ expectedThreadId: "old-thread", settings, workdir,
    provider: codexProvider({ resumeError: lost }) }), error => error === lost);
  const provider = codexProvider();
  const resumed = await resumeExactCodexAppServerThread({ expectedThreadId: "old-thread", settings, workdir, provider });
  assert.deepEqual({ threadId: resumed.threadId, threadSnapshot: resumed.threadSnapshot, threadSettings: resumed.threadSettings },
    { threadId: "old-thread", threadSnapshot: { id: "old-thread", cwd: workdir }, threadSettings: { cwd: workdir, config: null, resume: true } });
  assert.deepEqual(provider.calls.map(([name, id]) => [name, id]), [["ensureRuntime", undefined], ["resume", "old-thread"], ["read", "old-thread"]]);
});

test("a fresh renewal thread is refused without its operation, its provider, or an inventory of its own working directory", async () => {
  const base = { settings, workdir, forbiddenThreadId: "old-thread", operationId: "renew-1" };
  await assert.rejects(startFreshCodexAppServerThread({ ...base, resumableThreadId: "old-thread", provider: codexProvider(), identity: renewalIdentity() }),
    refused(fresh, "The renewed session cannot reuse the old session's assistant thread."));
  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: renewalIdentity() }),
    refused(fresh, "The assistant provider cannot prove a genuinely fresh renewal thread."));
  const provider = codexProvider();
  await assert.rejects(startFreshCodexAppServerThread({ ...base, operationId: " ", provider, identity: renewalIdentity() }),
    refused(fresh, "Starting a fresh successor thread requires its exact renewal operation id."));
  assert.equal(provider.calls.some(([name]) => name === "start"), false);
  const identity = renewalIdentity();
  const elsewhere = codexProvider({ inventoryCwd: "/work/other" });
  await assert.rejects(startFreshCodexAppServerThread({ ...base, provider: elsewhere, identity }),
    refused(fresh, "The assistant provider returned a thread inventory for a different session source."));
  assert.equal(identity.saved.baseline, null, "No baseline is saved from another directory's inventory");
  assert.equal(elsewhere.calls.some(([name]) => name === "start"), false);
});

test("a fresh renewal thread starts once, is saved before it is read, and is never a thread the baseline had", async () => {
  const base = { settings, workdir, forbiddenThreadId: "old-thread", operationId: "renew-1" };
  const identity = renewalIdentity();
  const provider = codexProvider();
  const started = await startFreshCodexAppServerThread({ ...base, provider, identity });
  assert.equal(started.fresh, true);
  assert.equal(started.threadId, "new-thread");
  assert.deepEqual(started.threadSnapshot, { id: "new-thread", cwd: workdir });
  assert.deepEqual(identity.saved.baseline, ["old-thread"]);
  assert.deepEqual(identity.saved.writes, [{ appServerRuntime: { runtimeId: "runtime-1" }, threadId: "new-thread", workdir }]);
  assert.deepEqual(provider.calls.map(([name]) => name), ["ensureRuntime", "list", "list", "start", "read"]);

  for (const [label, startedId, message] of [
    ["the old session's thread", "old-thread", "The assistant provider reused the old session's thread instead of starting a fresh one."],
    ["a thread the baseline had", "kept-thread", "The assistant provider reused the old session's thread instead of starting a fresh one."],
    ["no thread", "", "The assistant provider did not return a fresh renewal thread id."]
  ]) {
    const reused = renewalIdentity(["kept-thread", "old-thread"]);
    await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: reused,
      provider: codexProvider({ threads: ["kept-thread", "old-thread"], started: startedId }) }),
    refused(fresh, message, { details: { forbiddenThreadId: "old-thread", threadId: startedId, retryable: false } }), label);
    assert.deepEqual(reused.saved.writes, [], `${label}: no identity is saved`);
  }

  // A started thread Codex cannot read yet is kept, and the renewal may be retried to read it.
  const unreadable = renewalIdentity();
  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: unreadable, applicationName: "Acme",
    provider: codexProvider({ readErrors: { "new-thread": codexRequestError(-32600, "thread/read", "thread not loaded") } }) }),
  refused(fresh, "The newly started renewal thread cannot be read; Acme will not replace it silently.",
    { retryable: true, details: { providerError: "thread not loaded", threadId: "new-thread", retryable: true } }));
  assert.deepEqual(unreadable.saved.writes.map(write => write.threadId), ["new-thread"]);
  // A thread Codex reads in another working directory is not this renewal's.
  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: renewalIdentity(),
    provider: codexProvider({ cwd: "/work/other" }) }),
  refused(fresh, "The newly started renewal thread cannot be read; The application will not replace it silently.",
    { details: { providerError: "The assistant provider could not verify the exact successor thread and session source.",
      threadId: "new-thread", retryable: true } }));
});

test("a fresh renewal thread reads an unmaterialized thread's status in place of its history", async () => {
  const base = { settings, workdir, forbiddenThreadId: "old-thread", operationId: "renew-1" };
  for (const error of [
    codexRequestError(-32600, "thread/read", "thread new-thread is not materialized yet; includeTurns is unavailable before first user message"),
    codexRequestError(-32601, "thread/read", "Method not found")
  ]) {
    const provider = codexProvider({ readErrors: { "new-thread": error } });
    const started = await startFreshCodexAppServerThread({ ...base, provider, identity: renewalIdentity() });
    assert.deepEqual(started.threadSnapshot, { id: "new-thread", raw: { cwd: workdir } }, String(error.code));
    assert.deepEqual(provider.calls.slice(-2).map(([name, id]) => [name, id]), [["read", "new-thread"], ["readStatus", "new-thread"]]);
  }
  // The status read proves the working directory too.
  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: renewalIdentity(),
    provider: codexProvider({ statusCwd: "/work/other", readErrors: { "new-thread": codexRequestError(-32601, "thread/read", "Method not found") } }) }),
  { code: fresh, retryable: true });
});

test("a renewal adopts the one thread that appeared since its baseline, and refuses to guess between several", async () => {
  const base = { settings, workdir, forbiddenThreadId: "old-thread", operationId: "renew-1" };
  const identity = renewalIdentity(["old-thread"]);
  const provider = codexProvider({ threads: ["old-thread", "adopted-thread"] });
  const adopted = await startFreshCodexAppServerThread({ ...base, provider, identity });
  assert.equal(adopted.fresh, false);
  assert.equal(adopted.threadId, "adopted-thread");
  assert.deepEqual(adopted.threadSnapshot, { id: "adopted-thread", cwd: workdir });
  assert.equal(provider.calls.some(([name]) => name === "start"), false, "No second thread is started");
  assert.deepEqual(identity.saved.writes.map(write => write.threadId), ["adopted-thread"]);

  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: renewalIdentity(["old-thread"]), applicationName: "Acme",
    provider: codexProvider({ threads: ["old-thread", "second", "first"] }) }),
  refused(fresh, "More than one unclaimed assistant thread appeared for this renewal; Acme will not guess which one is authoritative.",
    { details: { candidateThreadIds: ["first", "second"], retryable: false } }));
  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: renewalIdentity(["old-thread"]),
    provider: codexProvider({ threads: ["old-thread", "adopted-thread"], resumed: () => "other-thread" }) }),
  refused(fresh, "The assistant provider resumed a different recovered renewal thread.",
    { details: { expectedThreadId: "adopted-thread", resumedThreadId: "other-thread", retryable: false } }));
  await assert.rejects(startFreshCodexAppServerThread({ ...base, identity: renewalIdentity(["old-thread"]),
    provider: codexProvider({ threads: ["old-thread", "adopted-thread"], cwd: "/work/other" }) }),
  refused(fresh, "The assistant provider could not verify the exact successor thread and session source.",
    { details: { actualThreadId: "adopted-thread", actualWorkdir: "/work/other", expectedThreadId: "adopted-thread",
      expectedWorkdir: workdir, retryable: false } }));
});

test("a renewal resumes the thread it already started, and refuses one that is gone or different", async () => {
  const base = { settings, workdir, forbiddenThreadId: "old-thread", resumableThreadId: "new-thread", identity: renewalIdentity() };
  const provider = codexProvider({ threads: ["old-thread", "new-thread"] });
  const resumed = await startFreshCodexAppServerThread({ ...base, provider });
  assert.deepEqual({ fresh: resumed.fresh, threadId: resumed.threadId }, { fresh: false, threadId: "new-thread" });
  assert.deepEqual(provider.calls.map(([name]) => name), ["ensureRuntime", "resume", "read"], "No inventory and no new thread");
  await assert.rejects(startFreshCodexAppServerThread({ ...base, provider: codexProvider({ resumed: () => "other-thread" }) }),
    refused(fresh, "The assistant provider resumed a different renewal thread.",
      { details: { expectedThreadId: "new-thread", resumedThreadId: "other-thread", retryable: false } }));
  for (const error of [codexRequestError(-32600, "thread/resume", "no rollout found"), codexRequestError(-32600, "thread/read", "thread not found")]) {
    const gone = codexProvider(error.method === "thread/resume" ? { resumeError: error } : { readErrors: { "new-thread": error } });
    await assert.rejects(startFreshCodexAppServerThread({ ...base, applicationName: "Acme", provider: gone }),
      refused(fresh, "The previously started renewal thread is no longer readable; Acme will not replace it silently.",
        { details: { expectedThreadId: "new-thread", providerError: error.message, retryable: false } }), error.method);
    assert.equal(gone.calls.some(([name]) => name === "start"), false, "The gone thread is never replaced silently");
  }
});
