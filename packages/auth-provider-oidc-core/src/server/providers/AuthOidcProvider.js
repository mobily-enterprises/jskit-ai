// readable-check: allow no-direct-knex - infrastructure: hands runtime.database to the OIDC relying party's protocol-state store (lib/store.js): the clients it registered at each issuer, the sessions their tokens opened and the back-channel logout token ids it has seen
import {
  attachDeferredAuthService,
  createDeferredAuthService
} from "@jskit-ai/auth-core/server/deferredAuthService";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createBackchannelLogout } from "../lib/backchannelLogout.js";
import { resolveOidcConfig } from "../lib/config.js";
import { createIssuerClient } from "../lib/issuer.js";
import { registerOidcRoutes } from "../lib/routes.js";
import { createOidcAuthService } from "../lib/service.js";
import { createOidcStore } from "../lib/store.js";

const AuthOidcProvider = defineProvider({
  id: "auth.oidc",
  requires: {
    appRoot: "runtime.app-root",
    database: "runtime.database",
    env: "runtime.env",
    extensions: "auth.extensions",
    fastify: "runtime.fastify",
    logger: "runtime.logger"
  },
  optional: {
    profileProjector: "auth.profile.projector",
    profiles: "users.profiles"
  },
  provides: {
    authService: "auth.service"
  },
  setup() {
    return { authService: createDeferredAuthService() };
  },
  /**
   * @param {object} dependencies
   * @param {import("@jskit-ai/kernel/server/types").RuntimeAppRoot} dependencies.appRoot
   * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase} dependencies.database
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
   * @param {import("@jskit-ai/auth-core/server/types").AuthExtensions} dependencies.extensions
   * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} dependencies.fastify
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
   * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector | null} dependencies.profileProjector The `auth.profile.projector`, when one is installed.
   * @param {import("../lib/store.js").OidcKnownUsers | null} dependencies.profiles users-core's `users.profiles`, when it is installed.
   */
  async boot({ appRoot, database, env, extensions, fastify, logger, profileProjector, profiles }, { outputs }) {
    const config = resolveOidcConfig({ env, appRoot });
    const store = createOidcStore({ database, profiles: profiles ?? null });
    const issuer = createIssuerClient({ config, store, logger });
    const baseService = createOidcAuthService({
      config,
      store,
      issuer,
      profileProjector: profileProjector ?? noAppProfiles,
      logger
    });
    const authService = extensions.decorateService(baseService);
    // readable-check: allow setter-seam - deferred until boot: auth.service is built after every setup has registered its auth extensions, and those setups already receive it
    attachDeferredAuthService(outputs.authService, authService);
    await registerOidcRoutes(fastify, {
      authService,
      backchannelLogout: createBackchannelLogout({ config, store, issuer })
    });
    if (config.appPublicOrigin && !config.setupProblem) {
      // Registering early lets the hub's owner approve this address before anyone signs in.
      issuer.clientFor(config.appPublicOrigin, { appName: config.appName }).catch((error) => {
        logger.info({ reason: error?.message }, "OIDC client is not ready yet; sign-in will retry.");
      });
    }
  }
});

export { AuthOidcProvider };
