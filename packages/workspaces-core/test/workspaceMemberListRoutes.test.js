import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Fastify from "fastify";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { AuthPolicyProvider } from "@jskit-ai/auth-core/server/providers/AuthPolicyProvider";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { createBootstrapRuntime } from "@jskit-ai/kernel/server/runtime";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { UsersExtensionsProvider } from "@jskit-ai/users-core/server/UsersExtensionsProvider";
import { UsersIdentityProvider } from "@jskit-ai/users-core/server/UsersIdentityProvider";
import { WorkspacesFeature } from "../src/server/WorkspacesFeature.js";
import { WorkspacesIntegrationsProvider } from "../src/server/WorkspacesIntegrationsProvider.js";

// The members and invites lists as the members screen reads them: GET .../members and GET .../invites through
// Fastify, the auth policy, the routes' query validation, the list actions and the JSON:API serializer. The service
// tests call the service directly, so a route that handed its action a bad input went unseen: every first page,
// which names no cursor, answered 400 "Value could not be cast" pointing at /data/attributes/cursor.

const config = Object.freeze({
  appPublicUrl: "http://localhost:5173",
  tenancyMode: "workspaces",
  tenancyPolicy: { workspace: { allowSelfCreate: true } },
  workspaceInvitations: { enabled: true, anyAccount: true },
  workspaceMembers: { defaults: { inviteExpiresInMs: 86400000 } },
  workspaceSettings: { defaults: { invitesEnabled: true } },
  surfaceDefaultId: "app",
  surfaceDefinitions: { app: { id: "app", requiresWorkspace: true, accessPolicyId: "workspace_member" } },
  surfaceAccessPolicies: { workspace_member: { requireWorkspaceMembership: true } },
  roleCatalog: {
    workspace: { defaultInviteRole: "member" },
    roles: {
      owner: { permissions: ["*"] },
      member: { assignable: true, permissions: ["workspace.members.view"] },
      guest: { assignable: true, permissions: [] }
    }
  }
});

// The signed-in user is the profile the test names in a header, as a session would name it.
const headerAuthService = Object.freeze({
  async authenticateRequest(request) {
    const id = String(request.headers["x-test-user"] || "");
    return id
      ? { authenticated: true, actor: { id, email: `${id}@example.com`, displayName: id }, transientFailure: false }
      : { authenticated: false, actor: null, transientFailure: false };
  }
});

// The app, started and seeded once for the file: the tests below only read what it seeds, and a test that writes
// does so in a workspace of its own.
async function membersApp(t) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  const app = Fastify();
  t.after(() => app.close());
  const started = await startTestFeatures({
    knex,
    createTables: true,
    features: [
      HttpProvider,
      AuthExtensionsProvider,
      AuthPolicyProvider,
      UsersExtensionsProvider,
      UsersIdentityProvider,
      WorkspacesFeature,
      WorkspacesIntegrationsProvider
    ],
    requires: { profiles: "users.profiles", workspaces: "workspaces.core", memberships: "workspaces.memberships" },
    inputs: {
      "auth.service": headerAuthService,
      "runtime.app-root": process.cwd(),
      "runtime.bootstrap": createBootstrapRuntime(),
      "runtime.config": config,
      "runtime.env": { APP_ENV: "test" },
      "runtime.fastify": app
    }
  });
  t.after(started.stop);
  const { profiles, workspaces, memberships } = started.capabilities;
  const person = (name) => profiles.upsert({
    authProvider: "local",
    authProviderUserSid: `identity-${name}`,
    email: `${name}@example.com`,
    displayName: name
  });
  const owner = await person("owner");
  const member = await person("member");
  const guest = await person("guest");
  const outsider = await person("outsider");
  const workspace = await workspaces.services.directory.ensurePersonalWorkspaceForUser(owner);
  await workspaces.services.directory.ensurePersonalWorkspaceForUser(outsider);
  await memberships.addMember({ workspaceId: workspace.id, userId: member.id });
  // The guest joined through an invitation sent to another of their addresses.
  const guestInvite = await workspaces.services.members.createInvite(workspace, owner, { email: "guest.work@example.com", roleSid: "guest" });
  await workspaces.services.pendingInvitations.acceptInviteByToken({
    user: guest,
    token: guestInvite.value.inviteTokenPreview,
    acceptAs: guest.email
  });
  for (const email of ["ivy@example.com", "jon@example.com", "kim@example.com"]) {
    await workspaces.services.members.createInvite(workspace, owner, { email, roleSid: "member" });
  }

  const get = (user, path, { query = {}, slug = workspace.slug } = {}) => app.inject({
    method: "GET",
    url: `/api/w/${slug}/${path}`,
    query,
    headers: user ? { "x-test-user": user.id } : {}
  });
  // A workspace of its own for a test that writes, owned by a new person.
  const ownWorkspace = async (name) => {
    const owner = await person(name);
    return { owner, workspace: await workspaces.services.directory.ensurePersonalWorkspaceForUser(owner) };
  };
  const inject = (request) => app.inject(request);
  return { get, inject, owner, member, guest, outsider, workspace, workspaces, ownWorkspace };
}

let shared;
const cleanups = [];
before(async () => {
  shared = await membersApp({ after: (cleanup) => cleanups.push(cleanup) });
});
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

// A page's query as the JSON:API transport sends it: http-web's useList names its limit (20 unless the screen says
// otherwise) and, from the second page on, the previous page's nextCursor.
const page = (limit, cursor) => ({
  query: {
    ...(limit === undefined ? {} : { "page[limit]": String(limit) }),
    ...(cursor === undefined ? {} : { "page[cursor]": cursor })
  }
});

// A list response's attributes, after checking it answered 200 as a workspace record of its JSON:API type.
function listAttributes(response, type, workspace) {
  assert.equal(response.statusCode, 200, response.body);
  const { data } = response.json();
  assert.equal(data.type, type, response.body);
  assert.equal(data.id, String(workspace.id), response.body);
  return data.attributes;
}

const displayNames = (attributes) => attributes.members.map(({ displayName }) => displayName);
const inviteEmails = (attributes) => attributes.invites.map(({ email }) => email).sort();

test("the role catalog route answers the configured roles to a member who may view them, and refuses the others", async () => {
  const { get, owner, member, guest, outsider, workspace } = shared;
  const response = await get(owner, "roles");
  assert.equal(response.statusCode, 200, response.body);
  const { data } = response.json();
  assert.equal(data.type, "workspace-role-catalogs", response.body);
  assert.equal(data.id, workspace.slug, response.body);
  assert.deepEqual(data.attributes, {
    collaborationEnabled: true,
    defaultInviteRole: "member",
    roles: [
      { id: "owner", assignable: false, permissions: ["*"] },
      { id: "member", assignable: true, permissions: ["workspace.members.view"] },
      { id: "guest", assignable: true, permissions: [] }
    ],
    assignableRoleIds: ["member", "guest"]
  });

  for (const [label, user, statusCode, code] of [
    ["signed out", null, 401, "auth.session.required"],
    ["not a member", outsider, 404, "workspaces.workspace.notFound"],
    ["a member without workspace.roles.view", member, 403, "ACTION_PERMISSION_DENIED"],
    ["a guest without workspace.roles.view", guest, 403, "ACTION_PERMISSION_DENIED"]
  ]) {
    const refused = await get(user, "roles");
    assert.equal(refused.statusCode, statusCode, `${label}: ${refused.body}`);
    assert.equal(refused.body.includes(code), true, `${label}: ${refused.body}`);
  }
});

test("the members list answers its first page and each next page through its route", async () => {
  const { get, owner, member, workspace } = shared;

  // The members screen's first page, and a caller that names no page at all.
  for (const user of [owner, member]) {
    for (const request of [page(20), page()]) {
      const all = listAttributes(await get(user, "members", request), "workspace-members", workspace);
      assert.deepEqual(displayNames(all), ["guest", "member", "owner"]);
      assert.deepEqual(all.members.map(({ invitedEmail }) => invitedEmail), ["guest.work@example.com", "", ""]);
      assert.equal(all.nextCursor, null);
      assert.equal(all.workspace.slug, workspace.slug);
      assert.deepEqual(all.roleCatalog.roles.map(({ id }) => id), ["owner", "member", "guest"]);
    }
  }

  const first = listAttributes(await get(owner, "members", page(2)), "workspace-members", workspace);
  assert.deepEqual(displayNames(first), ["guest", "member"]);
  assert.equal(typeof first.nextCursor, "string");
  const last = listAttributes(await get(owner, "members", page(2, first.nextCursor)), "workspace-members", workspace);
  assert.deepEqual(displayNames(last), ["owner"]);
  assert.equal(last.nextCursor, null);
});

test("the invites list answers its first page and each next page through its route", async () => {
  const { get, owner, member, workspace } = shared;

  // The members screen's first page, and a caller that names no page at all.
  for (const user of [owner, member]) {
    for (const request of [page(20), page()]) {
      const all = listAttributes(await get(user, "invites", request), "workspace-invites", workspace);
      assert.deepEqual(inviteEmails(all), ["ivy@example.com", "jon@example.com", "kim@example.com"]);
      assert.equal(all.nextCursor, null);
      assert.equal(all.workspace.slug, workspace.slug);
    }
  }

  const first = listAttributes(await get(owner, "invites", page(2)), "workspace-invites", workspace);
  assert.equal(first.invites.length, 2);
  assert.equal(typeof first.nextCursor, "string");
  const last = listAttributes(await get(owner, "invites", page(2, first.nextCursor)), "workspace-invites", workspace);
  assert.equal(last.invites.length, 1);
  assert.equal(last.nextCursor, null);
  assert.deepEqual([...first.invites, ...last.invites].map(({ email }) => email).sort(),
    ["ivy@example.com", "jon@example.com", "kim@example.com"]);
});

test("the members and invites list routes refuse as strictly as before", async () => {
  const { get, owner, guest, outsider } = shared;

  for (const path of ["members", "invites"]) {
    const refusals = [
      ["signed out", await get(null, path, page(20)), 401, "auth.session.required"],
      ["not a member", await get(outsider, path, page(20)), 404, "workspaces.workspace.notFound"],
      ["a member without workspace.members.view", await get(guest, path, page(20)), 403, "ACTION_PERMISSION_DENIED"],
      ["an unknown workspace", await get(owner, path, { ...page(20), slug: "no-such-workspace" }), 404,
        "workspaces.workspace.notFound"],
      ["a limit over 100", await get(owner, path, page(101)), 400, "limit"]
    ];
    for (const [label, response, statusCode, text] of refusals) {
      assert.equal(response.statusCode, statusCode, `${path}, ${label}: ${response.body}`);
      assert.equal(response.body.includes(text), true, `${path}, ${label}: ${response.body}`);
    }
  }
  // A cursor the members list never answered, with no limit named.
  const unknownCursor = await get(owner, "members", page(undefined, "not-a-cursor"));
  assert.equal(unknownCursor.statusCode, 400, unknownCursor.body);
  assert.equal(unknownCursor.body.includes("workspaces.member.cursorInvalid"), true, unknownCursor.body);
});

// The invites list's includeDeclined, which the route's query declares, reaches the list: the members screen asks for
// the invitations declined lately with it, and without it the list shows the pending ones only.
test("the invites list shows the invitations declined lately only when its route is asked for them", async () => {
  const { get, inject, outsider, workspaces, ownWorkspace } = shared;
  const { owner, workspace } = await ownWorkspace("decliner-host");
  await workspaces.services.members.createInvite(workspace, owner, { email: "pat@example.com", roleSid: "member" });
  const sent = await workspaces.services.members.createInvite(workspace, owner, { email: outsider.email, roleSid: "member" });
  await workspaces.services.pendingInvitations.refuseInviteByToken({
    user: { ...outsider, emailVerified: true },
    token: sent.value.inviteTokenPreview
  });

  const pendingOnly = listAttributes(await get(owner, "invites", { ...page(20), slug: workspace.slug }), "workspace-invites", workspace);
  assert.deepEqual(inviteEmails(pendingOnly), ["pat@example.com"]);

  const withDeclined = listAttributes(await get(owner, "invites", {
    query: { "page[limit]": "20", "filter[includeDeclined]": "true" },
    slug: workspace.slug
  }), "workspace-invites", workspace);
  assert.deepEqual(inviteEmails(withDeclined), [outsider.email, "pat@example.com"]);
  const declined = withDeclined.invites.find(({ email }) => email === outsider.email);
  assert.equal(declined.status, "declined");
  assert.equal(typeof declined.declinedAt, "string");

  // The invitation's link, opened again by the person who declined it, says it was declined.
  const resolved = await inject({
    method: "GET",
    url: "/api/workspace/invitations/resolve",
    query: { "filter[token]": sent.value.inviteTokenPreview },
    headers: { "x-test-user": outsider.id }
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  assert.equal(resolved.json().data.attributes.status, "declined", resolved.body);
});

// A settings manager turns a workspace's invitations off (workspace_settings.invites_enabled): the server refuses a new
// one, whoever asks, through the same service its route, the assistant and automation call.
test("a workspace whose settings turn invitations off refuses a new invitation and saves none", async () => {
  const { workspaces, ownWorkspace } = shared;
  const { owner, workspace } = await ownWorkspace("closed-host");
  await workspaces.repositories.workspaceSettings.updateSettingsByWorkspaceId(workspace.id, { invitesEnabled: false });

  await assert.rejects(
    workspaces.services.members.createInvite(workspace, owner, { email: "lea@example.com", roleSid: "member" }),
    (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.code, "workspaces.invite.disabled");
      return true;
    }
  );
  assert.deepEqual(await workspaces.repositories.workspaceInvites.listPendingByEmail("lea@example.com"), []);

  // Turned on again, the workspace invites as before.
  await workspaces.repositories.workspaceSettings.updateSettingsByWorkspaceId(workspace.id, { invitesEnabled: true });
  const sent = await workspaces.services.members.createInvite(workspace, owner, { email: "lea@example.com", roleSid: "member" });
  assert.equal(sent.value.invites.some(({ email }) => email === "lea@example.com"), true);
});
