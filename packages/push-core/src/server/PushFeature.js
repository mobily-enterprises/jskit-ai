import { defineFeature } from "@jskit-ai/kernel/server/features";
import { appEnvironment } from "@jskit-ai/kernel/shared/support/appEnvironment";
import { pushDeviceResource, pushPauseResource, pushSettingsResource } from "../shared/pushResources.js";
import { createDeviceRegistry } from "./deviceRegistry.js";
import { createPushActions } from "./pushActions.js";
import { createPushPauses } from "./pushPauses.js";
import { registerPushRoutes } from "./pushRoutes.js";
import { createPushSenders } from "./pushSenders.js";
import { createPush } from "./pushService.js";
import { createPushSettings } from "./pushSettings.js";

const PushFeature = defineFeature({
  id: "push.core",
  domain: "push",
  owns: [pushDeviceResource, pushSettingsResource, pushPauseResource],
  systemScope: "send each notification to every device of the people it is for, and move a device to the person signed in on it",
  requires: {
    env: "runtime.env",
    events: "runtime.events",
    http: "runtime.http",
    logger: "runtime.logger"
  },
  provides: {
    push: "push.core"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} capabilities.events
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} capabilities.http
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} capabilities.logger
   * @param {{ pushDevices: import("@jskit-ai/resource-runtime/server/types").ResourceHandle, pushSettings: import("@jskit-ai/resource-runtime/server/types").ResourceHandle, pushPauses: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} capabilities.resources
   * @param {(reason: string) => object} capabilities.systemContext
   */
  setup({ env, events, http, logger, resources, systemContext }) {
    const { senders, vapidPublicKey, close } = createPushSenders({ env, fetchImpl: globalThis.fetch, now: () => Date.now() });
    const push = createPush({
      devices: createDeviceRegistry({ pushDevices: resources.pushDevices }),
      settings: createPushSettings({ pushSettings: resources.pushSettings }),
      pauses: createPushPauses({ pushPauses: resources.pushPauses }),
      senders,
      vapidPublicKey,
      environment: appEnvironment(env),
      logger,
      systemOptions: Object.freeze({ context: systemContext("send notifications to people's devices and move a device to the person signed in on it") }),
      now: () => Date.now(),
      close
    });
    registerPushRoutes(http.router);
    // A deleted account's devices and settings go with it (users-core's account.deleting).
    events.register({ id: "push.account-deleting", matches: (event) => event.type === "account.deleting", handle: push.forgetAccount });
    return { push };
  },
  actions({ push }) {
    return createPushActions({ push });
  },
  /** @param {unknown} _capabilities @param {{ outputs: { push: import("./types.js").Push } }} lifecycle */
  shutdown(_capabilities, { outputs }) {
    outputs.push.close();
  }
});

export { PushFeature };
