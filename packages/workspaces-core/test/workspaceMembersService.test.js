import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { returnJsonApiData } from "@jskit-ai/http-runtime/shared";
import { createWorkspacesServerI18n } from "../src/server/i18n.js";
import { createService } from "../src/server/workspaceMembers/workspaceMembersService.js";
import { createWorkspaceRoleCatalog } from "../src/shared/roles.js";
import { createWorkspaceInviteUrlBuilder } from "../src/server/workspaceMembers/workspaceInviteUrls.js";
import { renderDefaultWorkspaceInviteEmail } from "../src/server/workspaceMembers/defaultWorkspaceInviteEmail.js";
import { unconfiguredWorkspaceInviteMailer } from "../src/server/workspaceMembers/unconfiguredWorkspaceInviteMailer.js";

// Settings of a workspace that takes new invitations.
const invitesOnSettings = { async findInvitesEnabled() { return true; } };

function authorizedOptions(permissions = []) {
  return {
    context: {
      actor: {
        id: "1"
      },
      permissions
    }
  };
}

function createRoleCatalog() {
  return createWorkspaceRoleCatalog({
    roleCatalog: {
      workspace: {
        defaultInviteRole: "member"
      },
      roles: {
        owner: {
          assignable: false,
          permissions: ["*"]
        },
        admin: {
          assignable: true,
          permissions: ["workspace.members.manage"]
        },
        member: {
          assignable: true,
          permissions: ["workspace.members.view", "workspace.members.invite"]
        }
      }
    }
  });
}

function createFixture() {
  const pages = [];
  const everyMemberReads = [];
  const workspace = {
    id: "7",
    slug: "tony3",
    name: "Tony3",
    ownerUserId: "9",
    avatarUrl: ""
  };

  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage(workspaceId, page) {
        assert.equal(Number(workspaceId), 7);
        pages.push(page);
        return {
          members: [
            {
              userId: "11",
              roleSid: "member",
              status: "active",
              displayName: "Alice",
              email: "alice@example.com"
            }
          ],
          next: page.after ? null : "page-2"
        };
      }
    },
    workspaceMembershipsRepository: {
      async listActiveByWorkspaceId(workspaceId, options) {
        assert.equal(Number(workspaceId), 7);
        everyMemberReads.push(options);
        return [
          {
            userId: "11",
            roleSid: "member",
            status: "active",
            displayName: "Alice",
            email: "alice@example.com"
          }
        ];
      },
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockByWorkspaceIdAndUserId(workspaceId, userId, options) {
        assert.equal(Number(workspaceId), 7);
        assert.equal(Number(userId), 11);
        assert.ok(options.trx, "the membership is locked inside the change's transaction");
        return {
          workspaceId: "7",
          userId: "11",
          roleSid: "member",
          status: "active"
        };
      },
      async upsertMembership(workspaceId, userId, patch, options) {
        assert.equal(Number(workspaceId), 7);
        assert.equal(Number(userId), 11);
        assert.ok(options.trx, "and written in it");
        assert.deepEqual(patch, {
          roleSid: "admin",
          status: "active"
        });
      }
    },
    workspaceInvitesRepository: {
      async listPendingPageByWorkspaceId(workspaceId, page) {
        assert.equal(Number(workspaceId), 7);
        assert.deepEqual(page, { size: 20 });
        return { invites: [], next: null };
      },
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert() {},
      async findPendingByIdForWorkspace() {
        return null;
      },
      async revokeById() {}
    },
    inviteExpiresInMs: 7 * 24 * 60 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });

  return { service, workspace, pages, everyMemberReads };
}

test("workspaceMembersService.createInvite uses configured inviteExpiresInMs", async () => {
  const expiresAtValues = [];
  let savedInvite;
  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage() {
        return { members: [], next: null };
      }
    },
    workspaceInvitesRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockWorkspaceForInvitations() {},
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert(payload) {
        expiresAtValues.push(payload.expiresAt);
        savedInvite = { ...payload, id: "31" };
        return savedInvite;
      },
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async findPendingByIdForWorkspace() {
        return savedInvite;
      },
      async revokeById() {}
    },
    inviteExpiresInMs: 30 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });

  const before = Date.now();
  const response = (await service.createInvite(
    {
      id: "7",
      ownerUserId: "9"
    },
    { id: "11" },
    {
      email: "alice@example.com",
      roleSid: "member"
    },
    authorizedOptions(["workspace.members.invite"])
  )).value;
  const after = Date.now();

  assert.equal(expiresAtValues.length, 1);
  const expiresAt = new Date(expiresAtValues[0]).getTime();
  assert.ok(expiresAt >= before + 30 * 60 * 1000);
  assert.ok(expiresAt <= after + 30 * 60 * 1000);
  assert.equal(response.createdInviteId, "31");
  assert.equal(response.inviteUrl, `/invite/${encodeURIComponent(response.inviteTokenPreview)}`);
  assert.deepEqual(response.inviteDelivery, {
    status: "mailer_unconfigured",
    message: "No workspace invite mailer is configured.",
    messageCode: "workspaces.invite.mailerUnconfigured",
    messageParams: {},
    providerMessageId: ""
  });
});

test("workspaceMembersService.createInvite without a provided mailer neither looks up the recipient nor renders", async () => {
  const lookups = [];
  let savedInvite;
  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage() {
        return { members: [], next: null };
      }
    },
    workspaceInvitesRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockWorkspaceForInvitations() {},
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert(payload) {
        savedInvite = { ...payload, id: "32" };
        return savedInvite;
      },
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async findPendingByIdForWorkspace() {
        return savedInvite;
      }
    },
    userProfilesRepository: {
      async findByEmail(email) {
        lookups.push(email);
        return null;
      }
    },
    inviteExpiresInMs: 30 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate() {
      throw new Error("No email is rendered without a mailer.");
    }
  });

  const response = (await service.createInvite(
    { id: "7", ownerUserId: "9" },
    { id: "11" },
    { email: "alice@example.com", roleSid: "member" },
    authorizedOptions(["workspace.members.invite"])
  )).value;

  assert.deepEqual(lookups, []);
  assert.equal(response.inviteDelivery.status, "mailer_unconfigured");
  assert.equal(response.inviteDelivery.messageCode, "workspaces.invite.mailerUnconfigured");
});

test("workspaceMembersService.createInvite sends generated invite URLs through the configured mailer", async () => {
  const templateCalls = [];
  const mailerCalls = [];
  let savedInvite;
  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage() {
        return { members: [], next: null };
      }
    },
    workspaceInvitesRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockWorkspaceForInvitations() {},
      async expirePendingByWorkspaceIdAndEmail(workspaceId, email) {
        assert.equal(workspaceId, "7");
        assert.equal(email, "invitee@example.com");
      },
      async insert(payload) {
        assert.equal(payload.workspaceId, "7");
        assert.equal(payload.email, "invitee@example.com");
        assert.equal(payload.roleSid, "admin");
        savedInvite = { ...payload, id: "88", workspaceSlug: "acme", workspaceName: "Acme" };
        return savedInvite;
      },
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async findPendingByIdForWorkspace() {
        return savedInvite;
      },
      async revokeById() {}
    },
    inviteExpiresInMs: 30 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder({ token, workspace }) {
      return `https://app.example.test/invite/${encodeURIComponent(token)}?workspace=${workspace.slug}`;
    },
    workspaceInviteEmailTemplate(payload) {
      templateCalls.push(payload);
      return {
        subject: `Join ${payload.workspace.name}`,
        text: payload.inviteUrl,
        html: null
      };
    },
    workspaceInviteMailer: {
      async sendWorkspaceInvite(payload, options) {
        mailerCalls.push({ payload, options });
        return {
          status: "sent",
          message: "queued",
          providerMessageId: "msg-1"
        };
      }
    }
  });

  const response = (await service.createInvite(
    {
      id: "7",
      slug: "acme",
      name: "Acme",
      ownerUserId: "9",
      avatarUrl: ""
    },
    { id: "11", email: "owner@example.com" },
    {
      email: "Invitee@Example.com",
      roleSid: "admin"
    },
    authorizedOptions(["workspace.members.invite"])
  )).value;

  assert.equal(response.createdInviteId, "88");
  assert.match(response.inviteUrl, /^https:\/\/app\.example\.test\/invite\//);
  assert.deepEqual(response.inviteDelivery, {
    status: "sent",
    message: "queued",
    providerMessageId: "msg-1"
  });
  assert.equal(templateCalls.length, 1);
  assert.equal(templateCalls[0].email, "invitee@example.com");
  assert.equal(templateCalls[0].workspace.name, "Acme");
  assert.equal(templateCalls[0].inviteUrl, response.inviteUrl);
  assert.equal(templateCalls[0].locale, "en");
  assert.equal(mailerCalls.length, 1);
  // The mailer is told which saved invitation it sends, and in which workspace.
  assert.equal(mailerCalls[0].payload.inviteId, "88");
  assert.equal(mailerCalls[0].payload.workspace.id, "7");
  assert.equal(mailerCalls[0].payload.locale, "en");
  assert.equal(mailerCalls[0].payload.email, "invitee@example.com");
  assert.equal(mailerCalls[0].payload.inviteUrl, response.inviteUrl);
  assert.equal(mailerCalls[0].payload.message.subject, "Join Acme");
});

test("workspaceMembersService.revokeInvite returns the revoked invite id", async () => {
  let revokedInviteId = 0;
  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage() {
        return { members: [], next: null };
      }
    },
    workspaceInvitesRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert() {
        return {
          id: "1"
        };
      },
      async findPendingByIdForWorkspace(inviteId, workspaceId) {
        assert.equal(Number(inviteId), 47);
        assert.equal(Number(workspaceId), 7);
        return {
          id: "47",
          workspaceId: "7",
          status: "pending"
        };
      },
      async revokeById(inviteId) {
        revokedInviteId = Number(inviteId);
      }
    },
    inviteExpiresInMs: 30 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });

  const response = (await service.revokeInvite(
    {
      id: "7",
      ownerUserId: "9"
    },
    "47",
    authorizedOptions(["workspace.invites.revoke"])
  )).value;

  assert.equal(revokedInviteId, 47);
  assert.equal(response.revokedInviteId, "47");
});

test("workspaceMembersService rejects invite operations when invitations are disabled", async () => {
  const service = createService({
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage() {
        return { members: [], next: null };
      }
    },
    workspaceInvitesRepository: {
      async listPendingPageByWorkspaceId() {
        throw new Error("invite repository should not be called when invitations are disabled");
      },
      async expirePendingByWorkspaceIdAndEmail() {
        throw new Error("invite repository should not be called when invitations are disabled");
      },
      async insert() {
        throw new Error("invite repository should not be called when invitations are disabled");
      },
      async findPendingByIdForWorkspace() {
        throw new Error("invite repository should not be called when invitations are disabled");
      },
      async revokeById() {
        throw new Error("invite repository should not be called when invitations are disabled");
      }
    },
    inviteExpiresInMs: 30 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    workspaceInvitationsEnabled: false,
    workspaceSettingsRepository: invitesOnSettings,
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });

  await assert.rejects(
    () =>
      service.listInvitesResponse(
        {
          id: "7",
          ownerUserId: "9"
        },
        {},
        authorizedOptions(["workspace.members.view"])
      ),
    /Workspace invitations are disabled/
  );
  await assert.rejects(
    () =>
      service.createInvite(
        {
          id: "7",
          ownerUserId: "9"
        },
        { id: "11" },
        {
          email: "alice@example.com",
          roleSid: "member"
        },
        authorizedOptions(["workspace.members.invite"])
      ),
    /Workspace invitations are disabled/
  );
  await assert.rejects(
    () =>
      service.revokeInvite(
        {
          id: "7",
          ownerUserId: "9"
        },
        "47",
        authorizedOptions(["workspace.invites.revoke"])
      ),
    /Workspace invitations are disabled/
  );
});

test("workspaceMembersService answers the role and member list actions with JSON:API data", async () => {
  const { service, workspace } = createFixture();
  const options = authorizedOptions(["workspace.members.view"]);

  assert.deepEqual(await service.listRolesResponse(options), returnJsonApiData(await service.listRoles(options)));
  assert.deepEqual(
    await service.listMembersResponse(workspace, { cursor: "page-2", limit: 5 }, options),
    returnJsonApiData(await service.listMembersPage(workspace, { cursor: "page-2", limit: 5 }, options))
  );
});

test("workspaceMembersService.listMembers uses the resolved workspace directly", async () => {
  const { service, workspace } = createFixture();

  const response = await service.listMembers(workspace, authorizedOptions(["workspace.members.view"]));

  assert.deepEqual(response.workspace, {
    id: "7",
    slug: "tony3",
    name: "Tony3",
    ownerUserId: "9",
    avatarUrl: ""
  });
  assert.equal(response.members.length, 1);
  assert.equal(response.members[0].displayName, "Alice");
});

test("workspaceMembersService.listMembers answers every active member, reading them with the caller's options", async () => {
  const { service, workspace, pages, everyMemberReads } = createFixture();
  const options = { ...authorizedOptions(["workspace.members.view"]), trx: {} };

  const response = await service.listMembers(workspace, options);

  assert.equal(response.members.length, 1);
  assert.equal("nextCursor" in response, false);
  assert.equal(everyMemberReads.length, 1);
  assert.equal(everyMemberReads[0], options, "the caller's options, its transaction included");
  assert.deepEqual(pages, []);
});

test("workspaceMembersService.listMembersPage reads the page the query names, 20 members when it names no size", async () => {
  const { service, workspace, pages } = createFixture();
  const options = authorizedOptions(["workspace.members.view"]);

  assert.equal((await service.listMembersPage(workspace, {}, options)).nextCursor, "page-2");
  assert.equal((await service.listMembersPage(workspace, { cursor: "page-2", limit: 5 }, options)).nextCursor, null);
  assert.deepEqual(pages, [{ size: 20 }, { size: 5, after: "page-2" }]);
  // A member change answers the first page.
  await service.updateMemberRole(workspace, { memberUserId: "11", roleSid: "admin" }, authorizedOptions(["workspace.members.manage"]));
  assert.deepEqual(pages.at(-1), { size: 20 });
});

test("workspaceMembersService.updateMemberRole returns the refreshed member list without re-fetching the workspace", async () => {
  const { service, workspace } = createFixture();

  const response = (await service.updateMemberRole(
    workspace,
    {
      memberUserId: "11",
      roleSid: "admin"
    },
    authorizedOptions(["workspace.members.manage"])
  )).value;

  assert.equal(response.members.length, 1);
  assert.equal(response.members[0].roleSid, "member");
});

test("workspaceMembersService.removeMember marks membership revoked and returns refreshed members", async () => {
  let removed = false;
  const workspace = {
    id: "7",
    slug: "tony3",
    name: "Tony3",
    ownerUserId: "9",
    avatarUrl: ""
  };
  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMemberPagesRepository: {
      async listActivePage(workspaceId) {
        assert.equal(Number(workspaceId), 7);
        return {
          members: removed
            ? []
            : [
                {
                  userId: "11",
                  roleSid: "member",
                  status: "active",
                  displayName: "Alice",
                  email: "alice@example.com"
                }
              ],
          next: null
        };
      }
    },
    workspaceMembershipsRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockByWorkspaceIdAndUserId(workspaceId, userId) {
        assert.equal(Number(workspaceId), 7);
        assert.equal(Number(userId), 11);
        return {
          workspaceId: "7",
          userId: "11",
          roleSid: "member",
          status: "active"
        };
      },
      async upsertMembership(workspaceId, userId, patch) {
        assert.equal(Number(workspaceId), 7);
        assert.equal(Number(userId), 11);
        assert.deepEqual(patch, {
          roleSid: "member",
          status: "revoked"
        });
        removed = true;
      }
    },
    workspaceInvitesRepository: {
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert() {},
      async findPendingByIdForWorkspace() {
        return null;
      },
      async revokeById() {}
    },
    inviteExpiresInMs: 7 * 24 * 60 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });

  const response = (await service.removeMember(
    workspace,
    {
      memberUserId: "11"
    },
    authorizedOptions(["workspace.members.manage"])
  )).value;

  assert.equal(response.members.length, 0);
});

test("workspaceMembersService.removeMember rejects removing the owner", async () => {
  const workspace = {
    id: "7",
    slug: "tony3",
    name: "Tony3",
    ownerUserId: "9",
    avatarUrl: ""
  };
  const service = createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    i18n: createWorkspacesServerI18n(),
    workspaceMembershipsRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockByWorkspaceIdAndUserId(workspaceId, userId) {
        assert.equal(Number(workspaceId), 7);
        assert.equal(Number(userId), 9);
        return {
          workspaceId: "7",
          userId: "9",
          roleSid: "owner",
          status: "active"
        };
      },
      async upsertMembership() {
        throw new Error("remove owner should not update membership");
      }
    },
    workspaceInvitesRepository: {
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert() {},
      async findPendingByIdForWorkspace() {
        return null;
      },
      async revokeById() {}
    },
    inviteExpiresInMs: 7 * 24 * 60 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
    workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });

  await assert.rejects(
    () =>
      service.removeMember(
        workspace,
        {
          memberUserId: "9"
        },
        authorizedOptions(["workspace.members.manage"])
      ),
    /Cannot remove workspace owner/
  );
});

function createMailingService({ accounts = {}, appRoot = "", mailer } = {}) {
  let savedInvite;
  return createService({
    workspaceInvitationsEnabled: true,
    workspaceSettingsRepository: invitesOnSettings,
    workspaceMemberPagesRepository: {
      async listActivePage() {
        return { members: [], next: null };
      }
    },
    workspaceInvitesRepository: {
      async withTransaction(options, work) {
        return work({ ...options, trx: {} });
      },
      async lockWorkspaceForInvitations() {},
      async expirePendingByWorkspaceIdAndEmail() {},
      async insert(payload) {
        savedInvite = { ...payload, id: "88", workspaceSlug: "acme", workspaceName: "Acme & Co" };
        return savedInvite;
      },
      async listPendingPageByWorkspaceId() {
        return { invites: [], next: null };
      },
      async findPendingByIdForWorkspace() {
        return savedInvite;
      }
    },
    inviteExpiresInMs: 30 * 60 * 1000,
    roleCatalog: createRoleCatalog(),
    inviteUrlBuilder: ({ token }) => `https://app.example.test/invite/${token}`,
    workspaceInviteMailer: mailer,
    i18n: createWorkspacesServerI18n({ appRoot }),
    userProfilesRepository: {
      async findByEmail(email) {
        return accounts[email] ? { id: accounts[email].id } : null;
      }
    },
    userSettingsRepository: {
      async findByUserId(userId) {
        const account = Object.values(accounts).find((entry) => entry.id === userId);
        if (account?.fail) {
          throw new Error("settings unavailable");
        }
        return account ? { locale: account.locale } : null;
      }
    },
    workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail
  });
}

test("workspaceMembersService renders the default invitation email in the recipient's saved locale", async (t) => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "workspaces-invite-i18n-"));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(appRoot, "src", "locales", "it"), { recursive: true });
  fs.writeFileSync(path.join(appRoot, "src", "locales", "it", "jskit.json"), JSON.stringify({
    jskit: {
      workspaces: {
        inviteEmail: {
          subject: "Sei invitato in {workspace}",
          introFromInviter: "{inviter} ti ha invitato in {workspace} come {role}.",
          accept: "Accetta l'invito"
        }
      }
    }
  }));
  const sent = [];
  const service = createMailingService({
    appRoot,
    accounts: {
      "rossi@example.com": { id: "21", locale: "it-it" },
      "ada@example.com": { id: "22", locale: "en" },
      "broken@example.com": { id: "23", fail: true }
    },
    mailer: {
      async sendWorkspaceInvite(payload) {
        sent.push(payload);
        return { status: "sent", providerMessageId: `msg-${sent.length}` };
      }
    }
  });
  const workspace = { id: "7", slug: "acme", name: "Acme & Co", ownerUserId: "9", avatarUrl: "" };
  const owner = { id: "9", displayName: "Tony <Owner>" };
  const invite = (email) => service.createInvite(workspace, owner, { email, roleSid: "member" }, authorizedOptions());

  await invite("rossi@example.com");
  assert.equal(sent[0].locale, "it-it");
  assert.equal(sent[0].message.subject, "Sei invitato in Acme & Co");
  assert.match(sent[0].message.text, /^Tony <Owner> ti ha invitato in Acme & Co come member\./u);
  assert.match(sent[0].message.text, /Open this link to accept the invitation:/u, "missing translations stay English");
  assert.match(sent[0].message.html, /<p>Tony &lt;Owner&gt; ti ha invitato in Acme &amp; Co come member\.<\/p>/u);
  assert.match(sent[0].message.html, />Accetta l&#39;invito<\/a>/u);

  for (const email of ["ada@example.com", "stranger@example.com", "broken@example.com"]) {
    await invite(email);
    const { locale, message } = sent.at(-1);
    assert.equal(locale, "en", email);
    assert.equal(message.subject, "You're invited to Acme & Co", email);
    assert.match(message.text, /^Tony <Owner> invited you to join Acme & Co as member\./u, email);
  }
});

test("workspaceMembersService reports a failed delivery with a message code", async () => {
  const service = createMailingService({
    mailer: {
      async sendWorkspaceInvite() {
        throw new Error("provider rejected https://app.example.test/invite/secret");
      }
    }
  });
  const response = (await service.createInvite(
    { id: "7", slug: "acme", name: "Acme", ownerUserId: "9", avatarUrl: "" },
    { id: "9" },
    { email: "invitee@example.com", roleSid: "member" },
    authorizedOptions()
  )).value;
  assert.deepEqual(response.inviteDelivery, {
    status: "failed",
    message: "Unable to send workspace invite email.",
    messageCode: "workspaces.invite.sendFailed",
    messageParams: {},
    providerMessageId: ""
  });
});

test("workspaceMembersService codes a role that cannot be assigned", async () => {
  const { service, workspace } = createFixture();
  await assert.rejects(
    () => service.updateMemberRole(workspace, { memberUserId: "11", roleSid: "owner" }, authorizedOptions()),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.message, "Validation failed.");
      assert.equal(error.code, "validation_failed");
      assert.deepEqual(error.details, {
        fieldErrors: { roleSid: "Role is not assignable." },
        fieldErrorCodes: { roleSid: { code: "workspaces.member.roleNotAssignable", params: {} } }
      });
      return true;
    }
  );
});
