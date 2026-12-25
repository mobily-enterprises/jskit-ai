# Identity, users, and workspaces

Provides authentication-neutral identity contracts plus local, Supabase and
OpenID Connect providers, an OpenID Connect accounts hub, one-time sign-in
passes, account profiles, authenticated web routes, and workspace tenancy.

## Sources

- Main: `packages/auth-core/src/server/providers/AuthFeature.js`
- `packages/auth-web/src/server/AuthWebFeature.js`
- `packages/users-core/src/server/UsersFeature.js`
- `packages/workspaces-core/src/server/WorkspacesFeature.js`
- `packages/workspaces-core/src/server/workspaceMembers/workspaceMembersService.js`
- `packages/workspaces-core/src/server/common/support/realtimeServiceEvents.js`
- `packages/auth-web/src/server/managedPreviewIdentity.js`
- `packages/auth-provider-local-core/src/server/lib/oauth.js`
- `packages/auth-provider-oidc-core/src/server/providers/AuthOidcProvider.js`
- `packages/auth-provider-oidc-core/src/server/lib/backchannelLogout.js`
- `packages/oidc-issuer-core/src/server/providers/OidcIssuerProvider.js`
- `packages/oidc-issuer-core/src/server/issuer.js`
- `packages/auth-pass/src/server/passSignIn.js`

## Public contract

Applications choose and configure an authentication provider, associate its
verified identity with existing application users, and authorize account and
workspace operations through explicit features and routes. Personal tenancy
always provisions each user's workspace on profile synchronization; multi-workspace
tenancy does so only when the application opts in with `autoProvision`. New
workspaces start from the application's configured colours. Managed Preview can
exchange a host-authorized selector for an existing development user's normal
application session; it neither creates users nor grants roles, and does not run
profile synchronization. An application that signs people in another way passes
its own exchange, which returns the browser's cookies, in place of the
development one.

A workspace whose settings turn invitations off refuses a new invitation with
403 `workspaces.invite.disabled` and saves none, through the route, the
`workspace.invite.create` action and the members service alike; invitations
already sent can still be listed, revoked and accepted. An invitation's
`workspace.invitations.received.changed` event reaches its scope and the user
whose email it names, once that person has signed up; an event scoped to a
workspace reaches that user only for an invitation to that workspace.

Local auth also signs people in through Apple, Google, Microsoft, and GitHub.
Google, Microsoft and GitHub are offered when the application sets that
provider's `AUTH_<PROVIDER>_CLIENT_ID` and `AUTH_<PROVIDER>_CLIENT_SECRET`.
Apple is offered, first, when `AUTH_APPLE_CLIENT_ID`, `AUTH_APPLE_TEAM_ID`,
`AUTH_APPLE_KEY_ID` and `AUTH_APPLE_PRIVATE_KEY` (the team's .p8 key) are all
set; its client secret is signed from that key rather than configured. A
provider whose settings are only partly set stops startup with an error naming
the settings that must be set together. The authorization-code
flow uses PKCE, state, and nonce, with each attempt stored server-side, bound to
the starting browser, used once, and expiring after ten minutes. ID tokens are
verified against the provider's keys, and only a verified email signs in. A
sign-in matches the provider subject, then an existing account's email, and
otherwise creates the user the way registration does, so profile
synchronization provisions it. Signed-in people link and unlink providers from
account settings, but cannot remove their last sign-in method.

Inside a phone app a sign-in answers tokens instead of cookies: a 15-minute
access token sent as a header, and a refresh token kept in the Keychain or
Keystore that rotates on every use, where a spent or raced token ends the
whole session. Requests carrying an app's token are accepted only from the
application's allowed app origins. Apple and Google can sign in from the
phone's own sheet, whose identity token the server verifies; other providers
sign in through the system browser and return by the app's links. Streams,
sockets, images, downloads and frames sign in with a single-use ticket or a
link signed for one path and query; a frame's link starts a frame's own
session only inside a frame.

A signed-in person deletes their account from inside the app with their
password, or a sign-in within the last ten minutes, and a fresh second factor
when enrolled; an Apple-linked account also authorizes with Apple again, whose
grant is then revoked. Everything tied to the account goes with it, and other
packages remove their rows on `account.deleting`.

`@jskit-ai/auth-provider-oidc-core` signs people in through an OpenID Connect
issuer instead of application passwords: an accounts hub or any issuer such as
Google Workspace or Okta. The application keeps its own `users` rows and
session; the issuer only proves who the person is. It is configured by
`AUTH_OIDC_ISSUER` and either `AUTH_OIDC_REGISTRATION_TOKEN` (the application
registers itself with an accounts hub) or `AUTH_OIDC_CLIENT_ID` and
`AUTH_OIDC_CLIENT_SECRET`, with `AUTH_OIDC_SESSION_SECRET` (at least 32
characters) and `APP_PUBLIC_URL` required in staging and production. Without
`AUTH_OIDC_ISSUER` the application still starts and its login page explains
what is missing. Inside a frame, sign-in opens a pop-up window. The issuer's
signed back-channel `logout_token` ends the matching application sessions. Its
tables are `auth_oidc_clients`, `auth_oidc_sessions` and
`auth_oidc_logout_tokens`. `jskit-oidc-sign-in export-local-accounts` and
`adopt-oidc` move existing local accounts to a hub, keeping ids and passwords,
and run only when the application's owner asks.

`@jskit-ai/oidc-issuer-core` is that accounts hub: an OpenID Connect issuer run
as its own project, where people create one account (email and password, and
optionally Google through the owner's own client) for all of an owner's
applications, and the owner approves each production application. Applications
register with `OIDC_HUB_REGISTRATION_TOKEN`; the hub also needs
`OIDC_HUB_OWNER_EMAIL`, and in staging and production `OIDC_HUB_SECRET`,
`APP_PUBLIC_URL` and its own sender. A missing or wrong setting stops the hub
with one sentence naming it. `jskit-oidc-issuer keys rotate` rotates its
signing keys and `jskit-oidc-issuer import-accounts` imports accounts (a dry run
unless `--apply`). Its tables are `oidc_issuer_accounts`, `oidc_issuer_clients`,
`oidc_issuer_email_tokens`, `oidc_issuer_models`, `oidc_issuer_rate_limits` and
`oidc_issuer_signing_keys`.

`@jskit-ai/auth-pass/server` signs and checks one-time sign-in passes: compact
EdDSA (Ed25519) tokens naming one person, one application, one resource and
their own id, lasting about a minute (at most five accepted). `signPass` is for
the issuer and `verifyPass` for the application, which records each pass's id
as used. `resolvePassSignInFromEnv` turns pass sign-in on with
`AUTH_PASS_PUBLIC_KEY`, and then requires `AUTH_PASS_AUDIENCE` and
`AUTH_PASS_RESOURCE`; local auth uses it to sign a pass's person in. The package
installs no providers.
