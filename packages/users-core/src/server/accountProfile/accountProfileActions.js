import { userSettingsContract } from "../../shared/resources/userSettingsResource.js";
import {
  emptyInputValidator,
  resolveRequest
} from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { userProfileContract } from "../../shared/resources/userProfileResource.js";
import { resolveActionUser } from "../common/support/resolveActionUser.js";
import { ACCOUNT_SETTINGS_AND_BOOTSTRAP_EVENTS } from "../common/support/realtimeServiceEvents.js";

const settingsProfileUpdateInputValidator = deepFreeze({
  schema: userProfileContract.operations.patch.body.schema,
  mode: userProfileContract.operations.patch.body.mode
});

/**
 * The profile picture upload and removal, which exist only while the app's users.avatars lets people upload one.
 * @param {{ accountProfileService: import("../types.js").AccountProfileService }} dependencies
 */
function createAvatarActions({ accountProfileService }) {
  return Object.freeze([
    Object.freeze({
      id: "settings.profile.avatar.upload",
      version: 1,
      kind: "command",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "authenticated"
      },
      input: userProfileContract.operations.avatarUpload.body,
      output: null,
      extensions: {
        assistant: {
          exclude: "Use the authenticated account profile file picker; upload streams must not enter assistant arguments."
        }
      },
      events: ACCOUNT_SETTINGS_AND_BOOTSTRAP_EVENTS,
      execute: (input, context) => accountProfileService.uploadAvatar(
        resolveRequest(context),
        resolveActionUser(context, input),
        input
      )
    }),
    Object.freeze({
      id: "settings.profile.avatar.delete",
      version: 1,
      kind: "command",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "authenticated"
      },
      input: { schema: userProfileContract.operations.avatarDelete.body.schema },
      output: null,
      extensions: {
        assistant: {
          description: "Remove the signed-in user’s uploaded avatar.",
          output: userSettingsContract.operations.view.output,
          transformResult: (result) => result.value
        }
      },
      events: ACCOUNT_SETTINGS_AND_BOOTSTRAP_EVENTS,
      execute: (input, context) => accountProfileService.deleteAvatar(resolveRequest(context), resolveActionUser(context, input))
    })
  ]);
}

/**
 * @param {object} dependencies
 * @param {import("../types.js").AccountProfileService} dependencies.accountProfileService
 * @param {import("../types.js").AvatarPolicy} dependencies.avatars The app's `users.avatars`: without uploads the
 *   upload and delete actions do not exist.
 */
function createAccountProfileActions({ accountProfileService, avatars }) {
  return Object.freeze([
    Object.freeze({
      id: "settings.read",
      version: 1,
      kind: "query",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "authenticated"
      },
      input: emptyInputValidator,
      output: null,
      extensions: {
        assistant: {
          description: "Read the signed-in user’s profile, preferences, notifications and security status.",
          output: userSettingsContract.operations.view.output,
          transformResult: (result) => result.value
        }
      },
      execute: (input, context) => accountProfileService.getForUser(resolveRequest(context), resolveActionUser(context, input))
    }),
    Object.freeze({
      id: "settings.profile.update",
      version: 1,
      kind: "command",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "authenticated"
      },
      input: settingsProfileUpdateInputValidator,
      output: null,
      extensions: {
        assistant: {
          description: "Update the signed-in user’s display name.",
          output: userSettingsContract.operations.view.output,
          transformResult: (result) => result.response.value
        }
      },
      events: ACCOUNT_SETTINGS_AND_BOOTSTRAP_EVENTS,
      execute: (input, context) => accountProfileService.updateProfile(
        resolveRequest(context),
        resolveActionUser(context, input),
        input
      )
    }),
    ...(avatars.uploads ? createAvatarActions({ accountProfileService }) : [])
  ]);
}

export { createAccountProfileActions };
