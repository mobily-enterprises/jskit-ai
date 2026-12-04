import assert from "node:assert/strict";
import test from "node:test";
import { failureText } from "../src/client/conversation/messageDelivery.js";
import { useJskitText } from "../src/client/i18n.js";

const { formatDateTime } = useJskitText();

// Every client shows a stop through failureText, so each shows when the turn stopped, in its viewer's own time zone.
test("a stopped turn's failure says who stopped it and when, in the viewer's time zone, from the stop's fields", t => {
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const at = "2026-12-03T09:41:00.000Z";
  // The viewer's own locale says how the time reads (en-US "Dec 3, 2026, 6:41 PM", en-GB "3 Dec 2026, 6:41 pm").
  const shown = formatDateTime(at, { dateStyle: "medium", timeStyle: "short" });
  assert.match(shown, /(?:\b6:41|18:41)/u, "Tokyo reads 09:41 UTC as 6:41 in the evening");
  assert.equal(failureText({ message: "Stopped by Ava Moretti.", messageCode: "assistant.conversation.stoppedBy",
    messageParams: { name: "Ava Moretti" }, stopped: { by: "person", name: "Ava Moretti", at } }), `Stopped by Ava Moretti at ${shown}.`);
  assert.equal(failureText({ message: "Stopped by someone.", messageCode: "assistant.conversation.stoppedBySomeone",
    stopped: { by: "person", at } }), `Stopped by someone at ${shown}.`);
  assert.equal(failureText({ message: "Stopped by Ben Okafor's message.", messageCode: "assistant.conversation.stoppedByMessage",
    messageParams: { name: "Ben Okafor" }, stopped: { by: "message", name: "Ben Okafor", at } }), `Stopped by Ben Okafor's message at ${shown}.`);
  assert.equal(failureText({ message: "Stopped by a new message.", messageCode: "assistant.conversation.stoppedBySomeoneMessage",
    stopped: { by: "message", at } }), `Stopped by a new message at ${shown}.`);
  assert.equal(failureText({ message: "Stopped by the application.", messageCode: "assistant.conversation.stoppedByApplication",
    stopped: { by: "application", at } }), `Stopped by the application at ${shown}.`);
  assert.equal(failureText({ message: "Stopped when the application shut down.", messageCode: "assistant.conversation.stoppedOnClose",
    stopped: { by: "shutdown", at } }), `Stopped when the application shut down, at ${shown}.`);
  assert.equal(failureText({ message: "Stopped by Ava Moretti.", messageCode: "assistant.conversation.stoppedBy", messageParams: { name: "Ava Moretti" } }),
    "Stopped by Ava Moretti.", "Without the stop's fields it says who, and shows no instant");
});
