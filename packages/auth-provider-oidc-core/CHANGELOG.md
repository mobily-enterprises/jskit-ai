# Changelog

## Unreleased

## 0.2.148 - 2026-12-29

- An absolute `returnTo` is kept only on the app's own address (the request's origin, or `APP_PUBLIC_URL`), as the local and Supabase providers keep it; any other site's address still falls back to `/`. Before, every absolute `returnTo` fell back to `/`.
- **Breaking for apps without `APP_PUBLIC_URL`:** in staging and production an app with `AUTH_OIDC_REGISTRATION_TOKEN` signs in only at `APP_PUBLIC_URL`; without it, sign-in refuses with `auth.oidc.request.publicUrlRequired` ("Set APP_PUBLIC_URL ...") instead of registering a new issuer client for every Host header a request names. Set `APP_PUBLIC_URL`. A static client (`AUTH_OIDC_CLIENT_ID`) is unchanged.
- Each new app session deletes the expired and revoked rows of `auth_oidc_sessions`; revoking a session now also sets its `expires_at` to the revocation time.
- `adopt-oidc` reads and moves accounts 500 ids per query instead of one query per id, and counts an id the export lists twice once.
- A back-channel logout from an issuer whose discovery document names no `jwks_uri` is refused with "The issuer publishes no signing keys." as its `error_description` (and in the warning logged), instead of "logout_token is not valid.".

## 0.2.147 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.147. Those releases did not date their entries, so they are not split by version.

- `getRegistrationStatus` and `inspectRegistrationConfirmation` answer `AUTH_OPERATION_UNSUPPORTED`, as registration confirmation does.

- Two servers of an app that meet an address's first sign-in at once may each register a client at the issuer; the client stored first is the one both use, and the other server now deletes its own registration at the issuer (RFC 7592, `DELETE` on its `registration_client_uri` with its registration access token) instead of leaving it there unused, such as a second app waiting for the hub owner's approval. A failed delete is logged as a warning; sign-in goes on with the stored client.
- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- An address the issuer signs in is recorded as confirmed (`emailVerified: true`), as the provider already refuses one the issuer says is unconfirmed.
- `accountStateOf` answers `AUTH_OPERATION_UNSUPPORTED`, as the other second-factor operations do.
- `verifySecondFactorOf` answers `AUTH_OPERATION_UNSUPPORTED`, as the other second-factor operations do.
- `auth_oidc_initial-collation`, a migration Knex runs just before `auth_oidc_initial` (run `npm run db:migrate`): on MySQL and MariaDB it creates the OIDC sign-in tables, where they do not exist yet, in the collation of the existing tables (`auth_oidc_clients`, then `users`, then `auth_local_users`) rather than the database's default, and converts one recorded in another collation when no character can be lost. It changes nothing where they match. The package now names `@jskit-ai/database-runtime` as a peer dependency, which that migration imports and its `runtime.database` already needed.
- **Breaking:** `resolveOidcConfig` names whether the app runs in staging or production `isStagingOrProduction`, in place of `isDeployed`. The README and the pattern's `.env.example` say `AUTH_OIDC_SESSION_SECRET`, and `APP_PUBLIC_URL` behind a proxy, are required in staging and production, as the code requires them.
- The email change operations (`requestEmailChange`, `requestEmailChangeForUser`, `confirmEmailChange`) answer `AUTH_OPERATION_UNSUPPORTED`, and `features.emailChange` is false: the email is the identity provider's.
- **Breaking:** staging and production (`APP_ENV`), not `NODE_ENV=production`, require `AUTH_OIDC_SESSION_SECRET` and use the `__Host-` session cookie; the config's `isProduction` is now `isDeployed`.
- The second-factor operations (`getSecondFactorStatus`, `startSecondFactorSetup`, `confirmSecondFactorSetup`, `verifySecondFactor`, `replaceSecondFactorRecoveryCodes`, `removeSecondFactor`, `listSecondFactors`, `resetSecondFactor`) answer `AUTH_OPERATION_UNSUPPORTED`, and `features.secondFactor` is false: the hub asks for its own second factors.
- `./server/lib/index` exports `OIDC_CLIENT_INFRASTRUCTURE_TABLES` (`auth_oidc_clients`, `auth_oidc_sessions`, `auth_oidc_logout_tokens`), the protocol state the relying party keeps outside table resources, for an app test's `expectEveryTableOwned({ infrastructureTables })`.
- An ordinary request synchronizes the app profile only when it is missing or no longer matches the identity its session keeps from sign-in (`onlyWhenChanged`); sign-in synchronizes in full. The session is still read on every request. Visible difference: a personal workspace, owner membership or settings row deleted while someone is signed in comes back at their next sign-in instead of their next request.
- `confirmRegistration` answers `AUTH_OPERATION_UNSUPPORTED`: the hub confirms emails itself.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (15)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.auth.oidc.setup.issuerMissing`
- `jskit.auth.oidc.setup.clientMissing`
- `jskit.auth.oidc.issuer.unreachable`
- `jskit.auth.oidc.issuer.blocked`
- `jskit.auth.oidc.issuer.tokenRefused`
- `jskit.auth.oidc.request.noAddress`
- `jskit.auth.oidc.request.publicUrlRequired`
- `jskit.auth.oidc.signIn.providerInvalid`
- `jskit.auth.oidc.signIn.emailMissing`
- `jskit.auth.oidc.signIn.emailUnconfirmed`
- `jskit.auth.oidc.signIn.cancelled`
- `jskit.auth.oidc.signIn.incomplete`
- `jskit.auth.oidc.signIn.expired`
- `jskit.auth.oidc.signIn.codeRequired`
- `jskit.auth.oidc.signIn.unverified`

</details>

### Codes (15)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `auth.oidc.setup.issuerMissing` | Sign-in is not set up yet: AUTH_OIDC_ISSUER is missing. |
| `auth.oidc.setup.clientMissing` | Sign-in is not set up yet: set AUTH_OIDC_REGISTRATION_TOKEN, or AUTH_OIDC_CLIENT_ID and AUTH_OIDC_CLIENT_SECRET. |
| `auth.oidc.issuer.unreachable` | Your accounts hub can't be reached right now. Try again in a moment. |
| `auth.oidc.issuer.blocked` | Your accounts hub has blocked this app's address. |
| `auth.oidc.issuer.tokenRefused` | Your accounts hub refused this app's registration token. Check AUTH_OIDC_REGISTRATION_TOKEN. |
| `auth.oidc.request.noAddress` | This request has no usable address. |
| `auth.oidc.request.publicUrlRequired` | Set APP_PUBLIC_URL so sign-in returns to this app's https address. |
| `auth.oidc.signIn.providerInvalid` | OAuth provider must be {provider}. |
| `auth.oidc.signIn.emailMissing` | Your account provider did not share an email address. |
| `auth.oidc.signIn.emailUnconfirmed` | Your account provider has not confirmed your email address yet. Confirm it there, then sign in again. |
| `auth.oidc.signIn.cancelled` | Sign-in was cancelled. |
| `auth.oidc.signIn.incomplete` | Sign-in was not completed. Start again. |
| `auth.oidc.signIn.expired` | This sign-in took too long or started in another browser. Start again. |
| `auth.oidc.signIn.codeRequired` | OAuth code is required. |
| `auth.oidc.signIn.unverified` | Your sign-in could not be verified. Start again. |
