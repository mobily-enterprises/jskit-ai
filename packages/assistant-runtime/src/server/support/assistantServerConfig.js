import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import { isRecord, normalizeObject, normalizeText, normalizeUniqueTextList } from "@jskit-ai/kernel/shared/support/normalize";
import { resolveAssistantSurfaceConfig } from "../../shared/assistantSurfaces.js";
import {
  AI_REASONING_EFFORTS,
  DEFAULT_AI_TIMEOUT_MS,
  normalizeOptionalHttpUrl,
  normalizeTimeoutMs
} from "@jskit-ai/assistant-core/server";

const SETTINGS_UPDATE_REQUIRE_MODES = Object.freeze(["authenticated", "all", "any"]);
// The most a surface may raise its application tool argument and result limits to: 1 MiB.
const MAX_TOOL_BYTES_CEILING = 1024 * 1024;
// The most application tool calls a surface may allow one turn.
const MAX_TOOL_CALLS_CEILING = 1000;
const MAX_ALWAYS_AVAILABLE_TOOLS_CEILING = 100;

/**
 * Who may change a surface's assistant settings, as configured: a permission, an auth policy
 * (`{ require, permissions }`), or null for the surface's default.
 * @param {unknown} value
 * @param {string} targetSurfaceId
 */
function normalizeSettingsUpdatePermission(value, targetSurfaceId) {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "string" && normalizeText(value)) {
    return Object.freeze({
      require: "all",
      permissions: Object.freeze([normalizeText(value)])
    });
  }
  const permissions = isRecord(value) ? normalizeUniqueTextList(value.permissions) : [];
  if (isRecord(value) && SETTINGS_UPDATE_REQUIRE_MODES.includes(value.require) && (value.require === "authenticated" || permissions.length > 0)) {
    return Object.freeze({
      require: value.require,
      permissions: Object.freeze(permissions)
    });
  }
  throw new TypeError(
    `assistantServer.${targetSurfaceId}.settingsUpdatePermission must be a permission or { require: "authenticated" | "all" | "any", permissions }.`
  );
}

/**
 * A surface's limit in bytes on its application tool calls' arguments (`maxToolArgumentBytes`) or
 * results (`maxToolResultBytes`), as configured, or null for the tool catalogue's default (32 KiB of
 * arguments, 48 KiB of result).
 * @param {Record<string, unknown>} entry
 * @param {"maxToolArgumentBytes" | "maxToolResultBytes"} key
 * @param {string} targetSurfaceId
 */
function normalizeMaxToolBytes(entry, key, targetSurfaceId) {
  const value = entry[key];
  if (value === undefined) {
    return null;
  }
  if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_TOOL_BYTES_CEILING) {
    return value;
  }
  throw new TypeError(
    `assistantServer.${targetSurfaceId}.${key} must be a whole number of bytes from 1 to ${MAX_TOOL_BYTES_CEILING} (1 MiB).`
  );
}

/**
 * A surface's application tool calls a turn (`maxToolCalls`), as configured, or null for the runtime's 32. An
 * assistant that works across a large action catalogue (discovery, contract and execution for each action) needs more.
 * @param {Record<string, unknown>} entry
 * @param {string} targetSurfaceId
 */
function normalizeMaxToolCalls(entry, targetSurfaceId) {
  const value = entry.maxToolCalls;
  if (value === undefined) {
    return null;
  }
  if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_TOOL_CALLS_CEILING) {
    return value;
  }
  throw new TypeError(
    `assistantServer.${targetSurfaceId}.maxToolCalls must be a whole number of tool calls from 1 to ${MAX_TOOL_CALLS_CEILING}.`
  );
}

/**
 * The actions a surface offers directly beside action discovery (`maxAlwaysAvailableTools`), as configured, or null for
 * the catalogue's 8. A surface whose always-available and unsaved actions outnumber them does not start.
 * @param {Record<string, unknown>} entry
 * @param {string} targetSurfaceId
 */
function normalizeMaxAlwaysAvailableTools(entry, targetSurfaceId) {
  const value = entry.maxAlwaysAvailableTools;
  if (value === undefined) {
    return null;
  }
  if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_ALWAYS_AVAILABLE_TOOLS_CEILING) {
    return value;
  }
  throw new TypeError(
    `assistantServer.${targetSurfaceId}.maxAlwaysAvailableTools must be a whole number of actions from 1 to ${MAX_ALWAYS_AVAILABLE_TOOLS_CEILING}.`
  );
}

/**
 * Whether a surface's API replies get the answer checks (`answerChecks`), which send a reply with raw markup, one
 * that stops at announcing its next step, or one claiming actions it did not take back to the model once: true
 * when absent.
 * @param {Record<string, unknown>} entry
 * @param {string} targetSurfaceId
 */
function normalizeAnswerChecks(entry, targetSurfaceId) {
  const value = entry.answerChecks;
  if (value === undefined || typeof value === "boolean") return value !== false;
  throw new TypeError(`assistantServer.${targetSurfaceId}.answerChecks must be true or false.`);
}

/**
 * Who sees a surface's conversations (`conversations`): "private", only the person who started each one, as when
 * absent, or "shared", every member of the conversation's workspace. Both read the same rows.
 * @param {Record<string, unknown>} entry
 * @param {string} targetSurfaceId
 */
function normalizeConversationVisibility(entry, targetSurfaceId) {
  const value = entry.conversations;
  if (value === undefined) return "private";
  if (value === "private" || value === "shared") return value;
  throw new TypeError(`assistantServer.${targetSurfaceId}.conversations must be "private" or "shared".`);
}

/**
 * Whether a surface's conversations read and rewrite their workspace's assistant memory (`memory`): "workspace" does,
 * "none", as when absent, never sees it. A surface that keeps "none" is a privacy class, such as a learner's private
 * thread: neither its turns nor its tools ever read the workspace's memory.
 * @param {Record<string, unknown>} entry
 * @param {string} targetSurfaceId
 */
function normalizeMemory(entry, targetSurfaceId) {
  const value = entry.memory;
  if (value === undefined) return "none";
  if (value === "workspace" || value === "none") return value;
  throw new TypeError(`assistantServer.${targetSurfaceId}.memory must be "workspace" or "none".`);
}

/**
 * What a message sent while the conversation's answer is being written does (`whileAnswering`): "interrupt", as when
 * absent, stops that answer and is answered next with the whole conversation in view, or "wait", which lets the answer
 * finish and answers the message after it.
 * @param {Record<string, unknown>} entry
 * @param {string} targetSurfaceId
 */
function normalizeWhileAnswering(entry, targetSurfaceId) {
  const value = entry.whileAnswering;
  if (value === undefined) return "interrupt";
  if (value === "interrupt" || value === "wait") return value;
  throw new TypeError(`assistantServer.${targetSurfaceId}.whileAnswering must be "interrupt" or "wait".`);
}

/**
 * A surface's reasoning effort, as configured (`effort`, or its `<prefix>_AI_EFFORT`), or "" for the
 * engine's default, which asks for reasoning in the DeepSeek and Anthropic formats.
 * @param {unknown} value
 * @param {string} name What the error names: the config key or the environment variable.
 */
function normalizeEffort(value, name) {
  const effort = normalizeText(value);
  if (!effort || AI_REASONING_EFFORTS.includes(effort)) return effort;
  throw new TypeError(`${name} must be one of ${AI_REASONING_EFFORTS.join(", ")}.`);
}

function resolveAssistantServerConfigMap(appConfig) {
  const source = normalizeObject(appConfig?.assistantServer);
  const resolved = {};

  for (const [rawSurfaceId, rawEntry] of Object.entries(source)) {
    const targetSurfaceId = normalizeSurfaceId(rawSurfaceId);
    const entry = normalizeObject(rawEntry);
    if (!targetSurfaceId) {
      continue;
    }

    const effort = normalizeEffort(entry.effort, `assistantServer.${targetSurfaceId}.effort`);
    resolved[targetSurfaceId] = Object.freeze({
      aiIntegrationId: normalizeText(entry.aiIntegrationId),
      aiIntegrationIds: Object.freeze(normalizeUniqueTextList(entry.aiIntegrationIds)),
      aiConfigPrefix: normalizeText(entry.aiConfigPrefix),
      provider: normalizeText(entry.provider).toLowerCase(),
      apiKey: normalizeText(entry.apiKey),
      baseUrl: normalizeText(entry.baseUrl),
      model: normalizeText(entry.model),
      ...(effort ? { effort } : {}),
      timeoutMs: entry.timeoutMs,
      barredActionIds: Object.freeze(normalizeUniqueTextList(entry.barredActionIds, { acceptSingle: true })),
      toolSkipActionPrefixes: Object.freeze(normalizeUniqueTextList(entry.toolSkipActionPrefixes, { acceptSingle: true })),
      maxToolArgumentBytes: normalizeMaxToolBytes(entry, "maxToolArgumentBytes", targetSurfaceId),
      maxToolResultBytes: normalizeMaxToolBytes(entry, "maxToolResultBytes", targetSurfaceId),
      maxToolCalls: normalizeMaxToolCalls(entry, targetSurfaceId),
      maxAlwaysAvailableTools: normalizeMaxAlwaysAvailableTools(entry, targetSurfaceId),
      answerChecks: normalizeAnswerChecks(entry, targetSurfaceId),
      conversations: normalizeConversationVisibility(entry, targetSurfaceId),
      whileAnswering: normalizeWhileAnswering(entry, targetSurfaceId),
      memory: normalizeMemory(entry, targetSurfaceId),
      settingsUpdatePermission: normalizeSettingsUpdatePermission(entry.settingsUpdatePermission, targetSurfaceId)
    });
  }

  return Object.freeze(resolved);
}

function resolveAssistantServerConfig(appConfig = {}, targetSurfaceId = "") {
  const normalizedTargetSurfaceId = normalizeSurfaceId(targetSurfaceId);
  if (!normalizedTargetSurfaceId) {
    return Object.freeze({});
  }

  const serverConfigMap = resolveAssistantServerConfigMap(appConfig);
  return serverConfigMap[normalizedTargetSurfaceId] || Object.freeze({});
}

/**
 * Whether the surface's conversations are shared by its workspace's members (`assistantServer.<id>.conversations`).
 * @param {Record<string, any>} appConfig
 * @param {string} targetSurfaceId
 */
function sharesConversations(appConfig, targetSurfaceId) {
  return resolveAssistantServerConfig(appConfig, targetSurfaceId).conversations === "shared";
}

/**
 * Refuses, at boot, a surface whose conversations are shared when they cannot be: its runtime surface has no
 * workspace for them to be shared in, or the application supplies its own conversations (`hosted`), whose host decides
 * who sees them.
 * @param {Record<string, any>} appConfig
 * @param {{ hosted?: boolean }} [options]
 */
function assertConversationVisibility(appConfig, { hosted = false } = {}) {
  for (const [targetSurfaceId, entry] of Object.entries(resolveAssistantServerConfigMap(appConfig))) {
    if (entry.conversations !== "shared") continue;
    if (hosted) {
      throw new TypeError(`assistantServer.${targetSurfaceId}.conversations is "shared", but the application supplies ` +
        "assistant.conversations, whose host decides who sees them: remove the setting, or keep conversations in the " +
        "assistant's own tables (AssistantStoreFeature).");
    }
    if (resolveAssistantSurfaceConfig(appConfig, targetSurfaceId)?.runtimeSurfaceRequiresWorkspace !== true) {
      throw new TypeError(`assistantServer.${targetSurfaceId}.conversations is "shared", but its runtime surface has no ` +
        "workspace; shared conversations belong to a workspace. Use a surface with requiresWorkspace, or remove the setting.");
    }
  }
}

function readPrefixedEnvValue(env = {}, prefix = "", key = "") {
  const normalizedPrefix = normalizeText(prefix);
  const normalizedKey = normalizeText(key);
  if (!normalizedPrefix || !normalizedKey) {
    return "";
  }

  return normalizeText(env[`${normalizedPrefix}_${normalizedKey}`]);
}

function resolveAssistantAiConfig({ appConfig = {}, env = {} } = {}, targetSurfaceId = "") {
  const surfaceServerConfig = resolveAssistantServerConfig(appConfig, targetSurfaceId);
  const normalizedTargetSurfaceId = normalizeSurfaceId(targetSurfaceId);
  if (!normalizedTargetSurfaceId) {
    throw new Error("assistant AI config requires targetSurfaceId.");
  }

  const aiConfigPrefix = normalizeText(surfaceServerConfig.aiConfigPrefix);
  if (!aiConfigPrefix) {
    throw new Error(
      `assistant server config for surface "${normalizedTargetSurfaceId}" requires assistantServer.${normalizedTargetSurfaceId}.aiConfigPrefix.`
    );
  }

  const provider = normalizeText(
    readPrefixedEnvValue(env, aiConfigPrefix, "AI_PROVIDER") || surfaceServerConfig.provider
  ).toLowerCase() || "openai";
  const apiKey = normalizeText(
    readPrefixedEnvValue(env, aiConfigPrefix, "AI_API_KEY") || surfaceServerConfig.apiKey
  );
  const baseUrl = normalizeOptionalHttpUrl(
    readPrefixedEnvValue(env, aiConfigPrefix, "AI_BASE_URL") || surfaceServerConfig.baseUrl,
    {
      context: "assistant AI_BASE_URL"
    }
  );
  const model = normalizeText(
    readPrefixedEnvValue(env, aiConfigPrefix, "AI_MODEL") || surfaceServerConfig.model
  );
  const effort = normalizeEffort(readPrefixedEnvValue(env, aiConfigPrefix, "AI_EFFORT"), `${aiConfigPrefix}_AI_EFFORT`) ||
    surfaceServerConfig.effort || "";
  const timeoutMs = normalizeTimeoutMs(
    readPrefixedEnvValue(env, aiConfigPrefix, "AI_TIMEOUT_MS") || surfaceServerConfig.timeoutMs,
    DEFAULT_AI_TIMEOUT_MS
  );

  return Object.freeze({
    aiConfigPrefix,
    ai: Object.freeze({
      enabled: Boolean(apiKey),
      provider,
      apiKey,
      baseUrl,
      model,
      ...(effort ? { effort } : {}),
      timeoutMs
    })
  });
}

export {
  assertConversationVisibility,
  sharesConversations,
  resolveAssistantServerConfigMap,
  resolveAssistantServerConfig,
  resolveAssistantAiConfig
};
