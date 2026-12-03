import { defineFeature } from "@jskit-ai/kernel/server/features";
import { mobileBundleChannelResource, mobileBundleResource } from "../shared/liveUpdateResources.js";
import { createLiveUpdateActions } from "./liveUpdateActions.js";
import { registerLiveUpdateRoutes } from "./liveUpdateRoutes.js";
import { createLiveUpdates } from "./liveUpdates.js";

const LiveUpdatesFeature = defineFeature({
  id: "mobile-live-updates.core",
  domain: "mobile-live-updates",
  owns: [mobileBundleResource, mobileBundleChannelResource],
  systemScope: "offer the app's live bundles to every device, and record what operators and devices do with them",
  requires: {
    env: "runtime.env",
    http: "runtime.http",
    storage: "runtime.storage"
  },
  optional: {
    authorize: "mobile-live-updates.authorize"
  },
  provides: {
    liveUpdates: "mobile-live-updates.core"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} capabilities.http
   * @param {import("./types.js").BundleStorage} capabilities.storage
   * @param {{ mobileBundles: import("@jskit-ai/resource-runtime/server/types").ResourceHandle, mobileBundleChannels: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} capabilities.resources
   * @param {(reason: string) => object} capabilities.systemContext
   * @param {import("./types.js").LiveUpdatesAuthorize | null} capabilities.authorize Who manages bundles; no one
   *   without it.
   */
  setup({ env, http, storage, resources, systemContext, authorize }) {
    const liveUpdates = createLiveUpdates({
      bundles: resources.mobileBundles,
      channels: resources.mobileBundleChannels,
      storage,
      authorize: authorize ?? null,
      publicKey: String(env.MOBILE_BUNDLE_PUBLIC_KEY || "").trim(),
      systemOptions: Object.freeze({ context: systemContext("offer the app's live bundles to every device and record what is done with them") })
    });
    registerLiveUpdateRoutes(http.router, { liveUpdates });
    return { liveUpdates };
  },
  actions({ liveUpdates }) {
    return createLiveUpdateActions({ liveUpdates });
  }
});

export { LiveUpdatesFeature };
