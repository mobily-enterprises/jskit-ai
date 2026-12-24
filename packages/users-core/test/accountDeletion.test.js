import assert from "node:assert/strict";
import test from "node:test";
import { createService } from "../src/server/accountSecurity/accountSecurityService.js";
import { createAccountSecurityActions } from "../src/server/accountSecurity/accountSecurityActions.js";
import { resolveActionUser } from "../src/server/common/support/resolveActionUser.js";

const PROFILE = { id: "7", email: "ada@example.com", authProvider: "local", authProviderUserSid: "usr_7" };

/** The users' repositories and the provider as recording stand-ins: what the deletion asked of each, in order. */
function harness({ mfaEnrolled = false, proofRefused = false, veto = null, vetoAt = "account.deletion-check" } = {}) {
  const steps = [];
  const published = [];
  const userProfilesRepository = {
    async findByIdentity() { return PROFILE; },
    async findById() { return PROFILE; },
    async deleteWithSettings(id) { steps.push(["deleteProfile", id]); }
  };
  const authService = {
    getCapabilities: () => ({ features: { securityStatus: true } }),
    async getSecurityStatus() { return { mfa: { enrolled: mfaEnrolled } }; },
    async deleteAccount(_request, input, { beforeDelete }) {
      steps.push(["proof", input.password]);
      if (proofRefused) throw Object.assign(new Error("That password isn't right."), { status: 400 });
      await beforeDelete({ userId: "usr_7", email: PROFILE.email });
      steps.push(["deleteAuthAccount"]);
      return { ok: true, session: null };
    }
  };
  const events = {
    async publish(event) {
      published.push(event);
      steps.push(["event", event.type]);
      if (veto && event.type === vetoAt) throw veto;
    }
  };
  const service = createService({ userSettingsRepository: {}, userProfilesRepository, authService, events });
  return { service, steps, published };
}

const user = { id: "7", email: "ada@example.com" };

test("an account is deleted after its proof: the checks and the event first, then the profile, then the sign-in account", async () => {
  const { service, steps, published } = harness();
  const answer = await service.deleteAccount({ secondFactorAt: "" }, user, { password: "pw" });
  assert.deepEqual(answer, { message: "Account deleted.", messageCode: "users.account.deleted", messageParams: {} });
  assert.deepEqual(steps, [
    ["proof", "pw"],
    ["event", "account.deletion-precheck"],
    ["event", "account.deletion-check"],
    ["event", "account.deleting"],
    ["deleteProfile", "7"],
    ["deleteAuthAccount"]
  ]);
  assert.deepEqual(published, [
    { type: "account.deletion-precheck", userId: "7", email: "ada@example.com" },
    { type: "account.deletion-check", userId: "7", email: "ada@example.com" },
    { type: "account.deleting", userId: "7", email: "ada@example.com" }
  ], "checked, then announced once");
});

test("a package that refuses the deletion at its check stops it before anything is removed or announced", async () => {
  const refusal = Object.assign(new Error("Hand the console over first."), { status: 409, code: "console.owner.deletionRefused" });
  const { service, steps } = harness({ veto: refusal });
  await assert.rejects(service.deleteAccount({ secondFactorAt: "" }, user, { password: "pw" }), { status: 409, code: "console.owner.deletionRefused" });
  assert.deepEqual(steps, [["proof", "pw"], ["event", "account.deletion-precheck"], ["event", "account.deletion-check"]]);
});

test("an application's own check on account.deletion-precheck refuses before any package's account.deletion-check runs", async () => {
  // A listener's place in runtime.events follows registration, and JSKIT's packages register before the application:
  // the precheck is the application's way to refuse first, in its own words.
  const refusal = Object.assign(new Error("Close your shop first."), { status: 409, code: "app.shop.deletionRefused" });
  const { service, steps } = harness({ veto: refusal, vetoAt: "account.deletion-precheck" });
  await assert.rejects(service.deleteAccount({ secondFactorAt: "" }, user, { password: "pw" }), { status: 409, code: "app.shop.deletionRefused" });
  assert.deepEqual(steps, [["proof", "pw"], ["event", "account.deletion-precheck"]]);
});

test("a refused proof deletes nothing, and an account with a second factor proves it within ten minutes", async () => {
  const refused = harness({ proofRefused: true });
  await assert.rejects(refused.service.deleteAccount({}, user, { password: "wrong" }), { status: 400 });
  assert.deepEqual(refused.steps, [["proof", "wrong"]]);
  assert.deepEqual(refused.published, []);

  const withMfa = harness({ mfaEnrolled: true });
  await assert.rejects(withMfa.service.deleteAccount({ secondFactorAt: "" }, user, {}), { code: "auth.secondFactor.required" });
  await assert.rejects(withMfa.service.deleteAccount({ secondFactorAt: new Date(Date.now() - 11 * 60_000).toISOString() }, user, {}), { code: "auth.secondFactor.required" });
  assert.deepEqual(withMfa.steps, []);
  await withMfa.service.deleteAccount({ secondFactorAt: new Date().toISOString() }, user, {});
  assert.equal(withMfa.steps.at(-1)[0], "deleteAuthAccount");
});

test("a provider that cannot delete accounts says so, and the action is the signed-in person's own", async () => {
  const { service } = harness();
  const unsupported = createService({ userSettingsRepository: {}, userProfilesRepository: { findById: async () => PROFILE, findByIdentity: async () => PROFILE }, authService: {}, events: { publish() {} } });
  await assert.rejects(unsupported.deleteAccount({}, user, {}), { status: 501, code: "users.account.deletionUnsupported" });
  const [action] = createAccountSecurityActions({ accountSecurityService: service }).filter((entry) => entry.id === "settings.security.account.delete");
  assert.deepEqual(action.permission, { require: "authenticated" });
  assert.ok(!action.channels.includes("automation"), "only the person's own request deletes an account");
});

test("an account action's user is always the signed-in one, whatever user its input names", async () => {
  const context = { actor: { id: "7" } };
  // Before, an input's `user` replaced the signed-in user: a deletion naming user 9 would have deleted user 9's
  // profile while the provider deleted the signed-in account.
  assert.deepEqual(resolveActionUser(context, { user: { id: "9" } }), { id: "7" });
  assert.deepEqual(resolveActionUser(context), { id: "7" });
});
