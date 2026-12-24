import assert from "node:assert/strict";
import test from "node:test";
import { encodeInviteTokenHash } from "@jskit-ai/auth-core/shared/inviteTokens";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { createWorkspacesServerI18n } from "../src/server/i18n.js";
import { renderDefaultWorkspaceInviteEmail } from "../src/server/workspaceMembers/defaultWorkspaceInviteEmail.js";
import { unconfiguredWorkspaceInviteMailer } from "../src/server/workspaceMembers/unconfiguredWorkspaceInviteMailer.js";
import { createWorkspaceInviteUrlBuilder } from "../src/server/workspaceMembers/workspaceInviteUrls.js";
import { createService as createMembersService } from "../src/server/workspaceMembers/workspaceMembersService.js";
import { noInviteAcceptanceParticipant } from "../src/server/workspacePendingInvitations/noInviteAcceptanceParticipant.js";
import { createService as createPendingService } from "../src/server/workspacePendingInvitations/workspacePendingInvitationsService.js";
import { workspacesDatabase } from "./support/mysqlWorkspaces.js";

// Characterization of workspacePendingInvitationsService on MariaDB/MySQL, through the functions its actions, the
// bootstrap and sign-up call, before the invite and membership stores move onto table resources: the pending list and
// the public token view in each state, the sign-up context, accepting and refusing (what they save, repeated calls,
// a membership that existed before), and the errors.
const database = workspacesDatabase();
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

function servicesOf(db, acceptanceParticipant = noInviteAcceptanceParticipant, { anyAccount = false, notices = [] } = {}) {
  return {
    members: createMembersService({
      workspaceMembershipsRepository: db.memberships,
      workspaceInvitesRepository: db.invites,
      inviteExpiresInMs: 86400000,
      roleCatalog: db.roleCatalog,
      workspaceInvitationsEnabled: true,
      workspaceSettingsRepository: db.settings,
      inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: {}, env: {} }),
      workspaceInviteMailer: unconfiguredWorkspaceInviteMailer,
      workspaceInviteEmailTemplate: renderDefaultWorkspaceInviteEmail,
      i18n: createWorkspacesServerI18n(),
      userProfilesRepository: db.profiles,
      userSettingsRepository: db.userSettings
    }),
    pending: createPendingService({
      workspaceInvitesRepository: db.invites,
      workspaceMembershipsRepository: db.memberships,
      workspacesRepository: db.workspaces,
      workspaceSettingsRepository: db.settings,
      roleCatalog: db.roleCatalog,
      acceptanceParticipant,
      invitationsAnyAccount: anyAccount,
      async notifyInviter(acceptance) {
        notices.push(acceptance);
      }
    })
  };
}

async function teamOf(db, tag) {
  const owner = await db.createProfile(`${tag}-owner`);
  const workspace = await db.workspaces.insert({ slug: tag, name: `Team ${tag}`, ownerUserId: owner.id });
  await db.memberships.ensureOwnerMembership(workspace.id, owner.id);
  return { owner, workspace };
}

// An invite made the way an application makes one; answers its id and the token its link carries.
async function inviteTo(services, { owner, workspace }, email, roleSid) {
  const { createdInviteId, inviteTokenPreview } = (await services.members.createInvite(workspace, owner, { email, roleSid })).value;
  return { id: createdInviteId, token: inviteTokenPreview };
}

const errorWith = (status, code, message) => (error) => {
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  if (message) assert.equal(error.message, message);
  return true;
};

test("a user's pending invites across workspaces are listed newest first, in the bootstrap's shape", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const user = await db.createProfile("list-fox");
  const first = await teamOf(db, "list-a");
  const second = await teamOf(db, "list-b");
  const third = await teamOf(db, "list-c");
  const older = await inviteTo(services, first, "LIST-FOX@example.test", "admin");
  const newer = await inviteTo(services, second, "list-fox@example.test", "member");
  const accepted = await inviteTo(services, third, "list-fox@example.test", "member");
  await inviteTo(services, first, "someone-else@example.test", "member");
  await db.invites.markAcceptedById(accepted.id);
  await db.knex("workspace_invites").where({ id: older.id }).update({ created_at: "2030-01-01 00:00:01" });
  await db.knex("workspace_invites").where({ id: newer.id }).update({ created_at: "2030-01-01 00:00:02" });

  const listed = await services.pending.listPendingInvitesForUser(user);
  assert.deepEqual(listed.map(({ id }) => id), [newer.id, older.id], "pending only, the user's email only");
  const saved = await db.invites.findById(older.id);
  assert.deepEqual(listed[1], {
    id: older.id,
    workspaceId: first.workspace.id,
    workspaceSlug: "list-a",
    workspaceName: "Team list-a",
    workspaceAvatarUrl: "",
    roleSid: "admin",
    roleLabel: "Admin",
    status: "pending",
    expiresAt: saved.expiresAt,
    token: encodeInviteTokenHash(saved.tokenHash)
  });
  assert.match(listed[1].expiresAt, ISO);

  const response = await services.pending.listPendingInvitesResponse(user);
  assert.equal(response.kind, "data");
  assert.deepEqual(response.value, { pendingInvites: listed });

  // A pending invite past its expiry, which nothing has marked expired yet, is not listed: the query reads only the
  // invitations still open, and one without an expiry stays open.
  await db.knex("workspace_invites").where({ id: older.id }).update({ expires_at: "2000-01-01 00:00:00" });
  assert.deepEqual((await services.pending.listPendingInvitesForUser(user)).map(({ id }) => id), [newer.id]);
  await db.knex("workspace_invites").where({ id: older.id }).update({ expires_at: null });
  assert.deepEqual((await services.pending.listPendingInvitesForUser(user)).map(({ id }) => id), [newer.id, older.id]);

  assert.deepEqual(await services.pending.listPendingInvitesForUser({ id: user.id, email: "" }), []);
  await assert.rejects(services.pending.listPendingInvitesForUser(null),
    errorWith(401, "workspaces.auth.required", "Authentication required."));
});

test("the public token view answers an invite in each state without changing it", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const team = await teamOf(db, "view");
  const pending = await inviteTo(services, team, "gil@example.test", "admin");

  const resolved = await services.pending.resolveInviteByToken(` ${pending.token} `);
  assert.equal(resolved.kind, "data");
  const saved = await db.invites.findById(pending.id);
  // Signed out, the invited address is masked; the account signed in with it reads it in full.
  assert.equal((await services.pending.resolveInviteByToken(pending.token, { context: { actor: { id: "1", email: "gil@example.test" } } })).value.email,
    "gil@example.test");
  assert.deepEqual(resolved.value, {
    id: pending.id,
    token: pending.token,
    status: "pending",
    email: "",
    maskedEmail: "gi*@example.test",
    roleSid: "admin",
    roleLabel: "Admin",
    expiresAt: saved.expiresAt,
    requiresSameEmail: true,
    workspace: { id: team.workspace.id, slug: "view", name: "Team view", avatarUrl: "" }
  });
  assert.deepEqual((await services.pending.resolveInviteByToken(encodeInviteTokenHash(saved.tokenHash))).value.id, pending.id,
    "the listed opaque token resolves too");

  await db.knex("workspace_invites").where({ id: pending.id }).update({ expires_at: "2000-01-01 00:00:00" });
  assert.equal((await services.pending.resolveInviteByToken(pending.token)).value.status, "expired");
  assert.equal((await db.invites.findById(pending.id)).status, "pending", "viewing an expired invite changes nothing");

  const accepted = await inviteTo(services, team, "hu@example.test", "member");
  await db.invites.markAcceptedById(accepted.id);
  const acceptedView = (await services.pending.resolveInviteByToken(accepted.token)).value;
  assert.equal(acceptedView.status, "accepted");
  assert.equal(acceptedView.maskedEmail, "h*@example.test");
  const revoked = await inviteTo(services, team, "ivy@example.test", "member");
  await services.members.revokeInvite(team.workspace, revoked.id);
  assert.equal((await services.pending.resolveInviteByToken(revoked.token)).value.status, "revoked");
  const replaced = await inviteTo(services, team, "jo@example.test", "member");
  await inviteTo(services, team, "jo@example.test", "member");
  assert.equal((await services.pending.resolveInviteByToken(replaced.token)).value.status, "expired", "an invite replaced by a new one");

  const unknown = encodeInviteTokenHash("f".repeat(64));
  assert.deepEqual((await services.pending.resolveInviteByToken(unknown)).value, {
    id: "not-found",
    token: unknown,
    status: "not_found",
    email: "",
    maskedEmail: "",
    roleSid: "",
    expiresAt: null,
    requiresSameEmail: true,
    workspace: { id: "", slug: "", name: "", avatarUrl: "" }
  });
  assert.equal((await services.pending.resolveInviteByToken("not-a-real-token")).value.status, "not_found",
    "any other text is hashed as a raw token");
  await assert.rejects(services.pending.resolveInviteByToken("  "),
    errorWith(400, "workspaces.invite.tokenRequired", "Invite token is required."));
});

test("sign-up reads a pending invite's context for its own email only", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const team = await teamOf(db, "signup");
  const pending = await inviteTo(services, team, "kai@example.test", "admin");
  const saved = await db.invites.findById(pending.id);

  assert.deepEqual(await services.pending.resolveInviteContextForAuth({ token: pending.token, email: " KAI@example.test " }), {
    token: pending.token,
    workspaceId: team.workspace.id,
    workspaceSlug: "signup",
    workspaceName: "Team signup",
    email: "kai@example.test",
    roleSid: "admin",
    expiresAt: saved.expiresAt
  });
  await assert.rejects(services.pending.resolveInviteContextForAuth({ token: pending.token, email: "lu@example.test" }),
    errorWith(403, "workspaces.invite.emailMismatchAccount", "Invitation email does not match account email."));
  await db.invites.revokeById(pending.id);
  await assert.rejects(services.pending.resolveInviteContextForAuth({ token: pending.token, email: "kai@example.test" }),
    errorWith(409, "workspaces.invite.notAvailable", "Invitation is not available."));
});

test("accepting activates the membership with the invite's role and stamps the invite, once", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const participations = [];
  const services = servicesOf(db, async (input, options) => {
    participations.push({ input, trx: typeof options.trx });
  });
  const team = await teamOf(db, "accept");
  const user = await db.createProfile("accept-mo");
  const pending = await inviteTo(services, team, user.email, "admin");

  assert.deepEqual(await services.pending.acceptInviteByToken({ user, token: pending.token }), {
    decision: "accepted",
    workspaceId: team.workspace.id
  });
  const membership = await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, user.id);
  assert.deepEqual({ roleSid: membership.roleSid, status: membership.status }, { roleSid: "admin", status: "active" });
  const accepted = await db.invites.findById(pending.id);
  assert.equal(accepted.status, "accepted");
  assert.match(accepted.acceptedAt, ISO);
  assert.equal(participations.length, 1);
  assert.equal(participations[0].trx, "function", "the participant writes in the acceptance's transaction");
  assert.equal(participations[0].input.invite.id, pending.id);
  assert.equal(participations[0].input.invite.status, "pending", "the participant sees the invite before it is accepted");
  assert.equal(participations[0].input.user.id, user.id);

  await assert.rejects(services.pending.acceptInviteByToken({ user, token: pending.token }),
    errorWith(404, "workspaces.invite.invitationNotFoundOrHandled", "Invitation not found or already handled."),
    "accepting twice is refused");
  assert.equal(participations.length, 1);

  // A membership that existed before, revoked, is reactivated in place with the invite's role.
  const returning = await db.createProfile("accept-ned");
  const before = await db.memberships.upsertMembership(team.workspace.id, returning.id, { roleSid: "member", status: "revoked" });
  const again = await inviteTo(services, team, returning.email, "admin");
  await services.pending.acceptInviteByToken({ user: returning, token: again.token });
  const reactivated = await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, returning.id);
  assert.equal(reactivated.id, before.id);
  assert.deepEqual({ roleSid: reactivated.roleSid, status: reactivated.status }, { roleSid: "admin", status: "active" });

  const other = await db.createProfile("accept-oz");
  const notTheirs = await inviteTo(services, team, "accept-pia@example.test", "member");
  await assert.rejects(services.pending.acceptInviteByToken({ user: other, token: notTheirs.token }),
    errorWith(403, "workspaces.invite.emailMismatchUser", "Invitation email does not match authenticated user."));
  assert.equal((await db.invites.findById(notTheirs.id)).status, "pending");
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, other.id), null);
  await assert.rejects(services.pending.acceptInviteByToken({ user: null, token: notTheirs.token }),
    errorWith(401, "workspaces.auth.required"));
  await assert.rejects(services.pending.acceptInviteByToken({ user: other, token: "" }),
    errorWith(400, "workspaces.invite.tokenRequired"));

  // An expired invite is marked expired, and that commits before the refusal; it reads expired from then on, and every
  // later redeem says so.
  const late = await db.createProfile("accept-quin");
  const expiring = await inviteTo(services, team, late.email, "member");
  await db.knex("workspace_invites").where({ id: expiring.id }).update({ expires_at: "2000-01-01 00:00:00" });
  const expiredRefusal = (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "workspaces.invite.expired");
    return true;
  };
  await assert.rejects(services.pending.acceptInviteByToken({ user: late, token: expiring.token }), (error) => {
    assert.equal(error.transactionOutcome, "committed");
    return expiredRefusal(error);
  });
  const expired = await db.invites.findById(expiring.id);
  assert.equal(expired.status, "expired");
  assert.equal(expired.revokedAt, null);
  assert.equal((await services.pending.resolveInviteByToken(expiring.token)).value.status, "expired");
  await assert.rejects(services.pending.acceptInviteByToken({ user: late, token: expiring.token }), expiredRefusal);
  await assert.rejects(services.pending.refuseInviteByToken({ user: late, token: expiring.token }), expiredRefusal);
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, late.id), null);
});

test("refusing declines the invite, told apart from a withdrawn one, and adds no membership; redeem accepts only on an accept decision", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const team = await teamOf(db, "refuse");
  const user = await db.createProfile("refuse-rex");
  const refused = await inviteTo(services, team, user.email, "member");

  assert.deepEqual(await services.pending.refuseInviteByToken({ user, token: refused.token }), {
    decision: "refused",
    workspaceId: team.workspace.id
  });
  const declinedInvite = await db.invites.findById(refused.id);
  assert.equal(declinedInvite.status, "declined");
  assert.match(declinedInvite.declinedAt, ISO);
  assert.equal(declinedInvite.revokedAt, null, "a refusal is not a withdrawal");
  assert.equal((await services.pending.resolveInviteByToken(refused.token)).value.status, "declined");
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, user.id), null);
  await assert.rejects(services.pending.refuseInviteByToken({ user, token: refused.token }),
    errorWith(404, "workspaces.invite.invitationNotFoundOrHandled"), "refusing twice is refused");

  const declined = await inviteTo(services, team, user.email, "member");
  const declinedResult = await services.pending.redeemInviteByToken(user, { token: declined.token, decision: "later" });
  assert.equal(declinedResult.kind, "data");
  assert.deepEqual(declinedResult.value, { decision: "refused", workspaceId: team.workspace.id }, "any other decision refuses");

  const listed = await inviteTo(services, team, user.email, "admin");
  const [opaque] = await services.pending.listPendingInvitesForUser(user);
  assert.equal(opaque.id, listed.id);
  const acceptedResult = await services.pending.redeemInviteByToken(user, { token: opaque.token, decision: "accept" });
  assert.deepEqual(acceptedResult.value, { decision: "accepted", workspaceId: team.workspace.id },
    "the listed opaque token redeems the invite");
  assert.equal((await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, user.id)).roleSid, "admin");
});

test("with anyAccount another account joins once it confirms, and the members list shows the address it was invited at", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const notices = [];
  const services = servicesOf(db, noInviteAcceptanceParticipant, { anyAccount: true, notices });
  const team = await teamOf(db, "any");
  const member = await db.createProfile("any-una");
  const sent = await inviteTo(services, team, "una.work@example.test", "member");

  await assert.rejects(services.pending.acceptInviteByToken({ user: member, token: sent.token }),
    errorWith(409, "workspaces.invite.differentEmailUnconfirmed"));
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, member.id), null);
  assert.equal((await db.invites.findById(sent.id)).status, "pending");

  await services.pending.acceptInviteByToken({ user: member, token: sent.token, acceptAs: member.email });
  assert.equal((await db.invites.findById(sent.id)).status, "accepted");
  const summary = await db.memberships.findActiveByWorkspaceIdAndUserId(team.workspace.id, member.id);
  assert.equal(summary.email, member.email);
  assert.equal(summary.invitedEmail, "una.work@example.test");
  const page = await db.memberPages.listActivePage(team.workspace.id, { size: 10 });
  const listed = Object.fromEntries(page.members.map((entry) => [entry.userId, entry.invitedEmail]));
  assert.deepEqual(listed, { [team.owner.id]: "", [member.id]: "una.work@example.test" });
  assert.deepEqual(notices.map(({ invite, user }) => [invite.email, user.email]), [["una.work@example.test", member.email]]);

  // A later invitation to the member's own address, accepted, replaces the one they joined through.
  const own = await inviteTo(services, team, member.email, "admin");
  await services.pending.acceptInviteByToken({ user: member, token: own.token });
  assert.equal((await db.memberships.findActiveByWorkspaceIdAndUserId(team.workspace.id, member.id)).invitedEmail, "");
  assert.equal((await db.memberPages.listActivePage(team.workspace.id, { size: 10 })).members
    .find((entry) => entry.userId === member.id).invitedEmail, "");
  assert.equal(notices.length, 1, "the invited address accepting tells nobody");
});

test("a workspace that requires the invited address refuses another account, and its setting is saved per workspace", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db, noInviteAcceptanceParticipant, { anyAccount: true });
  const team = await teamOf(db, "strict");
  const other = await db.createProfile("strict-vic");
  const sent = await inviteTo(services, team, "strict-wes@example.test", "member");

  assert.equal((await db.settings.ensureForWorkspaceId(team.workspace.id)).invitesRequireSameEmail, false, "off by default");
  assert.equal((await services.pending.resolveInviteByToken(sent.token)).value.requiresSameEmail, false);
  await db.settings.updateSettingsByWorkspaceId(team.workspace.id, { invitesRequireSameEmail: true });
  assert.equal(await db.settings.findInvitesRequireSameEmail(team.workspace.id), true);
  assert.equal((await services.pending.resolveInviteByToken(sent.token)).value.requiresSameEmail, true);

  await assert.rejects(services.pending.acceptInviteByToken({ user: other, token: sent.token, acceptAs: other.email }),
    errorWith(403, "workspaces.invite.emailMismatchUser"));
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, other.id), null);
});

test("an acceptance participant that fails rolls back the membership and the invitation's acceptance, and nobody is told", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const notices = [];
  const services = servicesOf(db, async (acceptance) => {
    assert.deepEqual(acceptance.workspace, { id: team.workspace.id, slug: "rollback", name: "Team rollback", ownerUserId: team.owner.id });
    throw new Error("The participant refused.");
  }, { anyAccount: true, notices });
  const team = await teamOf(db, "rollback");
  const member = await db.createProfile("rollback-xan");
  const sent = await inviteTo(services, team, "rollback-elsewhere@example.test", "member");

  await assert.rejects(services.pending.acceptInviteByToken({ user: member, token: sent.token, acceptAs: member.email }),
    /The participant refused\./);
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, member.id), null);
  assert.equal((await db.invites.findById(sent.id)).status, "pending");
  assert.deepEqual(notices, []);
});

test("the workspace's invite list leaves out expired invitations, and with includeDeclined shows those declined in the last 30 days", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const team = await teamOf(db, "declined");
  const user = await db.createProfile("declined-dot");
  const open = await inviteTo(services, team, "open-one@example.test", "member");
  const stale = await inviteTo(services, team, "stale-one@example.test", "member");
  await db.knex("workspace_invites").where({ id: stale.id }).update({ expires_at: "2000-01-01 00:00:00" });
  const recent = await inviteTo(services, team, user.email, "member");
  await services.pending.refuseInviteByToken({ user, token: recent.token });
  const old = await inviteTo(services, team, "old-decline@example.test", "member");
  await db.knex("workspace_invites").where({ id: old.id }).update({ status: "declined", declined_at: "2000-01-01 00:00:00" });

  const ids = async (query) => (await services.members.listInvitesResponse(team.workspace, query)).value.invites.map(({ id }) => id).sort();
  assert.deepEqual(await ids({}), [open.id], "pending and open only");
  assert.deepEqual(await ids({ includeDeclined: true }), [open.id, recent.id].sort(), "and the recent refusal, not the old one");
  const declined = (await services.members.listInvitesResponse(team.workspace, { includeDeclined: true })).value.invites
    .find(({ id }) => id === recent.id);
  assert.equal(declined.status, "declined");
  assert.equal(declined.email, user.email);
  assert.match(declined.declinedAt, ISO);
});

// An account holding an address it never confirmed (local auth with AUTH_LOCAL_EMAIL_CONFIRMATION off) is never the
// invited address: it is told of no invitation. Holding an invitation to that address, it is told to confirm the
// address first; holding one to another address, it is refused as any other account is.
const addressUnconfirmed = errorWith(403, "workspaces.invite.addressUnconfirmed",
  "Confirm your email address to accept this invitation: your account settings' Security section sends you a confirmation link.");

test("an account that never confirmed the invited address sees no invitation and is told to confirm it, by link and in the app alike", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const team = await teamOf(db, "unconfirmed");
  const squatter = await db.createUnconfirmedProfile("unconfirmed-sam");
  const sent = await inviteTo(services, team, squatter.email, "admin");
  const saved = await db.invites.findById(sent.id);
  const listedToken = encodeInviteTokenHash(saved.tokenHash);
  assert.equal(squatter.emailVerified, false);

  assert.deepEqual(await services.pending.listPendingInvitesForUser(await db.profiles.findById(squatter.id)), [],
    "the bootstrap's list, of the stored profile");
  assert.deepEqual((await services.pending.listPendingInvitesResponse(squatter)).value, { pendingInvites: [] }, "the action's list");
  // The emailed link's token and the opaque token the app would have listed, accepting and refusing, all answer that
  // the address must be confirmed first.
  for (const token of [sent.token, listedToken]) {
    await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token }), addressUnconfirmed);
    await assert.rejects(services.pending.refuseInviteByToken({ user: squatter, token }), addressUnconfirmed);
    await assert.rejects(services.pending.redeemInviteByToken(squatter, { token, decision: "accept" }), addressUnconfirmed);
    await assert.rejects(services.pending.redeemInviteByToken(squatter, { token, decision: "refuse" }), addressUnconfirmed);
  }
  assert.equal((await db.invites.findById(sent.id)).status, "pending");
  assert.equal(await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, squatter.id), null);
  // A user named without saying whether its address is confirmed is unconfirmed.
  const { emailVerified: _emailVerified, ...silent } = squatter;
  assert.deepEqual(await services.pending.listPendingInvitesForUser(silent), []);
  await assert.rejects(services.pending.acceptInviteByToken({ user: silent, token: sent.token }), addressUnconfirmed);

  // An invitation to another address is refused as for any other account.
  const mismatch = errorWith(403, "workspaces.invite.emailMismatchUser", "Invitation email does not match authenticated user.");
  const other = await inviteTo(services, team, "unconfirmed-someone@example.test", "member");
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: other.token }), mismatch);
  await assert.rejects(services.pending.refuseInviteByToken({ user: squatter, token: other.token }), mismatch);

  // A wrong, withdrawn, used or expired invitation is refused as it always is.
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: encodeInviteTokenHash("e".repeat(64)) }),
    errorWith(404, "workspaces.invite.invitationNotFoundOrHandled"));
  const withdrawn = await inviteTo(services, team, squatter.email, "member");
  await services.members.revokeInvite(team.workspace, withdrawn.id);
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: withdrawn.token }),
    errorWith(404, "workspaces.invite.invitationNotFoundOrHandled"));
  const used = await inviteTo(services, team, squatter.email, "member");
  await db.knex("workspace_invites").where({ id: used.id }).update({ status: "accepted" });
  await assert.rejects(services.pending.refuseInviteByToken({ user: squatter, token: used.token }),
    errorWith(404, "workspaces.invite.invitationNotFoundOrHandled"));
  const expiring = await inviteTo(services, team, squatter.email, "member");
  await db.knex("workspace_invites").where({ id: expiring.id }).update({ expires_at: "2000-01-01 00:00:00" });
  // Past its expiry but not yet marked expired, it is told the invitation expired, not to confirm an address for nothing.
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: expiring.token }),
    errorWith(409, "workspaces.invite.expired"));
  await db.knex("workspace_invites").where({ id: expiring.id }).update({ status: "expired" });
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: expiring.token }),
    errorWith(409, "workspaces.invite.expired"));
});

test("with anyAccount, an account that never confirmed the invited address is still told to confirm it, and joins elsewhere as another account would", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const notices = [];
  const services = servicesOf(db, noInviteAcceptanceParticipant, { anyAccount: true, notices });
  const team = await teamOf(db, "unconfirmed-any");
  const squatter = await db.createUnconfirmedProfile("unconfirmed-any-tess");
  const sent = await inviteTo(services, team, squatter.email, "member");

  assert.deepEqual(await services.pending.listPendingInvitesForUser(squatter), []);
  // Its own address: joining as itself would read as joining as that address, so it confirms the address first.
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: sent.token }), addressUnconfirmed);
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: sent.token, acceptAs: squatter.email }),
    addressUnconfirmed);
  await assert.rejects(services.pending.refuseInviteByToken({ user: squatter, token: sent.token }), addressUnconfirmed);
  assert.equal((await db.invites.findById(sent.id)).status, "pending");

  // Another address: it follows another account's rules.
  const other = await inviteTo(services, team, "unconfirmed-any-someone@example.test", "member");
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: other.token }),
    errorWith(409, "workspaces.invite.differentEmailUnconfirmed"), "it must confirm it joins as itself");
  await assert.rejects(services.pending.refuseInviteByToken({ user: squatter, token: other.token }),
    errorWith(403, "workspaces.invite.emailMismatchUser"), "only the invited address refuses");
  await services.pending.acceptInviteByToken({ user: squatter, token: other.token, acceptAs: squatter.email });
  assert.deepEqual(notices.map(({ invite, user }) => [invite.email, user.email]), [["unconfirmed-any-someone@example.test", squatter.email]],
    "the inviter is told, as of any other account");

  await db.settings.updateSettingsByWorkspaceId(team.workspace.id, { invitesRequireSameEmail: true });
  const strict = await inviteTo(services, team, squatter.email, "admin");
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: strict.token, acceptAs: squatter.email }),
    addressUnconfirmed);
  const strictOther = await inviteTo(services, team, "unconfirmed-any-strict@example.test", "admin");
  await assert.rejects(services.pending.acceptInviteByToken({ user: squatter, token: strictOther.token, acceptAs: squatter.email }),
    errorWith(403, "workspaces.invite.emailMismatchUser"));
});

test("an account that confirmed the invited address sees the invitation and accepts it, by link and in the app alike", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const linkTeam = await teamOf(db, "confirmed-link");
  const appTeam = await teamOf(db, "confirmed-app");
  const user = await db.createProfile("confirmed-uma");
  assert.equal(user.emailVerified, true);
  const byLink = await inviteTo(services, linkTeam, user.email, "admin");
  const inApp = await inviteTo(services, appTeam, user.email, "admin");

  const listed = await services.pending.listPendingInvitesForUser(await db.profiles.findById(user.id));
  assert.deepEqual(listed.map(({ id }) => id).sort(), [byLink.id, inApp.id].sort(), "the bootstrap's list, of the stored profile");
  const appToken = listed.find(({ id }) => id === inApp.id).token;

  const answers = [
    await services.pending.redeemInviteByToken(user, { token: byLink.token, decision: "accept" }),
    await services.pending.redeemInviteByToken(user, { token: appToken, decision: "accept" })
  ];
  assert.deepEqual(answers.map(({ value }) => value), [
    { decision: "accepted", workspaceId: linkTeam.workspace.id },
    { decision: "accepted", workspaceId: appTeam.workspace.id }
  ]);
  for (const team of [linkTeam, appTeam]) {
    const membership = await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, user.id);
    assert.deepEqual({ roleSid: membership.roleSid, status: membership.status }, { roleSid: "admin", status: "active" });
  }
  assert.deepEqual(await services.pending.listPendingInvitesForUser(user), []);
});

// An invitation to someone already an active member, the owner included, is accepted without touching their role: an
// invitation's role is the role of a person joining. Before, accepting wrote the invitation's role over the membership,
// so an owner who accepted an invitation sent to them as member lost the owner's permissions for good.
test("accepting an invitation as an active member keeps the member's role, the owner's included", async () => {
  requireTestDatabase(process.env);
  const db = await database.open();
  const services = servicesOf(db);
  const team = await teamOf(db, "keep-role");
  const admin = await db.createProfile("keep-role-ada");
  await db.memberships.addMember({ workspaceId: team.workspace.id, userId: admin.id, roleSid: "admin" });

  const toOwner = await inviteTo(services, team, team.owner.email, "member");
  assert.deepEqual(await services.pending.acceptInviteByToken({ user: team.owner, token: toOwner.token }), {
    decision: "accepted",
    workspaceId: team.workspace.id
  });
  const owner = await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, team.owner.id);
  assert.deepEqual({ roleSid: owner.roleSid, status: owner.status }, { roleSid: "owner", status: "active" });
  assert.equal((await db.invites.findById(toOwner.id)).status, "accepted");

  const toAdmin = await inviteTo(services, team, admin.email, "member");
  await services.pending.acceptInviteByToken({ user: admin, token: toAdmin.token });
  const kept = await db.memberships.findByWorkspaceIdAndUserId(team.workspace.id, admin.id);
  assert.deepEqual({ roleSid: kept.roleSid, status: kept.status, acceptedInviteId: kept.acceptedInviteId },
    { roleSid: "admin", status: "active", acceptedInviteId: toAdmin.id });
});
