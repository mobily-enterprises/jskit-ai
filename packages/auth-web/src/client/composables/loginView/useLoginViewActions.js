import { authRegisterCommand } from "@jskit-ai/auth-core/shared/commands/authRegisterCommand";
import { authLoginPasswordCommand } from "@jskit-ai/auth-core/shared/commands/authLoginPasswordCommand";
import { authLoginOtpRequestCommand } from "@jskit-ai/auth-core/shared/commands/authLoginOtpRequestCommand";
import { authLoginOtpVerifyCommand } from "@jskit-ai/auth-core/shared/commands/authLoginOtpVerifyCommand";
import { authLoginOAuthStartCommand } from "@jskit-ai/auth-core/shared/commands/authLoginOAuthStartCommand";
import { authPasswordResetRequestCommand } from "@jskit-ai/auth-core/shared/commands/authPasswordResetRequestCommand";
import { AUTH_PATHS, buildAuthOauthStartPath } from "@jskit-ai/auth-core/shared/authPaths";
import { authHttpRequest } from "../../runtime/authHttpClient.js";
import { completeOAuthCallbackFromCurrentLocation } from "../../runtime/oauthCallbackRuntime.js";
import { normalizeAuthReturnToPath } from "../../lib/returnToPath.js";
import { readRememberedAccountHint } from "./rememberedAccountStorage.js";
import { stripOAuthParamsFromLocation } from "./oauthCallbackUrl.js";
import { forgetOAuthStart, readOAuthStart, rememberOAuthStart } from "./oauthStartStorage.js";
import { completeOAuthPopupSignIn } from "../../runtime/popupOAuthLaunchClient.js";
import { ensureCommandSectionValid } from "./validationHelpers.js";
import { takeConfirmationTokenFromLocation } from "./confirmationLink.js";
import { createRegistrationConfirmation } from "./registrationConfirmation.js";
import { inactiveSessionMessage } from "../../runtime/inactiveSessionMessage.js";
import { replacePage } from "../../browser.js";
import { useJskitText } from "../../i18n.js";

const SESSION_QUERY_KEY = Object.freeze(["auth-web", "session"]);

/**
 * Signs in from the phone's own Apple or Google sheet when the launch client offers it; false when it does not.
 * @param {import("../../types.js").AuthOAuthLaunchClient} oauthLaunchClient
 * @param {string} provider
 */
async function signInNativelyIfOffered(oauthLaunchClient, provider) {
  // readable-check: allow method-probe - optional operation: a launch client without the phone's own sheets signs in through the browser
  return typeof oauthLaunchClient.signInNatively === "function" && await oauthLaunchClient.signInNatively(provider);
}

/**
 * @param {{
 *   state: import("../../types.js").LoginViewState,
 *   validation: import("../../types.js").LoginViewValidation,
 *   queryClient: import("@jskit-ai/kernel/client/types").ClientQueryClient,
 *   errorRuntime: import("../../types.js").AuthErrorRuntime,
 *   oauthLaunchClient: import("../../types.js").AuthOAuthLaunchClient,
 *   signOut: () => Promise<unknown>,
 *   postToOtherTabs: (message: object) => void
 * }} options `signOut` ends the session signed in now, for a confirmation link of another email; `postToOtherTabs`
 *   tells this browser's other tabs on the sign-in page, for a link opened where another tab holds its password.
 */
export function useLoginViewActions({ state, validation, queryClient, errorRuntime, oauthLaunchClient, signOut, postToOtherTabs }) {
  const { serverMessage, t } = useJskitText();

  function reportAuthFeedback({
    message,
    severity = "error",
    channel = "banner",
    dedupeKey = ""
  } = {}) {
    const normalizedMessage = String(message || "").trim();
    if (!normalizedMessage) {
      return;
    }

    errorRuntime.report({
      source: "auth-web.default-login-view",
      message: normalizedMessage,
      severity,
      channel,
      dedupeKey: dedupeKey || `auth-web.default-login-view:${severity}:${normalizedMessage}`,
      dedupeWindowMs: 3000
    });
  }

  function setErrorMessage(message, dedupeKey = "") {
    const normalizedMessage = String(message || "").trim();
    state.errorMessage.value = normalizedMessage;
    if (!normalizedMessage) {
      return;
    }

    reportAuthFeedback({
      message: normalizedMessage,
      severity: "error",
      channel: "banner",
      dedupeKey
    });
  }

  function setInfoMessage(message, dedupeKey = "") {
    const normalizedMessage = String(message || "").trim();
    state.infoMessage.value = normalizedMessage;
    if (!normalizedMessage) {
      return;
    }

    reportAuthFeedback({
      message: normalizedMessage,
      severity: "info",
      channel: "snackbar",
      dedupeKey
    });
  }

  function clearTransientMessages() {
    state.clearTransientMessages();
  }

  async function request(path, options = {}) {
    return authHttpRequest(path, {
      method: options.method || "GET",
      ...(options.body ? { body: options.body } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    });
  }

  function applySessionPayload(payload) {
    state.applyCapabilities(payload || {});
    if (payload?.authCapabilities || payload?.capabilities) {
      return;
    }

    state.oauthProviders.value = Array.isArray(payload?.oauthProviders)
      ? payload.oauthProviders
          .map((provider) => {
            if (!provider || typeof provider !== "object") {
              return null;
            }
            const id = String(provider.id || "")
              .trim()
              .toLowerCase();
            if (!id) {
              return null;
            }
            return {
              id,
              label: String(provider.label || id).trim() || id
            };
          })
          .filter(Boolean)
      : [];

    state.oauthDefaultProvider.value = String(payload?.oauthDefaultProvider || "")
      .trim()
      .toLowerCase();
  }

  function resolveDefaultOAuthProvider() {
    const explicit = state.oauthDefaultProvider.value;
    if (explicit) {
      return explicit;
    }
    return String(state.oauthProviders.value[0]?.id || "")
      .trim()
      .toLowerCase();
  }

  async function refreshSession() {
    const session = await queryClient.fetchQuery({
      queryKey: SESSION_QUERY_KEY,
      queryFn: () => request(AUTH_PATHS.SESSION),
      staleTime: 0
    });
    applySessionPayload(session);
    return session;
  }

  async function completeLogin() {
    const session = await refreshSession();
    if (!session?.authenticated) {
      throw new Error(inactiveSessionMessage(session));
    }
    replacePage(state.requestedReturnTo.value);
  }

  const confirmation = createRegistrationConfirmation({
    state,
    request,
    refreshSession,
    completeLogin,
    registerAgain: () => submitRegister({
      normalizedEmail: state.resolveNormalizedEmail(),
      shouldRememberAccount: state.rememberAccountOnDevice.value === true
    }),
    signOut,
    postToOtherTabs,
    setErrorMessage
  });

  async function submitRegister({ normalizedEmail, shouldRememberAccount }) {
    const registerPayload = {
      email: normalizedEmail,
      password: String(state.password.value || "")
    };
    const setupCode = String(state.setupCode.value || "").trim();
    if (setupCode) {
      registerPayload.setupCode = setupCode;
    }
    const invitationToken = String(state.invitationToken.value || "").trim();
    if (invitationToken) {
      registerPayload.invitation = {
        token: invitationToken,
        source: "workspace-invite"
      };
    }
    ensureCommandSectionValid(authRegisterCommand, "body", registerPayload, t("jskit.auth.login.error.registerFailed"));

    const registerResult = await request(AUTH_PATHS.REGISTER, {
      method: "POST",
      body: registerPayload
    });
    state.applyRememberedAccountPreference({
      email: normalizedEmail,
      displayName: registerResult?.username || normalizedEmail,
      shouldRemember: shouldRememberAccount
    });

    if (registerResult?.requiresEmailConfirmation === true) {
      confirmation.waitForEmail({
        email: normalizedEmail,
        password: registerPayload.password,
        pendingRegistration: String(registerResult?.pendingRegistration || ""),
        devCode: String(registerResult?.confirmationCode || "")
      });
      return;
    }

    await completeLogin();
  }

  async function submitForgot({ normalizedEmail }) {
    const forgotPayload = { email: normalizedEmail };
    ensureCommandSectionValid(
      authPasswordResetRequestCommand,
      "body",
      forgotPayload,
      t("jskit.auth.login.error.resetRequestFailed")
    );

    await request(AUTH_PATHS.PASSWORD_FORGOT, {
      method: "POST",
      body: forgotPayload
    });
    // Where reset links are only logged, the answer says so, still never whether the address has an account.
    setInfoMessage(t(state.recoveryLinkLogged.value ? "jskit.auth.login.resetLogged" : "jskit.auth.login.resetSent"), "auth-web.default-login-view:password-reset-sent");
  }

  async function submitOtp({ normalizedEmail, shouldRememberAccount }) {
    const otpPayload = {
      email: normalizedEmail,
      token: String(state.otpCode.value || "").trim(),
      type: "email"
    };
    ensureCommandSectionValid(
      authLoginOtpVerifyCommand,
      "body",
      otpPayload,
      t("jskit.auth.login.error.otpVerifyFailed")
    );

    const otpResult = await request(AUTH_PATHS.LOGIN_OTP_VERIFY, {
      method: "POST",
      body: otpPayload
    });
    state.applyRememberedAccountPreference({
      email: normalizedEmail,
      displayName: otpResult?.username || normalizedEmail,
      shouldRemember: shouldRememberAccount
    });
    await completeLogin();
  }

  async function submitLogin({ normalizedEmail, shouldRememberAccount }) {
    const loginPayload = {
      email: normalizedEmail,
      password: String(state.password.value || "")
    };
    ensureCommandSectionValid(authLoginPasswordCommand, "body", loginPayload, t("jskit.auth.login.error.signInFailed"));

    let loginResult;
    try {
      loginResult = await request(AUTH_PATHS.LOGIN, {
        method: "POST",
        body: loginPayload
      });
    } catch (error) {
      // Password sign-in paused for this address: the page shows the other ways forward beside the refusal.
      if (error?.code === "auth.local.login.locked") {
        state.signInPausedMinutes.value = Math.max(1, Number(error.params?.count) || 1);
      }
      // The right password for a registration still waiting for its email:
      // show how to confirm it instead of a failed sign-in.
      if (error?.code !== "auth.login.emailUnconfirmed") {
        throw error;
      }
      confirmation.waitAfterUnconfirmedSignIn(normalizedEmail, loginPayload.password);
      return;
    }
    state.applyRememberedAccountPreference({
      email: normalizedEmail,
      displayName: loginResult?.username || normalizedEmail,
      shouldRemember: shouldRememberAccount
    });
    await completeLogin();
  }

  async function handleOAuthCallbackIfPresent() {
    // The provider sign-in this tab started: a provider that returns to one fixed address brings back neither the page
    // asked for nor the invitation, which a cancelled or failed sign-in still needs.
    const started = readOAuthStart();
    const callbackResult = await completeOAuthCallbackFromCurrentLocation({
      fallbackReturnTo: started?.returnTo || state.requestedReturnTo.value,
      allowedReturnToOrigins: state.allowedReturnToOrigins.value,
      defaultProvider: started?.provider || resolveDefaultOAuthProvider(),
      request,
      refreshSession
    });

    if (callbackResult.handled !== true) {
      return false;
    }
    forgetOAuthStart();
    if (started?.invitationToken && !String(state.invitationToken.value || "").trim()) {
      state.invitationToken.value = started.invitationToken;
    }

    state.requestedReturnTo.value = normalizeAuthReturnToPath(
      callbackResult.returnTo,
      state.requestedReturnTo.value,
      {
        allowedOrigins: state.allowedReturnToOrigins.value
      }
    );

    state.loading.value = true;
    clearTransientMessages();

    try {
      if (callbackResult.completed !== true) {
        throw new Error(callbackResult.errorMessage || t("jskit.auth.login.error.oauthCompleteFailed"));
      }

      state.applyRememberedAccountPreference({
        email: callbackResult.oauthResult?.email || state.email.value,
        displayName:
          callbackResult.oauthResult?.username || callbackResult.oauthResult?.email || state.email.value,
        // The box as it was ticked before leaving for the provider: the page the provider sends back starts afresh.
        shouldRemember: started?.remember === true
      });

      // A sign-in window opened by a framed app hands back and closes; if the
      // browser keeps it open, it continues like an ordinary sign-in.
      completeOAuthPopupSignIn();
      stripOAuthParamsFromLocation();
      replacePage(state.requestedReturnTo.value);
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.oauthCompleteFailed")));
      if (callbackResult.timedOut === true) {
        state.oauthRetryProvider.value = callbackResult.provider || started?.provider || "";
      }
      stripOAuthParamsFromLocation();
    } finally {
      state.loading.value = false;
    }

    return true;
  }

  async function submitAuth() {
    if (state.isEmailConfirmationPending.value) {
      await confirmation.confirmRegistration();
      return;
    }
    state.submitAttempted.value = true;
    clearTransientMessages();
    if (!validation.canSubmit.value) {
      return;
    }

    state.loading.value = true;

    try {
      const normalizedEmail = state.resolveNormalizedEmail();
      const shouldRememberAccount = state.rememberAccountOnDevice.value === true;

      if (state.isRegister.value) {
        await submitRegister({ normalizedEmail, shouldRememberAccount });
        return;
      }

      if (state.isForgot.value) {
        await submitForgot({ normalizedEmail });
        return;
      }

      if (state.isOtp.value) {
        await submitOtp({ normalizedEmail, shouldRememberAccount });
        return;
      }

      await submitLogin({ normalizedEmail, shouldRememberAccount });
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.authFailed")));
    } finally {
      state.loading.value = false;
    }
  }

  async function requestOtpCode() {
    state.otpRequestPending.value = true;
    clearTransientMessages();
    try {
      const normalizedEmail = state.resolveNormalizedEmail();
      const otpRequestPayload = {
        email: normalizedEmail,
        returnTo: state.requestedReturnTo.value
      };
      ensureCommandSectionValid(
        authLoginOtpRequestCommand,
        "body",
        otpRequestPayload,
        t("jskit.auth.login.error.otpRequestFailed")
      );
      await request(AUTH_PATHS.LOGIN_OTP_REQUEST, {
        method: "POST",
        body: otpRequestPayload
      });
      setInfoMessage(t("jskit.auth.login.otpSent"), "auth-web.default-login-view:otp-code-sent");
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.otpRequestFailed")));
    } finally {
      state.otpRequestPending.value = false;
    }
  }

  function oauthProviderButtonLabel(provider) {
    const providerLabel = String(provider?.label || provider?.id || t("jskit.auth.login.oauth.providerFallback"));
    if (state.isRegister.value) {
      return t("jskit.auth.login.oauth.register", { provider: providerLabel });
    }
    if (state.showRememberedAccount.value) {
      return t("jskit.auth.login.oauth.continueAs", {
        provider: providerLabel,
        name: state.rememberedAccountDisplayName.value
      });
    }
    return t("jskit.auth.login.oauth.continue", { provider: providerLabel });
  }

  function oauthProviderIcon(provider) {
    if (String(provider?.id || "").toLowerCase() === "google") {
      return "$google";
    }
    return undefined;
  }

  async function startOAuthSignIn(providerId) {
    const provider = String(providerId || "").trim().toLowerCase();
    if (!provider) {
      return;
    }

    const paramsPayload = {
      provider
    };
    const invitationToken = String(state.invitationToken.value || "").trim();
    const setupCode = String(state.setupCode.value || "").trim();
    // A sign-in from an invitation keeps it to the end, where the account is set up; one started with the setup code
    // (the app has no account) may make the first account. The tab's storage never holds the code.
    const queryPayload = { returnTo: state.requestedReturnTo.value, ...(invitationToken ? { invitationToken } : {}), ...(setupCode ? { setupCode } : {}) };
    try {
      ensureCommandSectionValid(
        authLoginOAuthStartCommand,
        "params",
        paramsPayload,
        t("jskit.auth.login.error.oauthProviderInvalid")
      );
      ensureCommandSectionValid(
        authLoginOAuthStartCommand,
        "query",
        queryPayload,
        t("jskit.auth.login.error.oauthReturnToInvalid")
      );
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.oauthStartFailed")));
      return;
    }

    try {
      if (await signInNativelyIfOffered(oauthLaunchClient, provider)) {
        await completeLogin();
        return;
      }
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.oauthStartFailed")));
      return;
    }

    const params = new URLSearchParams(queryPayload);
    const oauthStartPath = buildAuthOauthStartPath(provider);
    state.oauthRetryProvider.value = "";
    rememberOAuthStart({ provider, returnTo: queryPayload.returnTo, invitationToken,
      remember: state.rememberAccountOnDevice.value === true });
    try {
      await oauthLaunchClient.open({
        url: `${oauthStartPath}?${params.toString()}`
      });
    } catch (error) {
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.oauthStartFailed")));
    }
  }

  async function initializeOnMounted() {
    // The address the sign-in link names wins over a remembered account with another one, which is not offered on
    // this visit (and stays remembered): an invited person who chose "Use a different account" is not handed back
    // the account they just left.
    const remembered = readRememberedAccountHint();
    const named = state.emailNamedByLink || "";
    state.applyRememberedAccountHint(named && remembered && remembered.email !== named ? null : remembered);
    // Opened from a registration's confirmation email.
    const confirmationToken = takeConfirmationTokenFromLocation();
    state.loading.value = true;
    try {
      const session = await refreshSession();
      if (confirmationToken) {
        await confirmation.openConfirmationLink(confirmationToken, session);
        return;
      }
      const callbackHandled = await handleOAuthCallbackIfPresent();
      if (!callbackHandled && session?.authenticated) {
        replacePage(state.requestedReturnTo.value);
        return;
      }
      state.redirectingSignedIn.value = false;
      // A reloaded tab still waiting on the registration it made keeps waiting.
      if (!callbackHandled) confirmation.resumeWaiting();
    } catch (error) {
      state.redirectingSignedIn.value = false;
      setErrorMessage(serverMessage(error, t("jskit.auth.login.error.initializeFailed")));
    } finally {
      state.loading.value = false;
    }
  }

  // A session can start while this page stays open: signed in from another tab,
  // an identity switch, or the page restored from the back-forward cache.
  // Not while confirming an email: a link opened while another account is signed in asks first.
  async function redirectIfSignedIn() {
    if (state.loading.value || state.isEmailConfirmationPending.value) {
      return;
    }
    try {
      const session = await refreshSession();
      if (session?.authenticated) {
        state.redirectingSignedIn.value = true;
        replacePage(state.requestedReturnTo.value);
      }
    } catch {
      // Still signed out, or offline: the form stays as it is.
    }
  }

  // The page is shown again: while waiting for the email, has it been confirmed elsewhere; otherwise, has a session
  // started.
  async function recheckOnShow() {
    if (state.isEmailConfirmationPending.value) {
      await confirmation.checkRegistrationStatus();
      return;
    }
    await redirectIfSignedIn();
  }

  return {
    submitAuth,
    requestOtpCode,
    resendRegisterConfirmationEmail: confirmation.resendRegisterConfirmationEmail,
    confirmRegistration: confirmation.confirmRegistration,
    confirmTypedCode: confirmation.confirmTypedCode,
    checkRegistrationStatus: confirmation.checkRegistrationStatus,
    startWithDifferentEmail: confirmation.startWithDifferentEmail,
    continueAfterConfirmation: confirmation.continueAfterConfirmation,
    confirmOtherAccount: confirmation.confirmOtherAccount,
    stayAsCurrentAccount: confirmation.stayAsCurrentAccount,
    handleConfirmationMessage: confirmation.handleConfirmationMessage,
    recheckOnShow,
    oauthProviderButtonLabel,
    oauthProviderIcon,
    startOAuthSignIn,
    initializeOnMounted,
    redirectIfSignedIn
  };
}
