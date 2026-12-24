import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { APP_HEADERS } from "../shared/appHeaders.js";
import { checkAppVersion, readVersionFloors, requiredUpdate } from "./versionFloor.js";
import { readWellKnownFiles, registerWellKnownRoutes } from "./wellKnown.js";

// The devices' live-update routes (mobile-live-updates-core): what is current, a bundle's zip, a report. A phone below
// the bundle floor reaches them to fetch the bundle that lifts it above the floor, so the bundle floor never refuses them.
const DEVICE_LIVE_UPDATE_PATH = /^\/api\/mobile\/bundles\/(?:current|report|[^/]+\/download)$/u;

/** Whether the request goes to one of the devices' live-update routes. */
function reachesLiveUpdates(request) {
  return DEVICE_LIVE_UPDATE_PATH.test(String(request.url || "").split("?")[0]);
}

const MobileCapacitorServerProvider = defineProvider({
  id: "mobile.capacitor.server",
  requires: {
    config: "runtime.config",
    env: "runtime.env",
    fastify: "runtime.fastify"
  },
  /**
   * @param {object} dependencies
   * @param {import("@jskit-ai/kernel/server/types").RuntimeConfig} dependencies.config
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} dependencies.fastify
   */
  setup({ config, env, fastify }) {
    const floors = readVersionFloors(env);
    fastify.addHook("onRequest", async (request, reply) => {
      const update = requiredUpdate(floors, request.headers);
      if (update && !(update === "bundle" && reachesLiveUpdates(request))) {
        reply.header(APP_HEADERS.updateRequired, update);
        checkAppVersion(floors, request.headers);
      }
    });
    // Universal Links and App Links: apple-app-site-association and assetlinks.json.
    registerWellKnownRoutes(fastify, readWellKnownFiles(config, env));
  }
});

export { MobileCapacitorServerProvider };
