import { after } from "node:test";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { UsersIdentityProvider } from "@jskit-ai/users-core/server/UsersIdentityProvider";
import { createUsersExtensions } from "@jskit-ai/users-core/server/usersExtensions";
import { WORKSPACES_TEST_MIGRATIONS } from "./workspacesMigrations.js";
import { createWorkspaceRecords } from "../../src/server/WorkspacesFeature.js";
import { createRepository as createInvitesRepository } from "../../src/server/common/repositories/workspaceInvitesRepository.js";
import { createRepository as createMemberPagesRepository } from "../../src/server/common/repositories/workspaceMemberPagesRepository.js";
import { createRepository as createSettingsRepository } from "../../src/server/workspaceSettings/workspaceSettingsRepository.js";
import { workspaceInvitesResource } from "../../src/shared/resources/workspaceInvitesResource.js";
import { workspaceMembershipsResource } from "../../src/shared/resources/workspaceMembershipsResource.js";
import { workspaceResource } from "../../src/shared/resources/workspaceResource.js";
import { workspaceSettingsResource } from "../../src/shared/resources/workspaceSettingsResource.js";
import { createWorkspaceRoleCatalog } from "../../src/shared/roles.js";

// The migrated users and workspaces tables in a lettered copy of TEST_DB_NAME the test file claims, so the
// characterization files run in parallel. The database is made on first
// use and dropped when the file ends. Each test keeps to its own users and workspaces (names carry the test's tag).

// The roles the characterization uses: an owner, and assignable admin and member roles.
const ROLE_CATALOG = createWorkspaceRoleCatalog({
  roleCatalog: {
    workspace: { defaultInviteRole: "member" },
    roles: {
      owner: { label: "Owner", assignable: false, permissions: ["*"] },
      admin: { label: "Admin", assignable: true, permissions: ["workspace.members.manage", "workspace.members.invite"] },
      member: { label: "Member", assignable: true, permissions: [] }
    }
  }
});

function profileOf(name, emailVerified) {
  return {
    authProvider: "local",
    authProviderUserSid: `identity-${name}`,
    email: `${name}@example.test`,
    emailVerified,
    displayName: name
  };
}

async function openDatabase(cleanups) {
  // A lettered copy of TEST_DB_NAME, claimed with createPackageTestKnex() on MySQL; its teardown is one of the file's.
  const knex = await createPackageTestKnex({ after: (cleanup) => cleanups.push(cleanup) }, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  const { database: name } = knex.client.config.connection;
  for (const migration of WORKSPACES_TEST_MIGRATIONS) await migration.up(knex);
  // The users and workspaces tables, owned as UsersIdentityProvider and WorkspacesFeature own them.
  const runtime = await createTestResourceRuntime({ knex, logger: silentLogger });
  const usersExtensions = createUsersExtensions();
  const { profiles, settings: userSettings, profileProjector } = await UsersIdentityProvider.setup({
    extensions: usersExtensions,
    actionCatalogue: { register() {} },
    resourceRuntime: runtime
  }, {});
  const resources = await runtime.own("workspaces.core", [
    workspaceResource,
    workspaceMembershipsResource,
    workspaceInvitesResource,
    workspaceSettingsResource
  ]);
  const records = createWorkspaceRecords(resources);
  return Object.freeze({
    name,
    knex,
    runtime,
    profiles,
    userSettings,
    profileProjector,
    usersExtensions,
    roleCatalog: ROLE_CATALOG,
    workspaces: records.workspaces,
    memberships: records.memberships,
    memberPages: createMemberPagesRepository({
      workspaceMemberships: resources.workspaceMemberships,
      workspaceInvites: resources.workspaceInvites,
      userProfiles: profiles
    }),
    invites: createInvitesRepository({ workspaceInvites: resources.workspaceInvites, workspaces: records.workspaces }),
    settings: createSettingsRepository({
      workspaceSettings: resources.workspaceSettings,
      defaultInvitesEnabled: true,
      defaultInvitesRequireSameEmail: false,
      defaultColorSettings: {}
    }),
    // A user whose email and identity carry `name`, with that address confirmed.
    createProfile: (name, options) => profiles.upsert(profileOf(name, true), options),
    // A user whose email and identity carry `name`, holding an address it never confirmed.
    createUnconfirmedProfile: (name, options) => profiles.upsert(profileOf(name, false), options)
  });
}

/**
 * The file's database: call it at the file's top level, then `await open()` in each test after
 * requireTestDatabase(). The database is made by the first test that opens it and dropped after the file's tests.
 */
function workspacesDatabase() {
  const cleanups = [];
  let opening = null;
  after(async () => {
    if (opening) await opening.catch(() => {});
    for (const cleanup of cleanups) await cleanup();
  });
  return Object.freeze({
    open() {
      opening ??= openDatabase(cleanups);
      return opening;
    }
  });
}

export { ROLE_CATALOG, workspacesDatabase };
