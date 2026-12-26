import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// Deleting an account deletes the workspaces it owns (workspaces.owner_user_id cascades), with every other member's
// records in them. users-core asks every package before deleting an account (account.deletion-check): workspaces
// refuses while the person owns a workspace with another active member, who would lose it, and lets one-person
// workspaces go with the account. Two statements, whatever the number of workspaces and members. The refusal's
// params name one shared workspace ({ workspace }), so an app's own words for jskit.workspaces.owner.deletionRefused
// can say which; JSKIT's English doesn't use it.

/**
 * The `account.deletion-check` listener that refuses to delete an owner of a shared workspace.
 * @param {object} dependencies
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.workspaces
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.workspaceMemberships
 * @param {{ context: object }} dependencies.systemOptions
 */
function createWorkspaceOwnerDeletionCheck({ workspaces, workspaceMemberships, systemOptions }) {
  function matches(event) {
    return event.type === "account.deletion-check";
  }

  async function handle(event) {
    const userId = String(event.userId);
    const owned = await workspaces.queryAll({ filters: { owner: userId }, fields: ["id", "name"] }, systemOptions);
    if (owned.length < 1) {
      return;
    }
    const { records: [shared] } = await workspaceMemberships.query({
      filters: { workspaces: owned.map((workspace) => String(workspace.id)), userNot: userId, status: "active" },
      page: { size: 1 }
    }, systemOptions);
    if (shared) {
      const workspace = owned.find((candidate) => String(candidate.id) === String(shared.workspaceId));
      throw new AppError(409, "You own a workspace other people are in. Hand it over, or remove its members, before deleting your account.", {
        code: "workspaces.owner.deletionRefused",
        params: { workspace: String(workspace?.name ?? "") }
      });
    }
  }

  return Object.freeze({
    id: "workspaces.account-deletion-check",
    matches,
    handle
  });
}

export { createWorkspaceOwnerDeletionCheck };
