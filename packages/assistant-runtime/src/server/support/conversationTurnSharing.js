import { APP_ENV_KEY, appEnvironment, isStagingOrProduction } from "@jskit-ai/kernel/shared/support/appEnvironment";

/** Says, in staging or production, that an application supplying its own conversations runs as one server only. */
const CONVERSATIONS_STAGING_OR_PRODUCTION_ACK_ENV_KEY = "JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK";

/**
 * Stops a staging or production startup whose `assistant.conversations` keeps its conversations in a storage without
 * turn leases (`readTurnLease` and `writeTurnLease`, which assistant-core's conversation storage contract names), so
 * a conversation's running turn, its Stop and its steers would stay in the memory of the server running it, unless
 * the application says it runs as one server only. Development and test start, and so does a host that names no
 * APP_ENV; the log names the gap.
 * @param {object} dependencies
 * @param {import("../types.js").ConversationRuntime} dependencies.conversationRuntime
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function assertConversationTurnsShared({ conversationRuntime, env, logger }) {
  // readable-check: allow method-probe - input validation: the host supplies its conversation runtime
  if (!Array.isArray(conversationRuntime.missingTurnLeaseMethods)) throw new TypeError("assistant.conversations requires createConversationRuntime().");
  const missing = conversationRuntime.missingTurnLeaseMethods;
  if (!missing.length) return;
  const gap = `assistant.conversations keeps its conversations in a storage without ${missing.map(name => `${name}()`).join(" and ")}, ` +
    "so a conversation's running turn, its Stop and its steers stay in the memory of the server running it, and a request " +
    "that reaches another server does not find them.";
  // A plain Fastify host (registerFastifyConversations) may name no APP_ENV, which only a JSKIT server's startup requires.
  if (!String(env[APP_ENV_KEY] ?? "").trim() || !isStagingOrProduction(env)) {
    logger.warn({ missingTurnLeaseMethods: missing }, `${gap} Add them before running more than one server.`);
    return;
  }
  if (String(env[CONVERSATIONS_STAGING_OR_PRODUCTION_ACK_ENV_KEY] ?? "").trim() === "true") return;
  throw new Error(
    `${gap} With ${APP_ENV_KEY}=${appEnvironment(env)}, add readTurnLease(scope) and writeTurnLease(scope, version, lease) to the ` +
      "storage given to createConversationRuntime (verifyConversationStorageContract from " +
      "@jskit-ai/assistant-core/testing/conversation-storage checks them), or, when the application runs as one server only, " +
      `set ${CONVERSATIONS_STAGING_OR_PRODUCTION_ACK_ENV_KEY}=true.`
  );
}

export { CONVERSATIONS_STAGING_OR_PRODUCTION_ACK_ENV_KEY, assertConversationTurnsShared };
