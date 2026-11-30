import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import {
  normalizeArray,
  normalizeObject,
  normalizeText
} from "@jskit-ai/kernel/shared/support/normalize";

const SUPPORTED_AI_PROVIDERS = Object.freeze(["openai", "deepseek", "anthropic"]);
const SUPPORTED_AI_PROVIDER_SET = new Set(SUPPORTED_AI_PROVIDERS);
const DEFAULT_AI_PROVIDER = "openai";
const DEFAULT_AI_TIMEOUT_MS = 120_000;
// The reasoning efforts an API conversation accepts: the AI SDK's standard reasoning levels, which
// each provider sends in its own format.
// The AI SDK's standard reasoning levels. "provider-default" sends no reasoning setting at all, for a model that
// cannot reason; "none" asks the model not to.
const AI_REASONING_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "provider-default"]);

function normalizeProvider(provider) {
  const normalizedProvider = normalizeText(provider).toLowerCase() || DEFAULT_AI_PROVIDER;
  if (SUPPORTED_AI_PROVIDER_SET.has(normalizedProvider)) {
    return normalizedProvider;
  }

  throw new TypeError(
    `Unsupported assistant provider: ${normalizedProvider}. Supported providers: ${SUPPORTED_AI_PROVIDERS.join(", ")}.`
  );
}

function normalizeTimeoutMs(value, fallback = DEFAULT_AI_TIMEOUT_MS) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return fallback;
  }

  return parsed;
}

function normalizeModel(value, fallback = "") {
  return normalizeText(value) || fallback;
}

function normalizeOptionalHttpUrl(value, { context = "assistant baseUrl" } = {}) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new TypeError(`${context} must be an absolute http(s) URL.`);
  }

  const protocol = String(parsed.protocol || "").toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    throw new TypeError(`${context} must be an absolute http(s) URL.`);
  }

  const serialized = parsed.toString();
  return serialized.replace(/\/+$/g, "") || serialized;
}

function createDisabledClient({ provider = DEFAULT_AI_PROVIDER, model = "" } = {}) {
  const disabledError = () => {
    throw new AppError(503, "Assistant provider is not configured.", { code: "assistant.provider.notConfigured" });
  };

  async function createChatCompletion() {
    disabledError();
  }

  async function createChatCompletionStream() {
    disabledError();
  }

  return Object.freeze({
    enabled: false,
    provider,
    defaultModel: model,
    createChatCompletion,
    createChatCompletionStream
  });
}

function createProviderRequestError({ status = 500, code = "assistant_provider_failed", message = "" } = {}) {
  const normalizedStatus = Number.isInteger(Number(status)) ? Number(status) : 500;
  const safeStatus = normalizedStatus >= 400 && normalizedStatus <= 599 ? normalizedStatus : 500;
  const normalizedCode = normalizeText(code) || "assistant_provider_failed";
  const normalizedMessage =
    normalizeText(message) || (safeStatus >= 500 ? "Assistant provider request failed." : "Request failed.");
  // A provider's own message is shown as sent; JSKIT's fallback sentences are named.
  const fallbackMessage = normalizeText(message) ? {} : safeStatus >= 500
    ? { messageCode: "assistant.provider.requestFailed" }
    : { messageCode: "assistant.provider.requestRejected" };

  return new AppError(safeStatus, normalizedMessage, {
    code: normalizedCode,
    ...fallbackMessage
  });
}

function normalizeContentText(content) {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((entry) => {
      if (typeof entry === "string") {
        return entry;
      }

      const block = normalizeObject(entry);
      if (block.type === "text") {
        return String(block.text || "");
      }

      return String(block.text || "");
    })
    .join("");
}

function parseJsonObjectOrDefault(value, fallback = {}) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }

  const source = normalizeText(value);
  if (!source) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(source);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore malformed JSON and fallback to empty object.
  }

  return fallback;
}

export {
  SUPPORTED_AI_PROVIDERS,
  DEFAULT_AI_PROVIDER,
  DEFAULT_AI_TIMEOUT_MS,
  AI_REASONING_EFFORTS,
  normalizeProvider,
  normalizeTimeoutMs,
  normalizeModel,
  normalizeOptionalHttpUrl,
  createDisabledClient,
  createProviderRequestError,
  normalizeObject,
  normalizeArray,
  normalizeContentText,
  parseJsonObjectOrDefault
};
