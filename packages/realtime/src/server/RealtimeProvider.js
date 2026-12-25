// readable-check: allow no-direct-knex - infrastructure: hands runtime.database, when the application has one, to realtimeFanout.js, the realtime_deliveries queue that carries events between servers when no Redis does
import { resolveSecurityHeaders } from "@jskit-ai/kernel/server/http";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { createProviderLogger } from "@jskit-ai/kernel/shared/support/providerLogger";
import { actionsNeedingAudienceScope } from "./realtimeAudience.js";
import { createRealtimeCapability } from "./realtimeCapability.js";
import {
  createSocketIoServer,
  resolveRealtimeRedisNamespace,
  resolveRealtimeRedisUrl
} from "./runtime.js";

function parseDebugFlag(value, fallback) {
  if (typeof value === "boolean") return value;
  const normalized = normalizeText(value).toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function debugEnabled(config, env) {
  return parseDebugFlag(env.JSKIT_REALTIME_DEBUG, parseDebugFlag(config.realtime?.debug, false));
}

const RealtimeProvider = defineProvider({
  id: "runtime.realtime",
  requires: {
    config: "runtime.config",
    env: "runtime.env",
    events: "runtime.events",
    fastify: "runtime.fastify",
    logger: "runtime.logger"
  },
  optional: {
    actions: "runtime.actions",
    appRoot: "runtime.app-root",
    audienceScope: "realtime.audience-scope",
    authService: "auth.service",
    database: "runtime.database"
  },
  provides: {
    realtime: "runtime.realtime"
  },
  /**
   * @param {object} dependencies
   * @param {import("@jskit-ai/kernel/server/types").RuntimeAppRoot | null} dependencies.appRoot
   * @param {import("./types.js").RealtimeAudienceScope | null} dependencies.audienceScope The contexts
   *   audiences read in, from RealtimeAudienceScopeFeature when the application registers it.
   * @param {import("@jskit-ai/auth-core/server/types").AuthService | null} dependencies.authService
   * @param {import("@jskit-ai/kernel/server/types").RuntimeConfig} dependencies.config
   * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase | null} dependencies.database The
   *   application's database: without Redis, it carries events to the other servers sharing it.
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} dependencies.events
   * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} dependencies.fastify
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
   */
  setup({ appRoot, audienceScope, authService, config, database, env, events, fastify, logger }) {
    const realtime = createRealtimeCapability({
      io: createSocketIoServer({ fastify, securityHeaders: resolveSecurityHeaders({ config, env }),
        upgradePaths: config.realtime?.upgradePaths ?? [] }),
      logger: createProviderLogger(logger, { debugEnabled: debugEnabled(config, env) }),
      authService,
      events,
      appRoot,
      audienceScope,
      redis: { redisUrl: resolveRealtimeRedisUrl(env), redisNamespace: resolveRealtimeRedisNamespace(env) },
      database,
      // auth-core's auth policy issues the tickets (POST /api/session/ticket); without it no ticket is valid.
      takeTicket: (ticket, purpose) =>
        (fastify.hasDecorator("takeConnectionTicket") ? fastify.takeConnectionTicket(ticket, purpose) : null)
    });
    return { realtime };
  },
  /**
   * Refuses to start when an action's events read their audience in the event's scope and no feature provides
   * `realtime.audience-scope`: each delivery would read with no context and miss the users.
   * @param {{ actions: import("@jskit-ai/kernel/server/types").ActionCatalogue | null,
   *   audienceScope: import("./types.js").RealtimeAudienceScope | null }} capabilities
   * @param {{ outputs: { realtime: import("./types.js").RuntimeRealtime } }} lifecycle
   */
  async boot({ actions, audienceScope }, { outputs }) {
    const needing = audienceScope ? [] : actionsNeedingAudienceScope(actions);
    if (needing.length > 0) {
      throw new Error(
        `Realtime events of ${needing.join(", ")} read their audience with audienceUsers in the event's scope, ` +
          "which needs realtime.audience-scope: register RealtimeAudienceScopeFeature " +
          "(@jskit-ai/realtime/server/RealtimeAudienceScopeFeature), or mark an audience that reads public tables only " +
          "with publicTablesOnly: true."
      );
    }
    await outputs.realtime.start();
  },
  /**
   * @param {unknown} _capabilities
   * @param {{ outputs: { realtime: import("./types.js").RuntimeRealtime } }} lifecycle
   */
  async shutdown(_capabilities, { outputs }) {
    await outputs.realtime.stop();
  }
});

export { RealtimeProvider };
