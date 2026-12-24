import { normalizePathname } from "../surface/paths.js";
import { isRecord } from "./normalize.js";

const SAME_ORIGIN_PROBE = "http://return-to.invalid";

/**
 * Browsers read "/\\host" and "/<tab>/host" as another site, so a path counts
 * only if it resolves on the page's own origin.
 */
function staysOnSameOrigin(path) {
  try {
    return new URL(path, SAME_ORIGIN_PROBE).origin === SAME_ORIGIN_PROBE;
  } catch {
    return false;
  }
}

function normalizeHttpOrigin(value = "") {
  const rawValue = String(value || "").trim();
  if (!rawValue) {
    return "";
  }

  try {
    const parsed = new URL(rawValue);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

function normalizeAllowedOrigins(allowedOrigins = []) {
  const source = Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins];
  const normalizedOrigins = [];

  for (const originValue of source) {
    const normalizedOrigin = normalizeHttpOrigin(originValue);
    if (!normalizedOrigin || normalizedOrigins.includes(normalizedOrigin)) {
      continue;
    }
    normalizedOrigins.push(normalizedOrigin);
  }

  return normalizedOrigins;
}

function appendNormalizedOrigin(origins, value) {
  const normalizedOrigin = normalizeHttpOrigin(value);
  if (!normalizedOrigin || origins.includes(normalizedOrigin)) {
    return;
  }
  origins.push(normalizedOrigin);
}

function resolveAllowedOriginsFromSurfaceDefinitions(surfaceDefinitions = {}, { seedOrigins = [] } = {}) {
  const resolvedOrigins = normalizeAllowedOrigins(seedOrigins);
  const source =
    isRecord(surfaceDefinitions)
      ? surfaceDefinitions
      : {};

  for (const definition of Object.values(source)) {
    if (!definition || typeof definition !== "object") {
      continue;
    }

    appendNormalizedOrigin(resolvedOrigins, definition.origin);
  }

  return resolvedOrigins;
}

function normalizeBlockedPathnames(blockedPathnames = []) {
  const source = Array.isArray(blockedPathnames) ? blockedPathnames : [blockedPathnames];
  const normalizedPathnames = [];

  for (const pathnameValue of source) {
    const rawPathname = String(pathnameValue || "").trim();
    if (!rawPathname) {
      continue;
    }
    const normalizedPathname = normalizePathname(rawPathname);
    if (normalizedPathnames.includes(normalizedPathname)) {
      continue;
    }
    normalizedPathnames.push(normalizedPathname);
  }

  return normalizedPathnames;
}

/**
 * Where to send someone back to: a path on the page's own origin, or an absolute http(s) URL whose origin
 * `allowedOrigins` names. Anything else, an absolute URL when no origin is allowed included, gives `fallback`.
 * @param {unknown} value
 * @param {{ fallback?: string, allowedOrigins?: string | string[], blockedPathnames?: string | string[], pickFirstArrayValue?: boolean }} [options]
 * @returns {string}
 */
function normalizeReturnToPath(
  value,
  {
    fallback = "/",
    allowedOrigins = [],
    blockedPathnames = [],
    pickFirstArrayValue = false
  } = {}
) {
  const source = pickFirstArrayValue && Array.isArray(value) ? value[0] : value;
  const rawValue = String(source || "").trim();
  if (!rawValue) {
    return fallback;
  }

  const normalizedBlockedPathnames = normalizeBlockedPathnames(blockedPathnames);

  if (rawValue.startsWith("/") && !rawValue.startsWith("//")) {
    if (!staysOnSameOrigin(rawValue)) {
      return fallback;
    }
    const normalizedPathname = normalizePathname(rawValue);
    if (normalizedBlockedPathnames.includes(normalizedPathname)) {
      return fallback;
    }
    return rawValue;
  }

  let parsed;
  try {
    parsed = new URL(rawValue);
  } catch {
    return fallback;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fallback;
  }

  // An absolute URL must name an allowed origin; with none allowed, only a path on the page's own origin is kept.
  const normalizedAllowedOrigins = normalizeAllowedOrigins(allowedOrigins);
  if (!normalizedAllowedOrigins.includes(parsed.origin)) {
    return fallback;
  }

  const normalizedPathname = normalizePathname(parsed.pathname);
  if (normalizedBlockedPathnames.includes(normalizedPathname)) {
    return fallback;
  }

  return parsed.toString();
}

export {
  normalizeAllowedOrigins,
  normalizeHttpOrigin,
  normalizeReturnToPath,
  resolveAllowedOriginsFromSurfaceDefinitions
};
