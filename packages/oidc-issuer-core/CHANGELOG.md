# Changelog

## Unreleased

## 0.1.119 - 2026-12-29

- Blocking an origin and the maintenance run's removal of idle development apps delete the apps' provider records (and the idle apps' rows) with one statement per table, however many apps there are, where they took one or two statements per app. Ending one of your sessions from the Account page deletes it by its id and your account in one statement, instead of first reading every session of the account; the session store's `destroy` is `destroyForAccount(id, accountId)`.
- Two sign-ups (or Google account creations) with one email at once make one account, and the other answers 409 `email_taken` as a later one does. Before, the insert that lost the race reached the error handler as a 500 `hub_failed` and was logged as a failure.
- Finishing "Connect Google" from the emailed link with a new password the hub refuses (too short, too long or too common) answers that refusal and changes nothing: the link still works and the old password still signs in. Before, the link was spent and the old password cleared first, leaving the account with no password and Google not connected. The account store's `clearPassword` is gone; `assertAcceptablePassword` is exported.
- A registration write (`POST /oidc/reg`, `PUT` or `DELETE /oidc/reg/:clientId`) spelled with another letter case or a trailing slash answers 404 `invalid_request`. Before, it missed the hub's registration routes and reached oidc-provider, whose router folds case and drops a trailing slash, so an app could move its `redirect_uris` to another address, or delete itself, without the hub's checks.
- The hub's sign-in and email limits count an IPv6 client by its /64 network and an IPv4-mapped address as its IPv4 address, as the kernel's route limits do. Before, they counted each exact address, so a client sending each attempt from another address of its /64 was never limited.

## 0.1.118 - 2026-12-23

Entries of the releases up to 0.1.118. Those releases did not date their entries, so they are not split by version.

- Ending every session (a password change, a reset, "sign out everywhere" or a disabled account) tells only the approved apps the account holds a grant with, the apps it signed in to, read from its grants and the apps' rows in one query each, and sends their back-channel logout tokens as background work, up to 8 at once: the request answers without waiting for them, and closing the hub waits for them. Before, it read and called every approved app of the hub, all at once, inside the person's request. An app whose own session outlives the account's grant (which lasts as long as the hub session it was given under) is no longer told. The hub exposes `endEverySession(accountId)` and `whenIdle()` in place of `backchannelLogout(accountId)`; the client store's `listIdsWithStatus(statuses, clientIds)` takes the ids to choose among.
- An authorization code (or refresh token) redeemed on two hub servers at once gives tokens once: marking it used only updates a row no server has marked, and the server whose update finds it already used answers `invalid_grant` and revokes the grant with every token issued from it, as oidc-provider does for a later replay. Before, both servers could find it unused and both answered with tokens.
- Every protocol request (`/oidc/*`, `/.well-known/openid-configuration`) reads the signing keys' fingerprint, one query on `oidc_issuer_signing_keys`, and rebuilds the provider when it changed, so a key rotated on one server (the admin API or `jskit-oidc-issuer keys rotate`) is in every server's JWKS at once. Before, another server served its old JWKS for up to a minute, until its maintenance run, and an app that fetched it could not verify an ID token signed with the new key. A request whose key read fails answers 503 `temporarily_unavailable`.
- `oidc_issuer_one_active_key`, a new migration (run `npm run db:migrate` before starting this version): it adds `active_slot` to `oidc_issuer_signing_keys`, "active" on the active key and empty on the others, under the unique index `uq_oidc_issuer_signing_keys_active_slot`, so the database keeps one active key. Two servers starting on an empty table no longer each make one, and a rotation retires the old key and makes the new one in one transaction, rotating again when another server's rotation committed first. Where servers already made several active keys, the migration keeps the newest active and retires the others for two hours, as a rotation does.
- A rate-limit hit is one atomic upsert of its bucket's row, as `runtime.http.rate-limits` counts in `http_rate_limits`: first hits on a new bucket from two servers at once both count. Before, on PostgreSQL, the lock taken before the first hit locked no row, so the first window could count one hit fewer.

- On a browser test server (`JSKIT_BROWSER_TEST_SERVER=1`, which `jskit browser tests` sets with `APP_ENV=test`), the hub counts no address's sign-ins or emails, only each email address's: every test of a Playwright worker reaches it from 127.0.0.1, so the 11th sign-in a minute there was refused (429). Every other server counts as before.
- `oidc_issuer_initial-collation`, a migration Knex runs just before `oidc_issuer_initial` (run `npm run db:migrate`): on MySQL and MariaDB it creates the issuer's tables, where they do not exist yet, in the collation of the existing tables (`oidc_issuer_accounts`, then `users`, then `auth_local_users`) rather than the database's default, and converts one recorded in another collation when no character can be lost. It changes nothing where they match.
- **Breaking:** `resolveHubConfig` names whether the hub runs in staging or production `isStagingOrProduction`, in place of `isDeployed`. The README, the guide and the pattern say `APP_PUBLIC_URL`, `OIDC_HUB_SECRET` and a sender are required in staging and production, and that a staging or production hub frames no page, as the code does.
- **Breaking:** the accounts hub follows `APP_ENV`. Staging and production, not `NODE_ENV=production`, require `APP_PUBLIC_URL`, the hub secret and a mail sender, and turn off the preview sign-in (`/hub/api/dev/login-as`); the config's `isProduction` is now `isDeployed`, and `mail.live` is gone. Its email goes out as `deliverMessage` says: production sends it, staging sends it only to `STAGING_EMAIL_TO` with the original recipient in its first line and the `X-Staging-Original-To` header, and development, test and staging without `STAGING_EMAIL_TO` log it.
- A test copy (`SIDE_EFFECTS` is not `live`) sends no accounts-hub email: the mailer logs it as simulated and answers `{ simulated: true }`; the hub's test-email route answers `{ ok: true, simulated: true }` and records no successful email test. Production still requires the sender's configuration.
- `jskit-oidc-issuer import-accounts` looks the exported accounts up and inserts them 500 at a time, two statements per 500 instead of two reads and an insert per account. It reports the same counts and conflicts, in line order. The account store's `rawById` and `rawByEmail` are `rawByIdsOrEmails(ids, emails)`, and `importLocal` takes a list of rows.
- The hub's People list reads only the columns it shows, and asks the database whether each account has a password and a linked Google sign-in, so it no longer reads every account's password hash and salt, or its Google subject. It still lists every account, newest first; paging it waits on its page loading more as it scrolls.
- `@jskit-ai/database-runtime` is a peer dependency, required and at the same version, where it was a dependency: the issuer keeps its accounts, clients and sessions in the database, and the app holds one copy of the table runtime that every package shares, as it does the kernel. npm installs a required peer as it installed the dependency, so an app installs the same packages and versions; a release whose versions disagree now fails the install with ERESOLVE instead of nesting a second copy.
- `./server` exports `OIDC_ISSUER_INFRASTRUCTURE_TABLES`, the six `oidc_issuer_*` tables the accounts hub keeps outside table resources, for an app test's `expectEveryTableOwned({ infrastructureTables })`.
- Closing the hub waits for the client row writes that follow a sent registration response (removing a rejected or deleted registration's row, renaming an updated one) instead of leaving them running, so they finish before the database closes. An app that closed right after such a response waited about 60 s for the abandoned write's database connection; a write that fails is logged as a warning instead of being dropped silently.
- The hub decides production with the kernel's `isProductionEnv`, the check every JSKIT package now shares; what counts as production is unchanged.
- Translation ready: the hub's refusals, emails and pages are message keys with their English in `locales/en.json` (exported as `./locales/en.json`). With no translations, every text, email and page is unchanged.
- The hub's emails and its sign-out, signed-out and sign-in problem pages render in the person's language: the authorization request's `ui_locales`, then the browser's `Accept-Language`, then English. Translations come from the app's `src/locales/<code>/jskit.json`; pages carry `<html lang>`. See "Languages" in the README.
- `createOidcIssuer` takes `catalogs`, extra English catalogs that reword the hub's texts.
- Hub API refusals keep their `error` code and English `message`, and add `messageCode` and `messageParams` so the hub's pages can show them in the person's language.
- `GET /hub/interaction/:uid/details` answers `locale`, the language the sign-in's pages should show.
- `passwordProblem` also returns `messageCode` and `messageParams`.

### Upgrading

- Needs the `@jskit-ai/kernel` release whose `createServerI18n` returns `resolveLocale`.
- Tests that compare whole hub error bodies exactly: coded refusals now also carry `messageCode` and `messageParams`. Match the fields you need instead.

### New message keys (57)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.accounts.request.failed`
- `jskit.accounts.request.hubPagesOnly`
- `jskit.accounts.request.tooManyAttempts`
- `jskit.accounts.signIn.required`
- `jskit.accounts.signIn.expired`
- `jskit.accounts.signIn.noMatch`
- `jskit.accounts.signIn.emailUnconfirmed`
- `jskit.accounts.app.pending`
- `jskit.accounts.account.emailInvalid`
- `jskit.accounts.account.emailTaken`
- `jskit.accounts.account.displayNameRequired`
- `jskit.accounts.account.confirmLinkExpired`
- `jskit.accounts.password.tooShort`
- `jskit.accounts.password.tooLong`
- `jskit.accounts.password.tooCommon`
- `jskit.accounts.password.currentWrong`
- `jskit.accounts.password.recoveryLinkExpired`
- `jskit.accounts.google.disabled`
- `jskit.accounts.google.connectionExpired`
- `jskit.accounts.google.linkExpired`
- `jskit.accounts.google.taken`
- `jskit.accounts.google.passwordRequired`
- `jskit.accounts.admin.ownerRequired`
- `jskit.accounts.admin.unknownAction`
- `jskit.accounts.admin.appNotFound`
- `jskit.accounts.admin.ownerSelf`
- `jskit.accounts.admin.personNotFound`
- `jskit.accounts.admin.testEmailFailed`
- `jskit.accounts.mail.footer`
- `jskit.accounts.mail.confirm.subject`
- `jskit.accounts.mail.confirm.heading`
- `jskit.accounts.mail.confirm.body`
- `jskit.accounts.mail.confirm.action`
- `jskit.accounts.mail.recovery.subject`
- `jskit.accounts.mail.recovery.heading`
- `jskit.accounts.mail.recovery.body`
- `jskit.accounts.mail.recovery.action`
- `jskit.accounts.mail.googleLink.subject`
- `jskit.accounts.mail.googleLink.heading`
- `jskit.accounts.mail.googleLink.body`
- `jskit.accounts.mail.googleLink.action`
- `jskit.accounts.mail.test.subject`
- `jskit.accounts.mail.test.heading`
- `jskit.accounts.mail.test.body`
- `jskit.accounts.mail.test.action`
- `jskit.accounts.mail.test.footer`
- `jskit.accounts.page.signOut.title`
- `jskit.accounts.page.signOut.heading`
- `jskit.accounts.page.signOut.body`
- `jskit.accounts.page.signOut.confirm`
- `jskit.accounts.page.signOut.stay`
- `jskit.accounts.page.signedOut.title`
- `jskit.accounts.page.signedOut.heading`
- `jskit.accounts.page.signedOut.body`
- `jskit.accounts.page.error.title`
- `jskit.accounts.page.error.heading`
- `jskit.accounts.page.error.body`

</details>

### Codes (28)

Refusals the hub sends: the `error` code they always had, the `messageCode` that names their sentence, and its English.

| Code | messageCode | English |
| --- | --- | --- |
| `confirm_link_expired` | `accounts.account.confirmLinkExpired` | This link has expired or was already used. Send a new one from your account. |
| `display_name_required` | `accounts.account.displayNameRequired` | Enter the name your apps should show. |
| `email_invalid` | `accounts.account.emailInvalid` | Enter a valid email address. |
| `email_taken` | `accounts.account.emailTaken` | This email already has an account. Sign in, or reset its password. |
| `app_not_found` | `accounts.admin.appNotFound` | This app is no longer registered. Refresh the page. |
| `owner_required` | `accounts.admin.ownerRequired` | Only the hub's owner can open this page. |
| `owner_self` | `accounts.admin.ownerSelf` | You cannot turn off your own account. |
| `person_not_found` | `accounts.admin.personNotFound` | This person no longer has an account. Refresh the page. |
| `email_failed` | `accounts.admin.testEmailFailed` | The test email was not sent: {reason} |
| `unknown_action` | `accounts.admin.unknownAction` | That action does not exist. |
| `app_pending` | `accounts.app.pending` | This app is waiting for approval by the hub's owner. |
| `google_connection_expired` | `accounts.google.connectionExpired` | This Google connection has expired. Continue with Google again. |
| `google_disabled` | `accounts.google.disabled` | Continue with Google is not set up on this hub. |
| `google_link_expired` | `accounts.google.linkExpired` | This link has expired or was already used. Continue with Google again. |
| `password_required` | `accounts.google.passwordRequired` | Set a password first, so you can still sign in without Google. |
| `google_taken` | `accounts.google.taken` | This Google account is already connected to another account. |
| `current_password_wrong` | `accounts.password.currentWrong` | Your current password is not right. |
| `recovery_link_expired` | `accounts.password.recoveryLinkExpired` | This link has expired or was already used. Ask for a new one. |
| `password_too_common` | `accounts.password.tooCommon` | That password is too common. Choose one that is harder to guess. |
| `password_too_long` | `accounts.password.tooLong` | Use at most {max} characters. |
| `password_too_short` | `accounts.password.tooShort` | Use at least {min} characters. |
| `hub_failed` | `accounts.request.failed` | Something went wrong. Try again in a moment. |
| `hub_request_required` | `accounts.request.hubPagesOnly` | This request must come from the hub's own pages. |
| `rate_limited` | `accounts.request.tooManyAttempts` | Too many attempts. Wait a little and try again. |
| `email_unconfirmed` | `accounts.signIn.emailUnconfirmed` | Confirm your email to continue: open the link we sent you, then press Continue. |
| `interaction_expired` | `accounts.signIn.expired` | This sign-in has expired. Go back to the app and try again. |
| `sign_in_failed` | `accounts.signIn.noMatch` | That email and password don't match. |
| `sign_in_required` | `accounts.signIn.required` | Sign in to continue. |
