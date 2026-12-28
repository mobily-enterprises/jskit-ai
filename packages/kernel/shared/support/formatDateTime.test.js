import test from "node:test";
import assert from "node:assert/strict";
import { formatDateTime } from "./formatDateTime.js";

test("formatDateTime returns fallback for invalid values", () => {
  assert.equal(formatDateTime("not-a-date"), "unknown");
  assert.equal(formatDateTime("not-a-date", { fallback: "n/a" }), "n/a");
});

test("formatDateTime formats valid date-like values as the runtime's locale shows that moment", () => {
  const moment = new Date("2026-03-14T12:34:56.000Z");
  const expected = moment.toLocaleString();
  assert.equal(formatDateTime("2026-03-14T12:34:56.000Z"), expected);
  assert.equal(formatDateTime(moment.getTime()), expected);
  assert.equal(formatDateTime(moment), expected);
});
