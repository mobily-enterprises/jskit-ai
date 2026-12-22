import { normalizeAuthActor, normalizeAuthResult } from "@jskit-ai/auth-core/server/authActor";
import { ensureDevAuthRuntimeAvailable } from "@jskit-ai/auth-core/server/devAuth";

const PROVIDER_ID = "local";
const DEV_AUTH_SESSION_PURPOSE = "dev-auth";

function isNormalSession(session) {
  return (session?.purpose || "normal") === "normal";
}

function isDevAuthSession(session) {
  return session?.purpose === DEV_AUTH_SESSION_PURPOSE;
}

// A frame's own session, started by a signed link (startFrameSession): it signs the frame's requests in by its cookies.
const FRAME_SESSION_PURPOSE = "frame";

// A server's one-off session for one person (oneOffSession): its access token alone, for a minute or two, never refreshed.
const ONE_OFF_SESSION_PURPOSE = "one-off";

function isAuthenticatingSession(session) {
  return isNormalSession(session) || isDevAuthSession(session) ||
    [FRAME_SESSION_PURPOSE, ONE_OFF_SESSION_PURPOSE].includes(session?.purpose);
}

// An account's address is confirmed once it proved it (emailVerifiedAt): by its link, a confirmed email change, or at
// creation (an account a provider sign-in made, the first account, a registration an invitation or the confirmation
// mode proved).
function emailVerifiedOf(user) {
  return Boolean(user.emailVerifiedAt);
}

function buildProfile(user) {
  return {
    id: user.id,
    authProvider: PROVIDER_ID,
    authProviderUserSid: user.id,
    email: user.email,
    emailVerified: emailVerifiedOf(user),
    displayName: user.displayName,
    profileSource: "auth-provider"
  };
}

function buildActor(user, profile) {
  const profileSource = profile ? "users" : "auth-provider";
  return normalizeAuthActor({
    provider: PROVIDER_ID,
    providerUserId: user.id,
    email: user.email,
    emailVerified: emailVerifiedOf(user),
    displayName: user.displayName,
    appUserId: profile?.id || null,
    profileSource
  });
}

/** @param {{ user: object, session: object | null, appProfile: object | null }} result */
function buildAuthResult({ user, session, appProfile }) {
  return normalizeAuthResult({
    actor: buildActor(user, appProfile),
    session
  });
}

/**
 * @param {object} input
 * @param {object} input.user
 * @param {object | null} input.session
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} input.profileProjector
 * @param {object} [input.profileOptions]
 */
async function buildAuthPayload({ user, session, profileProjector, profileOptions = {} }) {
  const appProfile = await profileProjector.syncIdentityProfile(buildProfile(user), profileOptions);
  return buildAuthResult({ user, session, appProfile });
}

/**
 * The result of a change to the user's own profile: the auth result and the synchronized app profile
 * (`profile`, null when the application keeps none), so the caller does not write the profile again.
 * @param {object} input
 * @param {object} input.user
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} input.profileProjector
 */
async function buildProfileChangePayload({ user, profileProjector }) {
  const appProfile = await profileProjector.syncIdentityProfile(buildProfile(user));
  return { ...buildAuthResult({ user, session: null, appProfile }), profile: appProfile };
}

/**
 * @param {object} user
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} profileProjector
 */
function findExistingAppProfile(user, profileProjector) {
  return profileProjector.findByIdentity(buildProfile(user));
}

/**
 * A dev session, or a caller that asks only who is signed in (syncProfile:
 * false), reads the existing app profile instead of synchronizing it. When the
 * application keeps profiles, a user without one is not signed in. An ordinary
 * request (`onlyWhenChanged`) synchronizes only a missing profile or one whose
 * email, confirmation (emailVerified) or display name no longer matches the user; a sign-in or a session
 * refresh synchronizes in full.
 * @param {object} input
 * @param {boolean} input.appProfileProjection True when the application keeps profiles.
 * @param {object} input.devAuth
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} input.profileProjector
 * @param {object} input.request
 * @param {object} input.session
 * @param {object} input.user
 * @param {boolean} [input.syncProfile]
 * @param {boolean} [input.onlyWhenChanged]
 */
async function buildSessionAuthPayload({ appProfileProjection, devAuth, profileProjector, request, session, user, syncProfile = true,
  onlyWhenChanged = false }) {
  const devSession = isDevAuthSession(session);
  if (!devSession && syncProfile) {
    return buildAuthPayload({ user, session: null, profileProjector, profileOptions: onlyWhenChanged ? { onlyWhenChanged } : {} });
  }
  if (devSession) {
    try {
      ensureDevAuthRuntimeAvailable(devAuth, request);
    } catch {
      return null;
    }
  }
  const appProfile = await findExistingAppProfile(user, profileProjector);
  return appProfileProjection && !appProfile
    ? null
    : buildAuthResult({ user, session: null, appProfile });
}

export {
  DEV_AUTH_SESSION_PURPOSE,
  FRAME_SESSION_PURPOSE,
  ONE_OFF_SESSION_PURPOSE,
  PROVIDER_ID,
  buildAuthPayload,
  buildAuthResult,
  buildProfileChangePayload,
  buildSessionAuthPayload,
  findExistingAppProfile,
  isAuthenticatingSession
};
