import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_APP_SERVER_ENDPOINT_STATUS, CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_PROVIDER_ID, codexAppServerMetadataPath, writeCodexAppServerMetadata } from "../src/server/conversation/codexProcess.js";
import { createCodexAppServerRuntimeStop } from "../src/server/conversation/codexRuntimeStop.js";

async function runtimeDir(t) {
  const root = await mkdtemp(join(tmpdir(), "jskit-codex-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "codex-app-server");
  await mkdir(dir);
  return dir;
}

/**
 * A runtime stop whose execution host refuses every stop and on whose runtime sockets nothing answers, with
 * `startedRuntimes` as the app-servers this process started.
 */
function runtimeStop(startedRuntimes = new Map()) {
  return createCodexAppServerRuntimeStop({
    execution: { stop: () => assert.fail("no recorded execution is stopped") },
    endpointStatus: async () => ({ status: CODEX_APP_SERVER_ENDPOINT_STATUS.MISSING }),
    runtimeQueue: (runtimeDir, operation) => operation(),
    startedRuntimes
  });
}

test("a stop for another account's runtime reports its ownership superseded and leaves the runtime running", async (t) => {
  const dir = await runtimeDir(t);
  await writeCodexAppServerMetadata(dir, {
    schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, provider: CODEX_APP_SERVER_PROVIDER_ID, pid: 4242, runtimeDir: dir,
    runtimeToken: "11111111-1111-4111-8111-111111111111",
    processState: "running", executionId: "execution-1",
    accountIdentitySignature: `sha256:${"b".repeat(64)}`
  });
  assert.deepEqual(await runtimeStop().stopRuntime({ runtimeDir: dir, expectedAccountIdentitySignature: `sha256:${"a".repeat(64)}` }), {
    ownershipSuperseded: true, processExitVerified: false, runtimeDirRemoved: false, stopped: false
  });
  assert.equal((await stat(codexAppServerMetadataPath(dir))).isFile(), true, "the successor's runtime.json stays");
});

test("a runtime already recorded as stopped with its exit verified stops verified, with nothing checked again", async (t) => {
  const dir = await runtimeDir(t);
  await writeCodexAppServerMetadata(dir, {
    schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, provider: CODEX_APP_SERVER_PROVIDER_ID, pid: 4242, runtimeDir: dir,
    runtimeToken: "11111111-1111-4111-8111-111111111111",
    processState: "stopped", processExitVerifiedAt: "2026-12-01T09:00:00.000Z", executionId: "execution-1"
  });
  // Its execution host refuses every stop: the recorded proof is the answer.
  const stopped = await runtimeStop().stopRuntime({ runtimeDir: dir });
  assert.equal(stopped.processExitVerified, true);
  assert.equal(stopped.runtimeDirRemoved, true);
  assert.equal(await stat(dir).then(() => true, () => false), false, "the stopped runtime's directory is removed");
});

test("a stop with no runtime.json is verified only while this process has started nothing in its directory", async (t) => {
  const dir = await runtimeDir(t);
  assert.deepEqual(await runtimeStop().stopRuntime({ runtimeDir: dir }), {
    processExitVerified: true, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: false
  });
  const started = runtimeStop(new Map([[dir, "11111111-1111-4111-8111-111111111111"]]));
  assert.deepEqual(await started.stopRuntime({ runtimeDir: dir }), {
    processExitVerified: false, runtimeDirPreserved: false, runtimeDirRemoved: false, stopped: false
  }, "an app-server this process started whose runtime.json is gone is not proved stopped");
});
