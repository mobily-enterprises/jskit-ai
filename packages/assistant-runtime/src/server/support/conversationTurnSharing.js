import { APP_ENV_KEY, appEnvironment, isStagingOrProduction } from "@jskit-ai/kernel/shared/support/appEnvironment";

/** Says, in staging or production, that an application supplying its own conversations runs as one server only. */
const CONVERSATIONS_STAGING_OR_PRODUCTION_ACK_ENV_KEY = "JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK";

/**
 * Stops a staging or production startup whose `assistant.conversations` keeps its conversations in a storage without
 * turn leases (`readTurnLease` and `writeTurnLease`, which assistant-core's conversation storage contract names), so
 * a conversation's running turn, its Stop and its steers would stay in the memory of the server running it, unless
 * the application says it runs as one server only. Development and test start; the log names the gap. Every host sets
 * APP_ENV; one that has not is warned here, not refused, since nothing guesses it runs in staging or production.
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
  // Every host sets APP_ENV: a JSKIT server's startup and the security headers RealtimeProvider resolves refuse a missing
  // one. This check does not guess one either: a plain Fastify host (registerFastifyConversations) that has not set it
  // gets the warning, not the staging or production refusal.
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
