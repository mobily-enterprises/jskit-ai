import assert from "node:assert/strict";
import test from "node:test";
import { googleCalendarProvider } from "../src/server/provider.js";

const { operations } = googleCalendarProvider;

// README promises expanded, start-ordered event lists: recurring events come back as their instances, in start order.
test("events.list asks for single events ordered by start, 100 at a time unless told otherwise", () => {
  const { method, url } = operations["events.list"].request({});
  assert.equal(method, "GET");
  const listed = new URL(url);
  assert.equal(`${listed.origin}${listed.pathname}`, "https://www.googleapis.com/calendar/v3/calendars/primary/events");
  assert.deepEqual(Object.fromEntries(listed.searchParams), { maxResults: "100", singleEvents: "true", orderBy: "startTime" });

  const asked = new URL(operations["events.list"].request({
    calendarId: "team@group.calendar.google.com", maxResults: 2500, pageToken: "next", timeMin: "2026-03-01T00:00:00Z"
  }).url);
  assert.equal(asked.pathname, "/calendar/v3/calendars/team%40group.calendar.google.com/events");
  assert.deepEqual(Object.fromEntries(asked.searchParams), {
    pageToken: "next", maxResults: "2500", timeMin: "2026-03-01T00:00:00Z", singleEvents: "true", orderBy: "startTime"
  });
});

test("calendars.list asks for 100 calendars by default and refuses more than 250", () => {
  assert.equal(operations["calendars.list"].request({}).url, "https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=100");
  assert.equal(operations["calendars.list"].request({ maxResults: 250 }).url, "https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250");
  for (const [operation, maxResults] of [["calendars.list", 251], ["events.list", 2501], ["events.list", 0]]) {
    assert.throws(() => operations[operation].request({ maxResults }), (error) =>
      error.statusCode === 422 && Object.keys(error.fieldErrors).join() === "maxResults", `${operation} ${maxResults}`);
  }
});
