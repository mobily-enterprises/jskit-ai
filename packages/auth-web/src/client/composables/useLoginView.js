import { onMounted, watch } from "vue";
import { useQueryClient } from "@tanstack/vue-query";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { useWebPlacementContext } from "@jskit-ai/shell-web/client/placement";
import { useAuthGuardRuntime, useAuthOAuthLaunchClient } from "../runtime/inject.js";
import { useLoginViewState } from "./loginView/useLoginViewState.js";
import { useLoginViewValidation } from "./loginView/useLoginViewValidation.js";
import { useLoginViewActions } from "./loginView/useLoginViewActions.js";
import { useSessionRecheckOnShow } from "./loginView/useSessionRecheckOnShow.js";
import { useRegistrationStatusPoll } from "./loginView/useRegistrationStatusPoll.js";
import { useTabChannel } from "./loginView/useTabChannel.js";
import { performSignOutRequest } from "../runtime/useSignOut.js";

// This browser's sign-in pages tell each other about confirmation links: one opened in a new tab is confirmed by the
// tab still waiting with the password just chosen.
const REGISTRATION_CHANNEL = "jskit.auth-web.registration";

/**
 * Everything the sign-in page does, without its look: the modes (sign in, register, forgot password, one-time code,
 * confirm your email), the fields and their errors, the provider buttons, the remembered account, invitations, the
 * returnTo landing and the session check on mount and on return to the page. Confirming an email asks a person signing
 * up only for the emailed code; a waiting tab moves on once the email is confirmed elsewhere. `DefaultLoginView` renders it in
 * Material 3; an app with its own design system renders it in its own (`@jskit-ai/auth-web/client/composables/useLoginView`).
 * Call it in a component's setup. A refusal sets `errorMessage` and is also reported to the shell's error runtime.
 * @param {{ fallbackReturnTo?: string }} [options] where a sign-in lands without a usable returnTo; by default the root
 *   of the app's default surface
 */
function useLoginView({ fallbackReturnTo = "" } = {}) {
  const { context: placementContext } = useWebPlacementContext();
  const queryClient = useQueryClient();
  const errorRuntime = useShellWebErrorRuntime();
  const authGuardRuntime = useAuthGuardRuntime();

  const state = useLoginViewState({
    placementContext,
    fallbackReturnTo,
    signedIn: authGuardRuntime.getState()?.authenticated === true
  });
  const validation = useLoginViewValidation({ state });
  // The channel's messages go to the actions, made next, which post on it.
  const otherTabs = useTabChannel(REGISTRATION_CHANNEL, (message) => actions.handleConfirmationMessage(message));
  const actions = useLoginViewActions({
    state,
    validation,
    queryClient,
    errorRuntime,
    oauthLaunchClient: useAuthOAuthLaunchClient(),
    signOut: () => performSignOutRequest({ authGuardRuntime }),
    postToOtherTabs: otherTabs.post
  });

  onMounted(actions.initializeOnMounted);
  useSessionRecheckOnShow(actions.recheckOnShow);
  useRegistrationStatusPoll(actions.checkRegistrationStatus, state.watchesRegistration);
  // The code's eighth character, or a whole link pasted, confirms at once.
  watch(state.confirmationCode, actions.confirmTypedCode);

  return {
    authTitle: state.authTitle,
    authSubtitle: state.authSubtitle,
    isForgot: state.isForgot,
    isOtp: state.isOtp,
    isLogin: state.isLogin,
    isRegister: state.isRegister,
    isEmailConfirmationPending: state.isEmailConfirmationPending,
    redirectingSignedIn: state.redirectingSignedIn,
    canUsePasswordLogin: state.canUsePasswordLogin,
    canRegister: state.canRegister,
    canRequestPasswordRecovery: state.canRequestPasswordRecovery,
    canUseOtp: state.canUseOtp,
    canUseOAuth: state.canUseOAuth,
    canResendEmailConfirmation: state.canResendEmailConfirmation,
    canEnterConfirmationCode: state.canEnterConfirmationCode,
    needsFirstAccountSetupCode: state.needsFirstAccountSetupCode,
    // Where the forgot password screen's email goes when not to the address entered: "" or the sentence that says so
    // (no email sent here and the link in the app's server log, or the staging test inbox).
    emailDeliveryNotice: state.emailDeliveryNotice,
    setupCode: state.setupCode,
    // The confirm-your-email mode: its step (code, inbox, expired, confirmed, checking, password, other-account,
    // same-account, link-used, link-expired, link-resent), its one sentence (also `authSubtitle`), the email it is
    // about, the code field, the refusal under the code or password field, and in development the emailed code.
    confirmationStep: state.confirmationStep,
    emailConfirmationMessage: state.emailConfirmationMessage,
    pendingEmailConfirmationAddress: state.pendingEmailConfirmationAddress,
    signedInEmail: state.signedInEmail,
    confirmationCode: state.confirmationCode,
    confirmationFieldError: state.confirmationFieldError,
    confirmationDevCode: state.confirmationDevCode,
    registrationConfirmPending: state.registrationConfirmPending,
    confirmRegistration: actions.confirmRegistration,
    startWithDifferentEmail: actions.startWithDifferentEmail,
    continueAfterConfirmation: actions.continueAfterConfirmation,
    confirmOtherAccount: actions.confirmOtherAccount,
    stayAsCurrentAccount: actions.stayAsCurrentAccount,
    showRememberedAccount: state.showRememberedAccount,
    switchMode: state.switchMode,
    submitAuth: actions.submitAuth,
    rememberedAccountDisplayName: state.rememberedAccountDisplayName,
    rememberedAccountMaskedEmail: state.rememberedAccountMaskedEmail,
    rememberedAccountSwitchLabel: state.rememberedAccountSwitchLabel,
    switchAccount: state.switchAccount,
    forgetRememberedAccount: state.forgetRememberedAccount,
    email: state.email,
    emailErrorMessages: validation.emailErrorMessages,
    emailTouched: state.emailTouched,
    password: state.password,
    showPassword: state.showPassword,
    passwordErrorMessages: validation.passwordErrorMessages,
    passwordTouched: state.passwordTouched,
    confirmPassword: state.confirmPassword,
    showConfirmPassword: state.showConfirmPassword,
    confirmPasswordErrorMessages: validation.confirmPasswordErrorMessages,
    confirmPasswordTouched: state.confirmPasswordTouched,
    otpCode: state.otpCode,
    otpCodeErrorMessages: validation.otpCodeErrorMessages,
    otpCodeTouched: state.otpCodeTouched,
    rememberAccountOnDevice: state.rememberAccountOnDevice,
    otpRequestPending: state.otpRequestPending,
    registerConfirmationResendPending: state.registerConfirmationResendPending,
    requestOtpCode: actions.requestOtpCode,
    resendRegisterConfirmationEmail: actions.resendRegisterConfirmationEmail,
    oauthProviders: state.oauthProviders,
    loading: state.loading,
    // The provider's Material Symbols alias ("$google"), for DefaultLoginView's buttons; an app's own view picks its
    // own icon from `provider.id`.
    oauthProviderIcon: actions.oauthProviderIcon,
    startOAuthSignIn: actions.startOAuthSignIn,
    oauthProviderButtonLabel: actions.oauthProviderButtonLabel,
    errorMessage: state.errorMessage,
    infoMessage: state.infoMessage,
    signInPausedMinutes: state.signInPausedMinutes,
    oauthRetryProvider: state.oauthRetryProvider,
    canSubmit: validation.canSubmit,
    submitLabel: state.submitLabel
  };
}

export { useLoginView };
