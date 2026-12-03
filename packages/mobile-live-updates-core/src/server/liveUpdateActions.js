import { channelInput, currentInput, pauseInput, publishInput, reportInput, statusInput, versionInput } from "./inputSchemas.js";

const ACTION_CURRENT = "mobileLiveUpdates.current";
const ACTION_REPORT = "mobileLiveUpdates.report";
const ACTION_PUBLISH = "mobileLiveUpdates.publish";
const ACTION_WITHDRAW = "mobileLiveUpdates.withdraw";
const ACTION_PIN = "mobileLiveUpdates.pin";
const ACTION_UNPIN = "mobileLiveUpdates.unpin";
const ACTION_PAUSE = "mobileLiveUpdates.pause";
const ACTION_STATUS = "mobileLiveUpdates.status";

// What a device asks and reports, signed in or not: a bundle is the app's own screens, which its store build holds too.
const DEVICE = Object.freeze({
  version: 1,
  channels: ["api", "internal"],
  surfaces: ["*"],
  permission: Object.freeze({ require: "none" })
});
// What an operator does, through a service key acting as someone the app's authorize lets manage bundles.
const OPERATOR = Object.freeze({
  version: 1,
  kind: "command",
  channels: ["api", "internal"],
  surfaces: ["*"],
  permission: Object.freeze({ require: "authenticated" })
});

/** @param {{ liveUpdates: import("./types.js").LiveUpdates }} dependencies */
function createLiveUpdateActions({ liveUpdates }) {
  const operator = (id, input, run) => Object.freeze({ ...OPERATOR, id, input, execute: (value, context) => run(value, { context }) });
  return Object.freeze([
    Object.freeze({ ...DEVICE, kind: "query", id: ACTION_CURRENT, input: currentInput, execute: (input) => liveUpdates.current(input) }),
    Object.freeze({ ...DEVICE, kind: "command", id: ACTION_REPORT, input: reportInput, execute: (input) => liveUpdates.report(input) }),
    operator(ACTION_PUBLISH, publishInput, liveUpdates.publish),
    operator(ACTION_WITHDRAW, versionInput, liveUpdates.withdraw),
    operator(ACTION_PIN, versionInput, liveUpdates.pin),
    operator(ACTION_UNPIN, channelInput, liveUpdates.unpin),
    operator(ACTION_PAUSE, pauseInput, liveUpdates.pause),
    Object.freeze({ ...OPERATOR, kind: "query", id: ACTION_STATUS, input: statusInput, execute: (input, context) => liveUpdates.status(input, { context }) })
  ]);
}

export {
  ACTION_CURRENT,
  ACTION_PAUSE,
  ACTION_PIN,
  ACTION_PUBLISH,
  ACTION_REPORT,
  ACTION_STATUS,
  ACTION_UNPIN,
  ACTION_WITHDRAW,
  createLiveUpdateActions
};
