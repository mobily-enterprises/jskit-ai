import assert from "node:assert/strict";
import test from "node:test";
import { googleCalendarProvider } from "../src/server/provider.js";

// Changing an event's times supplies a valid start and end. A start or end that is present but not an object, null
// included, is refused as invalid input with its field code, not sent to Google as the PATCH body.
test("events.update refuses a start or end that is not an object", () => {
  const { request } = googleCalendarProvider.operations["events.update"];
  for (const event of [{ start: null, end: null }, { start: "2026-01-01", end: "2026-01-02" }]) {
    assert.throws(() => request({ eventId: "event-one", sendUpdates: "none", event }), (error) =>
      error.code === "connector_input_invalid" && error.statusCode === 422 &&
      error.messageCode === "connectors.googleCalendar.useDateDatetimeOptionalTimezone", JSON.stringify(event));
  }
});

// A start or end left undefined is absent, as it is for the other event fields, so a patch built from optional values
// still changes only what it names.
test("events.update treats an undefined start and end as absent", () => {
  const { request } = googleCalendarProvider.operations["events.update"];
  const event = { summary: "Renamed", start: undefined, end: undefined };
  assert.equal(request({ eventId: "event-one", sendUpdates: "none", event }).body, event);
});
