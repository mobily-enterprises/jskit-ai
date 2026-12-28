import assert from "node:assert/strict";
import test from "node:test";
import { googleCalendarProvider } from "../src/server/provider.js";

const { operations } = googleCalendarProvider;
const DAY = { start: { date: "2026-03-02" }, end: { date: "2026-03-03" } };
const TIMED = { start: { dateTime: "2026-03-02T09:00:00Z" }, end: { dateTime: "2026-03-02T10:00:00Z" } };

/** The call is refused as invalid input (422) with this connectors.googleCalendar message code. */
function assertRefused(call, messageCode, label) {
  assert.throws(call, (error) => {
    assert.deepEqual({ code: error.code, statusCode: error.statusCode, messageCode: error.messageCode },
      { code: "connector_input_invalid", statusCode: 422, messageCode: `connectors.googleCalendar.${messageCode}` }, label);
    return true;
  });
}

// Changing an event's times supplies a valid start and end. A start or end that is present but not an object, null
// included, is refused as invalid input with its field code, not sent to Google as the PATCH body.
test("events.create and events.update refuse a start or end that is not an object", () => {
  for (const [operation, input] of [["events.create", { sendUpdates: "none" }], ["events.update", { eventId: "event-one", sendUpdates: "none" }]]) {
    const { request } = googleCalendarProvider.operations[operation];
    for (const event of [{ start: null, end: null }, { start: "2026-01-01", end: "2026-01-02" }]) {
      assertRefused(() => request({ ...input, event }), "useDateDatetimeOptionalTimezone", `${operation} ${JSON.stringify(event)}`);
    }
  }
});

// A start or end left undefined is absent, as it is for the other event fields, so a patch built from optional values
// still changes only what it names.
test("events.update treats an undefined start and end as absent", () => {
  const { request } = googleCalendarProvider.operations["events.update"];
  const event = { summary: "Renamed", start: undefined, end: undefined };
  assert.equal(request({ eventId: "event-one", sendUpdates: "none", event }).body, event);
});

// One bad input per row, each refused by its own message code before anything is sent to Google.
test("each event write refuses its bad input with that input's message code", () => {
  const create = (event, extra = {}) => () => operations["events.create"].request({ sendUpdates: "none", event, ...extra });
  const update = (event) => () => operations["events.update"].request({ eventId: "event-one", sendUpdates: "none", event });
  const rows = [
    ["an empty If-Match", create(DAY, { ifMatch: "" }), "invalidEventEtag"],
    ["an If-Match with a line break", create(DAY, { ifMatch: "\"etag\"\r\nX-Other: 1" }), "invalidEventEtag"],
    ["a cancellation with an event body", () => operations["events.cancel"].request({ eventId: "event-one", sendUpdates: "none", event: DAY }), "cancellationNoEventBody"],
    ["an attendee without an email", create({ ...DAY, attendees: [{ displayName: "Ada" }] }), "attendeesRequiresUp200Email"],
    ["201 attendees", create({ ...DAY, attendees: Array.from({ length: 201 }, (_, index) => ({ email: `guest${index}@example.com` })) }), "attendeesRequiresUp200Email"],
    ["an unknown transparency", create({ ...DAY, transparency: "glass" }), "invalidTransparency"],
    ["an unknown visibility", create({ ...DAY, visibility: "secret" }), "invalidVisibility"],
    ["a time zone that is not IANA", create({ start: { ...TIMED.start, timeZone: "Mars/Olympus" }, end: TIMED.end }), "useIanaTimezone"],
    ["a timed recurrence without time zones", create({ ...TIMED, recurrence: ["RRULE:FREQ=WEEKLY"] }), "timedRecurrenceRequiresStartEnd"],
    ["a summary of 16385 characters", create({ ...DAY, summary: "x".repeat(16385) }), "textTooLong"],
    ["an update's start without an end", update({ start: TIMED.start }), "supplyStartEndTogetherChanging"],
    ["an update setting recurrence without start and end", update({ recurrence: ["RRULE:FREQ=DAILY"] }), "supplyStartEndSettingRecurrence"]
  ];
  for (const [label, call, messageCode] of rows) assertRefused(call, messageCode, label);
});

test("text of exactly 16384 characters and 200 attendees are taken, and a too long text names its field", () => {
  const event = { ...DAY, description: "x".repeat(16384), attendees: Array.from({ length: 200 }, (_, index) => ({ email: `guest${index}@example.com` })) };
  assert.equal(operations["events.create"].request({ sendUpdates: "none", event }).body, event);
  assert.throws(() => operations["events.create"].request({ sendUpdates: "none", event: { ...DAY, location: "x".repeat(16385) } }),
    (error) => error.messageCode === "connectors.googleCalendar.textTooLong" && error.messageParams?.field === "location");
});
