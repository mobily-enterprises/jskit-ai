// The values auth-web's client hands out and receives across files, for its own modules and for the packages that use
// the `client.auth` capability.

/**
 * The session as the guard runtime knows it.
 * @typedef {object} AuthGuardState
 * @property {boolean} authenticated
 * @property {string} username
 * @property {string} email
 * @property {readonly string[]} permissions
 * @property {string} oauthDefaultProvider
 * @property {readonly { id: string, label: string }[]} oauthProviders
 * @property {ReturnType<typeof import("@jskit-ai/auth-core/shared/authCapabilities").normalizeAuthCapabilities>} authCapabilities
 */

/**
 * Reads and follows the session: `createAuthGuardRuntime()`, or `NO_AUTH_GUARD_RUNTIME` in an application without auth's
 * provider.
 * @typedef {object} AuthGuardRuntime
 * @property {() => void} dispose
 * @property {(options?: { sessionPath?: string, loginRoute?: string }) => Promise<AuthGuardState>} initialize
 * @property {(options?: { sessionPath?: string }) => Promise<AuthGuardState>} refresh
 * @property {() => AuthGuardState} getState
 * @property {(listener: (state: AuthGuardState) => void) => () => void} subscribe
 */

/**
 * The leading icons an app gives `DefaultLoginView` and `DefaultResetPasswordView` (`fieldIcons`), each an icon alias
 * such as "$person", or "" for none; a field left out keeps JSKIT's.
 * @typedef {object} AuthFieldIcons
 * @property {string} [email] The email address (JSKIT's: "$mail").
 * @property {string} [password] The password, the new password and the registration's password ("$lock").
 * @property {string} [confirmPassword] The password typed again ("$lock").
 * @property {string} [otpCode] The one-time code ("$key").
 * @property {string} [confirmationCode] The code from the email that confirms a new account's address ("$key").
 * @property {string} [setupCode] The first account's setup code ("$key").
 */

/**
 * The part of shell-web's placement runtime the guard writes the session into.
 * @typedef {object} AuthPlacementRuntime
 * @property {() => Record<string, any>} getContext
 * @property {(patch: Record<string, any>, options?: { source?: string }) => void} setContext
 */

/**
 * The part of the application's socket the guard listens on.
 * @typedef {object} AuthRealtimeSocket
 * @property {(eventName: string, listener: () => void) => void} on
 * @property {(eventName: string, listener: () => void) => void} off
 */

/**
 * The part of the optional `client.realtime` capability auth-web uses, or `NO_AUTH_REALTIME` in an application without
 * it.
 * @typedef {object} AuthRealtime
 * @property {AuthRealtimeSocket} socket
 * @property {(prepare: () => unknown) => () => void} setBeforeReconnect Sets the step recovery runs before reconnecting; returns the function that removes it.
 * @property {(provide: () => object | Promise<object>) => () => void} setHandshakeAuth Sets what each handshake sends
 *   as its auth (a ticket inside an app); returns the function that removes it.
 */

/**
 * The part of the `client.shell` capability auth-web uses.
 * @typedef {object} AuthShell
 * @property {AuthPlacementRuntime} placement
 * @property {{ refresh: (reason: string) => unknown }} bootstrap
 */

/**
 * Opens a provider's sign-in page: in this page, in a window of its own from a framed page, or in a mobile application's
 * browser.
 * @typedef {object} AuthOAuthLaunchClient
 * @property {(request: { url: string }) => Promise<unknown>} open
 * @property {() => string} [takeAttempt] Inside an app: the key of the sign-in it started, once.
 * @property {(provider: string) => Promise<boolean>} [signInNatively] Signs in from the phone's own Apple or Google
 *   sheet; false when this provider does not sign in that way here.
 * @property {(provider: string) => Promise<string>} reauthorizeNatively A fresh authorization code from the phone's own
 *   sheet, as deleting an account linked to Apple asks; "" on the web and where the sheet is not installed.
 */

/**
 * The part of the optional `client.mobile` capability auth-web uses.
 * @typedef {object} AuthMobile
 * @property {AuthOAuthLaunchClient} [oauthLaunch] Present when the application signs in through its own browser.
 * @property {{ native: boolean }} appShell Whether the page runs inside a native app.
 * @property {<T>(name: string) => T | null} nativePlugin A device plugin the app installed, by its native name.
 * @property {{ appId: string, auth: { biometricUnlock: boolean } }} config The app's config.mobile.
 */

/**
 * The part of shell-web's error runtime that tells the user about a sign-in.
 * @typedef {object} AuthErrorRuntime
 * @property {(event: { source: string, message: string, severity: string, channel: string, dedupeKey: string, dedupeWindowMs: number }) => unknown} report
 */

/**
 * The request a callback completes with: `authHttpRequest()`, or the sign-in view's own.
 * @typedef {(path: string, options: { method?: string, body?: unknown }) => Promise<any>} AuthRequest
 */

/**
 * A second-factor proof: a code from the authenticator app, or one of the recovery codes.
 * @typedef {{ code: string } | { recoveryCode: string }} SecondFactorProof
 */

/**
 * The signed-in account's second factor, and when this session last proved it (ISO times, or null).
 * @typedef {object} SecondFactorStatus
 * @property {boolean} enrolled
 * @property {string | null} enrolledAt
 * @property {number} recoveryCodesLeft
 * @property {string | null} verifiedAt
 */

/**
 * An authenticator being set up: its secret in base32, shown once, and the otpauth address its QR code carries.
 * @typedef {object} SecondFactorSetup
 * @property {string} secret
 * @property {string} otpauthUrl
 * @property {string} issuer
 * @property {string} accountName
 */

/**
 * New recovery codes, shown once, and when the proof that made them was given.
 * @typedef {object} SecondFactorRecoveryCodes
 * @property {string[]} recoveryCodes
 * @property {string} verifiedAt
 */

/** @typedef {ReturnType<typeof import("./composables/useSecondFactorStepUp.js").useSecondFactorStepUp>} SecondFactorStepUp */

/** @typedef {ReturnType<typeof import("./composables/loginView/useLoginViewState.js").useLoginViewState>} LoginViewState */

/** @typedef {ReturnType<typeof import("./composables/loginView/useLoginViewValidation.js").useLoginViewValidation>} LoginViewValidation */

/** @typedef {ReturnType<typeof import("./runtime/authClient.js").createAuthClient>} AuthClient */

export {};
