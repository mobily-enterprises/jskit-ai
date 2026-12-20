import { computed, ref } from "vue";
import { normalizeAuthCapabilities } from "@jskit-ai/auth-core/shared/authCapabilities";
import { AUTH_EMAIL_REGEX } from "@jskit-ai/auth-core/shared/authConstraints";
import {
  readPlacementSurfaceConfig,
  resolveAllowedOriginsFromPlacementContext,
  resolveSurfaceRootPathFromPlacementContext
} from "@jskit-ai/shell-web/client/placement";
import { normalizeAuthReturnToPath } from "../../lib/returnToPath.js";
import {
  LOGIN_MODE,
  REGISTER_MODE,
  FORGOT_MODE,
  OTP_MODE,
  EMAIL_CONFIRMATION_MODE,
  CONFIRMATION_STEP,
  AUTH_TITLE_BY_MODE,
  AUTH_SUBTITLE_BY_MODE,
  SUBMIT_LABEL_BY_MODE
} from "./constants.js";
import { normalizeEmailAddress } from "./identityHelpers.js";
import { CONFIRMATION_TOKEN_PARAM } from "./confirmationLink.js";
import { readOAuthCallbackParamsFromUrl } from "../../runtime/oauthCallbackRuntime.js";
import { pageLocation } from "../../browser.js";
import { useJskitText } from "../../i18n.js";
import {
  createRememberedAccountHint,
  readRememberedAccountHint,
  writeRememberedAccountHint,
  clearRememberedAccountHint
} from "./rememberedAccountStorage.js";

function readWindowSearchParam(name = "") {
  return String(new URLSearchParams(pageLocation()?.search || "").get(name) || "").trim();
}

function resolveInitialMode() {
  const mode = readWindowSearchParam("mode").toLowerCase();
  if ([LOGIN_MODE, REGISTER_MODE, FORGOT_MODE, OTP_MODE].includes(mode)) {
    return mode;
  }
  return LOGIN_MODE;
}

/**
 * Where a sign-in lands without a usable returnTo (none, or one refused as foreign or as a sign-in loop, as after a
 * sign-out): the app's `fallbackReturnTo`, else the root of its default surface (`config.surfaceDefaultId`), its own
 * screens even where its web root `/` is a website; `/` when it places no surface, or when that root names a parameter.
 * @param {Record<string, any> | null} placementContext
 * @param {string} fallbackReturnTo
 */
function landingPath(placementContext, fallbackReturnTo) {
  const named = String(fallbackReturnTo || "").trim();
  if (named) return named;
  const root = resolveSurfaceRootPathFromPlacementContext(placementContext, readPlacementSurfaceConfig(placementContext).defaultSurfaceId);
  return root.includes("/:") ? "/" : root;
}

/**
 * @param {{
 *   placementContext: import("vue").Ref<Record<string, any> | null>,
 *   fallbackReturnTo?: string,
 *   signedIn?: boolean
 * }} options `fallbackReturnTo` is where a sign-in lands without a usable returnTo, by default the root of the app's
 * default surface (landingPath()); `signedIn` is the session the shell read at boot.
 */
export function useLoginViewState({ placementContext, fallbackReturnTo = "", signedIn = false }) {
  const { t } = useJskitText();
  const mode = ref(resolveInitialMode());
  const linkEmail = normalizeEmailAddress(readWindowSearchParam("email"));
  // The address the sign-in link names (?email=, as an invitation's sign-in names the invited one), when it is one.
  const emailNamedByLink = AUTH_EMAIL_REGEX.test(linkEmail) ? linkEmail : "";
  const email = ref(linkEmail);
  const password = ref("");
  const confirmPassword = ref("");
  const otpCode = ref("");
  // The first account's setup code, asked for while a staging or production server has no account.
  const setupCode = ref("");
  const showPassword = ref(false);
  const showConfirmPassword = ref(false);
  const emailTouched = ref(false);
  const passwordTouched = ref(false);
  const confirmPasswordTouched = ref(false);
  const otpCodeTouched = ref(false);
  const submitAttempted = ref(false);
  // "Remember me on this device": off unless the person ticks it, or an account they chose to remember is shown.
  const rememberAccountOnDevice = ref(false);
  const rememberedAccount = ref(null);
  const useRememberedAccount = ref(false);
  const authCapabilities = ref(normalizeAuthCapabilities());
  const oauthProviders = ref([]);
  const oauthDefaultProvider = ref("");
  const loading = ref(false);
  const otpRequestPending = ref(false);
  const registerConfirmationResendPending = ref(false);
  const registrationConfirmPending = ref(false);
  const errorMessage = ref("");
  const infoMessage = ref("");
  // The minutes password sign-in is paused for the typed email address, after the server refused it for too many
  // failed attempts; 0 otherwise. The page then shows the other ways forward it offers.
  const signInPausedMinutes = ref(0);
  // The provider of a sign-in that took too long to complete, offered to start again; "" otherwise.
  const oauthRetryProvider = ref("");
  // The email the confirm-your-email mode is about: the one just registered, or the one a confirmation link confirms.
  const pendingEmailConfirmationAddress = ref("");
  // What the confirm-your-email mode shows (CONFIRMATION_STEP).
  const confirmationStep = ref(CONFIRMATION_STEP.CODE);
  // The handle of the registration this browser made, which a code is confirmed with; "" where it made none.
  const pendingRegistration = ref("");
  // The code from the email as typed, spaces and all, or a whole link pasted there.
  const confirmationCode = ref("");
  // Why the code or password just tried was refused, under its field; "" otherwise.
  const confirmationFieldError = ref("");
  // In development without an email sender, the code the email would carry.
  const confirmationDevCode = ref("");
  // A new code or email was sent from this screen.
  const confirmationResent = ref(false);
  // The code of the confirmation link this page was opened with, or of one pasted in the code field.
  const confirmationLinkToken = ref("");
  // The account signed in when a confirmation link for another email opened this page.
  const signedInEmail = ref("");
  const invitationToken = ref(readWindowSearchParam("invitationToken") || readWindowSearchParam("inviteToken"));
  // A browser the shell found signed in is sent on, so it is shown no form meanwhile; a confirmation link or a
  // sign-in callback shows its own state.
  const redirectingSignedIn = ref(
    signedIn === true &&
      !readWindowSearchParam(CONFIRMATION_TOKEN_PARAM) &&
      !readOAuthCallbackParamsFromUrl(pageLocation()?.href)
  );

  const isLogin = computed(() => mode.value === LOGIN_MODE);
  const isRegister = computed(() => mode.value === REGISTER_MODE);
  const isForgot = computed(() => mode.value === FORGOT_MODE);
  const isOtp = computed(() => mode.value === OTP_MODE);
  const isEmailConfirmationPending = computed(() => mode.value === EMAIL_CONFIRMATION_MODE);
  const canUsePasswordLogin = computed(() => authCapabilities.value.features.password.login === true);
  // An app whose accounts are by invitation offers registering only to an invited person (or its first account).
  const canRegister = computed(() => {
    const { register, selfRegister } = authCapabilities.value.features.password;
    return register === true && (selfRegister === true || Boolean(String(invitationToken.value || "").trim()));
  });
  const canRequestPasswordRecovery = computed(
    () => authCapabilities.value.features.passwordRecovery.request === true
  );
  const canUseOtp = computed(() => authCapabilities.value.features.otp.login === true);
  const canUseOAuth = computed(() => authCapabilities.value.features.oauthLogin.enabled === true);
  const canResendEmailConfirmation = computed(() => authCapabilities.value.features.emailConfirmation === true);
  const canEnterConfirmationCode = computed(() => authCapabilities.value.features.emailConfirmationCode === true);
  const needsFirstAccountSetupCode = computed(() => authCapabilities.value.features.firstAccountSetupCode === true);
  // How the provider's emails reach people: "email", "staging-redirect" (only the staging test inbox) or "log" (only
  // written to the app's server log, as in development, test and staging without STAGING_EMAIL_TO).
  const emailDelivery = computed(() => authCapabilities.value.features.emailDelivery);
  // A password reset link goes only to the server log: development's logged link ("dev-log"), or an installed sender
  // on a server whose emails are logged. Development's link in the response ("dev-response") is not logged.
  const recoveryLinkLogged = computed(() => {
    const { delivery } = authCapabilities.value.features.passwordRecovery;
    return delivery === "dev-log" || (delivery === "email" && emailDelivery.value === "log");
  });
  // Said on the forgot password screen where its email does not reach the address entered, so nobody waits for one
  // that never comes; "" where it does. The confirm email screen says it in its own sentence.
  const emailDeliveryNotice = computed(() => {
    if (!isForgot.value) return "";
    if (recoveryLinkLogged.value) return t("jskit.auth.login.emailDelivery.resetLogged");
    return authCapabilities.value.features.passwordRecovery.delivery === "email" && emailDelivery.value === "staging-redirect"
      ? t("jskit.auth.login.emailDelivery.stagingInbox")
      : "";
  });
  // The screens that wait for the email: the person's next step is in their inbox.
  const waitsForEmail = computed(() =>
    [CONFIRMATION_STEP.CODE, CONFIRMATION_STEP.INBOX, CONFIRMATION_STEP.EXPIRED, CONFIRMATION_STEP.LINK_RESENT].includes(
      confirmationStep.value
    )
  );
  // The waiting tab reads its registration's status while it shows the code field.
  const watchesRegistration = computed(
    () => isEmailConfirmationPending.value && confirmationStep.value === CONFIRMATION_STEP.CODE && Boolean(pendingRegistration.value)
  );
  const showRememberedAccount = computed(
    () => (isLogin.value || isOtp.value) && useRememberedAccount.value && Boolean(rememberedAccount.value)
  );
  const rememberedAccountDisplayName = computed(
    () => String(rememberedAccount.value?.displayName || t("jskit.auth.login.rememberedAccount.fallbackName"))
  );
  const rememberedAccountMaskedEmail = computed(() => String(rememberedAccount.value?.maskedEmail || ""));
  const rememberedAccountSwitchLabel = computed(() => t("jskit.auth.login.rememberedAccount.switch"));
  // An empty key (the plain login mode) shows nothing.
  function modeText(keysByMode) {
    const key = keysByMode[mode.value] || keysByMode[LOGIN_MODE];
    return key ? t(key) : "";
  }
  const authTitle = computed(() =>
    isEmailConfirmationPending.value && waitsForEmail.value ? t("jskit.auth.login.title.checkEmail") : modeText(AUTH_TITLE_BY_MODE)
  );
  // Where the email went, said plainly: the address just typed, or, where it went elsewhere, where.
  function emailSentSentence(sentKey) {
    const email = pendingEmailConfirmationAddress.value;
    if (emailDelivery.value === "staging-redirect") return t("jskit.auth.login.confirmEmail.stagingCopy", { email });
    if (emailDelivery.value === "log") return t("jskit.auth.login.confirmEmail.logged");
    return t(sentKey, { email });
  }
  // The confirm-your-email screen's one sentence.
  const emailConfirmationMessage = computed(() => {
    const email = pendingEmailConfirmationAddress.value;
    switch (confirmationStep.value) {
      case CONFIRMATION_STEP.CODE:
        return emailSentSentence(confirmationResent.value ? "jskit.auth.login.confirmEmail.resentCode" : "jskit.auth.login.confirmEmail.sentCode");
      case CONFIRMATION_STEP.INBOX:
        return emailSentSentence(confirmationResent.value ? "jskit.auth.login.confirmEmail.resentEmail" : "jskit.auth.login.confirmEmail.sentEmail");
      case CONFIRMATION_STEP.LINK_RESENT:
        return emailSentSentence("jskit.auth.login.confirmEmail.resentEmail");
      case CONFIRMATION_STEP.EXPIRED:
        return t("jskit.auth.login.confirmEmail.codeExpired");
      case CONFIRMATION_STEP.CONFIRMED:
        return t("jskit.auth.login.confirmEmail.confirmed");
      case CONFIRMATION_STEP.PASSWORD:
        return t("jskit.auth.login.confirmEmail.passwordReason");
      case CONFIRMATION_STEP.OTHER_ACCOUNT:
        return t("jskit.auth.login.confirmEmail.otherAccount", { current: signedInEmail.value, email });
      case CONFIRMATION_STEP.SAME_ACCOUNT:
        return t("jskit.auth.login.confirmEmail.sameAccount");
      case CONFIRMATION_STEP.LINK_USED:
        return t("jskit.auth.login.confirmEmail.linkUsed");
      case CONFIRMATION_STEP.LINK_EXPIRED:
        return t("jskit.auth.login.confirmEmail.linkExpired");
      default:
        return t("jskit.auth.login.confirmEmail.checking");
    }
  });
  const authSubtitle = computed(() => {
    if (isEmailConfirmationPending.value) {
      return emailConfirmationMessage.value;
    }
    if (isForgot.value && recoveryLinkLogged.value) {
      return t("jskit.auth.login.subtitle.forgotLogged");
    }
    return modeText(AUTH_SUBTITLE_BY_MODE);
  });
  const submitLabel = computed(() => modeText(SUBMIT_LABEL_BY_MODE));
  const allowedReturnToOrigins = computed(() =>
    resolveAllowedOriginsFromPlacementContext(placementContext.value)
  );
  const landing = landingPath(placementContext.value, fallbackReturnTo);
  const requestedReturnTo = ref(
    normalizeAuthReturnToPath(readWindowSearchParam("returnTo"), landing, {
      allowedOrigins: allowedReturnToOrigins.value
    })
  );

  function clearTransientMessages() {
    errorMessage.value = "";
    infoMessage.value = "";
    signInPausedMinutes.value = 0;
    oauthRetryProvider.value = "";
  }

  function resetTransientValidationState() {
    submitAttempted.value = false;
    emailTouched.value = false;
    passwordTouched.value = false;
    confirmPasswordTouched.value = false;
    otpCodeTouched.value = false;
  }

  function clearRememberedAccountState() {
    rememberedAccount.value = null;
    useRememberedAccount.value = false;
  }

  function resetCredentialFields() {
    password.value = "";
    confirmPassword.value = "";
    otpCode.value = "";
    setupCode.value = "";
    showPassword.value = false;
    showConfirmPassword.value = false;
  }

  function resolveNormalizedEmail() {
    return normalizeEmailAddress(email.value);
  }

  function applyRememberedAccountHint(hint) {
    if (!hint) {
      clearRememberedAccountState();
      return;
    }

    rememberedAccount.value = hint;
    useRememberedAccount.value = true;
    rememberAccountOnDevice.value = true;
    email.value = String(hint.email || "").trim();
  }

  function applyRememberedAccountPreference({ email: accountEmail, displayName, shouldRemember } = {}) {
    const rememberedHint = createRememberedAccountHint({
      email: accountEmail,
      displayName,
      lastUsedAt: new Date().toISOString()
    });

    if (shouldRemember && rememberedHint) {
      writeRememberedAccountHint(rememberedHint);
      applyRememberedAccountHint(rememberedHint);
      return;
    }

    // Signing in without the box ticked stores nothing, and forgets this account if it was the one remembered; an
    // account another person chose to remember here stays.
    if (rememberedHint && readRememberedAccountHint()?.email === rememberedHint.email) {
      clearRememberedAccountHint();
    }
    clearRememberedAccountState();
  }

  function applyCapabilities(payload = {}) {
    authCapabilities.value = normalizeAuthCapabilities(payload.authCapabilities || payload.capabilities || {});
    const oauth = authCapabilities.value.features.oauthLogin;
    if (oauth.enabled) {
      oauthProviders.value = oauth.providers;
      oauthDefaultProvider.value = oauth.defaultProvider || "";
    } else {
      oauthProviders.value = [];
      oauthDefaultProvider.value = "";
    }
    if (
      (mode.value === REGISTER_MODE && !canRegister.value) ||
      (mode.value === FORGOT_MODE && !canRequestPasswordRecovery.value) ||
      (mode.value === OTP_MODE && !canUseOtp.value)
    ) {
      switchMode(LOGIN_MODE);
    }
  }

  // "Use another account": the remembered account's card is hidden for this visit; the account stays remembered.
  function switchAccount() {
    clearRememberedAccountState();
    rememberAccountOnDevice.value = false;
    mode.value = LOGIN_MODE;
    email.value = "";
    resetCredentialFields();
    clearTransientMessages();
    resetTransientValidationState();
  }

  // "Forget": this device no longer remembers the account, and its card goes.
  function forgetRememberedAccount() {
    clearRememberedAccountHint();
    clearRememberedAccountState();
    rememberAccountOnDevice.value = false;
    mode.value = LOGIN_MODE;
    email.value = "";
    resetCredentialFields();
    clearTransientMessages();
    resetTransientValidationState();
  }

  function switchMode(nextMode) {
    let resolvedMode = nextMode;
    if (resolvedMode === REGISTER_MODE && !canRegister.value) {
      resolvedMode = LOGIN_MODE;
    } else if (resolvedMode === FORGOT_MODE && !canRequestPasswordRecovery.value) {
      resolvedMode = LOGIN_MODE;
    } else if (resolvedMode === OTP_MODE && !canUseOtp.value) {
      resolvedMode = LOGIN_MODE;
    }

    if (resolvedMode === mode.value) {
      return;
    }

    mode.value = resolvedMode;
    resetCredentialFields();
    registerConfirmationResendPending.value = false;
    if (resolvedMode !== EMAIL_CONFIRMATION_MODE) {
      pendingEmailConfirmationAddress.value = "";
      pendingRegistration.value = "";
      confirmationCode.value = "";
      confirmationFieldError.value = "";
      confirmationDevCode.value = "";
      confirmationResent.value = false;
      confirmationLinkToken.value = "";
      signedInEmail.value = "";
    }
    clearTransientMessages();
    resetTransientValidationState();

    if (resolvedMode !== LOGIN_MODE && resolvedMode !== OTP_MODE) {
      useRememberedAccount.value = false;
      return;
    }

    if (rememberedAccount.value) {
      useRememberedAccount.value = true;
    }
  }

  /**
   * Shows the confirm-your-email mode at `step`. The password just typed to register or sign in stays held, unseen:
   * a link pasted on the waiting screen, or opened in another tab, is confirmed with it.
   * @param {{ step: string, emailAddress?: string, password?: string, pendingRegistration?: string, devCode?: string, linkToken?: string }} entry
   */
  function enterEmailConfirmationPendingState({
    step,
    emailAddress = "",
    password: typedPassword = "",
    pendingRegistration: handle = "",
    devCode = "",
    linkToken = ""
  }) {
    switchMode(EMAIL_CONFIRMATION_MODE);
    confirmationStep.value = step;
    pendingEmailConfirmationAddress.value = normalizeEmailAddress(emailAddress);
    password.value = String(typedPassword || "");
    pendingRegistration.value = String(handle || "");
    confirmationDevCode.value = String(devCode || "");
    confirmationLinkToken.value = String(linkToken || "").trim();
    confirmationCode.value = "";
    confirmationFieldError.value = "";
    confirmationResent.value = false;
  }

  return {
    mode,
    email,
    password,
    confirmPassword,
    otpCode,
    setupCode,
    showPassword,
    showConfirmPassword,
    emailTouched,
    passwordTouched,
    confirmPasswordTouched,
    otpCodeTouched,
    submitAttempted,
    rememberAccountOnDevice,
    emailNamedByLink,
    rememberedAccount,
    useRememberedAccount,
    authCapabilities,
    oauthProviders,
    oauthDefaultProvider,
    loading,
    otpRequestPending,
    registerConfirmationResendPending,
    registrationConfirmPending,
    errorMessage,
    infoMessage,
    signInPausedMinutes,
    oauthRetryProvider,
    pendingEmailConfirmationAddress,
    confirmationStep,
    pendingRegistration,
    confirmationCode,
    confirmationFieldError,
    confirmationDevCode,
    confirmationResent,
    confirmationLinkToken,
    signedInEmail,
    invitationToken,
    redirectingSignedIn,
    isLogin,
    isRegister,
    isForgot,
    isOtp,
    isEmailConfirmationPending,
    canUsePasswordLogin,
    canRegister,
    canRequestPasswordRecovery,
    canUseOtp,
    canUseOAuth,
    canResendEmailConfirmation,
    canEnterConfirmationCode,
    needsFirstAccountSetupCode,
    emailDelivery,
    recoveryLinkLogged,
    emailDeliveryNotice,
    watchesRegistration,
    showRememberedAccount,
    rememberedAccountDisplayName,
    rememberedAccountMaskedEmail,
    rememberedAccountSwitchLabel,
    authTitle,
    authSubtitle,
    submitLabel,
    allowedReturnToOrigins,
    requestedReturnTo,
    emailConfirmationMessage,
    resolveNormalizedEmail,
    applyRememberedAccountHint,
    applyRememberedAccountPreference,
    applyCapabilities,
    clearTransientMessages,
    switchMode,
    switchAccount,
    forgetRememberedAccount,
    enterEmailConfirmationPendingState
  };
}
