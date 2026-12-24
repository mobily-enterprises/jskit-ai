import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { newConfirmationCode } from "../src/server/lib/registrationReferences.js";
import { localServiceOptions } from "../test-support/localService.js";
import {
  exerciseConfirmationCode,
  exerciseConfirmationCodeAddressLimit,
  recordingConfirmationSender
} from "../test-support/confirmationCodeScenario.js";

async function startService(t, recorder = recordingConfirmationSender()) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-confirmation-code-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  // "" leaves AUTH_LOCAL_EMAIL_CONFIRMATION unset: confirmation on, its default.
  const options = localServiceOptions({ env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } });
  const service = createLocalAuthService({ ...options, confirmationSender: recorder.sender, backend: createLocalFileBackend({ storeDir }) });
  return { service, storeDir, recorder };
}

test("a registration confirms with the 8-character code its email carries, from the browser that registered it (file backend)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-06T10:00:00.000Z") });
  const { service, storeDir, recorder } = await startService(t);
  await exerciseConfirmationCode(t, service, recorder, () =>
    fs.readFile(path.join(storeDir, "registrations.passwd"), "utf8").catch(() => ""));
});

test("codes tried from one network address are limited, right and wrong ones for real registrations included, for a quarter of an hour (file backend)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-06T10:00:00.000Z") });
  const { service } = await startService(t);
  await exerciseConfirmationCodeAddressLimit(t, service);
});

test("each confirmation code is eight characters drawn from the whole alphabet", () => {
  const codes = Array.from({ length: 500 }, () => newConfirmationCode());
  for (const code of codes) assert.match(code, /^[0-9A-HJKMNP-TV-Z]{8}$/u);
  // 4,000 draws: every one of the 32 characters turns up, and the codes differ.
  assert.equal(new Set(codes.join("")).size, 32);
  assert.ok(new Set(codes).size > 490);
});
