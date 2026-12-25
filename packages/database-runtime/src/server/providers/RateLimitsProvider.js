// readable-check: allow no-direct-knex - infrastructure: provides runtime.http.rate-limits by handing runtime.database's Knex to the shared rate-limit counters of rateLimits.js
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createDatabaseRateLimits } from "../rateLimits.js";

const RateLimitsProvider = defineProvider({
  id: "runtime.http.rate-limits",
  requires: {
    database: "runtime.database",
    logger: "runtime.logger"
  },
  provides: {
    rateLimits: "runtime.http.rate-limits"
  },
  /**
   * Routes' `rateLimit` counts in the application's database, which every server of the application shares
   * (`runtime.http` takes them as optional).
   * @param {object} dependencies
   * @param {import("../types.js").RuntimeDatabase} dependencies.database
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
   */
  setup({ database, logger }) {
    return { rateLimits: createDatabaseRateLimits({ knex: database.knex, logger }) };
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { rateLimits: import("../types.js").DatabaseRateLimits } }} lifecycle
   */
  boot(_dependencies, { outputs }) {
    outputs.rateLimits.start();
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { rateLimits: import("../types.js").DatabaseRateLimits } }} lifecycle
   */
  async shutdown(_dependencies, { outputs }) {
    await outputs.rateLimits.stop();
  }
});

export { RateLimitsProvider };
