import assert from "node:assert/strict";
import { AUTH_TEXTS } from "@jskit-ai/auth-core/server/authTexts";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createLocalAuthService, createLocalDeliveries } from "../src/server/lib/index.js";
import { localServiceOptions } from "./localService.js";

const PASSWORD = "correct horse battery staple";
const DAY = 24 * 60 * 60 * 1000;

/** The profiles local auth synchronizes, by email, as the application's projector receives them. */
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

/**
 * A local auth service over the backend whose confirmation sender and email-change sender keep what they are given,
 * sent through deliveries the test waits for. Registration signs in at once (AUTH_LOCAL_EMAIL_CONFIRMATION=false)
 * unless `env` says otherwise, so its accounts start unconfirmed.
 * @param {import("../src/server/types.js").AuthLocalBackend} backend
 * @param {{ env?: Record<string, string>, config?: object }} [options] `config` replaces settings of the resolved one.
 */
function addressConfirmationService(backend, { env = {}, config = {} } = {}) {
  const deliveries = createLocalDeliveries({ logger: silentLogger });
  const confirmations = [];
  const emailChanges = [];
  const projector = recordingProjector();
  const options = localServiceOptions({ env, emailChangeSender: true });
  const service = createLocalAuthService({
    ...options,
    config: { ...options.config, ...config },
    backend,
    deliveries,
    profileProjector: projector,
    confirmationSender: async (delivery) => {
      confirmations.push(delivery);
    },
    emailChangeSender: async (delivery) => {
      emailChanges.push(delivery);
    }
  });
  /** What each sender sent so far, once every send finished; it forgets them. */
  async function takeSent() {
    await deliveries.settled();
    return { confirmations: confirmations.splice(0), emailChanges: emailChanges.splice(0) };
  }
  return { service, takeSent, projector };
}

function sessionCookies(session) {
  return { jskit_local_access_token: session.access_token, jskit_local_refresh_token: session.refresh_token };
}

const tokenOf = (url) => new URL(url).searchParams.get("token");

/**
 * Confirming an existing account's address, against any backend, with Date mocked through `t.mock.timers`: the
 * signed-in person of an account created unconfirmed asks for a link to their current address, through the
 * confirmation sender, and using it on the email change page confirms the address, in the account, its profile, its
 * actor and its security status. A confirmed address is refused a new link; a link whose address is no longer the
 * account's, an expired one and one changed by hand are refused like a bad email change link.
 * @param {import("node:test").TestContext} t
 * @param {import("../src/server/types.js").AuthLocalBackend} backend
 * @returns {Promise<{ adaId: string }>}
 */
async function exerciseAddressConfirmation(t, backend) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-15T09:00:00.000Z") });
  const { service, takeSent, projector } = addressConfirmationService(backend);
  const ada = await service.register({ email: "ada@example.com", password: PASSWORD });
  const adaId = ada.actor.providerUserId;
  const signedIn = { cookies: sessionCookies(ada.session) };
  const user = (id) => backend.withTransaction((tx) => tx.users.findById(id));
  assert.equal(ada.actor.emailVerified, false);
  assert.equal((await service.getSecurityStatus(signedIn)).emailConfirmed, false);

  // Refused without a session.
  await assert.rejects(service.requestAddressConfirmation({ cookies: {} }), AUTH_TEXTS.sessionRequired);
  assert.deepEqual(await takeSent(), { confirmations: [], emailChanges: [] });

  // With confirmation off, the answer never carries the link; it goes through the confirmation sender, to the
  // account's current address, pointing at the email change page.
  assert.deepEqual(await service.requestAddressConfirmation(signedIn), { ok: true, email: "ada@example.com" });
  const { confirmations: [link], emailChanges } = await takeSent();
  assert.deepEqual(emailChanges, []);
  assert.deepEqual(Object.keys(link).sort(), ["confirmationUrl", "email"]);
  assert.equal(link.email, "ada@example.com");
  assert.match(link.confirmationUrl, /^http:\/\/localhost:5173\/auth\/email-change\?token=/u);
  assert.equal((await user(adaId)).emailVerifiedAt, "");

  // A link changed by hand is refused, and confirms nothing.
  for (const token of [`${tokenOf(link.confirmationUrl)}x`, "not-a-link"]) {
    await assert.rejects(service.confirmEmailChange({ token }), { status: 400, code: "auth.local.emailChange.linkInvalid" }, token);
  }
  assert.equal((await user(adaId)).emailVerifiedAt, "");

  // Using the link confirms the address, and the profile takes it at once.
  assert.deepEqual(await service.confirmEmailChange({ token: tokenOf(link.confirmationUrl) }),
    { ok: true, email: "ada@example.com", confirmed: true });
  const confirmedAt = (await user(adaId)).emailVerifiedAt;
  assert.equal(Date.parse(confirmedAt), Date.parse("2026-11-15T09:00:00.000Z"));
  assert.equal((await user(adaId)).email, "ada@example.com");
  assert.equal(projector.profiles.get("ada@example.com").emailVerified, true);
  // The account's next request.
  assert.equal((await service.authenticateRequest({ cookies: signedIn.cookies })).actor.emailVerified, true);
  assert.equal((await service.getSecurityStatus(signedIn)).emailConfirmed, true);
  // Confirming sends nothing, to the old address or any other.
  assert.deepEqual(await takeSent(), { confirmations: [], emailChanges: [] });

  // Used again, the link answers the same and keeps the first proof.
  t.mock.timers.tick(60_000);
  assert.deepEqual(await service.confirmEmailChange({ token: tokenOf(link.confirmationUrl) }),
    { ok: true, email: "ada@example.com", confirmed: true });
  assert.equal((await user(adaId)).emailVerifiedAt, confirmedAt);

  // A confirmed address is refused a new link.
  await assert.rejects(service.requestAddressConfirmation(signedIn), {
    status: 409,
    code: "auth.local.addressConfirmation.alreadyConfirmed",
    message: "Your email address is already confirmed."
  });
  assert.deepEqual(await takeSent(), { confirmations: [], emailChanges: [] });
  return { adaId };
}

/**
 * The address confirmation links a backend refuses: one whose address the account no longer has, and one used after
 * a day. Neither confirms anything.
 * @param {import("node:test").TestContext} t
 * @param {import("../src/server/types.js").AuthLocalBackend} backend
 */
async function exerciseRefusedAddressConfirmationLinks(t, backend) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-15T09:00:00.000Z") });
  const { service, takeSent } = addressConfirmationService(backend);
  const user = (id) => backend.withTransaction((tx) => tx.users.findById(id));

  // The account's address changed since the link was sent to the old one: the link is refused.
  const carol = await service.register({ email: "carol@example.com", password: PASSWORD });
  const carolId = carol.actor.providerUserId;
  await service.requestAddressConfirmation({ cookies: sessionCookies(carol.session) });
  const { confirmations: [carolLink] } = await takeSent();
  await service.requestEmailChangeForUser({ userId: carolId, email: "carol.new@example.com" });
  const { emailChanges: [carolChange] } = await takeSent();
  assert.deepEqual(await service.confirmEmailChange({ token: tokenOf(carolChange.confirmationUrl) }),
    { ok: true, email: "carol.new@example.com" });
  await takeSent();
  await assert.rejects(service.confirmEmailChange({ token: tokenOf(carolLink.confirmationUrl) }),
    { status: 400, code: "auth.local.emailChange.linkInvalid" });
  assert.equal((await user(carolId)).email, "carol.new@example.com");

  // A link expires after a day.
  const dan = await service.register({ email: "dan@example.com", password: PASSWORD });
  await service.requestAddressConfirmation({ cookies: sessionCookies(dan.session) });
  const { confirmations: [danLink] } = await takeSent();
  t.mock.timers.tick(DAY + 1000);
  await assert.rejects(service.confirmEmailChange({ token: tokenOf(danLink.confirmationUrl) }),
    { status: 400, code: "auth.local.emailChange.linkInvalid" });
  assert.equal((await user(dan.actor.providerUserId)).emailVerifiedAt, "");
}

export { addressConfirmationService, exerciseAddressConfirmation, exerciseRefusedAddressConfirmationLinks };
