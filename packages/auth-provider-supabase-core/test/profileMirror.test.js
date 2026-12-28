import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDER_MODE_PROFILES, createUsersModeProfiles } from "../src/server/lib/profileModes.js";
import { createSupabaseProfileMirror } from "../src/server/lib/profileMirror.js";

// Whether a Supabase user's address is confirmed (emailVerified), as the profile mirror tells the app profile and the
// actor: from the user's email_confirmed_at, or its confirmed_at when it has no email_confirmed_at.

// Stands in for users-core's projector: one stored profile per identity, keeping its emailVerified when a sync does
// not say.
function storingProjector() {
  const stored = new Map();
  const synced = [];
  return {
    synced,
    async findByIdentity({ authProviderUserSid }) {
      return stored.get(authProviderUserSid) || null;
    },
    async syncIdentityProfile(profile) {
      synced.push(profile);
      const existing = stored.get(profile.authProviderUserSid);
      const next = {
        id: existing?.id || String(stored.size + 1),
        ...profile,
        emailVerified: typeof profile.emailVerified === "boolean" ? profile.emailVerified : existing?.emailVerified ?? false
      };
      stored.set(profile.authProviderUserSid, next);
      return next;
    }
  };
}

function usersModeMirror() {
  const projector = storingProjector();
  const mirror = createSupabaseProfileMirror({
    config: { profileMode: "users" },
    profiles: createUsersModeProfiles({ profileProjector: projector, userProfiles: {}, userSettings: {} })
  });
  return { mirror, projector };
}

const supabaseUser = (id, extra = {}) => ({ id, email: `${id}@example.com`, user_metadata: { full_name: id }, ...extra });

test("a Supabase user's email confirmation reaches the synchronized profile and the actor", async () => {
  const { mirror, projector } = usersModeMirror();
  const actorOf = async (user) => mirror.withActor({ authenticated: true, profile: await mirror.syncProfileFromSupabaseUser(user, "") }).actor;

  assert.equal((await actorOf(supabaseUser("ann", { email_confirmed_at: "2026-01-01T00:00:00Z" }))).emailVerified, true);
  assert.equal((await actorOf(supabaseUser("bob", { email_confirmed_at: null, confirmed_at: null }))).emailVerified, false);
  assert.equal((await actorOf(supabaseUser("cyd", { confirmed_at: "2026-01-01T00:00:00Z" }))).emailVerified, true,
    "confirmed_at when the user has no email_confirmed_at");
  assert.equal((await actorOf(supabaseUser("dee", { email_confirmed_at: null, confirmed_at: "2026-01-01T00:00:00Z" }))).emailVerified,
    false, "email_confirmed_at, when the user has it, decides");
  assert.deepEqual(projector.synced.map(({ emailVerified }) => emailVerified), [true, false, true, false]);
});

test("an ordinary request's token says nothing about confirmation, so the stored profile's answer stands", async () => {
  const { mirror, projector } = usersModeMirror();
  await mirror.syncProfileFromSupabaseUser(supabaseUser("eve", { email_confirmed_at: "2026-01-01T00:00:00Z" }), "");
  const profile = await mirror.syncProfileFromJwtClaims({ sub: "eve", email: "eve@example.com" });
  assert.equal(Object.hasOwn(projector.synced.at(-1), "emailVerified"), false);
  assert.equal(mirror.withActor({ authenticated: true, profile }).actor.emailVerified, true);
});

// Profile mode provider answers the Supabase user's id as the profile's, which the mirror checks as a record id.
test("profile mode provider carries the user's confirmation in the profile it answers", async () => {
  const mirror = createSupabaseProfileMirror({ config: { profileMode: "provider" }, profiles: PROVIDER_MODE_PROFILES });
  const confirmed = await mirror.syncProfileFromSupabaseUser(supabaseUser("41", { email_confirmed_at: "2026-01-01T00:00:00Z" }), "");
  assert.equal(mirror.withActor({ authenticated: true, profile: confirmed }).actor.emailVerified, true);
  const unconfirmed = await mirror.syncProfileFromSupabaseUser(supabaseUser("42", { email_confirmed_at: null }), "");
  assert.equal(mirror.withActor({ authenticated: true, profile: unconfirmed }).actor.emailVerified, false);
});

test("an email another sign-in already uses is refused as 409 auth.supabase.profile.emailConflict", async () => {
  const projector = storingProjector();
  projector.syncIdentityProfile = async () => {
    throw Object.assign(new Error("Email is used by another identity."), { code: "USER_PROFILE_EMAIL_CONFLICT" });
  };
  const mirror = createSupabaseProfileMirror({
    config: { profileMode: "users" },
    profiles: createUsersModeProfiles({ profileProjector: projector, userProfiles: {}, userSettings: {} })
  });

  await assert.rejects(
    () => mirror.syncProfileFromSupabaseUser(supabaseUser("fay"), ""),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "auth.supabase.profile.emailConflict");
      return true;
    }
  );
});

test("a token without a subject, or without an email for an account with no stored profile, is refused as 401", async () => {
  const { mirror, projector } = usersModeMirror();

  await assert.rejects(
    () => mirror.syncProfileFromJwtClaims({ email: "gus@example.com" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.supabase.token.subjectMissing");
      return true;
    }
  );
  await assert.rejects(
    () => mirror.syncProfileFromJwtClaims({ sub: "gus" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.supabase.token.emailMissing");
      return true;
    }
  );
  assert.deepEqual(projector.synced, []);

  await mirror.syncProfileFromSupabaseUser(supabaseUser("gus"), "");
  const stored = await mirror.syncProfileFromJwtClaims({ sub: "gus" });
  assert.equal(stored.email, "gus@example.com", "a token without an email still finds the stored profile");
});
