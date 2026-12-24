import { createWorkspaceRoleCatalog } from "../shared/roles.js";
import { WORKSPACE_SETTINGS_COLOR_FIELDS, normalizeWorkspaceHexColor } from "../shared/settings.js";
import { resolveTenancyProfile } from "../shared/tenancyProfile.js";
import { workspaceInvitesResource } from "../shared/resources/workspaceInvitesResource.js";
import { workspaceMembershipsResource } from "../shared/resources/workspaceMembershipsResource.js";
import { workspaceResource } from "../shared/resources/workspaceResource.js";
import { workspaceSettingsResource } from "../shared/resources/workspaceSettingsResource.js";
import { createRepository as createWorkspaceInvitesRepository } from "./common/repositories/workspaceInvitesRepository.js";
import { createRepository as createWorkspaceMembershipsRepository } from "./common/repositories/workspaceMembershipsRepository.js";
import { createRepository as createWorkspaceMemberPagesRepository } from "./common/repositories/workspaceMemberPagesRepository.js";
import { createRepository as createWorkspacesRepository } from "./common/repositories/workspacesRepository.js";
import { createService as createWorkspaceService } from "./common/services/workspaceDirectoryService.js";
import { createWorkspaceMemberContexts } from "./common/services/workspaceMemberContext.js";
import { createWorkspacesServerI18n } from "./i18n.js";
import { createWorkspaceInviteUrlBuilder } from "./workspaceMembers/workspaceInviteUrls.js";
import { createService as createWorkspaceMembersService } from "./workspaceMembers/workspaceMembersService.js";
import { createInviterNotice } from "./workspacePendingInvitations/inviterNotice.js";
import { createService as createWorkspacePendingInvitationsService } from "./workspacePendingInvitations/workspacePendingInvitationsService.js";
import { createRepository as createWorkspaceSettingsRepository } from "./workspaceSettings/workspaceSettingsRepository.js";
import { createService as createWorkspaceSettingsService } from "./workspaceSettings/workspaceSettingsService.js";
import { resolveWorkspaceInvitationsPolicy } from "./support/workspaceInvitationsPolicy.js";
import { workspaceSlugParamsValidator } from "./common/validators/routeParamsValidator.js";
import { buildWorkspaceInputFromRouteParams } from "./support/workspaceRouteInput.js";
import { resolveWorkspace } from "./support/resolveWorkspace.js";

function requirePositiveInteger(value, label) {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < 1) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
  return normalized;
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be boolean.`);
  }
  return value;
}

function requireWorkspaceColorDefaults(defaults) {
  const colors = {};
  for (const fieldName of WORKSPACE_SETTINGS_COLOR_FIELDS) {
    if (defaults?.[fieldName] === undefined) {
      continue;
    }
    const color = normalizeWorkspaceHexColor(defaults[fieldName]);
    if (!color) {
      throw new TypeError(`runtime.config.workspaceSettings.defaults.${fieldName} must be a hex color like #1867C0.`);
    }
    colors[fieldName] = color;
  }
  return colors;
}

// The workspaces, workspace_memberships, workspace_invites and workspace_settings tables, which workspaces.core owns.
const WORKSPACES_TABLES = Object.freeze([workspaceResource, workspaceMembershipsResource, workspaceInvitesResource, workspaceSettingsResource]);

/**
 * The workspaces and their memberships, the `workspaces` and
 * `workspaces.memberships` capabilities. The workspace services are built on them.
 * @param {import("./types.js").WorkspacesResources} resources The handles of the tables `workspaces.core` owns.
 */
function createWorkspaceRecords(resources) {
  return Object.freeze({
    workspaces: createWorkspacesRepository({
      workspaces: resources.workspaces,
      workspaceMemberships: resources.workspaceMemberships
    }),
    memberships: createWorkspaceMembershipsRepository({ workspaceMemberships: resources.workspaceMemberships })
  });
}

/**
 * The workspace directory service and the member and role contexts of `workspaces.core`, built from the runtime
 * config, on the workspaces tables' handles and records and the users' profiles: the server's capability is built on
 * it, and so is a standalone runtime's role context (see createStandaloneRoleContext), so both resolve the same
 * contexts by the same reads and refuse the same calls.
 * @param {object} dependencies
 * @param {import("@jskit-ai/kernel/server/types").RuntimeConfig} dependencies.config
 * @param {import("./types.js").PersonalWorkspaceName} dependencies.personalWorkspaceName
 * @param {import("./types.js").WorkspacesResources} dependencies.resources The handles of the tables `workspaces.core` owns.
 * @param {import("@jskit-ai/users-core/server/types").UsersProfiles} dependencies.userProfiles
 * @param {import("./types.js").WorkspaceCreatedParticipant} dependencies.workspaceCreatedParticipant
 * @param {import("./types.js").Workspaces} dependencies.workspaces
 * @param {import("./types.js").WorkspacesMemberships} dependencies.workspaceMemberships
 */
function createWorkspaceDirectory({
  config,
  personalWorkspaceName,
  resources,
  userProfiles,
  workspaceCreatedParticipant,
  workspaces: workspacesRepository,
  workspaceMemberships: workspaceMembershipsRepository
}) {
  const tenancyProfile = resolveTenancyProfile(config);
  const roleCatalog = createWorkspaceRoleCatalog(config);
  const workspaceSettingsRepository = createWorkspaceSettingsRepository({
    workspaceSettings: resources.workspaceSettings,
    defaultInvitesEnabled: requireBoolean(
      config?.workspaceSettings?.defaults?.invitesEnabled,
      "runtime.config.workspaceSettings.defaults.invitesEnabled"
    ),
    defaultInvitesRequireSameEmail: requireBoolean(
      config?.workspaceSettings?.defaults?.invitesRequireSameEmail ?? false,
      "runtime.config.workspaceSettings.defaults.invitesRequireSameEmail"
    ),
    defaultColorSettings: requireWorkspaceColorDefaults(config?.workspaceSettings?.defaults)
  });
  const workspaceService = createWorkspaceService({
    tenancyProfile,
    roleCatalog,
    personalWorkspaceName,
    createdParticipant: workspaceCreatedParticipant,
    workspacesRepository,
    workspaceMembershipsRepository,
    workspaceSettingsRepository
  });
  const memberContexts = createWorkspaceMemberContexts({ workspaceService, userProfiles, roleCatalog });
  return Object.freeze({
    tenancyProfile,
    roleCatalog,
    workspaceSettingsRepository,
    workspaceService,
    memberContext: memberContexts.memberContext,
    roleContext: memberContexts.roleContext
  });
}

/**
 * The `workspaces.core` capability: the workspace services, the invite and
 * settings repositories, `memberContext` and `roleContext`, built from the runtime config.
 * @param {object} dependencies
 * @param {import("@jskit-ai/kernel/server/types").RuntimeAppRoot} dependencies.appRoot
 * @param {import("@jskit-ai/kernel/server/types").RuntimeConfig} dependencies.config
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 * @param {import("./types.js").WorkspaceInviteMailer} dependencies.inviteMailer
 * @param {import("./types.js").WorkspaceInviteEmailTemplate} dependencies.inviteEmailTemplate
 * @param {import("./types.js").WorkspaceInviteAcceptanceParticipant} dependencies.inviteAcceptanceParticipant
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {import("./types.js").PersonalWorkspaceName} dependencies.personalWorkspaceName
 * @param {import("./types.js").WorkspacesResources} dependencies.resources The handles of the tables `workspaces.core` owns.
 * @param {import("@jskit-ai/users-core/server/types").UsersProfiles} dependencies.userProfiles
 * @param {import("@jskit-ai/users-core/server/types").UsersSettings} dependencies.userSettings
 * @param {import("./types.js").WorkspaceCreatedParticipant} dependencies.workspaceCreatedParticipant
 * @param {import("./types.js").Workspaces} dependencies.workspaces
 * @param {import("./types.js").WorkspacesMemberships} dependencies.workspaceMemberships
 */
function createWorkspacesRuntime({
  appRoot,
  config,
  env,
  inviteMailer,
  inviteEmailTemplate,
  inviteAcceptanceParticipant,
  logger,
  personalWorkspaceName,
  resources,
  userProfiles,
  userSettings,
  workspaceCreatedParticipant,
  workspaces: workspacesRepository,
  workspaceMemberships: workspaceMembershipsRepository
}) {
  const directory = createWorkspaceDirectory({
    config,
    personalWorkspaceName,
    resources,
    userProfiles,
    workspaceCreatedParticipant,
    workspaces: workspacesRepository,
    workspaceMemberships: workspaceMembershipsRepository
  });
  const { tenancyProfile, roleCatalog, workspaceSettingsRepository, workspaceService } = directory;
  const invitationsPolicy = resolveWorkspaceInvitationsPolicy({ appConfig: config, tenancyProfile });
  const invitationsEnabled = invitationsPolicy.enabled === true;
  const i18n = createWorkspacesServerI18n({ appRoot });
  const workspaceInvitesRepository = createWorkspaceInvitesRepository({
    workspaceInvites: resources.workspaceInvites,
    workspaces: workspacesRepository
  });
  const workspacePendingInvitationsService = createWorkspacePendingInvitationsService({
    workspaceInvitesRepository,
    workspaceMembershipsRepository,
    workspacesRepository,
    workspaceSettingsRepository,
    roleCatalog,
    acceptanceParticipant: inviteAcceptanceParticipant,
    invitationsAnyAccount: invitationsPolicy.anyAccount,
    notifyInviter: createInviterNotice({ inviteMailer, userProfiles, userSettings, i18n, logger })
  });
  const workspaceMembersService = createWorkspaceMembersService({
    workspaceMembershipsRepository,
    workspaceMemberPagesRepository: createWorkspaceMemberPagesRepository({
      workspaceMemberships: resources.workspaceMemberships,
      workspaceInvites: resources.workspaceInvites,
      userProfiles
    }),
    workspaceInvitesRepository,
    workspaceSettingsRepository,
    inviteExpiresInMs: requirePositiveInteger(
      config?.workspaceMembers?.defaults?.inviteExpiresInMs,
      "runtime.config.workspaceMembers.defaults.inviteExpiresInMs"
    ),
    roleCatalog,
    workspaceInvitationsEnabled: invitationsEnabled,
    inviteUrlBuilder: createWorkspaceInviteUrlBuilder({ appConfig: config, env }),
    workspaceInviteMailer: inviteMailer,
    workspaceInviteEmailTemplate: inviteEmailTemplate,
    i18n,
    userProfilesRepository: userProfiles,
    userSettingsRepository: userSettings
  });
  const workspaceSettingsService = createWorkspaceSettingsService({
    workspaceSettingsRepository,
    workspaceInvitationsEnabled: invitationsEnabled,
    workspaceInvitationsAnyAccount: invitationsPolicy.anyAccount,
    roleCatalog
  });

  return Object.freeze({
    enabled: tenancyProfile.workspace.enabled === true,
    invitationsEnabled,
    selfCreateEnabled: tenancyProfile.workspace.allowSelfCreate === true,
    // The context of one member of one workspace, for background work done as that member.
    memberContext: directory.memberContext,
    // The context of a user acting in one workspace in a role they are not given there, for installer and seed work.
    roleContext: directory.roleContext,
    // The workspace route support the assistant runtime reads.
    scope: Object.freeze({
      params: workspaceSlugParamsValidator,
      buildInputFromRouteParams: buildWorkspaceInputFromRouteParams,
      resolveWorkspace
    }),
    tenancyProfile,
    repositories: Object.freeze({
      workspaceInvites: workspaceInvitesRepository,
      workspaceSettings: workspaceSettingsRepository
    }),
    services: Object.freeze({
      directory: workspaceService,
      members: workspaceMembersService,
      pendingInvitations: workspacePendingInvitationsService,
      settings: workspaceSettingsService
    })
  });
}

export { WORKSPACES_TABLES, createWorkspaceDirectory, createWorkspaceRecords, createWorkspacesRuntime };
