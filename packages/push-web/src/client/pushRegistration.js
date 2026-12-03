// Turning notifications on and off on this device, and forgetting it at sign-out, through push-core's routes.

const PUSH_PATHS = Object.freeze({
  OVERVIEW: "/api/push",
  DEVICES: "/api/push/devices",
  FORGET: "/api/push/devices/forget"
});
// Sign-out waits this long for the browser to drop its subscription; the server has forgotten the device by then.
const UNSUBSCRIBE_WAIT_MS = 3_000;

/**
 * @param {object} options
 * @param {import("./native/pushDevice.js").PushDevice} options.device
 * @param {(path: string, options?: object) => Promise<any>} options.request The page's HTTP client's request.
 * @param {string} options.label What the device is called in the person's list, such as "Chrome on Mac".
 */
function createPushRegistration({ device, request, label }) {
  /** Asks permission (the person's own action calls this), then registers this device. */
  async function enable() {
    const overview = await request(PUSH_PATHS.OVERVIEW, { method: "GET" });
    const registration = await device.subscribe(String(overview.publicKey || ""));
    return request(PUSH_PATHS.DEVICES, { method: "POST", body: { ...registration, ...(label ? { label } : {}) } });
  }

  /** Stops notifications on this device: forgotten on the server, then dropped here. */
  async function disable() {
    const current = await device.current();
    if (current) await request(PUSH_PATHS.FORGET, { method: "POST", body: current });
    await device.unsubscribe();
  }

  /**
   * The sign-out step: the server forgets this device while the session holds, so the next person on it gets none of
   * the last person's notifications; a failure stops the sign-out. Then the device drops its subscription, waited for
   * at most 3 seconds.
   */
  async function forgetAtSignOut() {
    const current = await device.current();
    if (!current) return;
    await request(PUSH_PATHS.FORGET, { method: "POST", body: current });
    await Promise.race([device.unsubscribe().catch(() => {}), new Promise((resolve) => setTimeout(resolve, UNSUBSCRIBE_WAIT_MS))]);
  }

  return Object.freeze({
    enable,
    disable,
    forgetAtSignOut
  });
}

export { createPushRegistration };
