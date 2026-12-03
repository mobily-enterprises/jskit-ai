/**
 * What a tapped notification does: opens its page when it names one of the app's own paths (never another site), then
 * tells the application's handlers, which act on a button (`action`, and `input` for a reply typed in the notification).
 * @param {object} options
 * @param {import("./native/pushDevice.js").PushDevice} options.device
 * @param {{ push: (path: string) => unknown }} options.router
 * @param {Set<(tap: import("./types.js").PushTap) => void>} options.handlers
 * @param {import("@jskit-ai/kernel/client/types").ClientLogger} options.logger
 * @returns {() => void} Stops routing.
 */
function routeNotificationTaps({ device, router, handlers, logger }) {
  return device.onTap((tap) => {
    if (tap.url.startsWith("/") && !tap.url.startsWith("//")) {
      void router.push(tap.url);
    }
    for (const handler of [...handlers]) {
      try {
        handler(tap);
      } catch (error) {
        logger.warn({ error: String(error?.message || error) }, "A notification tap handler failed.");
      }
    }
  });
}

export { routeNotificationTaps };
