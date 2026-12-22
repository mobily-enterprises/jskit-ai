// The types of the auth capabilities, for features that require them.

/** @typedef {ReturnType<typeof import("./authAccess.js").createAuthAccess>} AuthAccess */
/** @typedef {ReturnType<typeof import("./authExtensions.js").createAuthExtensions>} AuthExtensions */
/** @typedef {ReturnType<typeof import("./authPolicy.js").createAuthPolicy>} AuthPolicy */

/** @typedef {ReturnType<typeof import("../shared/authCapabilities.js").normalizeAuthCapabilities>} AuthCapabilities */
/** @typedef {NonNullable<ReturnType<typeof import("./authActor.js").normalizeAuthActor>>} AuthActor */

/**
 * What authenticateRequest() answers for a request.
 * @typedef {object} AuthRequestResult
 * @property {boolean} authenticated
 * @property {AuthActor} [actor] The signed-in actor, when authenticated.
 * @property {object | null} [session] The session to write with writeSessionCookies(), or null.
 * @property {boolean} [clearSession] True when the request's session cookies should be cleared.
 * @property {boolean} [transientFailure] True when authentication could not be decided at this time.
 * @property {string} [secondFactorAt] When the request's session last proved its second factor, as ISO text, or ""
 *   when it has not; the auth policy compares it with a route's `secondFactor`.
 * @property {AuthSessionSignIn} [signIn] How the request's session was signed in; the auth policy sets it as
 *   `request.sessionSignIn`. A provider that keeps none (OIDC, Supabase) leaves it out.
 * @property {AuthCredentialsChangedAt} [credentialsChangedAt] When the account's password and email last changed; the
 *   auth policy sets it as `request.credentialsChangedAt`. A provider that keeps neither leaves it out.
 * @property {boolean} [refreshRequired] True when the session must be refreshed first, which a caller
 *   that asked for no refresh (`refreshSession: false`), such as a realtime socket, cannot do.
 * @property {"cookies" | "bearer" | "app" | "link"} [credentials] What signed the request in: "bearer" when a service
 *   key's Authorization header did, on a route that declares `credentials: "bearer"`; "app" when an app's access token
 *   did, on an app's request (`x-jskit-client: app` from an allowed app origin); "link" when a signed link's session
 *   did (`request.linkedSession`, `{ sessionId, userId }`); "cookies" otherwise. The auth policy treats an answer that
 *   does not match the request's credentials as signed out.
 * @property {string} [sessionId] The signed-in session's id, which the auth policy sets as `request.authSessionId` and
 *   binds signed links to. A provider that names none leaves it out, and signs no links.
 * @property {{ userId: string, name: string, keyId?: string, kind?: "service-key" | "user-key" }} [via] The key a bearer
 *   request acts through: its user's id and display name, the key's own id ("" when the provider names none) and its
 *   kind ("service-key" unless the provider says otherwise), while `actor` is the user it acts as. A user key's `actor`
 *   is its own user.
 * @property {{ status: 400 | 401 | 403, code: string, message: string }} [refusal] Why a bearer request is refused, in
 *   words its caller is answered with.
 */

/**
 * How a session was signed in, kept from its sign-in and never changed by later requests: when (`at`, ISO text: the
 * session's creation, which a refresh never renews), from where (`ip`, the sign-in request's `request.ip`, and
 * `userAgent`, its `User-Agent`, at most 512 characters) and why (`purpose`: `normal` for an ordinary sign-in,
 * `dev-auth` for a development one, or another the provider gives). Each is "" when unknown: a session signed in
 * before its provider kept them, or by a sign-in without a request, has `ip` and `userAgent` "". An action that asks
 * where its session was signed in from refuses one whose `ip` or `userAgent` is "", so its person signs in again.
 * @typedef {object} AuthSessionSignIn
 * @property {string} at
 * @property {string} ip
 * @property {string} userAgent
 * @property {string} purpose
 */

/**
 * When an account's credentials last changed, as ISO text: `password` (a reset or a change) and `email` (a change
 * to a confirmed address), each "" when it has not since its provider kept it. Registering, and confirming a new
 * account's email, set neither.
 * @typedef {object} AuthCredentialsChangedAt
 * @property {string} password
 * @property {string} email
 */

/**
 * The `auth.profile.projector` capability: the application's profiles of the
 * identities that sign in. An auth provider without one uses noAppProfiles
 * (`@jskit-ai/auth-core/server/noAppProfiles`), which keeps none.
 * @typedef {object} AuthProfileProjector
 * @property {(profile: object, options?: { onlyWhenChanged?: boolean }) => Promise<object | null>} syncIdentityProfile
 *   Creates or updates the application's profile of a signed-in identity and answers it,
 *   or null when the application keeps no profiles. The profile a provider passes carries `emailVerified`
 *   (boolean) when the provider knows whether the person confirmed the address; the projector stores it, keeps the
 *   stored one when it is left out, and counts a change of it as a change. Providers synchronize in full at sign-in and
 *   at each session refresh; an ordinary request passes `onlyWhenChanged`, which answers an
 *   existing profile that already matches the identity after one read and synchronizes only a
 *   missing or changed one.
 * @property {(identity: object, options?: object) => Promise<object | null>} findByIdentity
 *   Answers the existing profile without synchronizing it, or null when there is none.
 */

/**
 * The invitation context resolver an application registers on
 * `auth.extensions`; an auth provider reads it once with
 * resolveInvitationContextResolver(), which answers invitationAsGiven when none
 * is registered. It throws for an invitation the registration cannot use
 * (unknown, no longer pending, or sent to another email), and the context it
 * answers becomes the provider's profile options' `invitation`. The context's
 * `email`, when given, is the address the invitation was sent to, and its
 * `expiresAt` when the invitation stops working: local auth registers a person
 * whose email the invitation names, before then, without confirming the email.
 * @typedef {object} AuthInvitationContextResolver
 * @property {string} resolverId
 * @property {(invitation: { token: string, source: string, email: string }) => Promise<object>} resolveInvitationContext
 */

/**
 * What a realtime server asks of the auth service, when it asks anything.
 * @typedef {object} AuthRealtimePolicy
 * @property {boolean} [requireAuthentication] Refuses sockets that are not signed in.
 * @property {(input: { actor: AuthActor | null, event: { name: string, payload: any } }) => boolean | Promise<boolean>} [authorizeEvent]
 *   Answers true when the actor may receive the event.
 * @property {(request: object, close: () => void) => () => void} [holdSocket] Holds a signed-in socket, given its
 *   handshake request, and calls close the moment that login ends (signed out, revoked, expired or its person
 *   removed); answers the release realtime calls when the socket disconnects. A service that holds sockets has each
 *   one authenticated at its handshake and every 30 seconds instead of before every event it receives.
 */

/**
 * A proof of the second factor: an authenticator's current code, or one of
 * the recovery codes; exactly one of the two.
 * @typedef {{ code?: string, recoveryCode?: string }} AuthSecondFactorProof
 */

/**
 * The signed-in person's second factor: whether an authenticator is set up and
 * since when, how many recovery codes are left, and when the request's session
 * last proved it (null when it has not).
 * @typedef {object} AuthSecondFactorStatus
 * @property {boolean} enrolled
 * @property {string | null} enrolledAt
 * @property {number} recoveryCodesLeft
 * @property {string | null} verifiedAt
 */

/**
 * A proof the provider accepted: when, by which kind of code, and how many
 * recovery codes are left.
 * @typedef {object} AuthSecondFactorVerification
 * @property {string} verifiedAt
 * @property {"code" | "recoveryCode"} method
 * @property {number} recoveryCodesLeft
 */

/**
 * New recovery codes, shown once, and when the session proved its second
 * factor to get them.
 * @typedef {{ recoveryCodes: string[], verifiedAt: string }} AuthSecondFactorRecoveryCodes
 */

/**
 * A started authenticator setup: its secret in base32, shown once, and the
 * otpauth:// address an authenticator app reads from a QR code.
 * @typedef {object} AuthSecondFactorSetup
 * @property {string} secret
 * @property {string} otpauthUrl
 * @property {string} issuer
 * @property {string} accountName
 */

/**
 * What logout() answers: the provider signed the session out, and whether the
 * caller should clear the request's session cookies.
 * @typedef {object} AuthLogoutResult
 * @property {boolean} ok
 * @property {boolean} clearSession
 */

/**
 * The `auth.service` capability: the installed auth provider's operations,
 * after every auth service decorator. Every provider implements every
 * operation without brackets. The ones named in AUTH_OPERATION_FEATURES
 * (`@jskit-ai/auth-core/shared/authCapabilities`) depend on a feature of
 * getCapabilities(): when the feature is off, the operation throws
 * AUTH_OPERATION_UNSUPPORTED. An optional operation (in brackets) is one some
 * provider lacks.
 * @typedef {object} AuthService
 * @property {() => AuthCapabilities} getCapabilities
 * @property {(request: object, options?: { syncProfile?: boolean, refreshSession?: boolean }) => Promise<AuthRequestResult>} authenticateRequest
 * @property {(request: object) => boolean} hasAccessTokenCookie
 * @property {(request: object) => boolean} hasSessionCookie
 * @property {(reply: object, session: object) => void} writeSessionCookies
 * @property {(reply: object) => void} clearSessionCookies
 * @property {(refreshToken: string, request?: object | null) => Promise<{ accessToken: string, refreshToken: string, expiresIn: number }>} [refreshAppSession]
 *   An app's new tokens for its refresh token, which rotates; a spent token presented again revokes its session. A
 *   provider without app sessions has none, and an app's refresh is refused.
 * @property {(request: object) => Promise<{ session: object }>} [startFrameSession] A frame's own session, for a
 *   signed link's request (`request.authCredentials === "link"`), no longer than the session that asked for the link;
 *   its caller writes it with writeSessionCookies(). Refused when the request did not come by a signed link.
 * @property {(request: object, input: { password?: string, appleAuthorizationCode?: string }, hooks?: { beforeDelete?: (account: { userId: string, email: string }) => Promise<unknown> }) => Promise<{ ok: true, session: null }>} [deleteAccount]
 *   Deletes the signed-in person's own account once they prove it is them (the password, or a recent sign-in; an
 *   account linked to Apple also a fresh Apple authorization code, which revokes it at Apple). `beforeDelete` runs after
 *   the proof and before the account goes, for the application's own records.
 * @property {(refreshToken: string) => Promise<{ ok: true }>} [revokeAppSession] Ends the app session the refresh
 *   token belongs to.
 * @property {(request: object) => Promise<AuthLogoutResult>} logout
 * @property {() => boolean} isDevAuthBootstrapEnabled
 * @property {(input: object, request?: object | null) => Promise<object>} register The request, when there is one,
 *   is the one the person registers from, as for login.
 * @property {(input: object) => Promise<object>} resendRegisterConfirmation
 * @property {(input: { token: string, password: string } | { email: string, pendingRegistration: string, code: string }, request?: object | null) => Promise<object>} confirmRegistration
 *   Creates the account a registration waited to create until its email was confirmed, and signs the person in: from
 *   its link's code (`token`) and the password it registered with, or from the 8-character code its email carries (`code`,
 *   spaces ignored) with its email and the pending-registration handle the register answer gave the browser that
 *   registered (`pendingRegistration`).
 * @property {(input: { email: string, pendingRegistration: string }) => Promise<{ ok: true, status: "pending" | "confirmed" | "expired" }>} getRegistrationStatus
 *   Whether the registration the handle's browser made is still waiting, was confirmed, or neither ("expired"); any
 *   other handle, or the handle with another email, reads as expired, so it tells nothing about other emails.
 * @property {(input: { token: string }) => Promise<{ ok: true, status: "pending" | "used" | "expired", email?: string }>} inspectRegistrationConfirmation
 *   What a confirmation link's code is for, before it is used: whether a registration still waits for it, its email
 *   got its account after it was sent ("used"), or neither ("expired"), with the email it was sent to, which its holder
 *   already has; an unknown code answers no email.
 * @property {(input: object, request?: object | null) => Promise<object>} login The request the person signs in
 *   from, when there is one (an internal call has none): a provider may keep where its session was signed in from.
 * @property {(input: object) => Promise<object>} requestOtpLogin
 * @property {(input: object) => Promise<object>} verifyOtpLogin
 * @property {(input: object, request: object | null) => Promise<object>} oauthStart
 * @property {(input: object, request: object | null) => Promise<object>} oauthComplete
 * @property {(input: object) => Promise<object>} requestPasswordReset
 * @property {(input: object, request?: object | null) => Promise<object>} completePasswordRecovery
 * @property {(input: object, request: object | null) => Promise<object>} resetPassword
 * @property {(request: object, input: object) => Promise<object>} changePassword
 * @property {(request: object, input: object) => Promise<object>} updateDisplayName
 * @property {(request: object, input: { email: string, password: string }) => Promise<{ ok: true, email: string }>}
 *   requestEmailChange The signed-in person's change of their own email, with their password: a link goes to the new
 *   address, and the email changes when it is used.
 * @property {(input: { userId: string, email: string }) => Promise<{ ok: true, email: string }>} requestEmailChangeForUser
 *   The application's change of the email of an account it chose (a provider user id), which decides who may: a link
 *   goes to the new address, and the email changes when it is used.
 * @property {(input: { token: string }) => Promise<{ ok: true, email: string, confirmed?: true }>} confirmEmailChange
 *   Uses the link sent to the new address: the account's email becomes it. A link requestAddressConfirmation sent
 *   confirms the account's current address instead, and answers `confirmed: true`.
 * @property {(request: object) => Promise<{ ok: true, email: string, confirmationUrl?: string }>} [requestAddressConfirmation]
 *   The signed-in person asks for a link that confirms their account's current address, for an account that never
 *   proved it; confirmEmailChange uses the link and answers `confirmed: true`. A provider offering it says so in
 *   `features.addressConfirmation`. `confirmationUrl` is answered only in development and test, where registration's
 *   confirmation answers its link too.
 * @property {(request: object) => Promise<object>} getSecurityStatus
 * @property {(request: object, input: object) => Promise<object>} setPasswordSignInEnabled
 * @property {(request: object, input: object) => Promise<object>} startProviderLink
 * @property {(request: object, input: object) => Promise<object>} unlinkProvider
 * @property {(request: object) => Promise<object>} signOutOtherSessions
 * @property {(input: object, request: object | null) => Promise<object>} devLoginAs
 * @property {(request: object) => Promise<AuthSecondFactorStatus>} getSecondFactorStatus
 * @property {(request: object) => Promise<AuthSecondFactorSetup>} startSecondFactorSetup Starts setting up an
 *   authenticator for the signed-in person, replacing a setup they have not confirmed.
 * @property {(request: object, input: { code: string }) => Promise<AuthSecondFactorRecoveryCodes>} confirmSecondFactorSetup
 *   Confirms the setup with a first code, answers its recovery codes once, and marks the request's session as having
 *   proved its second factor.
 * @property {(request: object, input: AuthSecondFactorProof) => Promise<AuthSecondFactorVerification>} verifySecondFactor
 *   Marks the request's session as having proved its second factor.
 * @property {(input: { userId: string, proof: AuthSecondFactorProof }) => Promise<AuthSecondFactorVerification>}
 *   verifySecondFactorOf Checks a proof of the second factor of an account the application names (a provider user id),
 *   which decides whose and when: for a caller with no session of that account, such as a command signed in with an
 *   API key that asks for its creator's code. It counts the same attempts and waits as verifySecondFactor, uses a code
 *   up the same way, and marks no session. A refusal throws.
 * @property {(input: { userId: string }) => Promise<"active" | "disabled" | "missing">} accountStateOf Whether an
 *   account the application names (a provider user id) is active, disabled or missing, as verifySecondFactorOf would
 *   find it, so the application can refuse before it asks for a code: one read, which checks nothing, spends no attempt
 *   and writes nothing.
 * @property {(request: object, input: AuthSecondFactorProof) => Promise<AuthSecondFactorRecoveryCodes>}
 *   replaceSecondFactorRecoveryCodes
 * @property {(request: object, input: AuthSecondFactorProof) => Promise<{ ok: true }>} removeSecondFactor
 * @property {(input: { userIds: string[] }) => Promise<{ userId: string, enrolledAt: string }[]>} listSecondFactors
 *   The given accounts (provider user ids) that have an authenticator set up: for an application's own screens.
 * @property {(input: { userId: string, byUserId: string }) => Promise<{ reset: boolean }>} resetSecondFactor
 *   Removes an account's authenticator and recovery codes for the application, which decides who may: for an owner
 *   whose staff lost their authenticator. `byUserId` names who reset it, for the audit event.
 * @property {(reply: object, result: object) => void} [writeOAuthStartCookies] Keeps the state of an OAuth sign-in that oauthStart() began.
 * @property {(reply: object) => void} [clearOAuthStartCookies]
 * @property {(input: { pass: string }, request?: object | null) => Promise<object>} [signInWithPass] Signs in the account a one-time signed pass
 *   names (`@jskit-ai/auth-pass/server`), once per pass; local auth has it, with AUTH_PASS_PUBLIC_KEY set.
 * @property {(input: { userId: string, purpose: string, ttlSeconds?: number }) => Promise<{ cookies: Array<{ name: string,
 *   value: string, path: string, httpOnly: boolean, sameSite: string, secure: boolean, expires: number }>, expiresAt: string,
 *   end: () => Promise<void> }>} [oneOffSession] A server's own session for one existing, enabled account, for a page it
 *   must open as that person with no request of theirs (a headless browser drawing their screen): an access-token cookie
 *   alone, `ttlSeconds` (60 by default, at most 120) and never renewed, which `end()` revokes at once. No route reaches it;
 *   each is a sign-in event (`method: "one-off"`, with its `purpose`). Local auth has it.
 * @property {(request: object, options?: { everywhere?: boolean }) => Promise<any>} [logoutEverywhere]
 * @property {() => object} [getSettingsProfileAuthInfo] What the account settings show about the provider's profile.
 * @property {() => object} [getOAuthProviderCatalog] The OAuth providers the sign-in screen offers.
 * @property {AuthRealtimePolicy} [realtime]
 */

/**
 * Where connection tickets are kept between the request that asks for one and the stream that spends it: the
 * `auth.connection-tickets` capability. Every server of a deployment shares one, so a stream may reach any of them.
 * @typedef {object} ConnectionTicketStore
 * @property {(ticket: string, entry: ConnectionTicketEntry) => void | Promise<void>} put Keeps the ticket's entry.
 * @property {(ticket: string) => ConnectionTicketEntry | null | Promise<ConnectionTicketEntry | null>} take The ticket's
 *   entry, once: of two takes at once, on one server or two, only one answers it. Null when it is unknown or taken.
 */

/**
 * @typedef {object} ConnectionTicketEntry
 * @property {"events" | "socket"} purpose
 * @property {number} expiresAt When it expires, in milliseconds since the epoch.
 * @property {{ app: boolean, authorization: string, cookie: string }} credentials The issuing request's credentials.
 */

export {};
