import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import { resolveAssistantSurfaceConfig } from "../../shared/assistantSurfaces.js";
import { resolveAssistantServerConfig, resolveAssistantServerConfigMap } from "./assistantServerConfig.js";

/**
 * The surfaces whose conversations read and rewrite their workspace's assistant memory
 * (`assistantServer.<surfaceId>.memory: "workspace"`), by id.
 * @param {Record<string, any>} appConfig
 * @returns {string[]}
 */
function assistantMemorySurfaces(appConfig) {
  return Object.entries(resolveAssistantServerConfigMap(appConfig))
    .filter(([, entry]) => entry.memory === "workspace")
    .map(([surfaceId]) => surfaceId);
}

/**
 * Whether the surface's conversations read and rewrite their workspace's assistant memory; a surface that does not
 * (a privacy class) never sees it.
 * @param {Record<string, any>} appConfig
 * @param {string} targetSurfaceId
 */
function keepsAssistantMemory(appConfig, targetSurfaceId) {
  const surfaceId = normalizeSurfaceId(targetSurfaceId);
  return Boolean(surfaceId) && resolveAssistantServerConfig(appConfig, surfaceId).memory === "workspace";
}

/**
 * Refuses, at boot, a surface that keeps an assistant memory where it cannot: its runtime surface has no workspace for
 * the memory to belong to, or the application supplies its own conversations (`hosted`), whose prompts the host builds.
 * @param {Record<string, any>} appConfig
 * @param {{ hosted: boolean }} options
 */
function assertAssistantMemory(appConfig, { hosted }) {
  for (const surfaceId of assistantMemorySurfaces(appConfig)) {
    if (hosted) {
      throw new TypeError(`assistantServer.${surfaceId}.memory is "workspace", but the application supplies ` +
        "assistant.conversations, whose host builds its prompts and tools: remove the setting, or keep conversations in the " +
        "assistant's own tables (AssistantStoreFeature).");
    }
    if (resolveAssistantSurfaceConfig(appConfig, surfaceId)?.runtimeSurfaceRequiresWorkspace !== true) {
      throw new TypeError(`assistantServer.${surfaceId}.memory is "workspace", but its runtime surface has no workspace; ` +
        "the assistant memory belongs to a workspace. Use a surface with requiresWorkspace, or remove the setting.");
    }
  }
}

export { assertAssistantMemory, assistantMemorySurfaces, keepsAssistantMemory };
