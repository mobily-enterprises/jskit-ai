import { ACCOUNT_SETTINGS_DEFAULTS } from "./accountSettingsRuntimeConstants.js";
import { isRecord, normalizeReturnToPath as normalizeSharedReturnToPath } from "@jskit-ai/kernel/shared/support";
import { matchesPathPrefix } from "@jskit-ai/kernel/shared/surface/paths";

const PATH_PROBE_ORIGIN = "http://return-to.invalid";

// Each section is a page under the settings' own path, so a returnTo naming any of them would leave the settings for
// the settings: the list's path and every path under it fall back. A surface at the root blocks only the root.
function normalizeReturnToPath(value, { fallback = "/", accountSettingsPath = "/account", allowedOrigins = [] } = {}) {
  const target = normalizeSharedReturnToPath(value, {
    fallback,
    allowedOrigins,
    blockedPathnames: [accountSettingsPath],
    pickFirstArrayValue: true
  });
  return matchesPathPrefix(new URL(target, PATH_PROBE_ORIGIN).pathname, accountSettingsPath) ? fallback : target;
}

function normalizeSettingsPayload(value) {
  return isRecord(value) ? value : {};
}

function normalizeAvatarSize(value) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric)) {
    return ACCOUNT_SETTINGS_DEFAULTS.preferences.avatarSize;
  }

  const clamped = Math.min(128, Math.max(32, numeric));
  return clamped;
}

export {
  normalizeAvatarSize,
  normalizeReturnToPath,
  normalizeSettingsPayload
};
