import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The commands and feedback stand in for http-web's, so the test sees which reads each action makes afterwards and
// which notice each one shows. `commandResult.value` is what every command answers; `notices` records each notice.
// Like http-web's, a command sends nothing and answers null while it runs; `commandControl.hold` keeps the next run
// open until `commandControl.release()`, and `commandControl.fail` is the error the next run is refused with. Like
// http-web's, an error notice shows the error's own message, and the caller's fallback for an error without one.
const commandUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useCommand");
const feedbackUrl = import.meta.resolve("@jskit-ai/http-web/client/composables/useUiFeedback");
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === commandUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export const commandResult = { value: { inviteUrl: '', inviteDelivery: { status: 'sent' } } };",
          "export const commandControl = { hold: false, fail: null, release() {}, runs: [] };",
          "export const useCommand = () => {",
          "  const command = { isRunning: false, async run(context) {",
          "    if (command.isRunning) { return null; }",
          "    command.isRunning = true;",
          "    commandControl.runs.push(context);",
          "    try {",
          "      if (commandControl.hold) {",
          "        commandControl.hold = false;",
          "        await new Promise((resolve) => { commandControl.release = resolve; });",
          "      }",
          "      if (commandControl.fail) { const error = commandControl.fail; commandControl.fail = null; throw error; }",
          "      return commandResult.value;",
          "    } finally { command.isRunning = false; }",
          "  } };",
          "  return command;",
          "};"
        ].join("\n")
      };
    }
    if (url === feedbackUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export const notices = [];",
          "export const useUiFeedback = () => ({",
          "  clear() {},",
          "  success(message) { notices.push({ style: 'success', message }); },",
          "  warning(message) { notices.push({ style: 'warning', message }); },",
          "  error(error, fallback = '') { notices.push({ style: 'error', message: error?.message || fallback }); }",
          "});"
        ].join("\n")
      };
    }
    return nextLoad(url, context);
  }
});
const { commandControl, commandResult } = await import(commandUrl);
const { notices } = await import(feedbackUrl);
const { useWorkspaceMembersActions } = await import("../src/client/composables/useWorkspaceMembersActions.js");
hooks.deregister();

const INVITE_URL = "https://app.example.test/invite/token-1";

function membersActions(reads = []) {
  return useWorkspaceMembersActions({
    forms: { invite: { email: "guest@example.test", roleSid: "member" } },
    workspaceMembersApiPath: { value: "/api/w/team/members" },
    workspaceInvitesApiPath: { value: "/api/w/team/invites" },
    canInviteMembers: { value: true },
    canManageMembers: { value: true },
    canRevokeInvites: { value: true },
    workspaceMembersList: { async reload() { reads.push("members"); } },
    workspaceInvitesList: { async reload() { reads.push("invites"); } }
  });
}

test("member and invite actions reload the list they changed, never the static role catalogue", async () => {
  const reads = [];
  const { actions } = membersActions(reads);

  await actions.submitInvite();
  await actions.submitRevokeInvite("5");
  await actions.submitMemberRoleUpdate({ userId: "9" }, "admin");
  await actions.submitRemoveMember({ userId: "9" });

  assert.deepEqual(reads, ["invites", "invites", "members", "members"]);
});

test("a role change shows the new role while it is saved, and only a saved change says Role updated", async () => {
  notices.length = 0;
  const reads = [];
  const { actions } = membersActions(reads);
  const member = { userId: "9", roleSid: "member" };

  commandControl.hold = true;
  const saving = actions.submitMemberRoleUpdate(member, "admin");
  assert.equal(member.roleSid, "admin", "The row shows the role being saved.");

  const other = { userId: "10", roleSid: "member" };
  commandControl.runs.length = 0;
  await actions.submitMemberRoleUpdate(other, "admin");
  assert.deepEqual(commandControl.runs, [], "A second change while one is saved sends nothing.");
  assert.equal(other.roleSid, "member", "The second row keeps its role.");
  assert.deepEqual(notices, [], "Nothing says the second change was saved.");

  commandControl.release();
  await saving;
  assert.deepEqual(notices, [{ style: "success", message: "Member role updated." }]);
  assert.deepEqual(reads, ["members"]);
});

test("a refused role change puts the member's role back and says it failed", async () => {
  notices.length = 0;
  const { actions } = membersActions();
  const member = { userId: "9", roleSid: "member" };

  commandControl.fail = new Error("Only an owner can make an admin.");
  await actions.submitMemberRoleUpdate(member, "admin");

  assert.equal(member.roleSid, "member", "The row shows the role the member still has.");
  assert.deepEqual(notices, [{ style: "error", message: "Only an owner can make an admin." }]);
});

// What the invite notice says for each delivery status the server answers. Only `sent` says an email went out; the
// others leave the link and its Copy button in the panel as the next step.
const INVITE_NOTICES = Object.freeze([
  {
    delivery: { status: "sent", message: "Invite sent." },
    notice: { style: "success", message: "Invite sent." }
  },
  {
    delivery: {
      status: "simulated",
      message: "Outside production the invitation email was logged, not sent. Copy the invite link to share it.",
      messageCode: "workspaces.invite.simulated"
    },
    notice: {
      style: "success",
      message: "Invite created. Outside production its email is logged, not sent: copy the link to share it."
    }
  },
  {
    delivery: {
      status: "mailer_unconfigured",
      message: "No workspace invite mailer is configured.",
      messageCode: "workspaces.invite.mailerUnconfigured"
    },
    notice: {
      style: "success",
      message: "Invite created. Email isn't set up, so no email was sent: copy the link to share it."
    }
  },
  {
    delivery: { status: "failed", message: "The mail server refused the message." },
    notice: {
      style: "warning",
      message: "Invite created, but email delivery failed. Copy the invite link to share it."
    }
  },
  // An application that holds invitations until its email is set up, and sends them then.
  {
    delivery: { status: "held", message: "Held until email is set up." },
    notice: {
      style: "success",
      message: "Invite created. Email isn't set up yet, so it will be sent once it is: copy the link to share it now."
    }
  },
  // A status this client does not know shows the server's own message, which only the server can word; without one,
  // the neutral text, which claims no email.
  {
    delivery: { status: "queued", message: "Invite queued: it goes out within the hour." },
    notice: { style: "success", message: "Invite queued: it goes out within the hour." }
  },
  {
    delivery: { status: "deferred" },
    notice: { style: "success", message: "Invite created. Copy the invite link to share it." }
  }
]);

for (const { delivery, notice } of INVITE_NOTICES) {
  test(`an invite whose delivery is ${delivery.status} shows a ${notice.style} notice of its own and keeps the link`, async () => {
    commandResult.value = { inviteUrl: INVITE_URL, inviteDelivery: delivery };
    notices.length = 0;
    const { actions, createdInviteUrl, createdInviteDeliveryStatus } = membersActions();

    await actions.submitInvite();

    assert.deepEqual(notices, [notice]);
    assert.equal(createdInviteUrl.value, INVITE_URL, "The panel shows the link with its Copy button.");
    assert.equal(createdInviteDeliveryStatus.value, delivery.status);
  });
}

test("an invite answered without a delivery claims no email either", async () => {
  commandResult.value = { inviteUrl: INVITE_URL };
  notices.length = 0;
  const { actions } = membersActions();

  await actions.submitInvite();

  assert.deepEqual(notices, [{ style: "success", message: "Invite created. Copy the invite link to share it." }]);
});

// The page's clipboard for one test: `clipboard` stands in for navigator.clipboard, and null is a browser that offers
// none, as on an insecure origin.
function withClipboard(t, clipboard) {
  Object.defineProperty(globalThis.navigator, "clipboard", { value: clipboard, configurable: true });
  t.after(() => {
    delete globalThis.navigator.clipboard;
  });
}

async function createdInvite() {
  commandResult.value = { inviteUrl: INVITE_URL, inviteDelivery: { status: "simulated" } };
  const membersActionsState = membersActions();
  await membersActionsState.actions.submitInvite();
  notices.length = 0;
  return membersActionsState;
}

test("Copy link writes the created invite link to the clipboard and says it was copied", async (t) => {
  const written = [];
  withClipboard(t, { async writeText(text) { written.push(text); } });
  const { actions, isCopyingInviteLink } = await createdInvite();

  await actions.copyCreatedInviteLink();

  assert.deepEqual(written, [INVITE_URL]);
  assert.deepEqual(notices, [{ style: "success", message: "Invite link copied." }]);
  assert.equal(isCopyingInviteLink.value, false);
});

test("Copy link where the browser offers no clipboard says the link is ready to copy", async (t) => {
  withClipboard(t, null);
  const { actions } = await createdInvite();

  await actions.copyCreatedInviteLink();

  assert.deepEqual(notices, [{ style: "success", message: "Invite link ready to copy." }]);
});

test("Copy link the clipboard refuses says the link could not be copied", async (t) => {
  withClipboard(t, {
    async writeText() {
      throw new DOMException("", "NotAllowedError");
    }
  });
  const { actions, isCopyingInviteLink } = await createdInvite();

  await actions.copyCreatedInviteLink();

  assert.deepEqual(notices, [{ style: "error", message: "Unable to copy invite link." }]);
  assert.equal(isCopyingInviteLink.value, false);
});
