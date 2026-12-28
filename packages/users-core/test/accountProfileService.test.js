import assert from "node:assert/strict";
import test from "node:test";
import { createService } from "../src/server/accountProfile/accountProfileService.js";
import { resolveAvatarPolicy } from "../src/shared/avatarPolicy.js";

test("profile updates use the auth provider's display-name input contract and answer the updated profile", async () => {
  const request = { cookies: {} };
  const profile = { id: 7, displayName: "Before", email: "profile@example.test" };
  const service = createService({
    userProfilesRepository: { async findById() { return profile; } },
    userSettingsRepository: { async ensureForUserId(id) { assert.equal(id, 7); return {}; } },
    avatarService: {},
    avatars: resolveAvatarPolicy({}),
    authService: {
      getCapabilities() { return {}; },
      async updateDisplayName(actualRequest, input) {
        assert.equal(actualRequest, request);
        assert.deepEqual(input, { displayName: "After" });
        return { profile: { ...profile, displayName: input.displayName }, session: null };
      }
    }
  });
  const { session, response } = await service.updateProfile(request, { id: 7 }, { displayName: "After" });
  assert.equal(session, null);
  assert.equal(response.kind, "data");
  assert.equal(response.value.profile.displayName, "After");
  assert.equal(response.value.profile.email, "profile@example.test");
});

test("an avatar upload whose avatar service answers no profile is refused", async () => {
  let settingsRead = false;
  const service = createService({
    userProfilesRepository: {},
    userSettingsRepository: { async ensureForUserId() { settingsRead = true; return {}; } },
    avatarService: { async uploadForUser() { return {}; } },
    avatars: resolveAvatarPolicy({}),
    authService: { getCapabilities() { return {}; } }
  });
  await assert.rejects(
    service.uploadAvatar({}, { id: 7 }, { stream: null }),
    { message: "Avatar upload completed without a profile result." }
  );
  assert.equal(settingsRead, false);
});
