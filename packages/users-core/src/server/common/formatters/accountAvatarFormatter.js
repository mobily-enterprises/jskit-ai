import { createHash } from "node:crypto";
import { normalizeLowerText } from "@jskit-ai/kernel/shared/support/normalize";
import { DEFAULT_USER_SETTINGS } from "../../../shared/settings.js";

const ACCOUNT_AVATAR_FILE_PATH = "/api/settings/profile/avatar";

// `d=404`: Gravatar answers 404 for an address without a picture, rather than a stock one, so the screens show the
// person's initials instead.
function buildGravatarUrl(email, size) {
  const normalizedEmail = normalizeLowerText(email);
  const hash = createHash("sha256").update(normalizedEmail).digest("hex");
  return `https://www.gravatar.com/avatar/${hash}?d=404&s=${Number(size) || 64}`;
}

function buildUploadedAvatarUrl(profile) {
  const storageKey = String(profile?.avatarStorageKey || "").trim();
  if (!storageKey) {
    return null;
  }

  const avatarVersion = String(profile?.avatarVersion || "").trim();
  if (!avatarVersion) {
    return ACCOUNT_AVATAR_FILE_PATH;
  }

  return `${ACCOUNT_AVATAR_FILE_PATH}?v=${encodeURIComponent(avatarVersion)}`;
}

/**
 * A profile's avatar under the app's `users.avatars`: an uploaded picture only while uploads are on (one stored before
 * stays in storage, unnamed), and a Gravatar address only while Gravatar is on. `effectiveUrl` is null when there is
 * neither, and the screens show initials, as they do when the Gravatar address answers 404.
 * @param {object | null} profile
 * @param {object | null} settings
 * @param {import("../../types.js").AvatarPolicy} avatars
 */
function accountAvatarFormatter(profile, settings, avatars) {
  const size = Number(settings?.avatarSize || DEFAULT_USER_SETTINGS.avatarSize);
  const uploadedUrl = avatars.uploads ? buildUploadedAvatarUrl(profile) : null;
  const gravatarUrl = avatars.gravatar ? buildGravatarUrl(profile?.email, size) : null;

  return {
    mode: avatars.mode,
    uploadedUrl,
    gravatarUrl,
    effectiveUrl: uploadedUrl || gravatarUrl,
    hasUploadedAvatar: Boolean(uploadedUrl),
    size,
    version: uploadedUrl ? profile?.avatarVersion || null : null
  };
}

export { accountAvatarFormatter };
