# Changelog

## Unreleased

## 0.2.80 - 2026-12-29

- `GET /api/session` (and its unavailable answer) now carries `features.emailChange`, `features.addressConfirmation` and `features.emailDelivery` in `authCapabilities`. The response schema did not declare them, so the serializer dropped them and a browser always read `emailDelivery` as `"email"` and the other two as false: the login view's "logged" and "staging inbox" notices never showed. `commandValidators.test.js` checks the schema's feature keys against `normalizeAuthCapabilities()`, so a new feature cannot be dropped again, and checks every exported command's messages, not a hand-kept list.
- Dev sign-in's local-request check (`isLocalDevAuthRequest`) uses the kernel's loopback check: a Host of any `127.x.y.z` address (such as `127.0.0.2`) now counts as local, where only `127.0.0.1` did, and a peer address must be four numbers, where any text starting with `127.` passed. A loopback peer is still required. `test/devAuth.test.js` covers it.

## 0.2.79 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.79. Those releases did not date their entries, so they are not split by version.

- Capacitor apps sign in with tokens instead of cookies. A request with `x-jskit-client: app` on a route that takes cookies carries its token (`authorization: Bearer …`), is authenticated with `request.authCredentials` `"app"` and takes no CSRF token; it must come from an app origin, Capacitor's own (`capacitor://localhost`, `https://localhost`) or one listed in `AUTH_APP_ORIGINS` (comma-separated), or it is refused with 403 `auth.app.originRefused`. Under the API prefix, CORS answers those origins' preflights and requests, never allowing credentials, so no cookie crosses. A sign-in that sets `request.appSession` (`{ accessToken, refreshToken, expiresIn }`, as local auth does) adds it as `appSession` to an app request's JSON answer, never to a cookie request's. An app's request that is not signed in gets 401 with `www-authenticate: Bearer error="invalid_token"` when it sent a token, `Bearer` when it sent none. `appCredentials.test.js` proves each.
- A route may say `auth: "optional"`: open to anyone, like `"public"`, but a caller a valid session signs in is known (`request.user`, and the action's `context.actor`). A signed-out caller, or one whose session cannot be checked just then, is answered as on a public route, never refused with 401 or 503. `plugin.test.js` proves each.
- `AuthService` documents the optional `oneOffSession` operation, which local auth provides.

- `@jskit-ai/auth-core/shared/confirmationCode` holds the sign-up confirmation code's format: `CONFIRMATION_CODE_ALPHABET` (Crockford's base32), `CONFIRMATION_CODE_LENGTH` (8) and `typedConfirmationCode(input)`, which reads a typed code forgivingly (case, spaces and dashes ignored; `O` as `0`, `I` and `L` as `1`) and answers "" for anything else. The register answer's development `confirmationCode` is 8 characters.

- Registration confirmation by code. `POST /api/register/confirm` (`auth.register.confirm`) also takes `{ email, pendingRegistration, code }`, the 8-character code from the email (case, spaces and dashes ignored) with the handle the register answer gave the browser that registered; the action's `checkInput` asks a link (`token`) for `password`, a `code` for `email` and `pendingRegistration` (new message `auth.validation.pendingRegistrationRequired`), and neither for `code` (`auth.validation.confirmationCodeRequired`). The register answer takes `pendingRegistration` and, in development, `confirmationCode`, as the resend answer does. New queries `auth.register.confirmation.status` (`POST /api/register/confirmation/status`, `{ email, pendingRegistration }` → `{ ok, status: "pending" | "confirmed" | "expired" }`) and `auth.register.confirmation.inspect` (`POST /api/register/confirmation/inspect`, `{ token }` → `{ ok, status: "pending" | "used" | "expired", email? }`), commands `authRegisterConfirmationStatusCommand` and `authRegisterConfirmationInspectCommand`, `AUTH_PATHS.REGISTER_CONFIRMATION_STATUS` and `REGISTER_CONFIRMATION_INSPECT`, and `authApi.registrationStatus()` and `inspectRegistrationConfirmation()`. `AuthService` has `getRegistrationStatus` and `inspectRegistrationConfirmation`, both under `features.emailConfirmationCode`; a provider without them answers `AUTH_OPERATION_UNSUPPORTED`.

- A bearer request's `via` (`request.actingVia`, and `actingVia` in an action's context) also carries `keyId`, the key's own id ("" when the provider names none), and `kind`, `service-key` or `user-key` (`service-key` when the provider names none), so an audit says which key acted, also when a person's user key acts as its own user (#511).
- Signed links open again for an app whose actors are application profiles (users-core). `request.signLink` signed the actor's `id`, the profile's (`"4"`), while local auth checks the link against its session's user, the provider's (`"usr_…"`), so every link was refused (401 `auth.session.required`): a phone app's pictures, sounds, downloads and screenshots never opened. It now signs `request.user.providerUserId`; an actor without one gets 401 `auth.link.signedOut`. A test signs a link through local auth with a synced profile and opens it on that server and on another sharing the store.
- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- Connection tickets (`POST /api/session/ticket`, spent as `?jskit_ticket=` by an EventSource, a WebSocket or the realtime socket's handshake) work on a deployment of several servers without sticky routing. They were kept in each process's memory, so a stream that reached another server than its ticket's was refused (401, `auth.ticket.invalid`): Mercbot's Production refused every computer stream with two web servers. `AuthPolicyProvider` now takes an optional `auth.connection-tickets` capability, a store every server shares (`put(ticket, entry)`, and `take(ticket)`, which answers an entry once, each answering or resolving; see the `ConnectionTicketStore` type), and keeps tickets in memory only without one. `auth-provider-local-db-core` provides it. Expiry and purpose are still checked here. `request.issueConnectionTicket(purpose)` and `fastify.takeConnectionTicket(ticket, purpose)` now answer promises: await them.
- Auth capabilities take `features.addressConfirmation`; `requestAddressConfirmation` is an optional `AuthService` operation, and the email-change confirm command's answer takes `confirmed`.
- The actor carries `emailVerified`, true only when the provider says the address is confirmed, and the auth profile projector passes it on. Auth capabilities take `features.emailDelivery` (`AUTH_EMAIL_DELIVERIES`); a provider that names none reads `"email"`.
- The OAuth start command's query takes an optional `setupCode` (at most 64 characters), the first account's setup code, which local auth's provider sign-in checks when it would create the first account.
- `AUTH_PATHS.SESSION_LINKS` (`/api/session/links`) and `authSessionLinksCommand`: up to `SESSION_LINKS_MAX_PATHS` (100) paths, each checked as `authSessionLinkCommand` checks its one, answered as `{ urls }`, each path's link.
- A signed link covers its query as well as its path, so changing a frame link's `to` (or any signed link's query) breaks it. `POST /api/session/link`'s `path` and `/api/session/frame`'s `to` refuse a `\` anywhere and a `/\` start, which browsers read as `//` (another site).
- The auth policy runs in `preValidation`, no longer `preHandler`: before Fastify validates a route's query and path, so a signed-out caller of a route with `auth` "required" or "own" gets 401 `auth.session.required` instead of 400 `FST_ERR_VALIDATION` with field errors and allowed values (#497). A policy context resolver and an `ownerResolver` read `request.params` as the request sent them, before validation and type coercion. Upgrading: an application hook that must run after the policy (one reading `request.user`, `request.workspace` or `request.permissions`) still does as a `preHandler`; one that must run before it, such as a hook that signs the caller in or sets their session cookie, now has to be a `preValidation` hook registered before the policy's plugin loads (or an `onRequest` hook), since every `preHandler` hook now runs after the policy has refused a signed-out caller. A test that drove the hook from a Fastify double finds it under `preValidation`.
- `AuthService` gains `accountStateOf({ userId })`, gated by `features.secondFactor` (`AUTH_OPERATION_FEATURES`) as `verifySecondFactorOf` is: whether an account the application names (a provider user id) is `"active"`, `"disabled"` or `"missing"`, as `verifySecondFactorOf` would find it, so the application can refuse before it asks for a code (a command whose key maker's account is gone or disabled, say). One read: it checks no code, spends no attempt and writes nothing. Upgrading: every auth provider implements it; one without a second factor throws `AUTH_OPERATION_UNSUPPORTED`.
- `AuthService` gains `verifySecondFactorOf({ userId, proof })`, gated by `features.secondFactor` (`AUTH_OPERATION_FEATURES`): it checks a proof (`{ code }` or `{ recoveryCode }`, `AuthSecondFactorProof`) of the second factor of an account the application names, a provider user id, for a caller with no session of that account, such as a command signed in with an API key that asks for its creator's code. Who may ask, and when, is the application's decision, as for `resetSecondFactor`. It answers `AuthSecondFactorVerification` (`{ verifiedAt, method, recoveryCodesLeft }`) and marks no session; a refusal throws. Upgrading: every auth provider implements it; one without a second factor throws `AUTH_OPERATION_UNSUPPORTED`.
- A route declares `config: { credentials: "bearer" }` to sign in by its `Authorization` header alone (default `"cookies"`; any other value stops the server). The auth plugin sets `request.authCredentials`, skips the CSRF check on such a route (it reads no cookies), treats a provider's answer that does not say `credentials: "bearer"` as signed out (and on every other route one that does, so a service key's answer never signs in a route that takes cookies, whatever the provider does), answers a provider's `refusal: { status, code, message }` (400, 401 or 403) in its words, and adds `WWW-Authenticate: Bearer` to a 401, with `error="invalid_token"` when a token was sent. When the provider answers `via: { userId, name }` (the service key a request acts through), the request carries it as `request.actingVia` and an action's context as `actingVia`, while `actor` is the user the request acts as.
- On every route that signs its caller in, the auth policy sets `request.sessionSignIn` (`{ at, ip, userAgent, purpose }`: when, from which address and browser, and as which purpose the request's session was signed in, kept from its sign-in) and `request.credentialsChangedAt` (`{ password, email }`: when the account's password and email last changed) from the provider's `authenticateRequest` answer (`signIn`, `credentialsChangedAt`; types `AuthSessionSignIn` and `AuthCredentialsChangedAt` in `./server/types`), beside `request.secondFactorAt`. A value that is not text is ""; both are null on a public route and with a provider that answers neither. An action that grants much can ask for a recent ordinary sign-in from the asking browser and no recent credential change; sessions signed in before the provider kept these have no `ip` or `userAgent`, so such an action makes their people sign in again.
- `GET /api/oauth/:provider/start` (`auth.login.oauth.start`) takes an optional `invitationToken` query value (at most 2048 characters), the invitation the sign-in starts from, and `authApi.oauthStartUrl(provider, { returnTo, invitationToken })` adds it to the address.
- **Breaking:** the dev auth policy (`resolveDevAuthPolicy`, `resolveDevAuthPolicyFromEnv`) names whether the application runs in staging or production `isStagingOrProduction`, in place of `isDeployed`. A read of the old field is `undefined`.
- Email change: `features.emailChange` and three auth.service operations it gates (`AUTH_OPERATION_FEATURES`): `requestEmailChange(request, { email, password })`, the signed-in person's own change; `requestEmailChangeForUser({ userId, email })`, an application's change of an account it chose; and `confirmEmailChange({ token })`, the link sent to the new address. Two actions run them over HTTP and from server code, never automation: `auth.emailChange.request` (signed in) and `auth.emailChange.confirm` (anyone with the link), from `createEmailChangeActions` (`./server/actions/emailChangeActions`), which `AuthFeature` contributes; their commands are `authEmailChangeRequestCommand` and `authEmailChangeConfirmCommand` (`./shared/commands/authEmailChangeCommands`), and their paths `AUTH_PATHS.EMAIL_CHANGE` (`/api/email-change`) and `AUTH_PATHS.EMAIL_CHANGE_CONFIRM` (`/api/email-change/confirm`). Upgrading: every auth provider implements the three operations; one without email change throws `AUTH_OPERATION_UNSUPPORTED`.
- The actions that sign someone in hand `auth.service` the request they came in on: `auth.register`, `auth.register.confirm`, `auth.login.password` and `auth.password.recovery.complete` call `register`, `confirmRegistration`, `login` and `completePasswordRecovery` with `(input, request)`, the request null for an internal call, as `auth.login.oauth.complete` and `auth.dev.loginAs` already did, so a provider can keep where each session was signed in from. `AuthService` documents the optional second parameter; a provider that ignores it is unchanged.
- **Breaking:** dev sign-in, the CSRF cookie's `Secure` and `__Host-` prefix and unknown role grants follow `APP_ENV`, not `NODE_ENV`. `resolveDevAuthPolicy({ enabled, appEnv, secret })` takes the application's `APP_ENV` in place of `nodeEnv` and answers `isDeployed` (staging or production) in place of `isProduction`; a missing or unknown `appEnv` throws. `AUTH_DEV_BYPASS_ENABLED` in staging or production refuses to start with `AUTH_DEV_BYPASS_ENABLED is for development only: remove it from staging and production.` The auth plugin takes `appEnv` in place of `nodeEnv`.
- **Breaking:** `./server/passSignIn` is gone. `signPass`, `verifyPass` and `resolvePassSignInFromEnv` moved unchanged to `@jskit-ai/auth-pass/server`, a package that installs no providers, so an application with its own sign-in can check passes without auth-core's runtime. `AUTH_TEXTS` loses the seven `pass*` entries and `locales/en.json` the `auth.pass.*` texts; they are `PASS_TEXTS` and `createPassError` in auth-pass, whose catalog has the same English. Import from `@jskit-ai/auth-pass/server` instead. `AUTH_PATHS.LOGIN_PASS` and the auth service's `signInWithPass({ pass })` stay here.
- One-time pass sign-in: `./server/passSignIn` exports `signPass` (for the issuer, which holds an Ed25519 private key), `verifyPass` and `resolvePassSignInFromEnv`. A pass is a compact JWS (`alg` EdDSA, `typ` `pass+jwt`) naming one person (`sub`), one application (`aud`), one resource (`resource`) and its id (`jti`), lasting 60 seconds by default and at most five minutes. `AUTH_PASS_PUBLIC_KEY` (PEM, or base64 DER on one line) turns it on, with `AUTH_PASS_AUDIENCE` and `AUTH_PASS_RESOURCE` required. A refused pass is a 401 coded `auth.pass.malformed`, `auth.pass.badSignature`, `auth.pass.wrongAudience`, `auth.pass.wrongResource`, `auth.pass.expired` or `auth.pass.replayed`, or a 403 `auth.pass.unmapped`, each with an English text in `locales/en.json`. `AUTH_PATHS.LOGIN_PASS` is `/api/login/pass`, and the auth service gains the optional `signInWithPass({ pass })`.
- `AUTH_COOKIE_SAME_SITE` sets the CSRF cookie's SameSite: `lax` (the default, unset or blank) or `strict`, as local auth's cookies take it; any other value stops the auth policy's startup with `AUTH_COOKIE_SAME_SITE must be lax or strict, not "<value>".` `./server/utils` exports `resolveAuthCookieSameSite(env)`, which reads it. Applications that leave it unset are unchanged.

- **Second factor.** A route asks for one with the kernel's `secondFactor` option (`true`, or `{ maxAgeSeconds }` for a dangerous action), and the auth policy enforces it: a signed-in session that has not proved its second factor, or proved it longer ago than `maxAgeSeconds`, is refused with 403 `auth.secondFactor.required` (params `{ maxAgeSeconds }` when the route names one), checked after the CSRF token, the sign-in and the route's permission. The policy sets `request.secondFactorAt`, when the session last proved it (`""` when it has not), from the provider's `authenticate` result. `./server/secondFactor` gives `requireSecondFactor(request, requirement)`, the same refusal for an action whose requirement depends on more than its route (the actor's role, say; a call without a request, as from the server's own code, is refused too), with `isSecondFactorMet()` and `secondFactorRequiredParams()`; `./shared/authSecondFactor` gives `SECOND_FACTOR_REQUIRED` and `isSecondFactorRequired(error)` for clients.
- The second factor's actions and commands, each one call to the installed `auth.service` for the request's own session (channels `api` and `internal`, never automation): `auth.secondFactor.read`, `auth.secondFactor.setup.start`, `auth.secondFactor.setup.confirm` (body `{ code }`), `auth.secondFactor.verify`, `auth.secondFactor.recoveryCodes.replace` and `auth.secondFactor.remove` (body `{ code }` or `{ recoveryCode }`), exported from `./server/actions/secondFactorActions` and `./shared/commands`, at `AUTH_PATHS.SECOND_FACTOR`, `SECOND_FACTOR_SETUP`, `SECOND_FACTOR_SETUP_CONFIRM`, `SECOND_FACTOR_VERIFY` and `SECOND_FACTOR_RECOVERY_CODES`. `AuthService` documents the provider operations behind them, plus `listSecondFactors({ userIds })` and `resetSecondFactor({ userId, byUserId })` for an application's own screens (an owner resetting staff who lost their authenticator); a provider without a second factor answers 501 `AUTH_OPERATION_UNSUPPORTED`. The capability `features.secondFactor` says the provider has one, and the security status's `mfa` says whether the account has one set up. New codes: `auth.secondFactor.required`, `auth.validation.secondFactorCodeRequired`; new message keys `jskit.auth.secondFactor.required` and `jskit.auth.validation.secondFactorCodeRequired` (an app with other locales adds them with `npx jskit i18n export <locale>`).
- A route's `permission` now matches the actor's grants as action permissions do: `*` grants every route, and a grant ending in `.*`, such as `crud.labels.*`, grants every permission under that prefix. It used to need the exact name, so a workspace owner holding `*` was refused a route requiring `crud.labels.update`.
- The `AuthInvitationContextResolver` type documents what local auth relies on: the resolver throws for an invitation the registration cannot use, and the context it answers names, in `email`, the address the invitation was sent to and, in `expiresAt`, when it stops working, so a registration through it can skip email confirmation.
- `AuthProfileProjector.syncIdentityProfile` documents `onlyWhenChanged`, which providers pass on an ordinary request so a profile that already matches is only read; sign-in and session refresh synchronize in full.
- `normalizeAuthCapabilities` carries `features.password.selfRegister`: whether anyone may register, not only an invited person or the first account. A provider that doesn't say gets the value of `register`.
- The register body takes `setupCode`, the first account's one-time setup code, and the capability `features.firstAccountSetupCode` says a provider is waiting for it. New message key: `jskit.auth.validation.setupCodeInvalid`.
- Registration confirmation: the action and command `auth.register.confirm` (`POST /api/register/confirm`, body `{ token, password }`, answer `{ ok, email, username, message }` with a message code) confirm a registration's email from the code in its link and the password the registration was made with, so the link alone confirms nothing (a missing password is `auth.validation.passwordRequired`), and `authApi.confirmRegistration()` calls it. `AuthService.confirmRegistration({ token, password })` creates the waiting account and its session; a provider without it answers `AUTH_OPERATION_UNSUPPORTED`. The capability `features.emailConfirmationCode` says the provider takes a code that way. The register and resend answers may carry `confirmationUrl`, the link itself in development. New message keys: `jskit.auth.login.emailUnconfirmed` (refused sign-in, status 403) and `jskit.auth.validation.confirmationCodeRequired`.
- The dev auth policy and the CSRF cookie's default decide production with the kernel's `isProductionEnv`, the check every JSKIT package now shares; what counts as production is unchanged. `./server/devAuth` no longer exports `isProductionNodeEnv(nodeEnv)`: call `isProductionEnv(env)` from `@jskit-ai/kernel/server/runtime/runtimeMode` instead.
- The auth policy no longer registers `@fastify/rate-limit`, which it did after the routes existed, so no route limit applied; the kernel now registers it before the routes and enforces each route's `rateLimit`.

- Every auth command's field messages (sign-in, registration, one-time codes, OAuth, password reset and recovery, dev sign-in) are sent in the coded form `{ code, message, params }`, so their field errors translate. The English is unchanged.
- The default access-denied texts carry the messageCodes `auth.denied.notAllowlistedDefault`, `auth.denied.blockedDefault` and `auth.denied.unspecified`; `./shared/authDenied` adds `AUTH_DENIED_DEFAULT_TEXTS` and `AUTH_DENIED_FALLBACK_TEXT` (`{ message, messageCode }`). `AUTH_DENIED_DEFAULT_MESSAGES` and the English are unchanged.

### New codes (22)

<details><summary>Code list</summary>

- `auth.dev.userIdInvalid`
- `auth.dev.userInvalid`
- `auth.validation.unexpectedField`
- `auth.validation.emailAddressInvalid`
- `auth.validation.passwordMinLength`
- `auth.validation.oauthProviderRequired`
- `auth.validation.oauthProviderInvalid`
- `auth.validation.oauthCodeInvalid`
- `auth.validation.oauthStateInvalid`
- `auth.validation.oauthIssuerInvalid`
- `auth.validation.accessTokenInvalid`
- `auth.validation.refreshTokenInvalid`
- `auth.validation.returnToInvalid`
- `auth.validation.otpCodeRequired`
- `auth.validation.otpTokenHashInvalid`
- `auth.validation.otpTypeUnsupported`
- `auth.validation.recoveryCodeInvalid`
- `auth.validation.recoveryTokenHashInvalid`
- `auth.validation.recoveryTypeUnsupported`
- `auth.denied.notAllowlistedDefault`
- `auth.denied.blockedDefault`
- `auth.denied.unspecified`

</details>

### New message keys (22)

<details><summary>Key list</summary>

- `jskit.auth.dev.userIdInvalid`
- `jskit.auth.dev.userInvalid`
- `jskit.auth.validation.unexpectedField`
- `jskit.auth.validation.emailAddressInvalid`
- `jskit.auth.validation.passwordMinLength`
- `jskit.auth.validation.oauthProviderRequired`
- `jskit.auth.validation.oauthProviderInvalid`
- `jskit.auth.validation.oauthCodeInvalid`
- `jskit.auth.validation.oauthStateInvalid`
- `jskit.auth.validation.oauthIssuerInvalid`
- `jskit.auth.validation.accessTokenInvalid`
- `jskit.auth.validation.refreshTokenInvalid`
- `jskit.auth.validation.returnToInvalid`
- `jskit.auth.validation.otpCodeRequired`
- `jskit.auth.validation.otpTokenHashInvalid`
- `jskit.auth.validation.otpTypeUnsupported`
- `jskit.auth.validation.recoveryCodeInvalid`
- `jskit.auth.validation.recoveryTokenHashInvalid`
- `jskit.auth.validation.recoveryTypeUnsupported`
- `jskit.auth.denied.notAllowlistedDefault`
- `jskit.auth.denied.blockedDefault`
- `jskit.auth.denied.unspecified`

</details>

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".
- Every auth error has a dotted code (for example `auth.login.invalidCredentials`); the former `AUTH_POLICY_ERROR` sites have their own codes.
- `createAuthPolicyError(status, message, { code, params })`; OAuth redirects add `error_code` and `error_params`.

### New message keys (26)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.auth.session.required`
- `jskit.auth.session.unavailable`
- `jskit.auth.login.invalidCredentials`
- `jskit.auth.policy.ownerUnresolved`
- `jskit.auth.policy.ownerMismatch`
- `jskit.auth.policy.invalidConfiguration`
- `jskit.auth.policy.permissionDenied`
- `jskit.auth.dev.unavailable`
- `jskit.auth.dev.secretMissing`
- `jskit.auth.dev.localhostOnly`
- `jskit.auth.dev.exchangeUnauthorized`
- `jskit.auth.dev.userRequired`
- `jskit.auth.dev.userNotFound`
- `jskit.auth.operation.unsupported`
- `jskit.auth.validation.emailRequired`
- `jskit.auth.validation.emailInvalid`
- `jskit.auth.validation.passwordRequired`
- `jskit.auth.validation.passwordLength`
- `jskit.auth.validation.passwordTooLong`
- `jskit.auth.validation.confirmPasswordRequired`
- `jskit.auth.validation.passwordsMismatch`
- `jskit.auth.profile.displayNameRequired`
- `jskit.auth.recovery.tokenRequired`
- `jskit.auth.password.updatedSignIn`
- `jskit.auth.denied.notAllowlisted`
- `jskit.auth.denied.blocked`

</details>

### Codes (26)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `auth.session.required` | Authentication required. |
| `auth.session.unavailable` | Authentication service temporarily unavailable. Please retry. |
| `auth.login.invalidCredentials` | Invalid email or password. |
| `auth.policy.ownerUnresolved` | Route owner could not be resolved. |
| `auth.policy.ownerMismatch` | Forbidden. |
| `auth.policy.invalidConfiguration` | Invalid route auth policy configuration. |
| `auth.policy.permissionDenied` | Forbidden. |
| `auth.dev.unavailable` | Not found. |
| `auth.dev.secretMissing` | AUTH_DEV_BYPASS_SECRET is required when AUTH_DEV_BYPASS_ENABLED=true. |
| `auth.dev.localhostOnly` | Dev auth bootstrap is only available from localhost. |
| `auth.dev.exchangeUnauthorized` | Dev auth exchange is not authorized. |
| `auth.dev.userRequired` | Provide a user id or email. |
| `auth.dev.userNotFound` | User not found. |
| `auth.operation.unsupported` | Auth operation "{operation}" is not supported by the active provider. |
| `auth.validation.emailRequired` | Email is required. |
| `auth.validation.emailInvalid` | Provide a valid email address. |
| `auth.validation.passwordRequired` | Password is required. |
| `auth.validation.passwordLength` | Password must be between {min} and {max} characters. |
| `auth.validation.passwordTooLong` | Password must be at most {max} characters. |
| `auth.validation.confirmPasswordRequired` | Confirm your password. |
| `auth.validation.passwordsMismatch` | Passwords do not match. |
| `auth.profile.displayNameRequired` | Display name is required. |
| `auth.recovery.tokenRequired` | Recovery token is required. |
| `auth.password.updatedSignIn` | Password updated. Sign in with your new password. |
| `auth.denied.notAllowlisted` | Sign-in succeeded, but this account is not allowed to access this application. |
| `auth.denied.blocked` | Sign-in succeeded, but this account has been blocked from accessing this application. |
