import { computed, reactive, ref, watch } from "vue";
import { useJskitText } from "../i18n.js";

const KIND_LABELS = Object.freeze({
  webpush: "jskit.push.settings.kind.webpush",
  apns: "jskit.push.settings.kind.apns",
  fcm: "jskit.push.settings.kind.fcm"
});

/**
 * The state and actions of the account settings' notifications section (PushSettingsSection): this device on or off,
 * the kinds a person wants, text shown or not, quiet hours, and the devices that get them. Only the first load shows the
 * skeleton: turning this device on or off and removing a device refresh the device list and leave the form as the
 * person left it.
 * @param {object} options
 * @param {{ available: boolean, current: () => Promise<unknown>, isCurrent: (device: object) => Promise<boolean>, permission: () => Promise<string>, enable: () => Promise<unknown>, disable: () => Promise<unknown> }} options.push
 * @param {(path: string, options?: object) => Promise<any>} options.request The page's HTTP client's request.
 * @param {string} options.timeZone The person's time zone, which quiet hours are kept in.
 * @param {(message: string) => void} options.report Shows a command's failure (the shell's snackbar); a refusal about
 *   a field shows beside it instead.
 */
function usePushSettings({ push, request, timeZone, report }) {
  const { t, serverMessage, fieldErrorMessages } = useJskitText();
  const status = ref("loading");
  const loadError = ref("");
  // A refusal about one field (quiet hours with one end), shown beside it until the person changes it.
  const fieldErrors = ref({});
  const saving = ref(false);
  const deviceBusy = ref(false);
  const deviceOn = ref(false);
  const devices = ref([]);
  const removing = ref(new Set());
  const saved = ref(null);
  const form = reactive({ kindsOff: [], showText: true, quietFrom: "", quietTo: "" });
  const deviceLabel = (device) => device.label || t(KIND_LABELS[device.kind] || KIND_LABELS.webpush);

  const hasUnsavedEdits = computed(() => saved.value !== null && JSON.stringify(formBody()) !== JSON.stringify(saved.value));

  function formBody() {
    return {
      kindsOff: [...form.kindsOff].sort(),
      showText: form.showText,
      quietFrom: form.quietFrom || null,
      quietTo: form.quietTo || null,
      timeZone: form.quietFrom || form.quietTo ? timeZone : null
    };
  }

  function showSettings(settings) {
    form.kindsOff = [...settings.kindsOff];
    form.showText = settings.showText;
    form.quietFrom = settings.quietFrom || "";
    form.quietTo = settings.quietTo || "";
    saved.value = formBody();
  }

  watch(() => [form.quietFrom, form.quietTo], () => {
    fieldErrors.value = {};
  }, { flush: "sync" });

  /**
   * The device list and whether this device is on, as the server and the device have them now: on only while this
   * device holds a registration, has permission, and the server still lists it (removing its own row turns it off).
   */
  async function readDevices() {
    const overview = await request("/api/push", { method: "GET" });
    const current = await push.current();
    devices.value = overview.devices;
    deviceOn.value =
      Boolean(current) &&
      (await push.permission()) === "granted" &&
      (await Promise.all(overview.devices.map((device) => push.isCurrent(device)))).some(Boolean);
    return overview;
  }

  async function load() {
    status.value = "loading";
    try {
      showSettings((await readDevices()).settings);
      status.value = "ready";
    } catch (error) {
      loadError.value = serverMessage(error, t("jskit.push.settings.loadFailed"));
      status.value = "error";
    }
  }

  async function toggleDevice(on) {
    deviceBusy.value = true;
    try {
      if (on) await push.enable();
      else await push.disable();
      await readDevices();
    } catch (error) {
      report(serverMessage(error, t("jskit.push.device.registrationFailed")));
    } finally {
      deviceBusy.value = false;
    }
  }

  function setKind(id, on) {
    form.kindsOff = on ? form.kindsOff.filter((kind) => kind !== id) : [...new Set([...form.kindsOff, id])];
  }

  async function save() {
    saving.value = true;
    fieldErrors.value = {};
    try {
      showSettings(await request("/api/push/settings", { method: "PUT", body: formBody() }));
    } catch (error) {
      fieldErrors.value = fieldErrorMessages(error);
      if (Object.keys(fieldErrors.value).length === 0) {
        report(serverMessage(error, t("jskit.push.settings.saveFailed")));
      }
    } finally {
      saving.value = false;
    }
  }

  /** Removes one of the person's devices; pressing Remove again while it goes sends nothing more. */
  async function removeDevice(id) {
    if (removing.value.has(id)) return;
    removing.value = new Set([...removing.value, id]);
    const device = devices.value.find((entry) => entry.id === id);
    try {
      await request(`/api/push/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
      await readDevices();
    } catch (error) {
      report(serverMessage(error, t("jskit.push.settings.removeFailed", { label: deviceLabel(device) })));
    } finally {
      removing.value = new Set([...removing.value].filter((entry) => entry !== id));
    }
  }

  return {
    status,
    loadError,
    fieldErrors,
    saving,
    deviceBusy,
    deviceOn,
    devices,
    removing,
    deviceLabel,
    form,
    hasUnsavedEdits,
    load,
    toggleDevice,
    setKind,
    save,
    removeDevice
  };
}

export { usePushSettings };
