import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { exerciseAppSessions, exerciseRefreshRace } from "../test-support/appSessionScenario.js";
import { localServiceOptions } from "../test-support/localService.js";

test("an app's session: tokens in the body, the access token in a header, rotating refresh, reuse revokes (file backend)", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-app-sessions-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const backend = createLocalFileBackend({ storeDir });
  await exerciseAppSessions({ service: createLocalAuthService({ ...localServiceOptions(), backend }) });
});

test("two refreshes racing with one refresh token: the loser is refused and the session ends (file backend)", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-refresh-race-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  await exerciseRefreshRace({
    backend: createLocalFileBackend({ storeDir }),
    createService: (backend) => createLocalAuthService({ ...localServiceOptions(), backend })
  });
});
