import { jsonApiResultValue } from "@jskit-ai/http-runtime/shared";
import { withStandardErrorResponses } from "@jskit-ai/http-runtime/shared/validators/errorResponses";
import { createJsonApiResourceRouteContract } from "@jskit-ai/http-runtime/shared/validators/jsonApiRouteTransport";
import { DEFAULT_IMAGE_UPLOAD_MAX_BYTES } from "@jskit-ai/uploads-runtime/shared";
import { resolveActor } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { userSettingsContract } from "../../shared/resources/userSettingsResource.js";
import { userProfileContract } from "../../shared/resources/userProfileResource.js";
import { resolveAccountSettingsResourceId } from "../common/support/accountSettingsJsonApiTransport.js";

const USER_SETTINGS_RESOURCE_TRANSPORT = Object.freeze({
  responseType: "user-settings",
  output: userSettingsContract.operations.view.output,
  outputKind: "record",
  getRecordId: resolveAccountSettingsResourceId
});

/**
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {object} dependencies
 * @param {import("../types.js").AccountProfileService} dependencies.accountProfileService
 * @param {import("@jskit-ai/auth-core/server/types").AuthService} dependencies.authService
 * @param {import("@jskit-ai/uploads-runtime/server/types").RuntimeUploads} dependencies.uploads
 * @param {import("../types.js").AvatarPolicy} dependencies.avatars The app's `users.avatars`: without uploads the
 *   avatar routes do not exist, and a picture stored before stays in storage, unserved.
 */
function registerAccountProfileRoutes(router, { accountProfileService, authService, uploads, avatars }) {
  router.register(
    "GET",
    "/api/settings",
    {
      auth: "required",
      actionId: "settings.read",
      meta: {
        tags: ["settings"],
        summary: "Get authenticated user's settings"
      },
      ...createJsonApiResourceRouteContract({
        ...USER_SETTINGS_RESOURCE_TRANSPORT
      })
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "settings.read"
      });
      reply.code(200).send(response);
    }
  );

  router.register(
    "PATCH",
    "/api/settings/profile",
    {
      auth: "required",
      actionId: "settings.profile.update",
      meta: {
        tags: ["settings"],
        summary: "Update profile settings"
      },
      ...createJsonApiResourceRouteContract({
        requestType: "user-profiles",
        body: userProfileContract.operations.patch.body,
        includeValidation400: true,
        ...USER_SETTINGS_RESOURCE_TRANSPORT
      })
    },
    async function (request, reply) {
      const result = await request.executeAction({
        actionId: "settings.profile.update",
        input: request.input.body
      });

      if (result.session) {
        authService.writeSessionCookies(reply, result.session);
      }

      reply.code(200).send(result.response);
    }
  );

  if (avatars.uploads) {
    registerAvatarRoutes(router, { accountProfileService, uploads });
  }
}

/**
 * The uploaded profile picture: read, upload and delete.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {object} dependencies
 * @param {import("../types.js").AccountProfileService} dependencies.accountProfileService
 * @param {import("@jskit-ai/uploads-runtime/server/types").RuntimeUploads} dependencies.uploads
 */
function registerAvatarRoutes(router, { accountProfileService, uploads }) {
  router.register(
    "GET",
    "/api/settings/profile/avatar",
    {
      auth: "required",
      meta: {
        tags: ["settings"],
        summary: "Read authenticated user's uploaded avatar."
      }
    },
    async function (request, reply) {
      const avatar = await accountProfileService.readAvatar(resolveActor(null, request));

      reply
        .header("Cache-Control", "private, max-age=31536000, immutable")
        .header("Content-Type", avatar.mimeType)
        .send(avatar.buffer);
    }
  );

  router.register(
    "POST",
    "/api/settings/profile/avatar",
    {
      auth: "required",
      actionId: "settings.profile.avatar.upload",
      meta: {
        tags: ["settings"],
        summary: "Upload profile avatar",
        description: "Multipart upload (avatar file required, optional uploadDimension field)."
      },
      advanced: {
        fastifySchema: {
          consumes: ["multipart/form-data"]
        }
      },
      responses: withStandardErrorResponses(
        {
          200: userProfileContract.operations.avatarUpload.output
        },
        { includeValidation400: true }
      )
    },
    async function (request, reply) {
      const filePart = await uploads.readSingleMultipartFile(request, {
        fieldName: "avatar",
        required: true,
        fieldErrorKey: "avatar",
        label: "Avatar",
        maxBytes: DEFAULT_IMAGE_UPLOAD_MAX_BYTES
      });

      const uploadDimension = filePart.fields?.uploadDimension?.value;
      const response = await request.executeAction({
        actionId: "settings.profile.avatar.upload",
        input: {
          stream: filePart.stream,
          mimeType: filePart.mimeType,
          fileName: filePart.fileName,
          ...(uploadDimension !== undefined ? { uploadDimension } : {})
        }
      });

      // The action answers JSON:API data, as the account's JSON:API routes need. This multipart route has no
      // JSON:API transport to encode it: it answers the plain settings its schema declares and the upload reads.
      reply.code(200).send(jsonApiResultValue(response));
    }
  );

  router.register(
    "DELETE",
    "/api/settings/profile/avatar",
    {
      auth: "required",
      actionId: "settings.profile.avatar.delete",
      meta: {
        tags: ["settings"],
        summary: "Delete profile avatar and fallback to gravatar"
      },
      ...createJsonApiResourceRouteContract({
        ...USER_SETTINGS_RESOURCE_TRANSPORT
      })
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "settings.profile.avatar.delete"
      });
      reply.code(200).send(response);
    }
  );
}

export { registerAccountProfileRoutes };
