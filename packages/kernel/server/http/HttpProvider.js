import { defineProvider } from "../../shared/capabilities/defineProvider.js";
import { createCapabilityHttpRuntime } from "./capabilityHttpRuntime.js";
import { createProcessRateLimits } from "./processRateLimits.js";

const HttpProvider = defineProvider({
  id: "runtime.http",
  requires: {
    actions: "runtime.actions",
    fastify: "runtime.fastify"
  },
  optional: {
    env: "runtime.env",
    rateLimits: "runtime.http.rate-limits"
  },
  provides: {
    http: "runtime.http"
  },
  /**
   * Routes' `rateLimit` counts in `runtime.http.rate-limits` when a package provides it (database-runtime's, which
   * every server of the application shares), otherwise in this process alone (createProcessRateLimits).
   * @param {object} dependencies
   * @param {import("../types.js").ActionCatalogue} dependencies.actions
   * @param {import("../types.js").RuntimeFastify} dependencies.fastify
   * @param {import("../types.js").RuntimeEnv | null} dependencies.env Null in a runtime that seeds no runtime.env.
   * @param {import("../types.js").RuntimeHttpRateLimits | null} dependencies.rateLimits
   */
  setup({ actions, fastify, env, rateLimits }) {
    return {
      http: createCapabilityHttpRuntime({
        actions,
        fastify,
        rateLimits: rateLimits ?? createProcessRateLimits(),
        env: env || {}
      })
    };
  },
  /**
   * @param {object} _dependencies
   * @param {{ outputs: { http: import("../types.js").RuntimeHttp } }} lifecycle
   */
  async boot(_dependencies, { outputs }) {
    await outputs.http.start();
  }
});

export { HttpProvider };
