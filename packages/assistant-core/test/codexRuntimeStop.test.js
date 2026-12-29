import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROVIDER_ID, codexAppServerMetadataPath, writeCodexAppServerMetadata } from "../src/server/conversation/codexProcess.js";
import { createCodexAppServerRuntimeStop } from "../src/server/conversation/codexRuntimeStop.js";

async function runtimeDir(t) {
  const root = await mkdtemp(join(tmpdir(), "jskit-codex-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "codex-app-server");
  await mkdir(dir);
  return dir;
}

/** A runtime stop whose execution host answers stopOwned with `owned`; nothing else may be asked of it. */
function runtimeStop(owned, startedRuntimes = new Map()) {
  const ownerStops = [];
  const stop = createCodexAppServerRuntimeStop({
    execution: {
      async stopOwned(owner, options) { ownerStops.push({ owner, options }); return owned; },
      stop: () => assert.fail("no recorded execution is stopped")
    },
    codexProcessIdentity: {
      isValid: () => true,
      stop: () => assert.fail("no process group is stopped"),
      inspect: () => assert.fail("no process is inspected"),
      normalizeInspection: (inspection) => inspection
    },
    errorPrefix: "",
    runtimeQueue: (runtimeDir, operation) => operation(),
    startedRuntimes
  });
  return { stop, ownerStops };
}

test("a changeover with no runtime.json proves exit only through the owner's emptied execution scope", async (t) => {
  const dir = await runtimeDir(t);
  const drained = runtimeStop({ supported: true, ok: true, scopeEmpty: true, closed: 2 });
  assert.deepEqual(await drained.stop.stopRuntime({ runtimeDir: dir, verifyOwnerScope: true, ownerId: "owner-7" }), {
    processExitVerified: true, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: true
  });
  assert.deepEqual(drained.ownerStops, [{
    owner: { kind: "assistant", operationId: "codex-app-server", ownerId: "owner-7" },
    options: { reason: "codex-app-server-changeover" }
  }]);
  assert.deepEqual(await runtimeStop({ supported: true, ok: true, scopeEmpty: true, closed: 0 }).stop
    .stopRuntime({ runtimeDir: dir, verifyOwnerScope: true }), {
    processExitVerified: true, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: false
  }, "an already empty scope proves exit but stopped nothing");
  for (const owned of [{ supported: true, ok: true, scopeEmpty: false, closed: 1 }, { supported: false, ok: true, scopeEmpty: true }]) {
    assert.equal((await runtimeStop(owned).stop.stopRuntime({ runtimeDir: dir, verifyOwnerScope: true })).processExitVerified, false,
      JSON.stringify(owned));
  }
  const unasked = runtimeStop(null);
  assert.deepEqual(await unasked.stop.stopRuntime({ runtimeDir: dir }), {
    processExitVerified: false, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: false
  }, "a missing file alone is never proof of exit");
  await unasked.stop.stopRuntime({ runtimeDir: dir, verifyOwnerScope: true, expectedAccountIdentitySignature: `sha256:${"a".repeat(64)}` });
  assert.deepEqual(unasked.ownerStops, [], "account-specific cleanup never drains the whole owner scope");
});

test("a stop for another account's runtime reports its ownership superseded and leaves the runtime running", async (t) => {
  const dir = await runtimeDir(t);
  await writeCodexAppServerMetadata(dir, {
    schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, provider: CODEX_APP_SERVER_PROVIDER_ID, pid: 4242, runtimeDir: dir,
    processIdentity: { version: 1, platform: "linux-proc", commandHash: "0123456789ab", runtimeToken: "11111111-1111-4111-8111-111111111111", startTimeTicks: "1" },
    processState: "running", executionId: "execution-1",
    accountIdentitySignature: `sha256:${"b".repeat(64)}`
  });
  const { stop, ownerStops } = runtimeStop(null);
  assert.deepEqual(await stop.stopRuntime({ runtimeDir: dir, expectedAccountIdentitySignature: `sha256:${"a".repeat(64)}` }), {
    ownershipSuperseded: true, processExitVerified: false, runtimeDirRemoved: false, stopped: false
  });
  assert.deepEqual(ownerStops, []);
  assert.equal((await stat(codexAppServerMetadataPath(dir))).isFile(), true, "the successor's runtime.json stays");
});

test("a runtime already recorded as stopped with its exit verified stops verified, with nothing checked again", async (t) => {
  const dir = await runtimeDir(t);
  await writeCodexAppServerMetadata(dir, {
    schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, provider: CODEX_APP_SERVER_PROVIDER_ID, pid: 4242, runtimeDir: dir,
    processIdentity: { version: 1, platform: "linux-proc", commandHash: "0123456789ab", runtimeToken: "11111111-1111-4111-8111-111111111111", startTimeTicks: "1" },
    processState: "stopped", processExitVerifiedAt: "2026-12-01T09:00:00.000Z", executionId: "execution-1"
  });
  // Its execution host and process identity refuse every question: the recorded proof is the answer.
  const { stop, ownerStops } = runtimeStop(null);
  const stopped = await stop.stopRuntime({ runtimeDir: dir });
  assert.equal(stopped.processExitVerified, true);
  assert.equal(stopped.runtimeDirRemoved, true);
  assert.deepEqual(ownerStops, []);
  assert.equal(await stat(dir).then(() => true, () => false), false, "the stopped runtime's directory is removed");
});

test("a stop with no runtime.json is verified only while this process has started nothing in its directory", async (t) => {
  const dir = await runtimeDir(t);
  assert.deepEqual(await runtimeStop(null).stop.stopRuntime({ runtimeDir: dir }), {
    processExitVerified: true, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: false
  });
  const started = runtimeStop(null, new Map([[dir, "11111111-1111-4111-8111-111111111111"]]));
  assert.deepEqual(await started.stop.stopRuntime({ runtimeDir: dir }), {
    processExitVerified: false, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: false
  }, "an app-server this process started whose runtime.json is gone is not proved stopped");
});
