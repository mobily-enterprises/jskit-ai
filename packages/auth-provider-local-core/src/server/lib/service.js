import { normalizeAuthCapabilities } from "@jskit-ai/auth-core/shared/authCapabilities";
import { isDevAuthBootstrapEnabled } from "@jskit-ai/auth-core/server/devAuth";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { throwUnsupportedAuthOperation } from "@jskit-ai/auth-core/server/unsupportedOperation";
import { createLocalAccounts } from "./accounts.js";
import { PROVIDER_ID } from "./authPayloads.js";
import { createLocalDeliveries } from "./deliveries.js";
import { createLocalEmailChange } from "./emailChange.js";
import { confirmEveryRegistrationByLink, createLocalEmailConfirmation } from "./emailConfirmation.js";
import { createFirstAccountSetup } from "./firstAccountSetup.js";
import { PUBLISHED_IDENTITY_KEYS } from "./nativeSignIn.js";
import { createLocalOAuthFlows } from "./oauthFlows.js";
import { createLocalOneOffSessions } from "./oneOffSession.js";
import { createLocalPassSignIn, noPassIdentities } from "./passSignIn.js";
import { createLocalPasswordFlows } from "./passwordFlows.js";
import { normalizePasswordStrategy } from "./passwords.js";
import { createLocalSecondFactor } from "./secondFactor.js";
import { createLocalSecurityStatus } from "./securityStatus.js";
import { createLocalSessions } from "./sessions.js";
import { createLocalAccountDeletion } from "./accountDeletion.js";

// A staging or production server without AUTH_LOCAL_SECOND_FACTOR_KEY has no second factor: each operation is unsupported.
const NO_SECOND_FACTOR = Object.freeze({
  getSecondFactorStatus: () => throwUnsupportedAuthOperation("getSecondFactorStatus"),
  startSecondFactorSetup: () => throwUnsupportedAuthOperation("startSecondFactorSetup"),
  confirmSecondFactorSetup: () => throwUnsupportedAuthOperation("confirmSecondFactorSetup"),
  verifySecondFactor: () => throwUnsupportedAuthOperation("verifySecondFactor"),
  verifySecondFactorOf: () => throwUnsupportedAuthOperation("verifySecondFactorOf"),
  accountStateOf: () => throwUnsupportedAuthOperation("accountStateOf"),
  replaceSecondFactorRecoveryCodes: () => throwUnsupportedAuthOperation("replaceSecondFactorRecoveryCodes"),
  removeSecondFactor: () => throwUnsupportedAuthOperation("removeSecondFactor"),
  listSecondFactors: () => throwUnsupportedAuthOperation("listSecondFactors"),
  resetSecondFactor: () => throwUnsupportedAuthOperation("resetSecondFactor")
});

// Without AUTH_PASS_PUBLIC_KEY no pass signs anyone in.
const NO_PASS_SIGN_IN = Object.freeze({
  signInWithPass: () => throwUnsupportedAuthOperation("signInWithPass")
});

/** Calls a URL on the network, as Apple's token and revocation endpoints are called. */
function fetchFromNetwork(url, init) {
  return globalThis.fetch(url, init);
}

/**
 * The `auth.service` of local auth, from the collaborators its provider
 * resolved once.
 * @param {object} dependencies
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {import("../types.js").AuthLocalConfirmationMode} [dependencies.confirmationMode] The
 *   `auth.local.confirmation-mode`; by default every registration waits for its link.
 * @param {import("../types.js").AuthLocalConfirmationSender} dependencies.confirmationSender The
 *   `auth.local.confirmation-sender`, or one made by createLoggedConfirmationSender.
 * @param {import("../types.js").AuthLocalDeliveries} [dependencies.deliveries] Sends the password reset, new
 *   confirmation link, address confirmation and email change emails, and hands over the sign-in events, after their requests have answered;
 *   by default, its own, whose settled() nothing waits for. The provider passes the one its shutdown waits for.
 * @param {import("../types.js").AuthLocalEmailChangeSender} dependencies.emailChangeSender The
 *   `auth.local.email-change-sender`, or one made by createLoggedEmailChangeSender.
 * @param {import("../types.js").AuthLocalFirstAccountSetup} [dependencies.firstAccountSetup] The first
 *   account's setup code, already started by the provider; by default, one that starts on first use.
 * @param {import("@jskit-ai/auth-core/server/types").AuthInvitationContextResolver} dependencies.invitationContextResolver
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {import("../types.js").AuthLocalPassIdentity} [dependencies.passIdentity] The `auth.local.pass-identity`,
 *   which names the account a one-time pass signs in; by default none, so every pass is refused as unmapped.
 * @param {import("../types.js").AuthLocalPasswordStrategy} dependencies.passwordStrategy The
 *   `auth.local.password-strategy`, or scryptPasswordStrategy.
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} dependencies.profileProjector The
 *   `auth.profile.projector`, or noAppProfiles.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeHttpRateLimits} dependencies.rateLimits Where each email
 *   address's sign-in attempts, and each network address's confirmation code attempts, are counted: the `runtime.http.rate-limits` every server of the application shares, or
 *   kernel's createProcessRateLimits() for counts in this process alone.
 * @param {import("../types.js").AuthLocalRecoverySender} dependencies.recoverySender The
 *   `auth.local.recovery-sender`, or one made by createLoggedRecoverySender.
 * @param {import("../types.js").AuthLocalSecondFactorEvents} dependencies.secondFactorEvents The
 *   `auth.local.second-factor-events`, or one made by createLoggedSecondFactorEvents.
 * @param {Record<string, object>} [dependencies.identityKeySets] Keys in place of Apple's and Google's published
 *   ones, by provider, for tests.
 * @param {typeof fetch} [dependencies.appleFetch] How Apple's token and revocation endpoints are called; the network
 *   by default, a recording stand-in in tests.
 * @param {import("../types.js").AuthLocalSignInEvents} dependencies.signInEvents The `auth.local.sign-in-events`, or
 *   one made by createLoggedSignInEvents; it is given each event through `deliveries`.
 */
function createLocalAuthService({
  backend,
  config,
  confirmationMode = confirmEveryRegistrationByLink,
  confirmationSender,
  deliveries: givenDeliveries = null,
  emailChangeSender,
  firstAccountSetup: givenFirstAccountSetup = null,
  invitationContextResolver,
  logger,
  passIdentity = noPassIdentities,
  passwordStrategy,
  profileProjector,
  rateLimits,
  recoverySender,
  secondFactorEvents,
  signInEvents,
  identityKeySets = PUBLISHED_IDENTITY_KEYS,
  appleFetch = fetchFromNetwork
}) {
  const passwords = normalizePasswordStrategy(passwordStrategy);
  const firstAccountSetup = givenFirstAccountSetup ?? createFirstAccountSetup({ backend, config, logger });
  const deliveries = givenDeliveries ?? createLocalDeliveries({ logger });
  const oauthProvidersById = new Map(config.oauthProviders.map((provider) => [provider.id, provider]));
  const { oauthEnabled, recoveryEnabled } = config;
  const appProfileProjection = profileProjector !== noAppProfiles;
  const capabilities = normalizeAuthCapabilities({
    provider: {
      id: PROVIDER_ID,
      label: "Local"
    },
    features: {
      password: {
        login: true,
        register: true,
        // Off with AUTH_LOCAL_SELF_REGISTRATION=false: an account registers by invitation, or as the first one.
        selfRegister: config.selfRegistration,
        change: true,
        methodToggle: false
      },
      passwordRecovery: {
        request: recoveryEnabled,
        complete: recoveryEnabled,
        delivery: config.recoveryDelivery
      },
      otp: {
        login: false
      },
      oauthLogin: {
        enabled: oauthEnabled,
        providers: config.oauthProviders.map(({ id, label }) => ({ id, label }))
      },
      emailConfirmation: config.emailConfirmation,
      emailConfirmationCode: config.emailConfirmation,
      // Off in staging and production without an auth.local.email-change-sender, which sends the links.
      emailChange: config.emailChangeDelivery !== "off",
      // A signed-in account whose address was never proved asks for a link to it, through the confirmation sender.
      addressConfirmation: true,
      // How its emails reach people as APP_ENV sends them: "email", "staging-redirect" (STAGING_EMAIL_TO) or "log".
      emailDelivery: config.emailDelivery,
      profileUpdate: true,
      providerLinking: {
        start: oauthEnabled,
        unlink: oauthEnabled
      },
      securityStatus: true,
      signOutOtherSessions: true,
      appProfileProjection,
      devLoginAs: isDevAuthBootstrapEnabled(config.devAuth),
      secondFactor: Boolean(config.secondFactorKey)
    }
  });
  // While the app has no account, its first one may register, and on a staging or production server that asks for the setup code.
  const capabilitiesForFirstAccount = normalizeAuthCapabilities({
    ...capabilities,
    features: { ...capabilities.features, password: { ...capabilities.features.password, selfRegister: true } }
  });
  const capabilitiesWaitingForFirstAccount = normalizeAuthCapabilities({
    ...capabilitiesForFirstAccount,
    features: { ...capabilitiesForFirstAccount.features, firstAccountSetupCode: true }
  });

  const sessions = createLocalSessions({ appProfileProjection, backend, config, deliveries, profileProjector, signInEvents });
  const oneOffSessions = createLocalOneOffSessions({ backend, sessions });
  const emailConfirmation = createLocalEmailConfirmation({
    backend,
    config,
    confirmationMode,
    confirmationSender,
    deliveries,
    firstAccountSetup,
    invitationContextResolver,
    logger,
    passwords,
    profileProjector,
    rateLimits,
    sessions
  });
  const accounts = createLocalAccounts({
    appProfileProjection,
    backend,
    config,
    emailConfirmation,
    firstAccountSetup,
    invitationContextResolver,
    passwords,
    profileProjector,
    rateLimits,
    sessions
  });
  const passwordFlows = createLocalPasswordFlows({
    backend,
    config,
    deliveries,
    passwords,
    profileProjector,
    recoverySender,
    sessions
  });
  const emailChange = createLocalEmailChange({
    backend,
    config,
    confirmationSender,
    deliveries,
    emailChangeSender,
    passwords,
    profileProjector,
    sessions
  });
  const securityStatus = createLocalSecurityStatus({ backend, config, oauthProvidersById, sessions });
  const oauthFlows = createLocalOAuthFlows({
    backend,
    config,
    firstAccountSetup,
    invitationContextResolver,
    logger,
    oauthProvidersById,
    profileProjector,
    securityStatus,
    sessions,
    identityKeySets
  });

  const accountDeletion = createLocalAccountDeletion({
    backend,
    config,
    passwords,
    sessions,
    oauthProvidersById,
    fetchImpl: appleFetch,
    now: () => Date.now()
  });

  const secondFactor = config.secondFactorKey
    ? createLocalSecondFactor({ backend, config, logger, secondFactorEvents, sessions })
    : NO_SECOND_FACTOR;

  const passSignIn = config.passSignIn
    ? createLocalPassSignIn({ backend, config, passIdentity, profileProjector, sessions })
    : NO_PASS_SIGN_IN;

  // Answers what this server knows now: while it knows of no account, it checks again for the next answer, as
  // another server sharing the backend may have created the first one.
  function getCapabilities() {
    firstAccountSetup.checkForAccount();
    if (firstAccountSetup.isWaiting()) {
      return capabilitiesWaitingForFirstAccount;
    }
    return firstAccountSetup.isOwnerless() ? capabilitiesForFirstAccount : capabilities;
  }

  function resendRegisterConfirmation(input) {
    if (!config.emailConfirmation) {
      return throwUnsupportedAuthOperation("resendRegisterConfirmation");
    }
    return emailConfirmation.resend(input);
  }

  function confirmRegistration(input, request = null) {
    if (!config.emailConfirmation) {
      return throwUnsupportedAuthOperation("confirmRegistration");
    }
    return emailConfirmation.confirm(input, request);
  }

  function getRegistrationStatus(input) {
    if (!config.emailConfirmation) {
      return throwUnsupportedAuthOperation("getRegistrationStatus");
    }
    return emailConfirmation.status(input);
  }

  function inspectRegistrationConfirmation(input) {
    if (!config.emailConfirmation) {
      return throwUnsupportedAuthOperation("inspectRegistrationConfirmation");
    }
    return emailConfirmation.inspect(input);
  }

  function requestOtpLogin() {
    return throwUnsupportedAuthOperation("requestOtpLogin");
  }

  function verifyOtpLogin() {
    return throwUnsupportedAuthOperation("verifyOtpLogin");
  }

  function setPasswordSignInEnabled() {
    return throwUnsupportedAuthOperation("setPasswordSignInEnabled");
  }

  return Object.freeze({
    getCapabilities,
    isDevAuthBootstrapEnabled: accounts.isDevAuthBootstrapEnabled,
    devLoginAs: accounts.devLoginAs,
    authenticateRequest: sessions.authenticateRequest,
    hasAccessTokenCookie: sessions.hasAccessTokenCookie,
    hasSessionCookie: sessions.hasSessionCookie,
    writeSessionCookies: sessions.writeSessionCookies,
    clearSessionCookies: sessions.clearSessionCookies,
    refreshAppSession: sessions.refreshAppSession,
    revokeAppSession: sessions.revokeAppSession,
    startFrameSession: sessions.startFrameSession,
    register: accounts.register,
    resendRegisterConfirmation,
    confirmRegistration,
    getRegistrationStatus,
    inspectRegistrationConfirmation,
    login: accounts.login,
    signInWithPass: passSignIn.signInWithPass,
    oneOffSession: oneOffSessions.oneOffSession,
    requestOtpLogin,
    verifyOtpLogin,
    writeOAuthStartCookies: oauthFlows.writeOAuthStartCookies,
    clearOAuthStartCookies: oauthFlows.clearOAuthStartCookies,
    oauthStart: oauthFlows.oauthStart,
    oauthComplete: oauthFlows.oauthComplete,
    nativeSignInNonce: oauthFlows.nativeSignInNonce,
    nativeSignIn: oauthFlows.nativeSignIn,
    appleNotification: oauthFlows.appleNotification,
    requestPasswordReset: passwordFlows.requestPasswordReset,
    completePasswordRecovery: passwordFlows.completePasswordRecovery,
    resetPassword: passwordFlows.resetPassword,
    changePassword: passwordFlows.changePassword,
    updateDisplayName: accounts.updateDisplayName,
    requestEmailChange: emailChange.requestEmailChange,
    requestEmailChangeForUser: emailChange.requestEmailChangeForUser,
    confirmEmailChange: emailChange.confirmEmailChange,
    requestAddressConfirmation: emailChange.requestAddressConfirmation,
    getSecurityStatus: securityStatus.getSecurityStatus,
    // readable-check: allow setter-seam - not a slot: setPasswordSignInEnabled is an auth.service operation
    setPasswordSignInEnabled,
    startProviderLink: oauthFlows.startProviderLink,
    unlinkProvider: oauthFlows.unlinkProvider,
    deleteAccount: accountDeletion.deleteAccount,
    signOutOtherSessions: sessions.signOutOtherSessions,
    logout: sessions.logout,
    getSecondFactorStatus: secondFactor.getSecondFactorStatus,
    startSecondFactorSetup: secondFactor.startSecondFactorSetup,
    confirmSecondFactorSetup: secondFactor.confirmSecondFactorSetup,
    verifySecondFactor: secondFactor.verifySecondFactor,
    verifySecondFactorOf: secondFactor.verifySecondFactorOf,
    accountStateOf: secondFactor.accountStateOf,
    replaceSecondFactorRecoveryCodes: secondFactor.replaceSecondFactorRecoveryCodes,
    removeSecondFactor: secondFactor.removeSecondFactor,
    listSecondFactors: secondFactor.listSecondFactors,
    resetSecondFactor: secondFactor.resetSecondFactor
  });
}

export { createLocalAuthService };
