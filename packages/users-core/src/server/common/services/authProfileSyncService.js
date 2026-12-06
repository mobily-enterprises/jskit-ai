import { retryLostInsertRace } from "@jskit-ai/database-runtime/shared";
import { normalizeLowerText, normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeIdentity } from "../support/identity.js";

function buildNormalizedIdentityKey(identityLike) {
  const identity = normalizeIdentity(identityLike);
  if (!identity) {
    throw new TypeError("Profile identity is missing required fields.");
  }

  return {
    authProvider: identity.provider,
    authProviderUserSid: identity.providerUserId
  };
}

function buildNormalizedIdentityProfile(profileLike) {
  const source = profileLike && typeof profileLike === "object" ? profileLike : {};
  const identity = buildNormalizedIdentityKey(source);
  const email = normalizeLowerText(source.email);
  const displayName = normalizeText(source.displayName);

  if (!email || !displayName) {
    throw new TypeError("Profile identity is missing required fields.");
  }

  return {
    authProvider: identity.authProvider,
    authProviderUserSid: identity.authProviderUserSid,
    email,
    // Whether the sign-in provider says the address is confirmed; left out when it does not say, so the stored one
    // stays (a new profile is then unconfirmed).
    ...(typeof source.emailVerified === "boolean" ? { emailVerified: source.emailVerified } : {}),
    displayName,
    username: normalizeLowerText(source.username)
  };
}

function profileNeedsUpdate(existing, nextProfile) {
  if (!existing) {
    return true;
  }

  return (
    existing.email !== nextProfile.email ||
    (Object.hasOwn(nextProfile, "emailVerified") && existing.emailVerified !== nextProfile.emailVerified) ||
    existing.displayName !== nextProfile.displayName ||
    existing.authProvider !== nextProfile.authProvider ||
    existing.authProviderUserSid !== nextProfile.authProviderUserSid
  );
}

function requireSynchronizedProfile(profile) {
  if (profile && normalizeRecordId(profile.id, { fallback: null }) && String(profile.displayName || "").trim()) {
    return profile;
  }

  throw new Error("Profile synchronization failed.");
}

/**
 * The profile projector: keeps a users row in step with the identity that signs in.
 * @param {object} dependencies
 * @param {import("../../types.js").UserProfilesRepository} dependencies.userProfilesRepository
 * @param {import("../../types.js").UserSettingsRepository} dependencies.userSettingsRepository
 * @param {import("../../types.js").ResolveProfileSyncLifecycleContributors} dependencies.resolveLifecycleContributors
 *   Answers the registered contributors that run after each synchronization.
 */
function createService({ userProfilesRepository, resolveLifecycleContributors, userSettingsRepository }) {
  async function findByIdentity(identityLike, options = {}) {
    const normalized = buildNormalizedIdentityKey(identityLike);
    return userProfilesRepository.findByIdentity(
      {
        provider: normalized.authProvider,
        providerUserId: normalized.authProviderUserSid
      },
      options
    );
  }

  async function upsertByIdentity(profileLike, options = {}) {
    const normalized = buildNormalizedIdentityProfile(profileLike);
    return userProfilesRepository.upsert(
      {
        authProvider: normalized.authProvider,
        authProviderUserSid: normalized.authProviderUserSid,
        email: normalized.email,
        ...(Object.hasOwn(normalized, "emailVerified") ? { emailVerified: normalized.emailVerified } : {}),
        displayName: normalized.displayName,
        username: normalized.username
      },
      options
    );
  }

  /**
   * Creates or updates the users row of a signed-in identity, ensures its settings and runs the lifecycle
   * contributors (personal workspace provisioning). The profile's `emailVerified` (boolean) is whether the provider
   * says the person confirmed the address: a profile whose identity does not say keeps its stored one, and a new one
   * starts unconfirmed. With `onlyWhenChanged`, an existing row that already matches the identity (its email,
   * emailVerified, display name and identity) is answered after one read, without that work: an ordinary request's check. A first
   * sign-in that loses its insert to the same identity's other first sign-in answers the winner's profile, so there
   * is one user either way; inside a caller's transaction (`trx`) that loss fails the caller's transaction instead.
   * `invitation` is the invitation the sign-in carries, as the auth invitation context resolver resolved it (a
   * registration's, or a provider sign-in's started from an invitation): the contributors receive it, or null.
   * @param {object} profileLike
   * @param {{ onlyWhenChanged?: boolean, invitation?: object | null, trx?: object, context?: object }} [options]
   */
  async function syncIdentityProfile(profileLike, { onlyWhenChanged = false, invitation = null, ...options } = {}) {
    const normalized = buildNormalizedIdentityProfile(profileLike);
    if (onlyWhenChanged) {
      const existing = await findByIdentity(normalized, options);
      if (!profileNeedsUpdate(existing, normalized)) return requireSynchronizedProfile(existing);
    }
    const lifecycleContributors = resolveLifecycleContributors();

    const runSync = async (operationOptions) => {
      const existing = await findByIdentity(normalized, operationOptions);
      let created = false;
      if (!profileNeedsUpdate(existing, normalized)) {
        const synchronizedProfile = requireSynchronizedProfile(existing);
        await userSettingsRepository.ensureForUserId(synchronizedProfile.id, operationOptions);
        for (const contributor of lifecycleContributors) {
          await contributor.afterIdentityProfileSynced({
            profile: synchronizedProfile,
            created,
            invitation,
            options: operationOptions
          });
        }
        return synchronizedProfile;
      }

      const upserted = await upsertByIdentity(normalized, operationOptions);
      const synchronizedProfile = requireSynchronizedProfile(upserted);
      await userSettingsRepository.ensureForUserId(synchronizedProfile.id, operationOptions);
      created = !existing;
      for (const contributor of lifecycleContributors) {
        await contributor.afterIdentityProfileSynced({
          profile: synchronizedProfile,
          created,
          invitation,
          options: operationOptions
        });
      }

      return synchronizedProfile;
    };

    // Two first sign-ins of one identity at once both find no profile and both insert one: the one that loses the
    // insert rolls back in full and runs again, finding the winner's profile as a returning sign-in does.
    return retryLostInsertRace(options, () => userProfilesRepository.withTransaction(options, runSync));
  }

  return Object.freeze({
    findByIdentity,
    upsertByIdentity,
    syncIdentityProfile
  });
}

export { createService };
