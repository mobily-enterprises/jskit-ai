import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";
import { testCredentials } from "./support/credentials.js";

// web-push is loaded at the first web push send, never as the server starts: loading it added 110–130 ms to every
// start of an app that may never send one. A fresh process imports the push service and senders, then sends once,
// noting each time whether web-push has been resolved.
const SCRIPT = `
import { registerHooks } from "node:module";
let loaded = false;
registerHooks({ resolve(specifier, context, next) { if (specifier === "web-push") loaded = true; return next(specifier, context); } });
await import(new URL("../src/server/pushService.js", process.env.TEST_BASE).href);
const { createPushSenders } = await import(new URL("../src/server/pushSenders.js", process.env.TEST_BASE).href);
const { createWebPushSender } = await import(new URL("../src/server/senders/webPush.js", process.env.TEST_BASE).href);
const atStart = loaded;
const sender = createWebPushSender({ vapid: JSON.parse(process.env.TEST_VAPID), now: Date.now, fetchImpl: async () => new Response(null, { status: 201 }) });
const outcome = await sender.send({ token: "https://fcm.googleapis.com/fcm/send/x", p256dh: process.env.TEST_P256DH, auth: process.env.TEST_AUTH }, { title: "Hi" });
console.log(JSON.stringify({ atStart, afterSend: loaded, outcome, senders: typeof createPushSenders, environment: Object.keys(process.env).sort() }));
`;

test("web-push is not loaded by importing the push service and senders, only by the first web push send", async () => {
  const { vapid } = testCredentials();
  // What the child gets: a test-only environment (the network guard `jskit test` gave this file among it) and the
  // values the script reads, never the shell's whole environment, which may hold a developer's real keys.
  const passedOn = Object.keys(testEnvironment());
  const env = testEnvironment({
    TEST_BASE: import.meta.url,
    TEST_VAPID: JSON.stringify(vapid),
    // RFC 8291's example subscription keys.
    TEST_P256DH: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    TEST_AUTH: "BTBZMqHH6r4Tts7J_aSIgg"
  });
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", SCRIPT], { env });
  const result = JSON.parse(stdout);
  assert.equal(result.atStart, false, "importing them loads no web-push");
  assert.equal(result.afterSend, true);
  assert.deepEqual(result.outcome, { status: "sent" });
  assert.equal(result.senders, "function");
  assert.deepEqual(result.environment, [...passedOn, "TEST_AUTH", "TEST_BASE", "TEST_P256DH", "TEST_VAPID"].sort(),
    "the child gets only the guard and its test values");
});
