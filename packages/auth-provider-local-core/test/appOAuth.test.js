import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { createLocalFileBackend } from "../src/server/lib/index.js";
import { approveAtProvider, createService, oidcProviderEntry, startOidcProvider } from "../test-support/oauthHarness.js";

// One provider for the file's tests; each test has a store of its own.
let issuer;
before(async () => {
  issuer = await startOidcProvider();
});
after(() => issuer.close());

async function appService(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-app-oauth-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  return createService({ backend: createLocalFileBackend({ storeDir }), oauthProviders: [oidcProviderEntry(issuer)], profileProjector: noAppProfiles });
}

const EXPIRED = Object.freeze({
  status: 400,
  code: "auth.local.oauth.expired",
  message: "This sign-in took too long or started in another browser. Start again."
});

/** An app's request: no cookies, `authCredentials: "app"`, as auth-core marks it. */
const appRequest = () => ({ ip: "203.0.113.9", headers: {}, cookies: {}, authCredentials: "app" });

test("an app holds its OAuth attempt itself and completes the sign-in with it, once", async (t) => {
  const service = await appService(t);
  const { started, input } = await approveAtProvider(service);
  assert.ok(started.attempt, "the attempt's key is what the app keeps instead of a cookie");

  const request = appRequest();
  const signedIn = await service.oauthComplete({ ...input, attempt: started.attempt }, request);
  assert.equal(signedIn.actor.email, "ada@example.test");
  const reply = { request, setCookie: () => assert.fail("an app gets no cookie") };
  service.writeSessionCookies(reply, signedIn.session);
  assert.ok(request.appSession.refreshToken, "the app's tokens go in the answer's body");

  await assert.rejects(service.oauthComplete({ ...input, attempt: started.attempt }, appRequest()), EXPIRED, "an attempt completes once");
});

test("an app's completion needs its own attempt: none, another one or a cookie's is refused", async (t) => {
  const service = await appService(t);
  const first = await approveAtProvider(service);
  const second = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(first.input, appRequest()), EXPIRED);
  await assert.rejects(service.oauthComplete({ ...first.input, attempt: second.started.attempt }, appRequest()), EXPIRED);
  const withCookieOnly = { ...appRequest(), cookies: first.request.cookies };
  await assert.rejects(service.oauthComplete(first.input, withCookieOnly), EXPIRED, "an app's request never reads the attempt cookie");
  await assert.rejects(service.oauthComplete({ ...first.input, attempt: first.started.attempt }, { headers: {}, cookies: {} }), EXPIRED,
    "a browser's request never takes the attempt from its body");
});
