import { createSchema } from "json-rest-schema";
import { createJsonApiResourceRouteContract } from "@jskit-ai/http-runtime/shared/validators/jsonApiRouteTransport";
import { withStandardErrorResponses } from "@jskit-ai/http-runtime/shared/validators/errorResponses";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { userSettingsContract } from "../../shared/resources/userSettingsResource.js";
import { deleteAccountInputValidator } from "./accountSecurityActions.js";
import { resolveAccountSettingsResourceId } from "../common/support/accountSettingsJsonApiTransport.js";

const passwordChangeMetaOutputValidator = deepFreeze({
  schema: createSchema({
    message: {
      type: "string",
      required: true,
      minLength: 1
    },
    // The English message's code, so a client can show it in the user's language.
    messageCode: {
      type: "string",
      required: false,
      minLength: 1
    },
    messageParams: {
      type: "object",
      required: false
    }
  }),
  mode: "replace"
});

/**
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {{ authService: import("@jskit-ai/auth-core/server/types").AuthService }} dependencies
 */
function registerAccountSecurityRoutes(router, { authService }) {
  router.register(
    "POST",
    "/api/settings/security/change-password",
    {
      auth: "required",
      actionId: "settings.security.password.change",
      meta: {
        tags: ["settings"],
        summary: "Set or change authenticated user's password"
      },
      ...createJsonApiResourceRouteContract({
        requestType: "user-password-changes",
        body: userSettingsContract.operations.passwordChange.body,
        output: passwordChangeMetaOutputValidator,
        outputKind: "meta",
        includeValidation400: true
      }),
      rateLimit: {
        max: 10,
        timeWindow: "1 minute"
      }
    },
    async function (request, reply) {
      const result = await request.executeAction({
        actionId: "settings.security.password.change",
        input: request.input.body
      });

      if (result.session) {
        authService.writeSessionCookies(reply, result.session);
      }

      reply.code(200).send(result.response);
    }
  );

  // Sends the signed-in person a link that confirms their email address. Each request sends an email, so a few in
  // fifteen minutes.
  router.register(
    "POST",
    "/api/settings/security/email/confirm",
    {
      auth: "required",
      actionId: "settings.security.email.confirm",
      meta: {
        tags: ["settings"],
        summary: "Send the authenticated user a link that confirms their email address"
      },
      ...createJsonApiResourceRouteContract({
        requestType: "user-email-confirmations",
        body: userSettingsContract.operations.emailConfirm.body,
        output: userSettingsContract.operations.emailConfirm.output,
        outputKind: "meta"
      }),
      rateLimit: {
        max: 5,
        timeWindow: "15 minutes"
      }
    },
    async function requestEmailConfirmation(request, reply) {
      const response = await request.executeAction({
        actionId: "settings.security.email.confirm",
        input: request.input.body || {}
      });
      reply.code(200).send(response);
    }
  );

  router.register(
    "PATCH",
    "/api/settings/security/methods/password",
    {
      auth: "required",
      actionId: "settings.security.password_method.toggle",
      meta: {
        tags: ["settings"],
        summary: "Enable or disable password sign-in method"
      },
      ...createJsonApiResourceRouteContract({
        requestType: "user-password-method-settings",
        responseType: "user-security-settings",
        body: userSettingsContract.operations.passwordMethodToggle.body,
        output: userSettingsContract.operations.passwordMethodToggle.output,
        outputKind: "record",
        getRecordId: resolveAccountSettingsResourceId,
        includeValidation400: true
      }),
      rateLimit: {
        max: 20,
        timeWindow: "1 minute"
      }
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "settings.security.password_method.toggle",
        input: request.input.body
      });

      reply.code(200).send(response);
    }
  );

  router.register(
    "GET",
    "/api/settings/security/oauth/:provider/start",
    {
      auth: "required",
      actionId: "settings.security.oauth.link.start",
      csrfProtection: false,
      meta: {
        tags: ["settings"],
        summary: "Start linking an OAuth provider for authenticated user"
      },
      params: userSettingsContract.operations.oauthLinkStart.params,
      query: userSettingsContract.operations.oauthLinkStart.query,
      responses: withStandardErrorResponses(
        {
          302: userSettingsContract.operations.oauthLinkStart.output
        },
        { includeValidation400: true }
      ),
      rateLimit: {
        max: 20,
        timeWindow: "1 minute"
      }
    },
    async function (request, reply) {
      const query = request.input.query || {};
      const result = await request.executeAction({
        actionId: "settings.security.oauth.link.start",
        input: {
          provider: request.input.params.provider,
          ...(Object.hasOwn(query, "returnTo") ? { returnTo: query.returnTo } : {})
        }
      });

      // As at sign-in, a provider that binds the attempt to this browser sets its cookie.
      // readable-check: allow method-probe - optional operation: writeOAuthStartCookies is an optional auth.service operation
      if (typeof authService.writeOAuthStartCookies === "function") {
        authService.writeOAuthStartCookies(reply, result);
      }
      reply.redirect(result.url);
    }
  );

  router.register(
    "DELETE",
    "/api/settings/security/oauth/:provider",
    {
      auth: "required",
      actionId: "settings.security.oauth.unlink",
      meta: {
        tags: ["settings"],
        summary: "Unlink an OAuth provider from authenticated account"
      },
      params: userSettingsContract.operations.oauthUnlink.params,
      ...createJsonApiResourceRouteContract({
        responseType: "user-security-settings",
        output: userSettingsContract.operations.oauthUnlink.output,
        outputKind: "record",
        getRecordId: resolveAccountSettingsResourceId,
        includeValidation400: true
      }),
      rateLimit: {
        max: 20,
        timeWindow: "1 minute"
      }
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "settings.security.oauth.unlink",
        input: {
          provider: request.input.params.provider
        }
      });

      reply.code(200).send(response);
    }
  );

  // Deleting the signed-in person's own account: the proof in the body, the session's cookies cleared after.
  router.register(
    "DELETE",
    "/api/account",
    {
      auth: "required",
      actionId: "settings.security.account.delete",
      meta: {
        tags: ["settings"],
        summary: "Delete the signed-in person's own account and its data"
      },
      body: deleteAccountInputValidator,
      responses: withStandardErrorResponses({ 200: passwordChangeMetaOutputValidator }, { includeValidation400: true }),
      rateLimit: {
        max: 5,
        timeWindow: "1 minute"
      }
    },
    async function deleteAccount(request, reply) {
      const response = await request.executeAction({
        actionId: "settings.security.account.delete",
        input: request.input.body
      });
      authService.clearSessionCookies(reply);
      reply.code(200).send(response);
    }
  );

  router.register(
    "POST",
    "/api/settings/security/logout-others",
    {
      auth: "required",
      actionId: "settings.security.sessions.logout_others",
      meta: {
        tags: ["settings"],
        summary: "Sign out from other active sessions"
      },
      ...createJsonApiResourceRouteContract({
        responseType: "user-security-session-operations",
        outputKind: "no-content",
        successStatus: 204
      }),
      rateLimit: {
        max: 20,
        timeWindow: "1 minute"
      }
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "settings.security.sessions.logout_others",
        input: {}
      });
      reply.code(204).send(response);
    }
  );
}

export { registerAccountSecurityRoutes };
