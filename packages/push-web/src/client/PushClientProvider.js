import { defineAsyncComponent, inject } from "vue";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { getClientAppConfig } from "@jskit-ai/kernel/client";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import { addSignOutStep } from "@jskit-ai/auth-web/client/runtime/useSignOut";
import { PUSH_NOTIFICATIONS, createNativePushDevice, createWebPushDevice } from "./native/pushDevice.js";
import { routeNotificationTaps } from "./notificationRouting.js";
import { createPushRegistration } from "./pushRegistration.js";

/** @typedef {import("./types.js").PushClient} PushClient */

const PUSH_CLIENT_KEY = Symbol.for("jskit:push-client");

/**
 * The page's push client, inside a component of an app that installed push-web.
 * @returns {PushClient}
 */
function usePushClient() {
  /** @type {PushClient} */
  const push = inject(PUSH_CLIENT_KEY);
  return push;
}

/**
 * The application's push settings (`config.push` in config/public.js): the kinds people turn on and off, the Android
 * channels, which APNs a build registers with ("sandbox" for a development build from Xcode), and the site's service
 * worker (`serviceWorker`, JSKIT's `/jskit-sw.js` unless the app has its own, which loads JSKIT's first).
 */
function pushConfig() {
  const push = getClientAppConfig()?.push || {};
  return Object.freeze({
    kinds: Object.freeze(Array.isArray(push.kinds) ? push.kinds : []),
    channels: Object.freeze(Array.isArray(push.android?.channels) ? push.android.channels : []),
    apnsEnvironment: push.apnsEnvironment === "sandbox" ? "sandbox" : "production",
    // A path on the site itself; another site's worker is never registered.
    serviceWorker: /^\/(?!\/)[^?#]*\.js$/u.test(String(push.serviceWorker || "")) ? push.serviceWorker : "/jskit-sw.js"
  });
}

/**
 * The page's push client: this device, turning notifications on and off, and what a tapped notification does.
 * @param {object} options
 * @param {import("./types.js").PushMobile | null} options.mobile
 * @param {{ push: (path: string) => unknown }} options.router
 * @param {import("@jskit-ai/kernel/client/types").ClientLogger} options.logger
 */
function createPushClient({ mobile, router, logger }) {
  const config = pushConfig();
  const device = mobile?.appShell?.native === true
    ? createNativePushDevice({
      plugin: mobile.nativePlugin(PUSH_NOTIFICATIONS),
      platform: mobile.appShell.platform,
      settings: { appId: String(mobile.config.appId || ""), apnsEnvironment: config.apnsEnvironment, channels: config.channels },
      storage: globalThis.localStorage
    })
    : createWebPushDevice({
      navigator: globalThis.navigator,
      notification: globalThis.Notification,
      storage: globalThis.localStorage,
      serviceWorker: config.serviceWorker
    });
  const registration = createPushRegistration({
    device,
    request: (path, options) => getHttpWebClient().request(path, options),
    label: String(globalThis.navigator?.userAgentData?.platform || "")
  });
  const handlers = new Set();
  const releases = [];

  function start() {
    releases.push(routeNotificationTaps({ device, router, handlers, logger }));
    releases.push(addSignOutStep(registration.forgetAtSignOut));
  }

  function stop() {
    for (const release of releases.splice(0)) release();
  }

  /**
   * Tells `handler` of each tapped notification, after its page opens; returns the function that stops.
   * @param {(tap: import("./types.js").PushTap) => void} handler
   */
  function onTap(handler) {
    handlers.add(handler);
    return () => handlers.delete(handler);
  }

  return Object.freeze({
    kinds: config.kinds,
    available: device.available,
    permission: device.permission,
    enable: registration.enable,
    disable: registration.disable,
    current: device.current,
    isCurrent: registration.isCurrent,
    onTap,
    start,
    stop
  });
}

const PushClientProvider = defineProvider({
  id: "push.web.client",
  requires: {
    components: "client.components",
    logger: "client.logger",
    router: "client.router",
    vueApp: "client.vue"
  },
  optional: {
    mobile: "client.mobile"
  },
  provides: {
    push: "client.push"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/client/types").ClientComponents} capabilities.components
   * @param {import("@jskit-ai/kernel/client/types").ClientLogger} capabilities.logger
   * @param {{ push: (path: string) => unknown }} capabilities.router
   * @param {import("./types.js").PushMobile | null} capabilities.mobile
   */
  setup({ components, logger, router, mobile }) {
    components.register("push.web.settings.section", defineAsyncComponent(() => import("./components/PushSettingsSection.vue")));
    return { push: createPushClient({ mobile, router, logger }) };
  },
  /**
   * @param {{ vueApp: import("@jskit-ai/kernel/client/types").ClientVueApp }} capabilities
   * @param {{ outputs: { push: import("./types.js").PushClient } }} lifecycle
   */
  boot({ vueApp }, { outputs }) {
    vueApp.provide(PUSH_CLIENT_KEY, outputs.push);
    outputs.push.start();
  },
  /** @param {unknown} _capabilities @param {{ outputs: { push: import("./types.js").PushClient } }} lifecycle */
  shutdown(_capabilities, { outputs }) {
    outputs.push.stop();
  }
});

export { PushClientProvider, createPushClient, usePushClient };
