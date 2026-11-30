import { toPositiveInteger } from "@jskit-ai/assistant-core/shared";
import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";

const assistantRuntimeConfig = Object.freeze({
  configTable: "assistant_config",
  conversationsTable: "assistant_conversations",
  messagesTable: "assistant_messages",
  turnRequestsTable: "assistant_turn_requests"
});

const DEFAULT_CONVERSATION_TITLE = "New conversation";

// A turn's time limit when the app's config names none.
const DEFAULT_TURN_TIMEOUT_MS = 120_000;

/**
 * A turn's time limit, the app's `assistant.timeoutMs`: the server stops a turn still running then, as Stop does,
 * and the browser ends the turn on screen.
 * @param {Record<string, any> | null | undefined} appConfig
 */
function resolveTurnTimeoutMs(appConfig) {
  return toPositiveInteger(normalizeObject(appConfig?.assistant).timeoutMs, DEFAULT_TURN_TIMEOUT_MS);
}

export { DEFAULT_CONVERSATION_TITLE, assistantRuntimeConfig, resolveTurnTimeoutMs };
