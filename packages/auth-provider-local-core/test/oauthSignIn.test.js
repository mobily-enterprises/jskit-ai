import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decodeJwt, generateKeyPair, SignJWT } from "jose";
import { createService as createProfileSyncService } from "../../users-core/src/server/common/services/authProfileSyncService.js";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import {
  createFirstAccountSetup,
  createLocalAuthRegisterHookDecorator,
  createLocalFileBackend
} from "../src/server/lib/index.js";
import { NO_PASSWORD } from "../src/server/lib/accounts.js";
import { sha256Base64url } from "../src/server/lib/tokens.js";
import { resolveLocalAuthConfig } from "../src/server/lib/config.js";
import { parseOAuthAttempts, parseUsers, serializeUsers } from "../src/server/lib/fileRecords.js";
import {
  APP_URL,
  ATTEMPT_COOKIE,
  approveAtProvider,
  createService,
  oidcProviderEntry,
  sessionCookies,
  startFakeGitHub,
  startOidcProvider
} from "../test-support/oauthHarness.js";

const MICROSOFT_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
const UNVERIFIED = { statusCode: 401, code: "auth.local.oauth.unverified" };
const EXPIRED = { statusCode: 400, code: "auth.local.oauth.expired" };

async function fileBackend(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-oauth-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  return createLocalFileBackend({ storeDir });
}

/**
 * The users-core profile sync service over memory repositories. Its lifecycle
 * contributor stands where workspaces-core registers personal-workspace
 * provisioning (`afterIdentityProfileSynced`).
 */
function createUsersProfileSync() {
  const profiles = [];
  const provisioned = [];
  const profileProjector = createProfileSyncService({
    userProfilesRepository: {
      async findByIdentity(identity) {
        return profiles.find((profile) => profile.authProviderUserSid === identity.providerUserId) || null;
      },
      async upsert(payload) {
        const existing = profiles.find((profile) => profile.authProviderUserSid === payload.authProviderUserSid);
        if (existing) return Object.assign(existing, payload);
        const profile = { id: String(profiles.length + 1), ...payload };
        profiles.push(profile);
        return profile;
      },
      async withTransaction(options, work) {
        return work(options);
      }
    },
    userSettingsRepository: {
      async ensureForUserId(userId) {
        return { userId };
      }
    },
    resolveLifecycleContributors: () => [{
      contributorId: "workspaces.provisioning",
      async afterIdentityProfileSynced({ profile, created }) {
        if (created) provisioned.push(profile.email);
      }
    }]
  });
  return { profileProjector, profiles, provisioned };
}

async function googleSetup(t, { account, profileProjector = noAppProfiles, env } = {}) {
  const issuer = await startOidcProvider({ account });
  t.after(() => issuer.close());
  const backend = await fileBackend(t);
  const service = createService({ backend, profileProjector, oauthProviders: [oidcProviderEntry(issuer)], ...(env && { env }) });
  return { issuer, backend, service };
}

// Re-signs the provider's ID token with changed claims, as a hostile token
// endpoint would; `key` signs it with a key the provider never published.
function tamperIdToken(t, issuer, change, { key = null } = {}) {
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const response = await realFetch(url, options);
    if (!String(url).endsWith("/token")) return response;
    const body = await response.json();
    const claims = { ...decodeJwt(body.id_token), ...change };
    body.id_token = key
      ? await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test-key" }).sign(key)
      : await issuer.sign(claims);
    return Response.json(body, { status: response.status });
  });
}

test("a first Google sign-in creates the user like register, provisions it, and keeps no provider tokens", async (t) => {
  const usersSync = createUsersProfileSync();
  const { issuer, backend, service: baseService } = await googleSetup(t, { profileProjector: usersSync.profileProjector });
  const registered = [];
  const service = createLocalAuthRegisterHookDecorator({
    logger: silentLogger,
    hook: { blocking: true, handle: (payload) => registered.push(payload.actor.email) }
  }).decorateAuthService(baseService);

  assert.deepEqual(service.getCapabilities().features.oauthLogin.providers, [{ id: "google", label: "Google" }]);
  const { started, input, request } = await approveAtProvider(service);
  assert.equal(new URL(started.url).searchParams.get("code_challenge_method"), "S256");
  assert.ok(new URL(started.url).searchParams.get("nonce"));
  assert.equal(new URL(started.url).searchParams.get("redirect_uri"), `${APP_URL}/auth/login`);
  // Google shows its account chooser every time, so a browser signed in to several accounts (or one) picks.
  assert.equal(new URL(started.url).searchParams.get("prompt"), "select_account");

  const result = await service.oauthComplete(input, request);
  assert.equal(result.actor.email, issuer.account.email);
  assert.equal(result.actor.displayName, issuer.account.name);
  assert.equal(result.provider, "google");
  assert.equal(result.returnTo, "/home");
  assert.equal(result.session.purpose, "normal");
  assert.deepEqual(usersSync.provisioned, [issuer.account.email]);
  assert.deepEqual(registered, [issuer.account.email]);

  // An ordinary local session signs the person in; the account has no password.
  const authenticated = await service.authenticateRequest({ cookies: sessionCookies(result.session) });
  assert.equal(authenticated.authenticated, true);
  assert.equal(authenticated.actor.appUserId, "1");
  await assert.rejects(service.login({ email: issuer.account.email, password: "anything at all" }),
    { code: "auth.login.invalidCredentials" });

  const stored = await fs.readFile(path.join(backend.storeDir, "identities.passwd"), "utf8");
  assert.equal(stored.trim().split("\n").length, 1);
  const attempts = await fs.readFile(path.join(backend.storeDir, "oauth-attempts.passwd"), "utf8");
  assert.equal(attempts, "", "a completed attempt is deleted");
  for (const file of await fs.readdir(backend.storeDir)) {
    const content = await fs.readFile(path.join(backend.storeDir, file), "utf8").catch(() => "");
    assert.doesNotMatch(content, /eyJ/u, `${file} holds no provider token`);
  }

  // A second sign-in finds the same user and provisions nothing new.
  const again = await approveAtProvider(service);
  const second = await service.oauthComplete(again.input, again.request);
  assert.equal(second.actor.providerUserId, result.actor.providerUserId);
  assert.deepEqual(usersSync.provisioned, [issuer.account.email]);
  assert.deepEqual(registered, [issuer.account.email]);
});

test("while a production server waits for its first account, a Google sign-in cannot create it", async (t) => {
  const issuer = await startOidcProvider();
  t.after(() => issuer.close());
  const backend = await fileBackend(t);
  const codes = [];
  const firstAccountSetup = createFirstAccountSetup({
    backend,
    config: { isStagingOrProduction: true, sessionSecret: "test-session-secret", storeDir: backend.storeDir },
    logger: { warn: (fields) => codes.push(fields.firstAccountSetupCode) }
  });
  await firstAccountSetup.start();
  const service = createService({
    backend,
    profileProjector: noAppProfiles,
    oauthProviders: [oidcProviderEntry(issuer)],
    firstAccountSetup
  });
  const refused = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(refused.input, refused.request), {
    statusCode: 403,
    code: "auth.local.setup.codeRequired"
  });

  // Once the first account has registered with the code, Google sign-in creates accounts again.
  await service.register({ email: "owner@example.com", password: "correct horse battery staple", setupCode: codes[0] });
  const again = await approveAtProvider(service);
  assert.equal((await service.oauthComplete(again.input, again.request)).actor.email, issuer.account.email);
});

test("the first account can be made by a Google sign-in started with the setup code, and only with it", async (t) => {
  const issuer = await startOidcProvider({ account: { sub: "owner-sub", email: "owner@example.com", name: "Owner" } });
  t.after(() => issuer.close());
  const backend = await fileBackend(t);
  const codes = [];
  const firstAccountSetup = createFirstAccountSetup({
    backend,
    config: { isStagingOrProduction: true, sessionSecret: "test-session-secret", storeDir: backend.storeDir },
    logger: { warn: (fields) => codes.push(fields.firstAccountSetupCode) }
  });
  await firstAccountSetup.start();
  const service = createService({ backend, profileProjector: noAppProfiles, oauthProviders: [oidcProviderEntry(issuer)], firstAccountSetup });
  const complete = async (options) => {
    const approved = await approveAtProvider(service, options);
    return service.oauthComplete(approved.input, approved.request);
  };

  await assert.rejects(complete(), { statusCode: 403, code: "auth.local.setup.codeRequired" }, "no code");
  await assert.rejects(complete({ setupCode: "NOT-THE-CODE-0000" }), { statusCode: 403, code: "auth.local.setup.codeInvalid" }, "a wrong code");

  // The pending sign-in keeps the code's hash, never the code.
  await service.oauthStart({ provider: "google", returnTo: "/home", setupCode: codes[0] });
  const attempts = parseOAuthAttempts(await fs.readFile(path.join(backend.storeDir, "oauth-attempts.passwd"), "utf8"));
  assert.deepEqual(attempts.map(({ setupCodeHash }) => setupCodeHash), [sha256Base64url(codes[0].toUpperCase().replace(/[^0-9A-Z]/gu, ""))]);
  assert.ok(!JSON.stringify(attempts).includes(codes[0]), "the setup code itself is not kept");

  // Letter case and dashes don't matter, as for registration.
  const owner = await complete({ setupCode: codes[0].toLowerCase() });
  assert.equal(owner.actor.email, "owner@example.com");
  assert.equal(owner.registered, true);
  assert.equal(firstAccountSetup.isWaiting(), false, "the setup has ended");

  // A second account, after the first, needs no code; the old code changes nothing.
  Object.assign(issuer.account, { sub: "second-sub", email: "second@example.com", name: "Second" });
  assert.equal((await complete()).actor.email, "second@example.com");
  Object.assign(issuer.account, { sub: "third-sub", email: "third@example.com", name: "Third" });
  assert.equal((await complete({ setupCode: codes[0] })).actor.email, "third@example.com");
});

test("a verified email that matches an account whose address is confirmed signs it in and links Google; later sign-ins match the subject", async (t) => {
  // Email confirmation on (its default): the account is made by its emailed link, which confirms the address.
  const { issuer, service } = await googleSetup(t, { env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } });
  const registration = await service.register({ email: issuer.account.email, password: "correct horse battery" });
  const token = new URL(registration.confirmationUrl).searchParams.get("confirmation_token");
  const existing = await service.confirmRegistration({ token, password: "correct horse battery" });

  const first = await approveAtProvider(service);
  const linked = await service.oauthComplete(first.input, first.request);
  assert.equal(linked.actor.providerUserId, existing.actor.providerUserId);
  assert.equal(linked.registered, false);

  // The provider now reports another address: the subject still finds the account.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const response = await realFetch(url, options);
    if (!String(url).endsWith("/me")) return response;
    const body = await response.json();
    return Response.json({ ...body, email: "renamed@example.test" }, { status: response.status });
  });
  const later = await approveAtProvider(service);
  const again = await service.oauthComplete(later.input, later.request);
  assert.equal(again.actor.providerUserId, existing.actor.providerUserId);
  assert.equal(again.actor.email, issuer.account.email);
});

test("a provider sign-in never joins an account whose address was never confirmed; it keeps its password and sessions, and nothing links", async (t) => {
  // Email confirmation off: a registration makes its account at once, its address unproven.
  const { issuer, backend, service } = await googleSetup(t, { account: { sub: "owner-sub", email: "owner@example.com", name: "Owner" } });
  const squatter = await service.register({ email: issuer.account.email, password: "the squatter's password" });

  const approved = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(approved.input, approved.request), { statusCode: 409, code: "auth.local.oauth.emailUnconfirmed" });
  await backend.withTransaction(async (tx) => {
    const user = await tx.users.findByEmail(issuer.account.email);
    assert.equal(user.id, squatter.actor.providerUserId, "no second account");
    assert.deepEqual(await tx.identities.listForUser(user.id), [], "Google is not linked to it");
  });
  // Nothing about the account changed: refusing joins nothing and takes nothing over.
  assert.equal((await service.login({ email: issuer.account.email, password: "the squatter's password" })).actor.providerUserId, squatter.actor.providerUserId);

  // No account with the address: the sign-in makes one, its address confirmed by the provider, so a later provider joins it.
  Object.assign(issuer.account, { sub: "fresh-sub", email: "fresh@example.com" });
  const fresh = await approveAtProvider(service);
  const made = await service.oauthComplete(fresh.input, fresh.request);
  assert.equal(made.registered, true);
  const stored = await backend.withTransaction((tx) => tx.users.findByEmail("fresh@example.com"));
  assert.ok(stored.emailVerifiedAt, "the provider vouched for the address");
});

test("a provider sign-in of a disabled account is told the account is disabled, and links nothing", async (t) => {
  const { issuer, backend, service } = await googleSetup(t);
  await backend.withTransaction((tx) => tx.users.create({
    id: "usr_off", email: issuer.account.email, displayName: "Off", password: NO_PASSWORD, disabled: true
  }));
  const { input, request } = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(input, request),
    { statusCode: 403, code: "auth.local.login.disabled", message: "This account is disabled." });
  assert.deepEqual(await backend.withTransaction((tx) => tx.identities.listForUser("usr_off")), []);
});

test("a provider sign-in whose linked account is gone is refused, and makes no new account", async (t) => {
  const { issuer, backend, service } = await googleSetup(t);
  const first = await approveAtProvider(service);
  const userId = (await service.oauthComplete(first.input, first.request)).actor.providerUserId;
  // The account's record goes while its linked identity stays, as a store edited by hand leaves it.
  const usersFile = path.join(backend.storeDir, "users.passwd");
  const users = parseUsers(await fs.readFile(usersFile, "utf8"));
  await fs.writeFile(usersFile, serializeUsers(users.filter((user) => user.id !== userId)));

  const again = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(again.input, again.request),
    { statusCode: 401, code: "auth.local.oauth.accountUnavailable", message: "This account can't sign in." });
  assert.equal(await backend.withTransaction((tx) => tx.users.findByEmail(issuer.account.email)), null);
});

test("a provider that answers the callback with an error is told as cancelled or not completed", async (t) => {
  const { service } = await googleSetup(t);
  const { request } = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete({ provider: "google", error: "access_denied" }, request),
    { statusCode: 401, code: "auth.local.oauth.cancelled", message: "Sign-in was cancelled." });
  for (const input of [{ error: "server_error" }, { error_code: "temporarily_unavailable" }]) {
    await assert.rejects(service.oauthComplete({ provider: "google", ...input }, request),
      { statusCode: 401, code: "auth.local.oauth.incomplete", message: "Sign-in was not completed. Start again." }, JSON.stringify(input));
  }
});

test("a provider that can't be reached is told as unreachable, and the next sign-in asks it again", async (t) => {
  const { service } = await googleSetup(t);
  const realFetch = globalThis.fetch;
  let discoveries = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).includes("/.well-known/openid-configuration")) {
      discoveries += 1;
      if (discoveries === 1) return new Response("unavailable", { status: 503 });
    }
    return realFetch(url, options);
  });
  await assert.rejects(service.oauthStart({ provider: "google", returnTo: "/home" }), {
    statusCode: 503,
    code: "auth.local.oauth.providerUnreachable",
    message: "Google can't be reached right now. Try again in a moment.",
    params: { provider: "Google" }
  });
  const started = await service.oauthStart({ provider: "google", returnTo: "/home" });
  assert.equal(new URL(started.url).searchParams.get("code_challenge_method"), "S256");
  assert.equal(discoveries, 2, "the failed discovery was not kept");
});

test("a callback with the wrong state, another browser's attempt, or a used attempt is refused", async (t) => {
  const { backend, service } = await googleSetup(t);
  const { input, request } = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete({ ...input, state: "not-the-state" }, request), EXPIRED);
  // The refused try consumed the attempt: the right state can no longer use it.
  await assert.rejects(service.oauthComplete(input, request), EXPIRED);

  const next = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(next.input, { cookies: {} }), EXPIRED, "no attempt cookie in this browser");
  const other = await service.oauthStart({ provider: "google" });
  await assert.rejects(service.oauthComplete(next.input, { cookies: { [ATTEMPT_COOKIE]: other.attempt } }), EXPIRED);

  const stale = await approveAtProvider(service);
  await backend.withTransaction(async (tx) => {
    const attempt = await tx.oauthAttempts.take(sha256Base64url(stale.started.attempt));
    await tx.oauthAttempts.create({ ...attempt, expiresAt: new Date(Date.now() - 1000).toISOString() });
  });
  await assert.rejects(service.oauthComplete(stale.input, stale.request), EXPIRED, "an attempt older than ten minutes");
});

test("an ID token with the wrong nonce, audience or issuer, or signed by another key, is refused", async (t) => {
  const { privateKey: foreignKey } = await generateKeyPair("RS256");
  const cases = [
    ["nonce", { nonce: "another-nonce" }],
    ["audience", { aud: "another-app" }],
    ["issuer", { iss: "https://attacker.example" }],
    ["expiry", { exp: Math.floor(Date.now() / 1000) - 600 }]
  ];
  for (const [reason, change] of cases) {
    await t.test(reason, async (st) => {
      const { issuer, backend, service } = await googleSetup(st);
      tamperIdToken(st, issuer, change);
      const { input, request } = await approveAtProvider(service);
      await assert.rejects(service.oauthComplete(input, request), UNVERIFIED);
      assert.equal(await backend.withTransaction((tx) => tx.users.findByEmail(issuer.account.email)), null);
    });
  }
  await t.test("signature", async (st) => {
    const { issuer, backend, service } = await googleSetup(st);
    tamperIdToken(st, issuer, {}, { key: foreignKey });
    const { input, request } = await approveAtProvider(service);
    await assert.rejects(service.oauthComplete(input, request), UNVERIFIED);
    assert.equal(await backend.withTransaction((tx) => tx.users.findByEmail(issuer.account.email)), null);
  });
});

test("an email Google has not verified never reaches an account", async (t) => {
  const { backend, service } = await googleSetup(t, {
    account: { sub: "usr_test_eve", email: "eve@example.test", name: "Eve", emailVerified: false }
  });
  const { input, request } = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(input, request), {
    statusCode: 401,
    code: "auth.local.oauth.emailUnverified",
    message: "Google has not confirmed your email address, so this account can't sign in here."
  });
  assert.equal(await backend.withTransaction((tx) => tx.users.findByEmail("eve@example.test")), null);
});

test("Microsoft accepts personal accounts and work accounts on a verified domain only", async (t) => {
  const cases = [
    ["personal account", { tid: MICROSOFT_CONSUMER_TENANT_ID, email: "ada@outlook.example" }, true],
    ["work account, verified domain", { tid: "11111111-2222-3333-4444-555555555555", xms_edov: true, email: "ada@contoso.example" }, true],
    ["work account, unverified domain", { tid: "11111111-2222-3333-4444-555555555555", xms_edov: false, email: "ceo@victim.example" }, "auth.local.oauth.emailUnverified"],
    ["work account, no domain claim", { tid: "11111111-2222-3333-4444-555555555555", email: "ceo@victim.example" }, "auth.local.oauth.emailUnverified"],
    ["no email claim", { tid: MICROSOFT_CONSUMER_TENANT_ID, email: undefined }, "auth.local.oauth.emailMissing"]
  ];
  for (const [reason, claims, outcome] of cases) {
    await t.test(reason, async (st) => {
      const issuer = await startOidcProvider();
      st.after(() => issuer.close());
      const service = createService({
        backend: await fileBackend(st),
        oauthProviders: [oidcProviderEntry(issuer, { id: "microsoft", label: "Microsoft" })],
        profileProjector: noAppProfiles
      });
      tamperIdToken(st, issuer, claims);
      const { started, input, request } = await approveAtProvider(service, { provider: "microsoft" });
      assert.equal(new URL(started.url).searchParams.get("prompt"), "select_account");
      if (outcome === true) {
        const result = await service.oauthComplete(input, request);
        assert.equal(result.actor.email, claims.email);
        return;
      }
      await assert.rejects(service.oauthComplete(input, request), { statusCode: 401, code: outcome });
    });
  }
});

test("GitHub signs in with the primary verified address and refuses an unverified one", async (t) => {
  const github = await startFakeGitHub();
  t.after(() => github.close());
  const backend = await fileBackend(t);
  const service = createService({ backend, oauthProviders: [github.provider], profileProjector: noAppProfiles });

  const { started, input, request } = await approveAtProvider(service, { provider: "github" });
  assert.equal(new URL(started.url).searchParams.get("scope"), "read:user user:email");
  assert.equal(new URL(started.url).searchParams.get("nonce"), null);
  // GitHub takes no prompt parameter.
  assert.equal(new URL(started.url).searchParams.get("prompt"), null);
  const result = await service.oauthComplete(input, request);
  assert.equal(result.actor.email, "ada@example.test");
  assert.equal(result.actor.displayName, "Ada Lovelace");

  github.state.user = { id: 5151, login: "mallory" };
  github.state.emails = [
    { email: "ada@example.test", primary: false, verified: true },
    { email: "mallory@example.test", primary: true, verified: false }
  ];
  const unverified = await approveAtProvider(service, { provider: "github" });
  await assert.rejects(service.oauthComplete(unverified.input, unverified.request), {
    statusCode: 401,
    code: "auth.local.oauth.emailUnverified"
  });
  assert.equal(await backend.withTransaction((tx) => tx.users.findByEmail("mallory@example.test")), null);
});

test("account settings link and unlink providers, never removing the last sign-in method", async (t) => {
  const issuer = await startOidcProvider();
  const github = await startFakeGitHub({ emails: [{ email: "gh-ada@example.test", primary: true, verified: true }] });
  t.after(async () => {
    await issuer.close();
    await github.close();
  });
  const service = createService({
    backend: await fileBackend(t),
    oauthProviders: [oidcProviderEntry(issuer), github.provider],
    profileProjector: noAppProfiles
  });
  const methods = async (cookies) => Object.fromEntries((await service.getSecurityStatus({ cookies })).authMethods
    .map((method) => [method.id, { enabled: method.enabled, canEnable: method.canEnable ?? false, canDisable: method.canDisable }]));

  // Signed up through Google: no password, so Google is the only sign-in method.
  const signUp = await approveAtProvider(service);
  const cookies = sessionCookies((await service.oauthComplete(signUp.input, signUp.request)).session);
  assert.deepEqual(await methods(cookies), {
    password: { enabled: false, canEnable: false, canDisable: false },
    "oauth:google": { enabled: true, canEnable: false, canDisable: false },
    "oauth:github": { enabled: false, canEnable: true, canDisable: false }
  });
  await assert.rejects(service.unlinkProvider({ cookies }, { provider: "google" }), {
    statusCode: 409,
    code: "auth.local.oauth.lastMethod"
  });

  // Linking GitHub, whose address differs, returns to settings without a new session.
  const link = await approveAtProvider(service, { provider: "github", cookies, link: true, returnTo: "/account?section=sign-in-methods" });
  const linked = await service.oauthComplete(link.input, link.request);
  assert.equal(linked.session, null);
  assert.equal(linked.returnTo, "/account?section=sign-in-methods");
  assert.equal(linked.actor.email, issuer.account.email);
  assert.deepEqual((await methods(cookies))["oauth:github"], { enabled: true, canEnable: false, canDisable: true });

  const unlinked = await service.unlinkProvider({ cookies }, { provider: "google" });
  assert.equal(unlinked.securityStatus.authMethods.find((method) => method.id === "oauth:google").enabled, false);
  await assert.rejects(service.unlinkProvider({ cookies }, { provider: "github" }), { code: "auth.local.oauth.lastMethod" });
  await assert.rejects(service.unlinkProvider({ cookies }, { provider: "google" }), { statusCode: 404, code: "auth.local.oauth.notLinked" });

  // Another account cannot link the same GitHub identity.
  const other = await service.register({ email: "grace@example.test", password: "correct horse battery" });
  const otherCookies = sessionCookies(other.session);
  const taken = await approveAtProvider(service, { provider: "github", cookies: otherCookies, link: true });
  await assert.rejects(service.oauthComplete(taken.input, taken.request), {
    statusCode: 409,
    code: "auth.local.oauth.identityTaken",
    message: "This GitHub account is already linked to another account."
  });

  // A link started by one account completes only in that account's session.
  const hijack = await approveAtProvider(service, { cookies: otherCookies, link: true });
  await assert.rejects(service.oauthComplete(hijack.input, { cookies: { ...cookies, [ATTEMPT_COOKIE]: hijack.started.attempt } }), {
    code: "auth.session.required"
  });
});

test("returnTo stays on the app's own origin", async (t) => {
  const { service } = await googleSetup(t);
  assert.equal((await service.oauthStart({ provider: "google", returnTo: "https://attacker.example/steal" })).returnTo, "/");
  assert.equal((await service.oauthStart({ provider: "google", returnTo: "//attacker.example" })).returnTo, "/");
  assert.equal((await service.oauthStart({ provider: "google", returnTo: `${APP_URL}/inbox` })).returnTo, `${APP_URL}/inbox`);
  await assert.rejects(service.oauthStart({ provider: "facebook" }), { statusCode: 400, code: "auth.local.oauth.providerInvalid" });
});

test("a provider appears only when its client id and secret are both set", () => {
  const base = { APP_ENV: "test", AUTH_LOCAL_SESSION_SECRET: "secret", APP_PUBLIC_URL: APP_URL };
  const config = (env) => resolveLocalAuthConfig({
    appRoot: os.tmpdir(),
    env: { ...base, ...env },
    fileBackend: false,
    emailRecovery: false
  });

  assert.deepEqual(config({}).oauthProviders, []);
  assert.deepEqual(config({
    AUTH_GITHUB_CLIENT_ID: "gh-id",
    AUTH_GITHUB_CLIENT_SECRET: "gh-secret",
    AUTH_GOOGLE_CLIENT_ID: "g-id",
    AUTH_GOOGLE_CLIENT_SECRET: "g-secret"
  }).oauthProviders.map(({ id, clientId }) => [id, clientId]), [["google", "g-id"], ["github", "gh-id"]]);
  assert.equal(config({ AUTH_MICROSOFT_CLIENT_ID: "m-id", AUTH_MICROSOFT_CLIENT_SECRET: "m-secret" }).oauthProviders[0].issuer,
    "https://login.microsoftonline.com/common/v2.0");
  assert.throws(() => config({ AUTH_GOOGLE_CLIENT_ID: "g-id" }),
    /AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET must be set together/u);
  assert.throws(() => config({ APP_PUBLIC_URL: "", AUTH_GITHUB_CLIENT_ID: "id", AUTH_GITHUB_CLIENT_SECRET: "secret" }),
    /APP_PUBLIC_URL is required when local auth OAuth sign-in is configured/u);
});

test("an APP_PUBLIC_URL that is not an http or https address stops startup", () => {
  const config = (APP_PUBLIC_URL) => resolveLocalAuthConfig({
    appRoot: os.tmpdir(),
    env: { APP_ENV: "test", AUTH_LOCAL_SESSION_SECRET: "secret", APP_PUBLIC_URL },
    fileBackend: false,
    emailRecovery: false
  });
  assert.throws(() => config("not a url"), { message: "APP_PUBLIC_URL must be a valid URL." });
  assert.throws(() => config("ftp://app.example.test"), { message: "APP_PUBLIC_URL must use http or https." });
  assert.equal(config("https://app.example.test/").appPublicUrl, "https://app.example.test");
});
