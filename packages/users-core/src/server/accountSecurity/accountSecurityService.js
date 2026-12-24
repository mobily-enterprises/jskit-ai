import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { requireSecondFactor } from "@jskit-ai/auth-core/server/secondFactor";
import { throwUnsupportedAuthOperation } from "@jskit-ai/auth-core/server/unsupportedOperation";
import { createValidationError } from "@jskit-ai/kernel/server/runtime";
import { returnJsonApiData, returnJsonApiMeta } from "@jskit-ai/http-runtime/shared";
import {
  resolveUserProfile,
  resolveSecurityStatus
} from "../common/services/accountContextService.js";
import {
  accountSettingsResponseFormatter
} from "../common/formatters/accountSettingsResponseFormatter.js";
import { accountSecurityStatusFormatter } from "../common/formatters/accountSecurityStatusFormatter.js";

/**
 * A signed-in user's password, sign-in methods and sessions, through the
 * installed auth provider.
 * @param {object} dependencies
 * @param {import("../types.js").UserSettingsRepository} dependencies.userSettingsRepository
 * @param {import("../types.js").UserProfilesRepository} dependencies.userProfilesRepository
 * @param {import("@jskit-ai/auth-core/server/types").AuthService} dependencies.authService The installed provider's `auth.service`.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} dependencies.events Where `account.deleting` is published.
 * @param {import("../types.js").AvatarPolicy} dependencies.avatars The app's `users.avatars`, which the settings' avatar follows.
 */
function createService({ userSettingsRepository, userProfilesRepository, authService, events, avatars }) {
  async function changePassword(request, payload) {
    if (payload.confirmPassword !== payload.newPassword) {
      throw createValidationError({
        confirmPassword: {
          code: "users.security.passwordConfirmationMismatch",
          message: "Password confirmation does not match."
        }
      });
    }

    const result = await authService.changePassword(request, {
      currentPassword: payload.currentPassword,
      newPassword: payload.newPassword,
      confirmPassword: payload.confirmPassword
    });

    return {
      session: result?.session || null,
      response: returnJsonApiMeta({
        message: "Password updated.",
        messageCode: "users.security.passwordUpdated",
        messageParams: {},
        // Whether the provider signed the person's other sessions out with the change (local auth does).
        otherSessionsSignedOut: result?.otherSessionsSignedOut === true
      })
    };
  }

  /**
   * Sends the signed-in person a link that confirms their email address, through the provider's
   * `requestAddressConfirmation`; a provider without it refuses as an unsupported auth operation (501), and the
   * provider's own refusals (an address already confirmed, say) pass on. The answer carries the address the link went
   * to and, where the provider gives it (development and tests, where no email is sent), the link.
   * @param {object} request
   */
  async function requestEmailConfirmation(request) {
    // readable-check: allow method-probe - optional operation: requestAddressConfirmation is an optional auth.service operation
    if (typeof authService.requestAddressConfirmation !== "function") {
      throwUnsupportedAuthOperation("requestAddressConfirmation");
    }
    const result = await authService.requestAddressConfirmation(request);
    const confirmationUrl = String(result?.confirmationUrl || "");
    return returnJsonApiMeta({
      ok: true,
      message: "Confirmation link sent.",
      messageCode: "users.security.addressConfirmationSent",
      messageParams: {},
      email: String(result?.email || ""),
      ...(confirmationUrl ? { confirmationUrl } : {})
    });
  }

  async function setPasswordMethodEnabled(request, user, payload) {
    const profile = await resolveUserProfile(userProfilesRepository, user);
    if (!profile) {
      throw new AppError(404, "User profile was not found.", { code: "users.profile.notFound" });
    }

    const enabled = payload.enabled === true;
    const response = await authService.setPasswordSignInEnabled(request, { enabled });
    await userSettingsRepository.updatePasswordSignInEnabled(profile.id, enabled);
    const settings = await userSettingsRepository.ensureForUserId(profile.id);
    const securityStatus = await resolveSecurityStatus(authService, request);

    return returnJsonApiData({
      ...(response && typeof response === "object" ? response : {}),
      settings: accountSettingsResponseFormatter({
        profile,
        settings,
        securityStatus,
        authService,
        avatars
      })
    });
  }

  async function startOAuthProviderLink(request, payload) {
    return authService.startProviderLink(request, {
      provider: payload.provider,
      returnTo: payload.returnTo
    });
  }

  async function unlinkOAuthProvider(request, payload) {
    const result = await authService.unlinkProvider(request, {
      provider: payload.provider
    });
    return returnJsonApiData({
      securityStatus: accountSecurityStatusFormatter(result?.securityStatus)
    });
  }

  async function logoutOtherSessions(request) {
    await authService.signOutOtherSessions(request);

    return null;
  }

  /**
   * Deletes the signed-in person's own account (App Store guideline 5.1.1(v)). An account with a second factor proves
   * it within the last ten minutes; the provider then asks for the password, or a recent sign-in, and for an account
   * linked to Apple a fresh Apple authorization code, which revokes it at Apple. After that proof,
   * `account.deletion-precheck` (the application's own refusals) and then `account.deletion-check` (every package's)
   * may refuse. Before the account goes, `account.deleting` ({ userId, email }) lets every package and the application
   * delete their records of this user, and the user's profile and settings go.
   * @param {object} request
   * @param {object} user The action's user.
   * @param {{ password?: string, appleAuthorizationCode?: string }} payload
   */
  async function deleteAccount(request, user, payload) {
    const profile = await resolveUserProfile(userProfilesRepository, user);
    if (!profile) {
      throw new AppError(404, "User profile was not found.", { code: "users.profile.notFound" });
    }
    // readable-check: allow method-probe - optional operation: deleteAccount is an optional auth.service operation
    if (typeof authService.deleteAccount !== "function") {
      throw new AppError(501, "This app's sign-in can't delete accounts.", { code: "users.account.deletionUnsupported" });
    }
    const securityStatus = await resolveSecurityStatus(authService, request);
    if (securityStatus?.mfa?.enrolled === true) {
      requireSecondFactor(request, { maxAgeSeconds: 600 });
    }
    await authService.deleteAccount(request, {
      password: String(payload.password || ""),
      appleAuthorizationCode: String(payload.appleAuthorizationCode || "")
    }, {
      beforeDelete: async () => {
        const account = { userId: String(profile.id), email: String(profile.email || "") };
        // Every check may refuse before anything is removed. Listeners run in registration order, JSKIT's packages
        // before the application, so the application refuses first, in its own words, on account.deletion-precheck.
        await events.publish({ type: "account.deletion-precheck", ...account });
        await events.publish({ type: "account.deletion-check", ...account });
        await events.publish({ type: "account.deleting", ...account });
        await userProfilesRepository.deleteWithSettings(profile.id);
      }
    });
    return Object.freeze({
      message: "Account deleted.",
      messageCode: "users.account.deleted",
      messageParams: Object.freeze({})
    });
  }

  return Object.freeze({
    deleteAccount,
    changePassword,
    requestEmailConfirmation,
    // readable-check: allow setter-seam - not a slot: setPasswordMethodEnabled is a service operation
    setPasswordMethodEnabled,
    startOAuthProviderLink,
    unlinkOAuthProvider,
    logoutOtherSessions
  });
}

export { createService };
