import assert from "node:assert/strict";
import test from "node:test";
import { failureMessage } from "../src/client/support/conversationFailures.js";

test("a stopped turn's time shows in the viewer's own time zone", t => {
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const time = "2026-12-03T09:41:00.000Z";
  const shown = new Date(time).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });
  assert.match(shown, /^Dec 3, 2026, 6:41\sPM$/u, "Tokyo reads 09:41 UTC as 6:41 PM");
  assert.equal(failureMessage({ message: `Stopped by Ava Moretti at ${time}.`, messageCode: "assistant.conversation.stoppedBy",
    messageParams: { name: "Ava Moretti", time } }), `Stopped by Ava Moretti at ${shown}.`);
  assert.equal(failureMessage({ message: `Stopped by the application at ${time}.`, messageCode: "assistant.conversation.stoppedByApplication",
    messageParams: { time } }), `Stopped by the application at ${shown}.`);
  assert.equal(failureMessage({ message: `Stopped at ${time}, when the application shut down.`, messageCode: "assistant.conversation.stoppedOnClose",
    messageParams: { time } }), `Stopped at ${shown}, when the application shut down.`);
  assert.equal(failureMessage({ message: "Halted by the front desk.", messageCode: "assistant.conversation.stoppedBy", messageParams: { name: "Ava", time } }),
    "Halted by the front desk.", "An application's own sentence under the code is shown as sent");
});
