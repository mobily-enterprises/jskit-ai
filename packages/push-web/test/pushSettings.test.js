import assert from "node:assert/strict";
import test from "node:test";
import { watch } from "vue";
import { usePushSettings } from "../src/client/composables/usePushSettings.js";

// The notifications section's states, driven as the person drives them: what stays on screen while the device switch
// and the device list change, the words of each failure, and a refusal shown beside the field it is about.

const SETTINGS = Object.freeze({ kindsOff: [], showText: true, quietFrom: null, quietTo: null });
const PHONE = Object.freeze({ id: "7", kind: "apns", label: "Ada's iPhone" });

/** The section over a server answering `routes` ("GET /api/push" and so on), with the calls it got. */
function section(routes = {}, { current = null, isCurrent = async () => false, enable = async () => {} } = {}) {
  const calls = [];
  const reported = [];
  const answers = {
    "GET /api/push": () => ({ devices: [PHONE], settings: SETTINGS, publicKey: "key" }),
    ...routes
  };
  const request = async (path, options = {}) => {
    calls.push(`${options.method || "GET"} ${path}`);
    const answer = answers[`${options.method || "GET"} ${path}`];
    if (!answer) throw new Error(`No answer for ${options.method} ${path}`);
    return answer(options);
  };
  const push = {
    available: true,
    kinds: [],
    current: async () => current,
    isCurrent,
    permission: async () => "granted",
    enable,
    disable: async () => {}
  };
  return { calls, reported, settings: usePushSettings({ push, request, timeZone: "Europe/Rome", report: (message) => reported.push(message) }) };
}

const refusal = (fields = {}) => Object.assign(new Error(""), fields);

test("turning this device on keeps the form on screen and the quiet hours the person was typing", async () => {
  const { settings } = section();
  await settings.load();
  settings.form.quietFrom = "22:00";
  settings.form.quietTo = "07:00";
  const statuses = [];
  const stop = watch(settings.status, (status) => statuses.push(status));
  await settings.toggleDevice(true);
  stop();
  assert.deepEqual(statuses, [], "the section never went back to its skeleton");
  assert.deepEqual([settings.form.quietFrom, settings.form.quietTo, settings.hasUnsavedEdits.value], ["22:00", "07:00", true]);
});

test("removing a device keeps the form's edits, and a device is removed once however often Remove is pressed", async () => {
  const { calls, settings } = section({ "DELETE /api/push/devices/7": () => ({ ok: true }) });
  await settings.load();
  settings.form.showText = false;
  await Promise.all([settings.removeDevice("7"), settings.removeDevice("7")]);
  assert.equal(calls.filter((call) => call === "DELETE /api/push/devices/7").length, 1);
  assert.deepEqual([settings.status.value, settings.form.showText], ["ready", false]);
});

test("a failed save says the settings weren't saved, and a failed removal that the device wasn't", async () => {
  const { settings, reported } = section({
    "PUT /api/push/settings": () => { throw refusal(); },
    "DELETE /api/push/devices/7": () => { throw refusal(); }
  });
  await settings.load();
  await settings.save();
  await settings.removeDevice("7");
  assert.deepEqual(reported, ["Your notification settings weren't saved. Try again.", "Ada's iPhone wasn't removed. Try again."]);
});

test("quiet hours with one end refused show beside the empty field, not above the form", async () => {
  const quietRefusal = refusal({
    message: "Quiet hours need both a start and an end.",
    code: "push.settings.quietHoursIncomplete",
    details: { fieldErrors: { quietTo: "Choose when quiet hours end." } }
  });
  const { settings, reported } = section({ "PUT /api/push/settings": () => { throw quietRefusal; } });
  await settings.load();
  settings.form.quietFrom = "22:00";
  await settings.save();
  assert.deepEqual([settings.fieldErrors.value, reported], [{ quietTo: "Choose when quiet hours end." }, []]);
  settings.form.quietTo = "07:00";
  assert.deepEqual(settings.fieldErrors.value, {}, "the field's error goes once the person fills it");
});

test("removing this device from the list turns its switch off", async () => {
  const LAPTOP = Object.freeze({ id: "8", kind: "webpush", label: "Chrome on Mac", tokenHash: "mine" });
  let listed = [PHONE, LAPTOP];
  const { settings } = section(
    {
      "GET /api/push": () => ({ devices: listed, settings: SETTINGS, publicKey: "key" }),
      "DELETE /api/push/devices/8": () => {
        listed = [PHONE];
        return { ok: true };
      }
    },
    { current: { kind: "webpush", token: "t" }, isCurrent: async (device) => device.tokenHash === "mine" }
  );
  await settings.load();
  assert.equal(settings.deviceOn.value, true, "this device is listed, so its switch is on");
  await settings.removeDevice("8");
  assert.equal(settings.deviceOn.value, false, "the server no longer has this device, so its switch is off");
});

test("a section whose settings did not load says so, and a device switch that failed reports why", async () => {
  const failed = section({ "GET /api/push": () => { throw refusal(); } });
  await failed.settings.load();
  assert.deepEqual([failed.settings.status.value, failed.settings.loadError.value], ["error", "Your notification settings didn't load."]);

  const { settings, reported, calls } = section({}, { enable: async () => { throw refusal(); } });
  await settings.load();
  settings.form.showText = false;
  await settings.toggleDevice(true);
  assert.deepEqual(reported, ["The device's notification service didn't answer. Try again in a moment."]);
  assert.deepEqual([settings.status.value, settings.deviceOn.value, settings.deviceBusy.value, settings.form.showText], ["ready", false, false, false],
    "the section stays as it was, the switch off and free again");
  assert.deepEqual(calls, ["GET /api/push"], "nothing is read again after the failure");
});
