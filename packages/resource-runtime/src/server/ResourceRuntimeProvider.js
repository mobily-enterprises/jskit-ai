// readable-check: allow no-direct-knex - infrastructure: provides runtime.resources, the resource runtime on runtime.database's Knex that every table resource's handle runs on
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { changeHorizonScopeOf } from "./changeHorizon.js";
import { createResourceHost } from "./resourceHost.js";
import { createResourceRuntime } from "./resourceRuntime.js";
import { registerServerRuntime } from "./standaloneResources.js";

const ResourceRuntimeProvider = defineProvider({
  id: "runtime.resources",
  requires: {
    database: "runtime.database",
    logger: "runtime.logger"
  },
  // DB_CHANGE_HORIZON comes from the app's env; a runtime started without one, such as a standalone script's, keeps the
  // server-wide horizon.
  optional: {
    env: "runtime.env"
  },
  provides: {
    resources: "runtime.resources"
  },
  /**
   * `runtime.resources`, through which features own their tables, on one
   * json-rest-api host.
   * @param {object} dependencies
   * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase} dependencies.database
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv | undefined} dependencies.env DB_CHANGE_HORIZON: which open transactions
   *   a handle's changeHorizon() waits on, "server" (the default) or "database" (changeHorizon.js).
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
   */
  async setup({ database, env, logger }) {
    const api = await createResourceHost({ knex: database.knex, logger });
    const resources = createResourceRuntime({ api, changeHorizonScope: env ? changeHorizonScopeOf(env) : "server" });
    registerServerRuntime(database.knex, resources);
    return { resources };
  }
});

export { ResourceRuntimeProvider };
