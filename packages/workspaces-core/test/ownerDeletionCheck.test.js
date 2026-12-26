import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { expectFlatQueries, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { UsersExtensionsProvider } from "@jskit-ai/users-core/server/UsersExtensionsProvider";
import { UsersIdentityProvider } from "@jskit-ai/users-core/server/UsersIdentityProvider";
import { openSqlite } from "./support/indexesByUserCases.js";
import { WORKSPACES_TEST_MIGRATIONS } from "./support/workspacesMigrations.js";
import { WORKSPACES_TABLES, createWorkspaceRecords } from "../src/server/workspacesRuntime.js";
import { createWorkspaceOwnerDeletionCheck } from "../src/server/workspaceOwnerDeletionCheck.js";
import { WORKSPACES_SYSTEM_SCOPE as SYSTEM_SCOPE } from "../src/server/WorkspacesFeature.js";

// Deleting an account deletes the workspaces it owns (workspaces.owner_user_id cascades). users-core asks every package
// first (account.deletion-check): workspaces refuses while the person owns a workspace with other active members, and
// lets one-person workspaces go with the account.

test("an owner whose workspace has other members can't delete their account; one-person workspaces go with it", async (t) => {
  const knex = await openSqlite(t);
  await knex.raw("PRAGMA foreign_keys = ON");
  for (const migration of WORKSPACES_TEST_MIGRATIONS) await migration.up(knex);
  const started = await startTestFeatures({ knex, logger: silentLogger, features: [UsersExtensionsProvider, UsersIdentityProvider], requires: { profiles: "users.profiles" } });
  t.after(started.stop);
  const resources = await started.resources.own("workspaces.core", WORKSPACES_TABLES);
  const { workspaces, memberships } = createWorkspaceRecords(resources);
  const person = (name) => started.capabilities.profiles.upsert({ authProvider: "local", authProviderUserSid: `owner-${name}`, email: `${name}@example.test`, displayName: name });
  let sequence = 0;
  async function team(owner, members = [], { isPersonal = false } = {}) {
    sequence += 1;
    const workspace = await workspaces.insert({ slug: `team-${sequence}`, name: `Team ${sequence}`, ownerUserId: owner.id, isPersonal });
    await memberships.ensureOwnerMembership(workspace.id, owner.id);
    for (const member of members) await memberships.addMember({ workspaceId: workspace.id, userId: member.id });
    return workspace;
  }
  const check = createWorkspaceOwnerDeletionCheck({
    workspaces: resources.workspaces,
    workspaceMemberships: resources.workspaceMemberships,
    systemOptions: { context: started.resources.declareSystemScope("workspaces.core", SYSTEM_SCOPE)("check a deleted account's workspaces") }
  });
  const deleting = (user) => check.handle({ type: "account.deletion-check", userId: String(user.id), email: user.email });

  const ada = await person("ada");
  const grace = await person("grace");
  const linus = await person("linus");
  await team(ada, [], { isPersonal: true });
  await team(ada);
  await deleting(ada);
  const shared = await team(ada, [grace]);
  // The refusal names the shared workspace in its params, so an app's own words for it can say which one.
  await assert.rejects(deleting(ada), { status: 409, code: "workspaces.owner.deletionRefused", params: { workspace: shared.name } });
  await deleting(grace);

  // Once the other member is gone, or the workspace has another owner, the owner may go.
  await knex("workspace_memberships").where({ workspace_id: shared.id, user_id: grace.id }).update({ status: "removed" });
  await deleting(ada);
  await team(linus, [ada]);
  await deleting(ada);
  // The check's statements don't grow with the workspaces a person owns or their members.
  let owners = 0;
  await expectFlatQueries({
    sizes: [1, 200],
    environment: { TEST_DB_NAME: "owner_deletion_check" },
    knex,
    async seed(size) {
      const owner = await person(`many-${owners++}`);
      for (let index = 0; index < size; index += 1) await team(owner);
      return owner;
    },
    run: (owner) => deleting(owner)
  });
  assert.equal(check.matches({ type: "account.deletion-check" }), true);
  assert.equal(check.matches({ type: "account.deleting" }), false);
});
