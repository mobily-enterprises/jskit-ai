import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { invitationAsGiven } from "@jskit-ai/auth-core/server/authExtensions";
import { createFirstAccountSetup, createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { localServiceOptions } from "../test-support/localService.js";

// Whether an account's address is confirmed, as local auth tells the app profile and the actor (emailVerified): only
// an address the account proved, by its link or at creation (the first account the setup code admits, a registration
// an invitation sent to that address proved, one the confirmation mode confirmed without a link), is confirmed.
const PASSWORD = "correct horse battery staple";

// The profiles local auth synchronizes, by email, as the application's projector receives them.
function recordingProjector() {
  const profiles = new Map();
  return {
    profiles,
    async syncIdentityProfile(profile) {
      profiles.set(profile.email, profile);
      return { ...profile, id: `app-${profile.authProviderUserSid}` };
    },
    async findByIdentity() {
      return null;
    }
  };
}

async function startService(t, { env = {}, setup = false, ...overrides } = {}) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-email-verified-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const projector = recordingProjector();
  const options = localServiceOptions({ env });
  const backend = createLocalFileBackend({ storeDir });
  let setupCode = "";
  let firstAccountSetup;
  if (setup) {
    const logger = { info() {}, warn: (fields) => { setupCode = fields.firstAccountSetupCode || setupCode; }, error() {}, debug() {} };
    firstAccountSetup = createFirstAccountSetup({ backend, config: options.config, logger });
    await firstAccountSetup.start();
  }
  const service = createLocalAuthService({
    ...options,
    backend,
    profileProjector: projector,
    ...(firstAccountSetup && { firstAccountSetup }),
    ...overrides
  });
  return { service, projector, setupCode };
}

test("with confirmation off, a registration's address is unconfirmed, in its profile and its actor, at every sign-in", async (t) => {
  const { service, projector } = await startService(t);
  const registered = await service.register({ email: "ada@example.com", password: PASSWORD });
  assert.equal(registered.actor.emailVerified, false);
  assert.equal(projector.profiles.get("ada@example.com").emailVerified, false);
  assert.equal((await service.login({ email: "ada@example.com", password: PASSWORD })).actor.emailVerified, false);
});

test("an address confirmed by its link is confirmed in the profile and the actor", async (t) => {
  const { service, projector } = await startService(t, { env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } });
  const waiting = await service.register({ email: "bea@example.com", password: PASSWORD });
  assert.equal(waiting.requiresEmailConfirmation, true);
  const token = new URL(waiting.confirmationUrl).searchParams.get("confirmation_token");
  const confirmed = await service.confirmRegistration({ token, password: PASSWORD });
  assert.equal(confirmed.actor.emailVerified, true);
  assert.equal(projector.profiles.get("bea@example.com").emailVerified, true);
  assert.equal((await service.login({ email: "bea@example.com", password: PASSWORD })).actor.emailVerified, true);
});

test("the first account the setup code admits is confirmed at creation, even with confirmation off; later ones are not", async (t) => {
  const { service, projector, setupCode } = await startService(t, {
    setup: true,
    env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "", APP_PUBLIC_URL: "https://app.example.test" }
  });
  assert.ok(setupCode, "the production server asks for a setup code");
  const owner = await service.register({ email: "owner@example.com", password: PASSWORD, setupCode });
  assert.equal(owner.actor.emailVerified, true);
  assert.equal(projector.profiles.get("owner@example.com").emailVerified, true);
  assert.equal((await service.login({ email: "owner@example.com", password: PASSWORD })).actor.emailVerified, true);

  const later = await service.register({ email: "later@example.com", password: PASSWORD });
  assert.equal(later.actor.emailVerified, false);
});

test("a registration an invitation to its own address proved is confirmed; an invitation passed through as given is not", async (t) => {
  const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const invitations = { "for-cy": { email: "cy@example.com", expiresAt: later }, "for-other": { email: "other@example.com", expiresAt: later } };
  const { service, projector } = await startService(t, {
    invitationContextResolver: {
      async resolveInvitationContext({ token, source }) {
        return { token, source, ...invitations[token] };
      }
    }
  });
  const invited = await service.register({ email: "cy@example.com", password: PASSWORD, invitation: { token: "for-cy", source: "workspace-invite" } });
  assert.equal(invited.actor.emailVerified, true);
  assert.equal(projector.profiles.get("cy@example.com").emailVerified, true);
  const elsewhere = await service.register({ email: "dee@example.com", password: PASSWORD, invitation: { token: "for-other", source: "workspace-invite" } });
  assert.equal(elsewhere.actor.emailVerified, false, "an invitation sent to another address proves nothing about this one");

  const { service: asGiven } = await startService(t, { invitationContextResolver: invitationAsGiven });
  const unresolved = await asGiven.register({ email: "eve@example.com", password: PASSWORD, invitation: { token: "any", source: "workspace-invite" } });
  assert.equal(unresolved.actor.emailVerified, false);
});

test("a registration the confirmation mode confirms without a link is confirmed", async (t) => {
  const { service, projector } = await startService(t, {
    env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
    confirmationMode: async () => "without-link"
  });
  const registered = await service.register({ email: "fay@example.com", password: PASSWORD });
  assert.equal(registered.requiresEmailConfirmation, false);
  assert.equal(registered.actor.emailVerified, true);
  assert.equal(projector.profiles.get("fay@example.com").emailVerified, true);
});
