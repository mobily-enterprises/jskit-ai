import { AppError } from "@jskit-ai/kernel/server/runtime";
import { resolveAssistantSurfaceConfig } from "../../shared/assistantSurfaces.js";
import { resolveAssistantServerConfig } from "./assistantServerConfig.js";

/**
 * The configured assistant surface, with whether its workspace's members share its conversations
 * (`sharedConversations`) and what a message sent while an answer is being written does (`whileAnswering`), or a 404.
 * @param {Record<string, any>} [appConfig]
 * @param {string} [targetSurfaceId]
 */
function requireAssistantSurface(appConfig = {}, targetSurfaceId = "") {
  const assistantSurface = resolveAssistantSurfaceConfig(appConfig, targetSurfaceId);
  if (assistantSurface) {
    const serverConfig = resolveAssistantServerConfig(appConfig, targetSurfaceId);
    return Object.freeze({
      ...assistantSurface,
      sharedConversations: serverConfig.conversations === "shared",
      whileAnswering: serverConfig.whileAnswering || "interrupt"
    });
  }

  throw new AppError(404, "Assistant not found.", { code: "assistant.runtime.route.assistantNotFound" });
}

export { requireAssistantSurface };
