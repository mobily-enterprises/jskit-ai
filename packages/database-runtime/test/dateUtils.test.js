import test from "node:test";
import assert from "node:assert/strict";
import {
  toIsoString,
  toDatabaseDateTimeUtc,
  toInsertDateTime,
  toJsonDate,
  toJsonTime,
  toJsonDateTime
} from "../src/shared/dateUtils.js";

test("toIsoString normalizes valid date input", () => {
  assert.equal(toIsoString("2024-01-01T00:00:00.000Z"), "2024-01-01T00:00:00.000Z");
  assert.equal(toIsoString("2024-01-01 01:02:03.045"), "2024-01-01T01:02:03.045Z");
});

test("toDatabaseDateTimeUtc formats DATETIME(3) UTC string", () => {
  assert.equal(toDatabaseDateTimeUtc("2024-01-01T00:00:00.000Z"), "2024-01-01 00:00:00.000");
  assert.equal(toDatabaseDateTimeUtc(new Date("2024-01-01T01:02:03.045Z")), "2024-01-01 01:02:03.045");
});

test("toDatabaseDateTimeUtc pads years below 1000 and rejects years outside 0..9999", () => {
  assert.equal(toDatabaseDateTimeUtc("0999-01-01T00:00:00.000Z"), "0999-01-01 00:00:00.000");
  assert.equal(toDatabaseDateTimeUtc(new Date("0005-01-01T00:00:00.000Z")), "0005-01-01 00:00:00.000");
  assert.throws(() => toDatabaseDateTimeUtc(new Date("+010000-01-01T00:00:00.000Z")), /Invalid date-time value/);
  assert.throws(() => toDatabaseDateTimeUtc(new Date("-000001-01-01T00:00:00.000Z")), /Invalid date-time value/);
});

test("toDatabaseDateTimeUtc preserves nullable empty values", () => {
  assert.equal(toDatabaseDateTimeUtc(null), null);
  assert.equal(toDatabaseDateTimeUtc(undefined), null);
  assert.equal(toDatabaseDateTimeUtc(""), null);
  assert.equal(toDatabaseDateTimeUtc("   "), null);
});

test("toInsertDateTime writes the date given, else its fallback, else now, as a DATETIME(3) UTC string", () => {
  assert.equal(toInsertDateTime("2024-01-01T01:02:03.045Z"), "2024-01-01 01:02:03.045");
  assert.equal(toInsertDateTime(new Date("2024-01-01T01:02:03.045Z")), "2024-01-01 01:02:03.045");
  assert.equal(toInsertDateTime("2024-01-01 01:02:03.045"), "2024-01-01 01:02:03.045");
  const fallback = new Date("2023-05-06T07:08:09.010Z");
  for (const missing of [null, undefined, "", "not-a-date"]) {
    assert.equal(toInsertDateTime(missing, fallback), "2023-05-06 07:08:09.010", String(missing));
  }
  const before = Date.now();
  const now = Date.parse(`${toInsertDateTime(null, "not-a-date").replace(" ", "T")}Z`);
  assert.ok(now >= before && now <= Date.now(), `${now} is not between ${before} and now`);
});

test("date utils throw on invalid date", () => {
  assert.throws(() => toIsoString("not-a-date"), /Invalid date value\./);
  assert.throws(() => toIsoString("January 1, 2024"), /Invalid date value\./);
  assert.throws(() => toIsoString("2024-01-01T00:00:00"), /Invalid date value\./);
  assert.throws(() => toDatabaseDateTimeUtc("not-a-date"), /Invalid date value\./);
});

test("JSON temporal serializers produce json-rest-schema 1.0.17 string shapes", () => {
  assert.equal(toJsonDate("2026-08-13"), "2026-08-13");
  assert.equal(toJsonDate(new Date("2026-08-13T23:59:58.123Z")), "2026-08-13");
  assert.equal(toJsonTime("07:08"), "07:08");
  assert.equal(toJsonTime("07:08:09.123456"), "07:08:09.123456");
  assert.equal(toJsonTime(new Date("2026-08-13T07:08:09.000Z"), { temporalPrecision: 0 }), "07:08:09");
  assert.equal(toJsonDateTime("2026-08-13 07:08:09.123456"), "2026-08-13T07:08:09.123456Z");
  assert.equal(toJsonDateTime("2026-08-13T07:08:09+08:00"), "2026-08-13T07:08:09+08:00");
  assert.equal(toJsonDateTime(new Date("2026-08-13T07:08:09.123Z")), "2026-08-13T07:08:09.123Z");
  assert.equal(
    toJsonDateTime(new Date("2026-08-13T07:08:09.123Z"), { temporalPrecision: 6 }),
    "2026-08-13T07:08:09.123000Z"
  );
  assert.equal(toJsonDateTime(null), null);
});

test("JSON temporal serializers reject invalid or ambiguous values", () => {
  assert.throws(() => toJsonDate("2026-02-30"), /Invalid date value/);
  assert.throws(() => toJsonTime("25:00"), /Invalid time value/);
  assert.throws(() => toJsonDateTime("2026-08-13T07:08"), /Invalid date-time value/);
  assert.throws(() => toJsonDateTime("2026-08-13 07:08:09+25:00"), /Invalid time value/);
  assert.throws(
    () => toJsonDateTime("2026-08-13T07:08:09.123Z", { temporalPrecision: 2 }),
    /exceeds configured precision/
  );
  assert.throws(
    () => toJsonTime(new Date("2026-08-13T07:08:09.123Z"), { temporalPrecision: 2 }),
    /exceeds configured precision/
  );
});
