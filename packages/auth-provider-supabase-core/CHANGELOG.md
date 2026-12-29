# Changelog

## Unreleased

## 0.2.84 - 2026-12-29

- Turning password sign-in off is refused with 409 `auth.supabase.methods.reauthenticationRequired` (new message key), and the setting stays on, when Supabase does not replace the password (for example its secure password change asks for a recent sign-in); before, the setting went off while the old password still worked at Supabase.
- `setPasswordSignInEnabled` stores the setting before replacing the Supabase password, so a failed settings write leaves the password unchanged; in profile mode `provider` it answers `AUTH_OPERATION_UNSUPPORTED` (`features.password.methodToggle` is false there) instead of replacing the password and then failing with a 500.
- Dev auth ends the session (`clearSession`) of an app user who no longer exists, instead of authenticating them from the token's claims and issuing fresh dev tokens.
- `changePassword` signs out the Supabase session its current-password check opens, and always checks the current password: the unused `requireCurrentPassword` option is gone.
- Registering an email that already has an account, with email confirmation on, no longer mirrors Supabase's stand-in user (no identities, no session) into an app profile; the answer is still `requiresEmailConfirmation: true`.
- An absolute `returnTo` on an allowed origin (`allowedReturnToOrigins`) now survives into the OTP email link and the OAuth sign-in and link redirects. Before, the redirect builders dropped it: the OTP link lost `returnTo`, and OAuth fell back to `/`. `buildOtpLoginRedirectUrl`, `buildOAuthLoginRedirectUrl` and `buildOAuthLinkRedirectUrl` accept an `allowedOrigins` option. Any other origin still gets the fallback.

## 0.2.83 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.83. Those releases did not date their entries, so they are not split by version.

- `getRegistrationStatus` and `inspectRegistrationConfirmation` answer `AUTH_OPERATION_UNSUPPORTED`, as registration confirmation does.

- Profiles carry `emailVerified` from Supabase's `email_confirmed_at` (or `confirmed_at`).
- **Security.** Requires `ws` ^8.23.0, the first release past GHSA-37g9-w4hg-h9qr (published 1 December 2026: a peer that sends many pings makes `ws` before 8.23.0 queue unbounded automatic pongs and exhaust the process's memory). The range admitted 8.20 and later, so an app could keep a vulnerable `ws` in its lock; installing this version moves it.
- `accountStateOf` answers `AUTH_OPERATION_UNSUPPORTED`, as the other second-factor operations do.
- `verifySecondFactorOf` answers `AUTH_OPERATION_UNSUPPORTED`, as the other second-factor operations do.
- **Breaking:** the resolved configuration names whether the app runs in staging or production `isStagingOrProduction`, in place of `isDeployed`.
- The email change operations (`requestEmailChange`, `requestEmailChangeForUser`, `confirmEmailChange`) answer `AUTH_OPERATION_UNSUPPORTED`, and `features.emailChange` is false: the email is the identity provider's.
- **Breaking:** staging and production (`APP_ENV`), not `NODE_ENV=production`, use secure `__Host-` session cookies and refuse development shortcuts; the config's `isProduction` is now `isDeployed`.
- The second-factor operations (`getSecondFactorStatus`, `startSecondFactorSetup`, `confirmSecondFactorSetup`, `verifySecondFactor`, `replaceSecondFactorRecoveryCodes`, `removeSecondFactor`, `listSecondFactors`, `resetSecondFactor`) answer `AUTH_OPERATION_UNSUPPORTED`, and `features.secondFactor` is false.
- Reading the signed-in user for the security screen and account changes asks Supabase for a valid access token's user once instead of twice; it asks again only for the new token a session refresh issued.
- A request with a valid access token synchronizes the app profile only when it is missing or no longer matches the token's email and display name (`onlyWhenChanged`), after one read instead of two plus a transaction; sign-in, account changes and a session refresh synchronize in full. Visible difference: a personal workspace, owner membership or settings row deleted while someone is signed in comes back at their next session refresh or sign-in instead of their next request.
- `confirmRegistration` answers `AUTH_OPERATION_UNSUPPORTED`: Supabase confirms an email through its own link.
- Profile mode `users` takes the optional `users.profiles`, `users.settings` and `auth.profile.projector` capabilities instead of `users.identity`, which users-core no longer provides; without all three it refuses to start, naming them.

### Upgrading

- Tests that supplied `users.identity` to `AuthSupabaseProvider` supply `users.profiles`, `users.settings` and `auth.profile.projector`.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (49)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.auth.supabase.config.missing`
- `jskit.auth.supabase.config.passwordSettingsMissing`
- `jskit.auth.supabase.request.failed`
- `jskit.auth.supabase.register.emailTaken`
- `jskit.auth.supabase.register.noUser`
- `jskit.auth.supabase.register.confirmationSent`
- `jskit.auth.supabase.login.rateLimited`
- `jskit.auth.supabase.login.emailUnconfirmed`
- `jskit.auth.supabase.otp.sent`
- `jskit.auth.supabase.otp.codeRequired`
- `jskit.auth.supabase.otp.invalid`
- `jskit.auth.supabase.oauth.disabled`
- `jskit.auth.supabase.oauth.providerInvalid`
- `jskit.auth.supabase.oauth.cancelled`
- `jskit.auth.supabase.oauth.failed`
- `jskit.auth.supabase.oauth.codeRequired`
- `jskit.auth.supabase.tokens.accessTokenRequired`
- `jskit.auth.supabase.tokens.refreshTokenRequired`
- `jskit.auth.supabase.token.subjectMissing`
- `jskit.auth.supabase.token.emailMissing`
- `jskit.auth.supabase.recovery.requested`
- `jskit.auth.supabase.recovery.rateLimited`
- `jskit.auth.supabase.recovery.linkInvalid`
- `jskit.auth.supabase.password.sameAsCurrent`
- `jskit.auth.supabase.password.updateFailed`
- `jskit.auth.supabase.password.currentIncorrect`
- `jskit.auth.supabase.password.currentUnverified`
- `jskit.auth.supabase.password.signInDisabled`
- `jskit.auth.supabase.session.emailUnresolved`
- `jskit.auth.supabase.methods.lastEnabled`
- `jskit.auth.supabase.methods.enabledNotBoolean`
- `jskit.auth.supabase.methods.passwordUnresolved`
- `jskit.auth.supabase.methods.passwordNotSet`
- `jskit.auth.supabase.link.alreadyLinked`
- `jskit.auth.supabase.link.manualLinkingDisabled`
- `jskit.auth.supabase.link.lastIdentity`
- `jskit.auth.supabase.link.notLinked`
- `jskit.auth.supabase.link.unsupported`
- `jskit.auth.supabase.unlink.unsupported`
- `jskit.auth.supabase.unlink.notLinked`
- `jskit.auth.supabase.unlink.identityUnresolved`
- `jskit.auth.supabase.profile.invalid`
- `jskit.auth.supabase.profile.updateFailed`
- `jskit.auth.supabase.profile.syncFailed`
- `jskit.auth.supabase.profile.emailConflict`
- `jskit.auth.supabase.profile.payloadIncomplete`
- `jskit.auth.supabase.dev.sessionInvalid`
- `jskit.auth.supabase.dev.findByIdMissing`
- `jskit.auth.supabase.dev.findByEmailMissing`

</details>

### Codes (49)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `auth.supabase.config.missing` | Auth provider is not configured. |
| `auth.supabase.config.passwordSettingsMissing` | Password sign-in settings repository is not configured. |
| `auth.supabase.request.failed` | Authentication request could not be processed. |
| `auth.supabase.register.emailTaken` | Email is already registered. |
| `auth.supabase.register.noUser` | Supabase sign-up did not return a user. |
| `auth.supabase.register.confirmationSent` | If an account exists for that email, a confirmation email has been sent. |
| `auth.supabase.login.rateLimited` | Too many authentication attempts. Please wait and try again. |
| `auth.supabase.login.emailUnconfirmed` | Account exists but email confirmation is required before login. |
| `auth.supabase.otp.sent` | If an account exists for that email, a one-time code has been sent. |
| `auth.supabase.otp.codeRequired` | One-time code is required. |
| `auth.supabase.otp.invalid` | One-time code is invalid or expired. |
| `auth.supabase.oauth.disabled` | OAuth sign-in is not enabled. |
| `auth.supabase.oauth.providerInvalid` | OAuth provider must be one of: {providers}. |
| `auth.supabase.oauth.cancelled` | OAuth sign-in was cancelled. |
| `auth.supabase.oauth.failed` | OAuth sign-in failed. |
| `auth.supabase.oauth.codeRequired` | OAuth code is required when access/refresh tokens are not provided. |
| `auth.supabase.tokens.accessTokenRequired` | Access token is required when a refresh token is provided. |
| `auth.supabase.tokens.refreshTokenRequired` | Refresh token is required when an access token is provided. |
| `auth.supabase.token.subjectMissing` | Token is missing subject claim. |
| `auth.supabase.token.emailMissing` | Token is missing email claim. |
| `auth.supabase.recovery.requested` | If an account exists for that email, a password reset link has been sent. |
| `auth.supabase.recovery.rateLimited` | Too many recovery attempts. Please wait and try again. |
| `auth.supabase.recovery.linkInvalid` | Recovery link is invalid or has expired. |
| `auth.supabase.password.sameAsCurrent` | New password must be different from the current password. |
| `auth.supabase.password.updateFailed` | Unable to update password with the provided value. |
| `auth.supabase.password.currentIncorrect` | Current password is incorrect. |
| `auth.supabase.password.currentUnverified` | Unable to verify current password. |
| `auth.supabase.password.signInDisabled` | Password sign-in is disabled for this account. |
| `auth.supabase.session.emailUnresolved` | Authenticated user email could not be resolved. |
| `auth.supabase.methods.lastEnabled` | At least one sign-in method must remain enabled. |
| `auth.supabase.methods.enabledNotBoolean` | Enabled must be a boolean. |
| `auth.supabase.methods.passwordUnresolved` | Password method configuration could not be resolved. |
| `auth.supabase.methods.passwordNotSet` | Set a password before enabling password sign-in. |
| `auth.supabase.link.alreadyLinked` | This sign-in method is already linked. |
| `auth.supabase.link.manualLinkingDisabled` | Provider linking is disabled in Supabase. Enable Manual Linking in Supabase Auth settings to link or unlink providers. |
| `auth.supabase.link.lastIdentity` | At least one linked sign-in method must remain available. |
| `auth.supabase.link.notLinked` | This sign-in method is not currently linked. |
| `auth.supabase.link.unsupported` | Supabase client does not support identity linking in this environment. |
| `auth.supabase.unlink.unsupported` | Supabase client does not support identity unlinking in this environment. |
| `auth.supabase.unlink.notLinked` | {provider} is not linked to this account. |
| `auth.supabase.unlink.identityUnresolved` | Linked identity details could not be resolved for this provider. |
| `auth.supabase.profile.invalid` | {context} is invalid. |
| `auth.supabase.profile.updateFailed` | Unable to update profile details. |
| `auth.supabase.profile.syncFailed` | Authentication profile synchronization failed. Please retry. |
| `auth.supabase.profile.emailConflict` | This email is already registered with another sign-in method. Sign in with that method, then link this provider in Settings > Security. |
| `auth.supabase.profile.payloadIncomplete` | Auth provider user payload is missing required fields. |
| `auth.supabase.dev.sessionInvalid` | Dev session is invalid. |
| `auth.supabase.dev.findByIdMissing` | Dev auth bootstrap requires internal.repository.user-profiles.findById(). |
| `auth.supabase.dev.findByEmailMissing` | Dev auth bootstrap requires internal.repository.user-profiles.findByEmail() for email lookup. |
