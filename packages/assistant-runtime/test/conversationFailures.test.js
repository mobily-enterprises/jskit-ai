import assert from "node:assert/strict";
import test from "node:test";
import { failureMessage } from "../src/client/support/conversationFailures.js";
import { useJskitText } from "../src/client/i18n.js";

const { formatDateTime } = useJskitText();

test("a stopped turn shows who stopped it and when, in the viewer's own time zone, from the stop's fields", t => {
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const at = "2026-12-03T09:41:00.000Z";
  // The viewer's own locale says how the time reads (en-US "Dec 3, 2026, 6:41 PM", en-GB "3 Dec 2026, 6:41 pm").
  const shown = formatDateTime(at, { dateStyle: "medium", timeStyle: "short" });
  assert.match(shown, /(?:\b6:41|18:41)/u, "Tokyo reads 09:41 UTC as 6:41 in the evening");
  assert.equal(failureMessage({ message: "Stopped by Ava Moretti.", messageCode: "assistant.conversation.stoppedBy",
    messageParams: { name: "Ava Moretti" }, stopped: { by: "person", name: "Ava Moretti", at } }), `Stopped by Ava Moretti at ${shown}.`);
  assert.equal(failureMessage({ message: "Stopped by someone.", messageCode: "assistant.conversation.stoppedBySomeone",
    stopped: { by: "person", at } }), `Stopped by someone at ${shown}.`, "A person with no display name is someone");
  assert.equal(failureMessage({ message: "Stopped by the application.", messageCode: "assistant.conversation.stoppedByApplication",
    stopped: { by: "application", at } }), `Stopped by the application at ${shown}.`);
  assert.equal(failureMessage({ message: "Stopped when the application shut down.", messageCode: "assistant.conversation.stoppedOnClose",
    stopped: { by: "shutdown", at } }), `Stopped when the application shut down, at ${shown}.`);
  assert.equal(failureMessage({ message: "Stopped by Ava Moretti.", messageCode: "assistant.conversation.stoppedBy", messageParams: { name: "Ava Moretti" } }),
    "Stopped by Ava Moretti.", "Without the stop's fields it says who, and shows no instant");
  assert.equal(failureMessage({ message: "Stopped by Ava Moretti.", stopped: { by: "person", at: "not a time" } }), "Stopped by Ava Moretti.",
    "A malformed stop shows its sentence as sent");
});
