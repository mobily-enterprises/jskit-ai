import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { authPolicyPlugin } from "@jskit-ai/auth-core/server/lib/plugin";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { localServiceOptions } from "../test-support/localService.js";

const PASSWORD = "correct horse battery staple";

// The application's own profile, as users-core keeps it: its id ("4") is not local auth's user id ("usr_…").
const syncedProfiles = Object.freeze({
  async syncIdentityProfile(profile) {
    return { id: "4", email: profile.email, displayName: profile.displayName };
  },
  async findByIdentity(identity) {
    return { id: "4", email: identity.email, displayName: "Ada" };
  }
});

/** One server: auth-core's policy over local auth on the shared store, with a route that signs a link and one it opens. */
async function server(t, backend) {
  const service = createLocalAuthService({ ...localServiceOptions(), backend, profileProjector: syncedProfiles });
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    resolveActor: (request) => service.authenticateRequest(request),
    hasPermission: () => true
  }, { appEnv: "test", linkSecret: "one-secret-every-server-shares" })(app);
  app.get("/api/link", { config: { authPolicy: "required" } }, (request) => ({ url: request.signLink("/api/files/7") }));
  app.get("/api/files/:id", { config: { authPolicy: "required" } }, (request) => ({
    user: request.user.id,
    credentials: request.authCredentials
  }));
  return { app, service };
}

// A phone app's pictures, sounds and downloads open by signed link; with an app profile every link was refused (401).
test("a signed link of a user whose app profile has its own id opens its path, on the server that signed it and on another", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-signed-links-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const backend = createLocalFileBackend({ storeDir });
  const [first, second] = [await server(t, backend), await server(t, backend)];

  await first.service.register({ email: "ada@example.com", password: PASSWORD, displayName: "Ada" }, null);
  const signIn = await first.service.login({ email: "ada@example.com", password: PASSWORD }, { headers: {}, cookies: {} });
  const reply = { cookies: {}, setCookie: (name, value) => { reply.cookies[name] = value; }, clearCookie() {} };
  first.service.writeSessionCookies(reply, signIn.session);

  const signed = await first.app.inject({ method: "GET", url: "/api/link", cookies: reply.cookies });
  assert.equal(signed.statusCode, 200, signed.body);
  const { url } = signed.json();
  for (const { app } of [first, second]) {
    const opened = await app.inject({ method: "GET", url });
    assert.equal(opened.statusCode, 200, opened.body);
    assert.deepEqual(opened.json(), { user: "4", credentials: "link" }, "signed in as the app's user, by the link");
  }
});
