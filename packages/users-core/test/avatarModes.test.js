import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import knexLib from "knex";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createBootstrapRuntime, EventProvider } from "@jskit-ai/kernel/server/runtime";
import { readSingleMultipartFile } from "@jskit-ai/uploads-runtime/server/multipart/readSingleMultipartFile";
import { registerMultipartSupport } from "@jskit-ai/uploads-runtime/server/multipart/registerMultipartSupport";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import { UsersExtensionsProvider } from "../src/server/UsersExtensionsProvider.js";
import { UsersFeature } from "../src/server/UsersFeature.js";
import { UsersIdentityProvider } from "../src/server/UsersIdentityProvider.js";
import { resolveAvatarPolicy } from "../src/shared/avatarPolicy.js";

const AVATAR_ACTIONS = ["settings.profile.avatar.delete", "settings.profile.avatar.upload"];
const AVATAR_ROUTES = ["DELETE /api/settings/profile/avatar", "GET /api/settings/profile/avatar", "POST /api/settings/profile/avatar"];
const STORED_PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// An application's server with users-core and `config` as the app's configuration: its routes on Fastify, the
// signed-in person Ada (user `users[0]`) with a profile picture stored before the app changed its avatar setting.
async function usersApp(t, config) {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  const resourceRuntime = await createTestResourceRuntime({ knex, createTables: true });
  const router = createRouter();
  const storedFiles = new Map([["users/avatars/1/avatar", STORED_PICTURE]]);
  let actions = null;
  let profiles = null;
  const probe = defineProvider({
    id: "test.users.avatars.probe",
    requires: { catalogue: "runtime.actions", profilesCapability: "users.profiles" },
    setup({ catalogue, profilesCapability }) {
      actions = catalogue;
      profiles = profilesCapability;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.logger": silentLogger,
      "runtime.config": config,
      "auth.service": { getCapabilities: () => ({}) },
      "runtime.bootstrap": createBootstrapRuntime(),
      "runtime.http": { router },
      "runtime.resources": resourceRuntime,
      "runtime.storage": {
        async getItemRaw(key) {
          return storedFiles.get(key) ?? null;
        },
        async setItemRaw(key, value) {
          storedFiles.set(key, value);
        },
        async removeItem(key) {
          storedFiles.delete(key);
        }
      },
      "runtime.uploads": { readSingleMultipartFile }
    },
    providers: [EventProvider, ActionProvider, UsersExtensionsProvider, UsersIdentityProvider, UsersFeature, probe]
  });
  await runtime.start();
  t.after(() => runtime.shutdown());

  const { profile } = await profiles.createWithSettings({
    profile: { authProvider: "local", authProviderUserSid: "ada", email: "ada@example.test", username: "ada", displayName: "Ada" }
  }, { context: {} });
  await profiles.updateAvatarById(profile.id, { avatarStorageKey: "users/avatars/1/avatar", avatarVersion: "1" }, { context: {} });
  actions.registerContextContributor({ id: "test.actor", contribute: () => ({ actor: { id: String(profile.id) } }) });

  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (request) => {
    request.user = { id: String(profile.id) };
  });
  await registerMultipartSupport(app);
  registerApiErrorHandler(app);
  registerRoutes(app, { routes: router.list(), actions });
  const routes = router.list().map((route) => `${route.method} ${route.path}`);
  const actionIds = actions.listDefinitions().map((definition) => definition.id);
  return { app, routes, actionIds, storedFiles };
}

async function readAvatar(app) {
  const response = await app.inject({ method: "GET", url: "/api/settings" });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().data.attributes.profile.avatar;
}

test("without users.avatars, profile pictures are uploaded and shown before Gravatar, as before", async (t) => {
  const { app, routes, actionIds } = await usersApp(t, {});

  assert.deepEqual(AVATAR_ROUTES.filter((route) => routes.includes(route)), AVATAR_ROUTES);
  assert.deepEqual(AVATAR_ACTIONS.filter((id) => actionIds.includes(id)), AVATAR_ACTIONS);
  const avatar = await readAvatar(app);
  assert.equal(avatar.mode, "upload");
  assert.equal(avatar.uploadedUrl, "/api/settings/profile/avatar?v=1");
  assert.equal(avatar.effectiveUrl, avatar.uploadedUrl);
  assert.match(avatar.gravatarUrl, /^https:\/\/www\.gravatar\.com\/avatar\/[0-9a-f]{64}\?d=404&s=64$/u);
  assert.equal(avatar.hasUploadedAvatar, true);
});

for (const mode of ["gravatar", "none"]) {
  test(`users.avatars "${mode}" has no profile picture upload: no routes, no actions, the stored picture kept`, async (t) => {
    const { app, routes, actionIds, storedFiles } = await usersApp(t, { users: { avatars: mode } });

    assert.deepEqual(AVATAR_ROUTES.filter((route) => routes.includes(route)), []);
    assert.deepEqual(AVATAR_ACTIONS.filter((id) => actionIds.includes(id)), []);
    for (const method of ["GET", "POST", "DELETE"]) {
      const response = await app.inject({ method, url: "/api/settings/profile/avatar" });
      assert.equal(response.statusCode, 404, `${method} ${response.body}`);
    }
    assert.deepEqual(storedFiles.get("users/avatars/1/avatar"), STORED_PICTURE);
  });
}

test(`users.avatars "gravatar" shows Gravatar even where a picture was uploaded before`, async (t) => {
  const { app } = await usersApp(t, { users: { avatars: "gravatar" } });

  const avatar = await readAvatar(app);
  assert.equal(avatar.mode, "gravatar");
  assert.match(avatar.gravatarUrl, /^https:\/\/www\.gravatar\.com\/avatar\/[0-9a-f]{64}\?d=404&s=64$/u);
  assert.equal(avatar.effectiveUrl, avatar.gravatarUrl);
  assert.equal(avatar.uploadedUrl, null);
  assert.equal(avatar.hasUploadedAvatar, false);
  assert.equal(avatar.version, null);
});

test(`users.avatars "upload-only" keeps the profile picture upload and never names Gravatar`, async (t) => {
  assert.deepEqual(resolveAvatarPolicy({ users: { avatars: "upload-only" } }), { mode: "upload-only", uploads: true, gravatar: false });
  const { app, routes, actionIds } = await usersApp(t, { users: { avatars: "upload-only" } });

  assert.deepEqual(AVATAR_ROUTES.filter((route) => routes.includes(route)), AVATAR_ROUTES);
  assert.deepEqual(AVATAR_ACTIONS.filter((id) => actionIds.includes(id)), AVATAR_ACTIONS);
  const response = await app.inject({ method: "GET", url: "/api/settings" });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.body.includes("gravatar.com"), false, response.body);
  assert.deepEqual(response.json().data.attributes.profile.avatar, {
    mode: "upload-only",
    uploadedUrl: "/api/settings/profile/avatar?v=1",
    gravatarUrl: null,
    effectiveUrl: "/api/settings/profile/avatar?v=1",
    hasUploadedAvatar: true,
    size: 64,
    version: "1"
  });

  // Once the picture is removed there is nothing to show: no Gravatar takes its place, and the screens show initials.
  const removed = await app.inject({ method: "DELETE", url: "/api/settings/profile/avatar" });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.body.includes("gravatar.com"), false, removed.body);
  const avatar = await readAvatar(app);
  assert.equal(avatar.uploadedUrl, null);
  assert.equal(avatar.gravatarUrl, null);
  assert.equal(avatar.effectiveUrl, null);
  assert.equal(avatar.hasUploadedAvatar, false);
});

test(`users.avatars "none" names no picture and no Gravatar: the screens show initials`, async (t) => {
  const { app } = await usersApp(t, { users: { avatars: "none" } });

  const response = await app.inject({ method: "GET", url: "/api/settings" });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.body.includes("gravatar.com"), false, response.body);
  const avatar = response.json().data.attributes.profile.avatar;
  assert.deepEqual(avatar, {
    mode: "none",
    uploadedUrl: null,
    gravatarUrl: null,
    effectiveUrl: null,
    hasUploadedAvatar: false,
    size: 64,
    version: null
  });
});

test("an unknown users.avatars refuses to start, naming the values it takes", async (t) => {
  await assert.rejects(
    usersApp(t, { users: { avatars: "gravatars" } }),
    { message: 'config.users.avatars must be "upload", "upload-only", "gravatar" or "none". Received: "gravatars".' }
  );
});
