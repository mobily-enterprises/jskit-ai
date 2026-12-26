import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";

// The app's `users.avatars`: where profile pictures come from.
const AVATAR_MODE_UPLOAD = "upload";
const AVATAR_MODE_UPLOAD_ONLY = "upload-only";
const AVATAR_MODE_GRAVATAR = "gravatar";
const AVATAR_MODE_NONE = "none";
const AVATAR_MODES = Object.freeze([AVATAR_MODE_UPLOAD, AVATAR_MODE_UPLOAD_ONLY, AVATAR_MODE_GRAVATAR, AVATAR_MODE_NONE]);

/**
 * The profile pictures an app's `users.avatars` gives: `"upload"` (the default) lets people upload one and shows it,
 * else Gravatar's; `"upload-only"` lets people upload one and never names Gravatar, so without one the screens show
 * initials; `"gravatar"` shows Gravatar's only; `"none"` shows none, so the screens show initials. Any other value
 * refuses, naming the ones it takes.
 * @param {Record<string, any>} appConfig
 */
function resolveAvatarPolicy(appConfig) {
  const mode = normalizeObject(appConfig.users).avatars ?? AVATAR_MODE_UPLOAD;
  if (!AVATAR_MODES.includes(mode)) {
    throw new Error(
      `config.users.avatars must be "${AVATAR_MODE_UPLOAD}", "${AVATAR_MODE_UPLOAD_ONLY}", "${AVATAR_MODE_GRAVATAR}" or "${AVATAR_MODE_NONE}". Received: ${JSON.stringify(mode)}.`
    );
  }

  return Object.freeze({
    mode,
    uploads: mode === AVATAR_MODE_UPLOAD || mode === AVATAR_MODE_UPLOAD_ONLY,
    gravatar: mode === AVATAR_MODE_UPLOAD || mode === AVATAR_MODE_GRAVATAR
  });
}

export { AVATAR_MODES, resolveAvatarPolicy };
