import {
  forgetDeviceInput,
  overviewInput,
  registerDeviceInput,
  removeDeviceInput,
  updateSettingsInput
} from "./inputSchemas.js";

const ACTION_READ_PUSH = "push.overview.read";
const ACTION_REGISTER_DEVICE = "push.devices.register";
const ACTION_FORGET_DEVICE = "push.devices.forget";
const ACTION_REMOVE_DEVICE = "push.devices.remove";
const ACTION_UPDATE_SETTINGS = "push.settings.update";

// The signed-in person's own devices and settings, from any surface their account settings appear on.
const PUSH_ACTION = Object.freeze({
  version: 1,
  channels: ["api", "internal"],
  surfaces: ["*"],
  permission: Object.freeze({ require: "authenticated" })
});

/** @param {{ push: import("./types.js").Push }} dependencies */
function createPushActions({ push }) {
  return Object.freeze([
    Object.freeze({
      ...PUSH_ACTION,
      kind: "query",
      id: ACTION_READ_PUSH,
      input: overviewInput,
      execute: (input, context) => push.readOverview({ context })
    }),
    Object.freeze({
      ...PUSH_ACTION,
      kind: "command",
      id: ACTION_REGISTER_DEVICE,
      input: registerDeviceInput,
      execute: (input, context) => push.registerDevice(input, { context })
    }),
    Object.freeze({
      ...PUSH_ACTION,
      kind: "command",
      id: ACTION_FORGET_DEVICE,
      input: forgetDeviceInput,
      execute: (input, context) => push.forgetDevice(input, { context })
    }),
    Object.freeze({
      ...PUSH_ACTION,
      kind: "command",
      id: ACTION_REMOVE_DEVICE,
      input: removeDeviceInput,
      execute: (input, context) => push.removeDevice(input, { context })
    }),
    Object.freeze({
      ...PUSH_ACTION,
      kind: "command",
      id: ACTION_UPDATE_SETTINGS,
      input: updateSettingsInput,
      execute: (input, context) => push.updateSettings(input, { context })
    })
  ]);
}

export {
  ACTION_FORGET_DEVICE,
  ACTION_READ_PUSH,
  ACTION_REGISTER_DEVICE,
  ACTION_REMOVE_DEVICE,
  ACTION_UPDATE_SETTINGS,
  createPushActions
};
