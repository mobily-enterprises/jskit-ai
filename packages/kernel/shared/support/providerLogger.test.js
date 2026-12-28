import assert from "node:assert/strict";
import test from "node:test";
import { createProviderLogger } from "./providerLogger.js";

function createRecordingLogger() {
  const lines = [];
  const record = (level) => (...args) => lines.push([level, ...args]);
  return { lines, logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") } };
}

test("a provider logger writes info, warn and error through the application's logger, and debug nothing by default", () => {
  const { lines, logger } = createRecordingLogger();
  for (const providerLogger of [createProviderLogger(logger), createProviderLogger(logger, { debugEnabled: "true" })]) {
    providerLogger.debug({ step: 1 }, "Debugging.");
    providerLogger.info({ step: 2 }, "Started.");
    providerLogger.warn("Slow.");
    providerLogger.error("Failed.");
  }
  const expected = [
    ["info", { step: 2 }, "Started."],
    ["warn", "Slow."],
    ["error", "Failed."]
  ];
  assert.deepEqual(lines, [...expected, ...expected]);
});

test("with debugEnabled true, debug writes through the application's info", () => {
  const { lines, logger } = createRecordingLogger();
  createProviderLogger(logger, { debugEnabled: true }).debug({ step: 1 }, "Debugging.");
  assert.deepEqual(lines, [["info", { step: 1 }, "Debugging."]]);
});
