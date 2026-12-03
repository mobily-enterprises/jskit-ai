import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { checkAppVersion, readVersionFloors } from "./versionFloor.js";

const MobileCapacitorServerProvider = defineProvider({
  id: "mobile.capacitor.server",
  requires: {
    env: "runtime.env",
    fastify: "runtime.fastify"
  },
  /**
   * @param {object} dependencies
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} dependencies.fastify
   */
  setup({ env, fastify }) {
    const floors = readVersionFloors(env);
    fastify.addHook("onRequest", async (request) => {
      checkAppVersion(floors, request.headers);
    });
  }
});

export { MobileCapacitorServerProvider };
