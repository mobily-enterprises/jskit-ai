import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalFileBackend } from "../src/server/lib/index.js";
import {
  addressConfirmationService,
  exerciseAddressConfirmation,
  exerciseRefusedAddressConfirmationLinks
} from "../test-support/addressConfirmationScenario.js";

const PASSWORD = "correct horse battery staple";

async function fileBackend(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-address-confirmation-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  return { backend: createLocalFileBackend({ storeDir }), storeDir };
}

const signedIn = (session) => ({
  cookies: { jskit_local_access_token: session.access_token, jskit_local_refresh_token: session.refresh_token }
});
const tokenOf = (url) => new URL(url).searchParams.get("token");

test("a signed-in account created unconfirmed confirms its address by a link to it (file backend)", async (t) => {
  const { backend, storeDir } = await fileBackend(t);
  const { adaId } = await exerciseAddressConfirmation(t, backend);
  // Another server on the same store reads the confirmation.
  const reread = createLocalFileBackend({ storeDir });
  assert.notEqual((await reread.withTransaction((tx) => tx.users.findById(adaId))).emailVerifiedAt, "");
});

test("an address confirmation link is refused once the address changed, and after a day (file backend)", async (t) => {
  const { backend } = await fileBackend(t);
  await exerciseRefusedAddressConfirmationLinks(t, backend);
});

test("the file backend's markEmailVerified stamps the first proof and keeps it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-15T09:00:00.000Z") });
  const { backend } = await fileBackend(t);
  const { service } = addressConfirmationService(backend);
  const ada = await service.register({ email: "ada@example.com", password: PASSWORD });
  const verified = await backend.withTransaction((tx) => tx.users.markEmailVerified(ada.actor.providerUserId));
  assert.equal(verified.emailVerifiedAt, "2026-11-15T09:00:00.000Z");
  t.mock.timers.tick(60_000);
  const again = await backend.withTransaction((tx) => tx.users.markEmailVerified(ada.actor.providerUserId));
  assert.equal(again.emailVerifiedAt, "2026-11-15T09:00:00.000Z");
  assert.equal(await backend.withTransaction((tx) => tx.users.markEmailVerified("usr_missing")), null);
});

test("where registration answers its link (dev-response), the address confirmation answer carries it too", async (t) => {
  const { backend } = await fileBackend(t);
  // The account registered while confirmation was off; the server now confirms registrations, in test, without a sender.
  const before = addressConfirmationService(backend);
  const ada = await before.service.register({ email: "ada@example.com", password: PASSWORD });
  const { service, takeSent } = addressConfirmationService(backend, { env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } });
  const answer = await service.requestAddressConfirmation(signedIn(ada.session));
  assert.deepEqual(Object.keys(answer).sort(), ["confirmationUrl", "email", "ok"]);
  const { confirmations: [link] } = await takeSent();
  assert.equal(answer.confirmationUrl, link.confirmationUrl);
  assert.deepEqual(await service.confirmEmailChange({ token: tokenOf(answer.confirmationUrl) }),
    { ok: true, email: "ada@example.com", confirmed: true });
});

test("staging and production never answer the address confirmation link", async (t) => {
  const { backend } = await fileBackend(t);
  const before = addressConfirmationService(backend);
  const ada = await before.service.register({ email: "ada@example.com", password: PASSWORD });
  const { service, takeSent } = addressConfirmationService(backend, { config: { confirmationDelivery: "email" } });
  assert.deepEqual(await service.requestAddressConfirmation(signedIn(ada.session)), { ok: true, email: "ada@example.com" });
  assert.equal((await takeSent()).confirmations.length, 1);
});

test("an address confirmation link works while email change is off, which still refuses an email change", async (t) => {
  const { backend } = await fileBackend(t);
  const { service, takeSent } = addressConfirmationService(backend, { config: { emailChangeDelivery: "off" } });
  const ada = await service.register({ email: "ada@example.com", password: PASSWORD });
  assert.equal(service.getCapabilities().features.emailChange, false);
  await service.requestAddressConfirmation(signedIn(ada.session));
  const { confirmations: [link] } = await takeSent();
  assert.deepEqual(await service.confirmEmailChange({ token: tokenOf(link.confirmationUrl) }),
    { ok: true, email: "ada@example.com", confirmed: true });
  await assert.rejects(service.requestEmailChange(signedIn(ada.session), { email: "ada.new@example.com", password: PASSWORD }),
    { code: "AUTH_OPERATION_UNSUPPORTED" });
  await assert.rejects(service.confirmEmailChange({ token: "not-a-link" }), { code: "AUTH_OPERATION_UNSUPPORTED" });
});

test("an email change link still answers its new address, without confirmed", async (t) => {
  const { backend } = await fileBackend(t);
  const { service, takeSent } = addressConfirmationService(backend);
  const ada = await service.register({ email: "ada@example.com", password: PASSWORD });
  const adaId = ada.actor.providerUserId;
  await service.requestEmailChangeForUser({ userId: adaId, email: "ada.new@example.com" });
  const { emailChanges: [change] } = await takeSent();
  assert.deepEqual(await service.confirmEmailChange({ token: tokenOf(change.confirmationUrl) }),
    { ok: true, email: "ada.new@example.com" });
});

test("local auth offers address confirmation", async (t) => {
  const { backend } = await fileBackend(t);
  const { service } = addressConfirmationService(backend);
  assert.equal(service.getCapabilities().features.addressConfirmation, true);
});
