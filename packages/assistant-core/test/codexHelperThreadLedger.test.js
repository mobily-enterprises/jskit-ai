import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCodexHelperThreadLedgerOwner } from "../src/server/conversation/codexHelperThreadLedger.js";
import { createCodexHelperThreadLifecycle } from "../src/server/conversation/codexHelperThreads.js";

import {
  CODEX_HELPER_THREAD_LEDGER_SCHEMA_VERSION,
  CODEX_HELPER_THREAD_LIFECYCLES,
  codexHelperThreadRecordId,
  createCodexHelperThreadLedger,
  defineCodexHelperThreadRecord,
  helperProfile
} from "./fixtures/codexHelperThreadLedger.js";

function ownershipRecord(root, overrides = {}) {
  const now = new Date().toISOString();
  return defineCodexHelperThreadRecord({
    createdAt: now,
    executionProfile: helperProfile(),
    identity: {
      providerId: "codex",
      providerKeyFingerprint: `sha256:${"c".repeat(64)}`,
      runtime: {
        accountIdentitySignature: `sha256:${"a".repeat(64)}`,
        authStateSignature: `v1:${"b".repeat(24)}`,
        endpoint: `unix://${path.join(root, "codex.sock")}`,
        executionMode: "interactive",
        executionContextHash: "c".repeat(12),
        provider: "codex_app_server",
        runtimeDir: path.join(root, "codex-runtime"),
        runtimesHash: "d".repeat(12),
        terminalEnvHash: "e".repeat(12),
        toolHomeSource: "",
        transport: "unix"
      },
      server: {
        userAgent: "vibe64/0.149.0 (ledger unit test)"
      },
      transportId: "codex_app_server"
    },
    lifecycle: CODEX_HELPER_THREAD_LIFECYCLES.READY,
    ownershipId: "ownership-1",
    projectContextRoot: path.join(root, "authority"),
    projectRuntimeRoot: root,
    revision: 1,
    schemaVersion: CODEX_HELPER_THREAD_LEDGER_SCHEMA_VERSION,
    sessionId: "session-1",
    threadId: "thread-1",
    turnId: "",
    updatedAt: now,
    workdir: path.join(root, "sessions", "active", "session-1", "source"),
    ...overrides
  });
}

test("a standalone ledger codec supplies retained Helper control matching", () => {
  const ledgerOwner = createCodexHelperThreadLedgerOwner({
    executionProfile: input => ({ purpose: input.purpose, model: input.model })
  });
  const owner = createCodexHelperThreadLifecycle({
    providerOwner: { providers: new Map() }, ledgerOwner
  });
  const provider = {};
  const scope = { projectRuntimeRoot: "/runtime", sessionId: "session-1", threadId: "thread-1", provider, workdir: "/source" };
  const record = { ...scope, lifecycle: CODEX_HELPER_THREAD_LIFECYCLES.READY,
    executionProfile: { purpose: "summary", model: "selected-model" } };
  owner.threads.set(owner.key(scope), record);
  assert.equal(owner.threadForOperation({ ...scope,
    executionProfile: { model: "selected-model", purpose: "summary", presentation: "ignored" }
  }), record);
  assert.throws(() => owner.threadForOperation({ ...scope,
    executionProfile: { purpose: "different-task", model: "selected-model" }
  }), { code: "codex_helper_thread_unavailable" });
});

async function withLedger(operation) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-helper-ledger-"));
  try {
    await operation({
      ledger: createCodexHelperThreadLedger({ projectRuntimeRoot: root }),
      root
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

// Records laid down as the ledger stores them, for a test whose subject is reading many: the ledger's own write is
// durable (several fsyncs a record), which made tens of fixture records most of a test's time, past its bound on a
// one-CPU machine.
async function seedRecords(ledger, records) {
  await mkdir(ledger.root, { mode: 0o770, recursive: true });
  return Promise.all(records.map(async (value) => {
    const record = defineCodexHelperThreadRecord(value);
    await writeFile(path.join(ledger.root, `${codexHelperThreadRecordId(record)}.json`),
      `${JSON.stringify(record, null, 2)}\n`, { mode: 0o660 });
    return record;
  }));
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function isolatedLedgerModule(label = "ledger") {
  const moduleUrl = new URL(
    "./fixtures/codexHelperThreadLedger.js",
    import.meta.url
  );
  moduleUrl.searchParams.set("test-instance", `${label}-${crypto.randomUUID()}`);
  return import(moduleUrl.href);
}

test("helper ownership ledger round-trips and enforces revision CAS", async () => {
  await withLedger(async ({ ledger, root }) => {
    const first = ownershipRecord(root);
    await assert.rejects(
      ledger.write(ownershipRecord(root, { revision: 2 })),
      /must start at revision 1/u
    );
    assert.deepEqual(await ledger.write(first), first);
    assert.deepEqual(await ledger.readAll(), {
      failures: [],
      records: [first]
    });

    const second = ownershipRecord(root, {
      createdAt: first.createdAt,
      ownershipId: first.ownershipId,
      revision: 2,
      updatedAt: new Date(Date.parse(first.updatedAt) + 1).toISOString()
    });
    await assert.rejects(
      ledger.write(ownershipRecord(root, {
        createdAt: first.createdAt,
        ownershipId: first.ownershipId,
        revision: 3,
        updatedAt: second.updatedAt
      }), { expected: first }),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    await assert.rejects(
      ledger.write(ownershipRecord(root, {
        createdAt: first.createdAt,
        identity: {
          ...first.identity,
          providerKeyFingerprint: `sha256:${"d".repeat(64)}`
        },
        ownershipId: first.ownershipId,
        revision: 2,
        updatedAt: second.updatedAt
      }), { expected: first }),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    assert.deepEqual(await ledger.write(second, { expected: first }), second);
    await assert.rejects(
      ledger.write(ownershipRecord(root, {
        createdAt: first.createdAt,
        ownershipId: first.ownershipId,
        revision: 3,
        updatedAt: new Date(Date.parse(first.updatedAt) + 2).toISOString()
      }), { expected: first }),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    await assert.rejects(
      ledger.remove(first),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    assert.equal(await ledger.remove(second), true);
    await assert.rejects(
      ledger.remove(second),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
  });
});

test("helper ownership ledger serializes competing creates and updates", async () => {
  await withLedger(async ({ ledger, root }) => {
    const otherLedger = createCodexHelperThreadLedger({ projectRuntimeRoot: root });
    const first = ownershipRecord(root);
    const competing = ownershipRecord(root, { ownershipId: "ownership-2" });
    const creates = await Promise.allSettled([
      ledger.write(first),
      otherLedger.write(competing)
    ]);
    assert.equal(creates.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(creates.filter(({ status }) => status === "rejected").length, 1);
    assert.equal(
      creates.find(({ status }) => status === "rejected").reason.code,
      "vibe64_codex_helper_ledger_conflict"
    );

    const current = (await ledger.readAll()).records[0];
    const update = (suffix) => ownershipRecord(root, {
      createdAt: current.createdAt,
      lifecycle: CODEX_HELPER_THREAD_LIFECYCLES.ACTIVE,
      ownershipId: current.ownershipId,
      revision: 2,
      turnId: `turn-${suffix}`,
      updatedAt: new Date(Date.parse(current.updatedAt) + Number(suffix)).toISOString()
    });
    const updates = await Promise.allSettled([
      ledger.write(update(1), { expected: current }),
      otherLedger.write(update(2), { expected: current })
    ]);
    assert.equal(updates.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(updates.filter(({ status }) => status === "rejected").length, 1);
    assert.equal(
      updates.find(({ status }) => status === "rejected").reason.code,
      "vibe64_codex_helper_ledger_conflict"
    );
  });
});

test("helper ownership ledger never overwrites or removes mismatched durable state", async () => {
  await withLedger(async ({ ledger, root }) => {
    const first = ownershipRecord(root);
    await ledger.write(first);
    const filePath = path.join(ledger.root, `${codexHelperThreadRecordId(first)}.json`);
    const tampered = {
      ...first,
      lifecycle: CODEX_HELPER_THREAD_LIFECYCLES.CLEANUP_REQUIRED
    };
    await writeFile(filePath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
    const second = ownershipRecord(root, {
      createdAt: first.createdAt,
      ownershipId: first.ownershipId,
      revision: 2,
      updatedAt: new Date(Date.parse(first.updatedAt) + 1).toISOString()
    });

    await assert.rejects(
      ledger.write(second, { expected: first }),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    await assert.rejects(
      ledger.remove(first),
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), tampered);
  });
});

test("helper ownership ledger recovers a lock left by a dead process", async () => {
  await withLedger(async ({ ledger, root }) => {
    const record = ownershipRecord(root);
    const locksRoot = path.join(ledger.root, ".locks");
    const lockPath = path.join(locksRoot, "ledger.lock");
    await mkdir(locksRoot, { recursive: true });
    await writeFile(lockPath, `${JSON.stringify({
      createdAt: new Date().toISOString(),
      pid: 2_147_483_647,
      processId: "dead-process",
      token: "dead-lock"
    })}\n`);

    assert.deepEqual(await ledger.write(record), record);
    assert.deepEqual(await readdir(locksRoot), []);
  });
});

test("helper ownership ledger serializes stale-lock recovery across module instances", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-helper-ledger-race-"));
  const staleVerified = deferred();
  const releaseStaleRecovery = deferred();
  const contenderBlocked = deferred();
  const contenderTookLock = deferred();
  let contenderAcquired = false;
  let firstWrite = null;
  let secondWrite = null;
  try {
    const [firstModule, secondModule] = await Promise.all([
      isolatedLedgerModule("stale-recovery-a"),
      isolatedLedgerModule("stale-recovery-b")
    ]);
    const firstLedger = firstModule.createCodexHelperThreadLedger({
      observeLock: async ({ stage }) => {
        if (stage === "stale-verified") {
          staleVerified.resolve();
          await releaseStaleRecovery.promise;
        }
      },
      projectRuntimeRoot: root
    });
    const secondLedger = secondModule.createCodexHelperThreadLedger({
      observeLock: ({ stage }) => {
        if (stage === "host-acquired") {
          contenderAcquired = true;
          contenderTookLock.resolve();
        }
        if (stage === "host-contended") {
          contenderBlocked.resolve();
        }
      },
      projectRuntimeRoot: root
    });
    const locksRoot = path.join(firstLedger.root, ".locks");
    const lockPath = path.join(locksRoot, "ledger.lock");
    await mkdir(locksRoot, { recursive: true });
    await writeFile(lockPath, `${JSON.stringify({
      createdAt: new Date().toISOString(),
      pid: 2_147_483_647,
      processId: "dead-process",
      token: "dead-lock"
    })}\n`);

    const record = ownershipRecord(root);
    firstWrite = firstLedger.write(record);
    // Each write reaches its lock stage after synced writes, whose time is the disk's: wait for the stage itself,
    // or for the write to settle without it, never for a fixed window.
    await Promise.race([
      staleVerified.promise,
      firstWrite.then(
        () => Promise.reject(new Error("First ledger completed before stale-lock verification.")),
        (error) => Promise.reject(error)
      )
    ]);
    secondWrite = secondLedger.write(record);
    await Promise.race([
      contenderBlocked.promise,
      contenderTookLock.promise.then(
        () => Promise.reject(new Error("Competing ledger took the host lock during stale-lock recovery."))
      ),
      secondWrite.then(
        () => Promise.reject(new Error("Competing ledger completed before reaching the host lock.")),
        (error) => Promise.reject(error)
      )
    ]);
    assert.equal(contenderAcquired, false);

    releaseStaleRecovery.resolve();
    assert.deepEqual(await firstWrite, record);
    await assert.rejects(
      secondWrite,
      (error) => error.code === "vibe64_codex_helper_ledger_conflict"
    );
    assert.equal(contenderAcquired, true);
    assert.deepEqual(await readdir(locksRoot), []);
    assert.equal((await readdir(root)).includes("3"), false);
  } finally {
    releaseStaleRecovery.resolve();
    await Promise.allSettled([firstWrite, secondWrite].filter(Boolean));
    await rm(root, { force: true, recursive: true });
  }
});

// The lock waits 5 s before it reports busy. The clock is moved past that wait at the moment the ledger finds the lock
// held, so the refusal is reached without waiting out the real time.
test("helper ownership ledger reports busy once another live owner holds its lock past the wait, and changes nothing", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-helper-ledger-busy-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const busy = { code: "vibe64_codex_helper_ledger_busy", message: "Codex helper ownership is busy in another process." };

  // Another server of this host holds the host lock while it works on the ledger.
  const holding = deferred();
  const releaseHolder = deferred();
  const [holderModule, contenderModule] = await Promise.all([isolatedLedgerModule("busy-holder"), isolatedLedgerModule("busy-contender")]);
  const holder = holderModule.createCodexHelperThreadLedger({ projectRuntimeRoot: root, observeLock: async ({ stage }) => {
    if (stage === "host-acquired") { holding.resolve(); await releaseHolder.promise; }
  } });
  const stages = [];
  const contender = contenderModule.createCodexHelperThreadLedger({ projectRuntimeRoot: root, observeLock: ({ stage }) => {
    stages.push(stage);
    if (stage === "host-contended") t.mock.timers.tick(5000);
  } });
  const held = holder.write(ownershipRecord(root));
  await holding.promise;
  await assert.rejects(contender.write(ownershipRecord(root, { ownershipId: "ownership-2", threadId: "thread-2" })), busy);
  assert.deepEqual(stages, ["host-contended"], "the contender never took the lock");
  releaseHolder.resolve();
  const first = await held;
  assert.deepEqual((await contender.readAll()).records, [first], "only the holder's record is written");

  // A live process's lock file on the ledger itself, beside a free host lock.
  const locksRoot = path.join(holder.root, ".locks");
  const lockPath = path.join(locksRoot, "ledger.lock");
  const owner = `${JSON.stringify({ createdAt: new Date().toISOString(), pid: process.pid, processId: "another-live-server", token: "live-lock" })}\n`;
  await writeFile(lockPath, owner);
  const waiting = createCodexHelperThreadLedger({ projectRuntimeRoot: root, observeLock: ({ stage }) => {
    // The lock's own wait starts once the host lock is taken: the clock moves on just after.
    if (stage === "host-acquired") setImmediate(() => t.mock.timers.tick(5000));
  } });
  await assert.rejects(waiting.remove(first), busy);
  assert.equal(await readFile(lockPath, "utf8"), owner, "a live owner's lock is never taken or removed");
  assert.deepEqual(await readdir(locksRoot), ["ledger.lock"], "the waiting ledger leaves no candidate lock behind");
  assert.deepEqual((await waiting.readAll()).records, [first], "the record it could not lock is kept");
});

test("helper ownership ledger preserves malformed and oversized state as blockers", async () => {
  await withLedger(async ({ ledger, root }) => {
    const record = ownershipRecord(root);
    await ledger.write(record);
    const recordPath = path.join(ledger.root, `${codexHelperThreadRecordId(record)}.json`);
    await writeFile(recordPath, "x".repeat((64 * 1024) + 1));

    const listed = await ledger.readAll();
    assert.equal(listed.records.length, 0);
    assert.equal(listed.failures.length, 1);
    assert.match(listed.failures[0].error, /exceeds 65536 bytes/u);
    assert.equal((await readFile(recordPath, "utf8")).length, (64 * 1024) + 1);

    const lockPath = path.join(
      ledger.root,
      ".locks",
      "ledger.lock"
    );
    await writeFile(lockPath, "not-json");
    await assert.rejects(
      ledger.write(ownershipRecord(root, { ownershipId: "ownership-2" })),
      /lock cannot be verified/u
    );
    assert.equal(await readFile(lockPath, "utf8"), "not-json");
  });
});

test("helper ownership records reject relative, non-normalized, and unbounded identity", async () => {
  await withLedger(async ({ root }) => {
    const valid = ownershipRecord(root);
    assert.throws(
      () => defineCodexHelperThreadRecord({ ...valid, workdir: "relative/source" }),
      /normalized absolute path/u
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        projectContextRoot: `${root}/authority/../authority`
      }),
      /normalized absolute path/u
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        identity: {
          ...valid.identity,
          runtime: {
            ...valid.identity.runtime,
            endpoint: "x".repeat(8193)
          }
        }
      }),
      /exceeds 8192 characters/u
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        identity: {
          ...valid.identity,
          providerKeyFingerprint: "not-a-fingerprint"
        }
      }),
      /must be a SHA-256 signature/u
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        identity: {
          ...valid.identity,
          runtime: {
            ...valid.identity.runtime,
            executionMode: "unsupported"
          }
        }
      }),
      /managed Codex app-server/u
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        identity: {
          ...valid.identity,
          runtime: {
            ...valid.identity.runtime,
            authStateSignature: "credential-shaped-state"
          }
        }
      }),
      /versioned state signature/u
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        identity: {
          ...valid.identity,
          runtime: {
            ...valid.identity.runtime,
            endpoint: "https://example.invalid/codex"
          }
        }
      }),
      /managed Codex app-server/u
    );
    assert.doesNotThrow(
      () => defineCodexHelperThreadRecord({
        ...valid,
        identity: {
          ...valid.identity,
          runtime: {
            ...valid.identity.runtime,
            toolHomeSource: path.join(root, "credential-home")
          }
        }
      })
    );
    assert.throws(
      () => defineCodexHelperThreadRecord({
        ...valid,
        updatedAt: new Date(Date.parse(valid.createdAt) - 1000).toISOString()
      }),
      /cannot precede createdAt/u
    );
  });
});

test("helper ownership ledger bounds record inventory before parsing it", async () => {
  await withLedger(async ({ ledger, root }) => {
    await mkdir(ledger.root, { recursive: true });
    await Promise.all(Array.from({ length: 1024 }, (_, index) => {
      return writeFile(path.join(ledger.root, `${String(index).padStart(4, "0")}.json`), "{}");
    }));
    await assert.rejects(
      ledger.write(ownershipRecord(root)),
      /cannot exceed 1024 records/u
    );
    await writeFile(path.join(ledger.root, "overflow.json"), "{}");
    const listed = await ledger.readAll();
    assert.equal(listed.records.length, 0);
    assert.equal(listed.failures.length, 1);
    assert.match(listed.failures[0].error, /exceeds 1024 records/u);
  });
});

// A lifecycle over the real ledger whose project ledgers count their whole-ledger reads.
function countingLifecycle(providerOwner = { providers: new Map() }) {
  const ledgerOwner = createCodexHelperThreadLedgerOwner({
    executionProfile: (value) => structuredClone(value),
    errorPrefix: "vibe64_codex_helper_"
  });
  const counted = { readAll: 0 };
  const lifecycle = createCodexHelperThreadLifecycle({
    providerOwner,
    ledgerOwner: { ...ledgerOwner, createCodexHelperThreadLedger(options) {
      const ledger = ledgerOwner.createCodexHelperThreadLedger(options);
      return { ...ledger, async readAll() { counted.readAll += 1; return ledger.readAll(); } };
    } },
    applicationName: "Vibe64",
    errorPrefix: "vibe64_"
  });
  return { counted, lifecycle };
}

test("an ordinary conversation refuses a thread its project's helper ledger owns", async () => {
  await withLedger(async ({ ledger, root }) => {
    await ledger.write(ownershipRecord(root));
    const { lifecycle } = countingLifecycle();
    await assert.rejects(lifecycle.assertOrdinaryThreadAvailable(root, "thread-1"),
      { code: "vibe64_codex_helper_thread_unavailable" });
    await lifecycle.assertOrdinaryThreadAvailable(root, "ordinary-thread");
  });
});

test("an ordinary conversation is refused while its project's helper ledger cannot be read in full", async () => {
  await withLedger(async ({ ledger, root }) => {
    await ledger.write(ownershipRecord(root));
    // A record file that is not JSON could be the helper record of the thread asked for.
    await writeFile(path.join(ledger.root, `${"f".repeat(64)}.json`), "not-json");
    const { lifecycle } = countingLifecycle();
    await assert.rejects(lifecycle.assertOrdinaryThreadAvailable(root, "ordinary-thread"), (error) => {
      assert.equal(error.code, "vibe64_codex_helper_ownership_blocked");
      assert.equal(error.details.failed.length, 1);
      return true;
    });
  });
});

test("repeated ordinary conversation requests read an unchanged helper ledger once, and see a later helper record", async () => {
  await withLedger(async ({ ledger, root }) => {
    await seedRecords(ledger, Array.from({ length: 40 }, (_, index) => ownershipRecord(root, { threadId: `helper-${index}` })));
    // The ledger last changed a minute ago.
    const settled = new Date(Date.now() - 60_000);
    await utimes(ledger.root, settled, settled);
    const { counted, lifecycle } = countingLifecycle();
    for (let request = 0; request < 10; request += 1) {
      await lifecycle.assertOrdinaryThreadAvailable(root, `ordinary-${request}`);
    }
    await assert.rejects(lifecycle.assertOrdinaryThreadAvailable(root, "helper-7"),
      { code: "vibe64_codex_helper_thread_unavailable" });
    assert.equal(counted.readAll, 1, `11 requests read the whole ledger ${counted.readAll} times`);

    // A helper record written since, here or by another server, is seen at once.
    await ledger.write(ownershipRecord(root, { threadId: "helper-new" }));
    await assert.rejects(lifecycle.assertOrdinaryThreadAvailable(root, "helper-new"),
      { code: "vibe64_codex_helper_thread_unavailable" });
  });
});

test("restoring a project's helper threads reads the whole ledger once, not once per record", async () => {
  await withLedger(async ({ ledger, root }) => {
    const providerKey = "codex-helper:provider-key";
    const fingerprint = `sha256:${crypto.createHash("sha256").update(providerKey).digest("hex")}`;
    const records = await seedRecords(ledger, Array.from({ length: 30 }, (_, index) => {
      const record = ownershipRecord(root, { threadId: `helper-${index}` });
      return { ...record, identity: { ...record.identity, providerKeyFingerprint: fingerprint } };
    }));
    await mkdir(records[0].identity.runtime.runtimeDir, { recursive: true });
    const provider = {
      async currentRuntimeInfo() { return records[0].identity.runtime; },
      currentServerInfo() { return records[0].identity.server; },
      async ensureAvailable() {}
    };
    const { counted, lifecycle } = countingLifecycle({
      providers: new Map([[providerKey, provider]]),
      async acquireRuntime({ operation }) { return operation(); }
    });

    const restored = await lifecycle.restoreThreads(root, {
      async prepareRecord(_record, recordLedger) {
        return { ledger: recordLedger, prepareProvider: async () => ({ providerKey, providerOptions: {} }) };
      },
      async publish() {}
    });

    assert.deepEqual(restored.failed, []);
    assert.equal(restored.recordCount, 30);
    assert.equal(lifecycle.records({ provider }).length, 30, "every record was restored");
    assert.equal(counted.readAll, 1, `restoring 30 records read the whole ledger ${counted.readAll} times`);
  });
});

test("restoring a helper thread is refused when its own record cannot be read again", async () => {
  await withLedger(async ({ ledger, root }) => {
    const providerKey = "codex-helper:provider-key";
    const fingerprint = `sha256:${crypto.createHash("sha256").update(providerKey).digest("hex")}`;
    const base = ownershipRecord(root);
    const record = await ledger.write({ ...base, identity: { ...base.identity, providerKeyFingerprint: fingerprint } });
    await mkdir(record.identity.runtime.runtimeDir, { recursive: true });
    const recordPath = path.join(ledger.root, `${codexHelperThreadRecordId(record)}.json`);
    const provider = {
      async currentRuntimeInfo() { return record.identity.runtime; },
      currentServerInfo() { return record.identity.server; },
      // The record becomes unreadable after it was listed.
      async ensureAvailable() { await writeFile(recordPath, "not-json"); }
    };
    const { lifecycle } = countingLifecycle({
      providers: new Map([[providerKey, provider]]),
      async acquireRuntime({ operation }) { return operation(); }
    });
    const restored = await lifecycle.restoreThreads(root, {
      async prepareRecord(_record, recordLedger) {
        return { ledger: recordLedger, prepareProvider: async () => ({ providerKey, providerOptions: {} }) };
      },
      async publish() {}
    });
    assert.deepEqual(restored.failed.map((failure) => failure.code), ["vibe64_codex_helper_ownership_blocked"]);
    assert.equal(lifecycle.records({ provider }).length, 0);
  });
});

const blocked = "vibe64_codex_helper_ownership_blocked";

test("a helper record made under another provider key is retired once its old runtime's stop is verified, and refused on an account change or an unverified stop", async () => {
  await withLedger(async ({ ledger, root }) => {
    // The record's provider key fingerprint is not the one the application prepares now.
    const record = await ledger.write(ownershipRecord(root));
    await mkdir(record.identity.runtime.runtimeDir, { recursive: true });
    const calls = [];
    let runtime = record.identity.runtime;
    let stopped = null;
    const { lifecycle } = countingLifecycle({
      providers: new Map(),
      createNativeProvider(options) {
        assert.equal(options.runtimeDir, record.identity.runtime.runtimeDir, "the old runtime is the one inspected");
        return { currentRuntimeInfo: async () => runtime, async stopRuntime(input) { calls.push(["stop", input]); return stopped; },
          close() { calls.push(["close"]); } };
      }
    });
    const restore = (durable) => lifecycle.restoreThread(durable, { ledger,
      prepareProvider: async () => ({ providerKey: "codex-helper:another-key", providerOptions: { codexCommand: "codex" } }) });
    const stored = async () => (await ledger.readAll()).records.map((saved) => saved.threadId);

    runtime = { ...record.identity.runtime, accountIdentitySignature: `sha256:${"f".repeat(64)}` };
    await assert.rejects(restore(record), { code: blocked, message: "Reconnect the original Codex account to resume or delete this helper thread.",
      messageCode: "assistant.codex.helperThreadReconnectAccount", retryable: false });
    assert.deepEqual(calls, [["close"]], "another account's runtime is not stopped");
    assert.deepEqual(await stored(), ["thread-1"]);

    runtime = record.identity.runtime;
    stopped = { stopped: false };
    calls.length = 0;
    await assert.rejects(restore(record), { code: blocked,
      message: "The earlier Codex runtime could not be verified as retired; its cleanup record has been preserved." });
    assert.deepEqual(calls, [["stop", {}], ["close"]]);
    assert.deepEqual(await stored(), ["thread-1"]);

    stopped = { stopped: true };
    assert.deepEqual(await restore(record), { record: null, retiredThreadId: "thread-1" });
    assert.deepEqual(await stored(), [], "a verified stop retires the record");

    // A record that only waits for cleanup is retired even under another account, once that account's runtime gives way.
    const cleanup = await ledger.write(ownershipRecord(root, { ownershipId: "ownership-2", threadId: "thread-2",
      lifecycle: CODEX_HELPER_THREAD_LIFECYCLES.CLEANUP_REQUIRED }));
    runtime = { ...record.identity.runtime, accountIdentitySignature: `sha256:${"f".repeat(64)}` };
    stopped = { ownershipSuperseded: true };
    calls.length = 0;
    assert.deepEqual(await restore(cleanup), { record: null, retiredThreadId: "thread-2" });
    assert.deepEqual(calls, [["stop", { expectedAccountIdentitySignature: record.identity.runtime.accountIdentitySignature }], ["close"]]);
    assert.deepEqual(await stored(), []);
  });
});

test("restoring a helper record refuses a runtime or server whose identity is not the one the record owns", async () => {
  await withLedger(async ({ ledger, root }) => {
    const providerKey = "codex-helper:provider-key";
    const fingerprint = `sha256:${crypto.createHash("sha256").update(providerKey).digest("hex")}`;
    const base = ownershipRecord(root);
    const record = await ledger.write({ ...base, identity: { ...base.identity, providerKeyFingerprint: fingerprint } });
    await mkdir(record.identity.runtime.runtimeDir, { recursive: true });
    let runtime;
    let server = record.identity.server;
    const provider = { currentRuntimeInfo: async () => runtime, currentServerInfo: () => server, async ensureAvailable() {} };
    const { lifecycle } = countingLifecycle({ providers: new Map([[providerKey, provider]]), async acquireRuntime({ operation }) { return operation(); } });
    const restore = () => lifecycle.restoreThread(record, { ledger, prepareProvider: async () => ({ providerKey, providerOptions: {} }) });
    const runtimeMismatch = "The current Codex runtime/auth identity does not match persisted helper ownership.";

    runtime = { ...record.identity.runtime, accountIdentitySignature: `sha256:${"f".repeat(64)}` };
    await assert.rejects(restore(), { code: blocked, message: runtimeMismatch, details: { retryable: false, sessionId: "session-1", threadId: "thread-1" } },
      "another account cannot be retried into");
    runtime = { ...record.identity.runtime, runtimesHash: "f".repeat(12) };
    await assert.rejects(restore(), { code: blocked, message: runtimeMismatch, details: { retryable: true, sessionId: "session-1", threadId: "thread-1" } },
      "the same account with other runtimes may match again");
    runtime = record.identity.runtime;
    server = { userAgent: "vibe64/0.150.0 (another server)" };
    await assert.rejects(restore(), { code: blocked, message: "The connected Codex server identity does not match persisted helper ownership." });
    assert.equal(lifecycle.records({ provider }).length, 0);
    assert.equal((await ledger.readAll()).records.length, 1, "a refused restore keeps the record");
  });
});

test("reconciling a session's helper runtime deletes threads no record owns and retires records whose thread is gone", async () => {
  await withLedger(async ({ ledger, root }) => {
    const providerKey = "codex-helper:provider-key";
    const fingerprint = `sha256:${crypto.createHash("sha256").update(providerKey).digest("hex")}`;
    const owned = (threadId, sessionId = "session-1") => {
      const base = ownershipRecord(root, { ownershipId: `ownership-${threadId}`, threadId, sessionId });
      return ledger.write({ ...base, identity: { ...base.identity, providerKeyFingerprint: fingerprint } });
    };
    const kept = await owned("thread-1");
    await owned("thread-2");
    await owned("thread-other", "session-2");
    await mkdir(kept.identity.runtime.runtimeDir, { recursive: true });
    const deleted = [];
    let inventory = { threadIds: ["thread-1", "unowned-a", " ", "unowned-b"] };
    let deletion = {};
    const provider = {
      currentRuntimeInfo: async () => kept.identity.runtime, currentServerInfo: () => kept.identity.server, async ensureAvailable() {},
      listHelperThreads: async () => inventory,
      async deleteThread(threadId) { deleted.push(threadId); return deletion; }
    };
    const { lifecycle } = countingLifecycle({ providers: new Map([[providerKey, provider]]), async acquireRuntime({ operation }) { return operation(); } });
    const restored = await lifecycle.restoreThreads(root, { sessionId: "session-1", async publish() {},
      async prepareRecord(_record, recordLedger) { return { ledger: recordLedger, prepareProvider: async () => ({ providerKey, providerOptions: {} }) }; } });
    assert.deepEqual([restored.failed, restored.recordCount], [[], 2]);
    const reconcile = (sessionId = "session-1", prepared = { providerKey, providerOptions: { runtimeDir: kept.identity.runtime.runtimeDir } }) =>
      lifecycle.reconcileRuntimeUnlocked({ sessionId, projectRuntimeRoot: root, prepareProvider: async () => prepared });

    assert.deepEqual(await reconcile(), { deletedThreadIds: ["unowned-a", "unowned-b"], ok: true, ownedThreadIds: ["thread-1"], providerKey,
      retiredMissingThreadIds: ["thread-2"], status: "reconciled" });
    assert.deepEqual(deleted, ["unowned-a", "unowned-b"]);
    assert.deepEqual((await ledger.readAll()).records.map((record) => record.threadId).sort(), ["thread-1", "thread-other"]);

    inventory = { threadIds: ["thread-1", "unowned-c"] };
    deletion = null;
    await assert.rejects(reconcile(), { code: blocked, message: "Codex did not confirm deletion of an unowned helper thread.",
      details: { sessionId: "session-1", threadId: "unowned-c", retryable: true } });
    inventory = { data: [] };
    await assert.rejects(reconcile(), { code: blocked, message: "The Codex helper provider returned an invalid thread inventory." });

    // A session with no records and no runtime of its own has nothing to reconcile.
    const absent = { providerKey: "codex-helper:absent", providerOptions: { runtimeDir: path.join(root, "never-started") } };
    assert.deepEqual(await reconcile("session-9", absent), { deletedThreadIds: [], ok: true, ownedThreadIds: [], providerKey: "codex-helper:absent",
      retiredMissingThreadIds: [], status: "runtimeAbsent" });

    await writeFile(path.join(ledger.root, `${"f".repeat(64)}.json`), "not-json");
    await assert.rejects(reconcile(), { code: blocked, message: "Vibe64 cannot inventory helper threads while durable ownership is malformed." });
  });
});

// A helper thread this lifecycle owns, saved in its project's ledger, over a provider that deletes as told.
async function ownedHelperThread(root, { turnId = "", deletion = async () => ({}), interrupts = true } = {}) {
  const { lifecycle } = countingLifecycle();
  const deletions = [];
  const provider = {
    async deleteThread(threadId) { deletions.push(threadId); return deletion(threadId); },
    ...(interrupts ? { async interruptTurn() {} } : {})
  };
  const ledger = lifecycle.ledger(root);
  // A helper with a running turn is active; one without is ready.
  const durable = await ledger.write(ownershipRecord(root, turnId ? { turnId, lifecycle: CODEX_HELPER_THREAD_LIFECYCLES.ACTIVE } : {}));
  lifecycle.attach({ durable, ledger, provider });
  return { lifecycle, provider, ledger, deletions };
}

const cleanupFailed = (details) => ({ status: 503, code: "vibe64_codex_helper_thread_cleanup_failed", retryable: true,
  message: "Vibe64 could not retire a low-cost assistant thread. Retry cleanup before shutting down its Codex provider.",
  details: { retryable: true, sessionId: "session-1", threadId: "thread-1", turnId: "", ...details } });

test("retiring a helper thread whose runtime is gone forgets it without asking Codex", async () => {
  await withLedger(async ({ root }) => {
    const { lifecycle, provider, ledger, deletions } = await ownedHelperThread(root);
    const [record] = lifecycle.records({ provider });
    assert.deepEqual(await lifecycle.retire(record), { deleted: false, ok: true, status: "runtimeAbsent", threadId: "thread-1", turnId: "" });
    assert.deepEqual(deletions, []);
    assert.deepEqual(lifecycle.records({ provider }), []);
    assert.deepEqual((await ledger.readAll()).records, []);
    lifecycle.assertProviderReleased(provider);
  });
});

test("a helper thread Codex cannot delete stays owned for cleanup, and its provider cannot close", async () => {
  await withLedger(async ({ root }) => {
    await mkdir(path.join(root, "codex-runtime"));
    const { lifecycle, provider, ledger } = await ownedHelperThread(root, { deletion: async () => { throw new Error("The Codex socket closed."); } });
    await assert.rejects(lifecycle.retire(lifecycle.records({ provider })[0]), cleanupFailed({ cleanupError: "The Codex socket closed." }));
    assert.deepEqual((await ledger.readAll()).records.map(record => record.lifecycle), [CODEX_HELPER_THREAD_LIFECYCLES.CLEANUP_REQUIRED]);
    await assert.rejects(lifecycle.retireProvider(provider), { status: 503, code: "vibe64_codex_helper_thread_cleanup_failed", retryable: true,
      message: "Vibe64 could not retire every low-cost assistant thread. Retry cleanup before shutting down Codex.",
      details: { retryable: true, failed: [{ code: "vibe64_codex_helper_thread_cleanup_failed",
        error: "Vibe64 could not retire a low-cost assistant thread. Retry cleanup before shutting down its Codex provider.",
        retryable: true, sessionId: "session-1", threadId: "thread-1", turnId: "" }] } });
    assert.throws(() => lifecycle.assertProviderReleased(provider),
      { message: "Codex provider cannot close while it still owns low-cost assistant threads." });
  });
  await withLedger(async ({ root }) => {
    await mkdir(path.join(root, "codex-runtime"));
    // A provider that can neither interrupt the helper's turn nor delete its thread.
    const { lifecycle, provider } = await ownedHelperThread(root, { turnId: "turn-1", interrupts: false });
    delete provider.deleteThread;
    await assert.rejects(lifecycle.retire(lifecycle.records({ provider })[0]), cleanupFailed({ turnId: "turn-1",
      cleanupError: "Codex provider cannot delete a helper thread.", interruptError: "Codex provider cannot interrupt an active helper turn." }));
  });
});

test("a provider's failed retirement is reconciled by its stop: a removed runtime retries, a preserved one keeps the cleanup records", async () => {
  for (const stop of ["runtimeDirRemoved", "runtimeDirPreserved", "exitUnverified", "stopRejected"]) {
    await withLedger(async ({ root }) => {
      const runtimeDir = path.join(root, "codex-runtime");
      await mkdir(runtimeDir);
      const { lifecycle, provider, ledger, deletions } = await ownedHelperThread(root, {
        deletion: async () => { throw new Error("The Codex socket closed."); } });
      const [retired] = await Promise.allSettled([lifecycle.retireProvider(provider)]);
      assert.equal(retired.status, "rejected");
      // Stopping the provider's process: it removed the isolated runtime, or kept its shared history.
      if (stop === "runtimeDirRemoved") await rm(runtimeDir, { recursive: true });
      const stopped = stop === "stopRejected" ? { status: "rejected", reason: new Error("The Codex process did not stop.") }
        : { status: "fulfilled", value: stop === "runtimeDirRemoved" ? { runtimeDirRemoved: true }
          : { processExitVerified: stop === "runtimeDirPreserved", runtimeDirPreserved: true } };
      const reconciled = await lifecycle.reconcileProviderRetirement({ provider, retired, stopped });
      if (stop === "runtimeDirRemoved") {
        assert.deepEqual(reconciled, { pendingThreadCleanup: [], retired: { status: "fulfilled", value: { failed: [], ok: true, owned: 1,
          results: [{ deleted: false, ok: true, status: "runtimeAbsent", threadId: "thread-1", turnId: "" }] } } });
        assert.deepEqual((await ledger.readAll()).records, [], "The absent runtime's record is removed");
        assert.equal(deletions.length, 1, "Codex is not asked again for a runtime that is gone");
        lifecycle.assertProviderReleased(provider);
      } else if (stop === "runtimeDirPreserved") {
        assert.deepEqual(reconciled, { retired: { status: "fulfilled" }, pendingThreadCleanup: retired.reason.details.failed });
        assert.equal(reconciled.pendingThreadCleanup.length, 1);
        assert.deepEqual((await ledger.readAll()).records.map(record => [record.threadId, record.lifecycle]),
          [["thread-1", CODEX_HELPER_THREAD_LIFECYCLES.CLEANUP_REQUIRED]], "The durable cleanup record waits for the next connection");
        lifecycle.assertProviderReleased(provider);
      } else {
        assert.deepEqual(reconciled, { retired, pendingThreadCleanup: [] }, stop);
        assert.throws(() => lifecycle.assertProviderReleased(provider), { message: "Codex provider cannot close while it still owns low-cost assistant threads." });
      }
    });
  }
});
