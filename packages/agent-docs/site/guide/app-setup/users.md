# Users

Authentication proves an identity. `@jskit-ai/users-core` gives that identity a
persistent application profile and settings model; `@jskit-ai/users-web`
provides self-service account UI.

```bash
npx jskit add @jskit-ai/users-web
npm run db:migrate
```

The installed graph supplies the required users runtime, storage, uploads,
database, HTTP, and auth integration. The application must already have one
database driver and one auth provider selected.

Package-owned user migrations are discovered directly from the installed
graph. `npm run db:migrate` is the application-owned Knex command that applies
them.

## Self-service accounts

Use the `users/account-settings` pattern for profile, preference, and
notification sections. Decide which fields are editable and which operations
require reauthentication.

The sections are pages in Material 3's list-detail layout: `/account` lists
them (`src/pages/account/index.vue`) and `/account/<section>` opens one
(`src/pages/account/[section].vue`, whose parent is the list, `"/"`). A phone
shows the list or one section, with Up from the section back to the list; a wide
window shows the list beside the open section. Link to a section by its path,
such as `/account/preferences`.

Use the framework account settings elements and command composables rather than
new page-local request clients. Cached query data must hydrate editable fields
immediately; clearing a value must send the clear operation rather than omit the
field.

Loading uses layout-stable skeletons. Mutation errors use a toast, not an
in-page banner that moves the form.

### Profile pictures

`users.avatars` in the app's config says where profile pictures come from:

```js
// config/public.js
config.users = {
  avatars: "none"
};
```

| `users.avatars` | Upload a picture | Gravatar | The avatar shows |
| --- | --- | --- | --- |
| `"upload"` (the default) | yes | yes | the uploaded picture, else the Gravatar |
| `"upload-only"` | yes | no | the uploaded picture, else the person's initials |
| `"gravatar"` | no | yes | the Gravatar |
| `"none"` | no | no | the person's initials |

`users-core` reads it once, when the server starts (`runtime.config`, which
holds `config/public.js` and `config/server.js` together); any other value
refuses to start, naming the four it takes. The screens never read the
config: each settings and bootstrap answer carries it, as
`profile.avatar.mode`.

- Without uploads (`"gravatar"` or `"none"`) the avatar routes
  (`GET`, `POST` and `DELETE /api/settings/profile/avatar`) and the actions
  `settings.profile.avatar.upload` and `settings.profile.avatar.delete` do not
  exist: a request to them answers 404, as any unknown route does. The answer
  names no uploaded picture (`uploadedUrl` and `version` are null,
  `hasUploadedAvatar` is false). A picture uploaded before stays in storage,
  untouched.
- With `"upload-only"` or `"none"`, `gravatarUrl` is null: no answer names
  Gravatar or carries the hash of an email address. With `"none"`, and with
  `"upload-only"` until the person uploads a picture, `effectiveUrl` is null
  and the avatars show the person's initials. Choose `"upload-only"` to keep
  uploads while the app's pages never contact `gravatar.com`.
- The Gravatar address asks for `d=404`: for an email address with no
  Gravatar, Gravatar answers 404 rather than a stock picture. The account
  control (`AuthProfileWidget`), the account settings' header and profile
  section and `ProfileClientElement` show the person's initials when the
  picture fails to load.
- The account settings' profile section and `ProfileClientElement` show
  replacing and removing the picture only when `profile.avatar.mode` is
  `"upload"` or `"upload-only"`.

## User administration

Use `users/user-administration-server` only when the product needs global or
workspace-scoped administration beyond self-service settings. It demonstrates
an app-owned feature package built with `defineCrudFeature()` on a CRUD
contract over users-core's `userProfileTableResource`, while keeping profile
persistence, and the `users` table's one table resource, in `users-core`: the
feature names `ownerRepository: "users.profiles"` and serves the table through
users-core's repository instead of owning it.

Do not expose password hashes, provider credentials, or session data through
the CRUD contract. Apply permission and workspace scope before repository access so
record existence is not leaked.

## Verification

Test profile creation from an authenticated identity, read/update/clear flows,
warm-cache navigation, the section list and a section one at a time at 390 px
(Up returns to the list) and side by side at 1280 px, uploads when enabled, forbidden administration, missing
records, pagination, and workspace isolation where relevant.

Do not copy users-core tables or services into the application. Do not add
field questionnaires, generated-file markers, migration copies, or receipts.

## Change password

People change their password from the account settings. Place `users-web`'s section, `users.web.account.security`,
at `account-settings:sections` with `value: "security"` and `usesSharedRuntime: true`, as the app places
`users.web.account.delete`: `users-web` registers the component token and places no section itself. Its list entry
has the `$lock` icon and the summary "Change your password" unless the placement's `props` name others.

The section asks for the current password, the new one and its confirmation, and sends them to
`POST /api/settings/security/change-password` (`settings.security.password.change`, the signed-in person only). A
confirmation that does not match shows on its field and sends nothing. Each refusal about a field shows beside it:
a validation error on its field, and local auth's wrong current password (401 `auth.local.password.currentInvalid`)
beside the current password. Any other refusal goes to the shell's snackbar. While it runs, Change password stays
focusable and reads "Changing password…". Once changed, the fields clear and the snackbar says the password changed,
and that the person's other devices were signed out when the provider says it did (`otherSessionsSignedOut` in the
answer: local auth does).

The section reads the password method of the account's security status (`runtime.security.status`, from the
settings), so it needs `usesSharedRuntime: true`; without the runtime it shows the form, and the server refuses what
it can't do. It always asks for the current password, since every provider checks it on this route (local auth's
method says so with `requiresCurrentPassword: true` for an account with a password). Instead of the form it explains:

- for an account without a password (the method is not `configured`; it signs in with a linked account), that it
  sets one through "Forgot password" on the sign-in page, which emails a link to set it, since no provider sets a
  first password here without one;
- for an account whose password sign-in is turned off (`configured` but not `enabled`, as Supabase's
  `passwordSignInEnabled: false`), that there is no password to change here;
- for a sign-in without passwords (no password method), that there is none to change.

Local auth signs out the person's other sessions when the password changes, in the same transaction, and keeps the
session that changed it; a wrong current password changes nothing and signs out nothing.

### Confirming the email address

Where the account's security status says the address isn't confirmed (`emailConfirmed: false`), the section also
shows "Your email address isn't confirmed." with a "Send a confirmation link" button; local auth's accounts created
with email confirmation off start that way. Where `emailConfirmed` is `true` or absent, it shows nothing about it. The
button sends `POST /api/settings/security/email/confirm` (`settings.security.email.confirm`: the signed-in person
only, the `api` channel only, excluded from the assistant; an empty body; at most 5 requests in 15 minutes from one
client address). The route calls the installed auth service's `requestAddressConfirmation(request)` and answers with
the meta `{ ok: true, message: "Confirmation link sent.", messageCode: "users.security.addressConfirmationSent",
email, confirmationUrl? }`. A provider without `requestAddressConfirmation` refuses with 501
`AUTH_OPERATION_UNSUPPORTED`, and the provider's own refusals pass on (local auth refuses an address already
confirmed with 409 `auth.local.addressConfirmation.alreadyConfirmed`).

While it runs, the button stays focusable and sends one request however often it is pressed. Once sent, the snackbar
says "A confirmation link was sent to {email}."; a refusal goes to the snackbar in the server's words. The answer
carries `confirmationUrl` only in development and tests, where no email is sent: the section then shows
"Development: no email is sent, so here is the link." with the link.

## Deleting an account

People delete their own account from the account settings, as the App Store requires of an app that lets them make
one (guideline 5.1.1(v)). Place `users-web`'s section, `users.web.account.delete`, at `account-settings:sections` with
`value: "delete-account"`; it is two taps from the account screen, and it says that a subscription bought in the App
Store or Google Play is the store's to cancel, linking the stores' subscription pages. An app that sells no
subscriptions leaves that notice out with `storeSubscriptions: false` in the placement's `props`. The section shows
each refusal beside the password or in the snackbar, and also emits it as `refused`
(`{ status, code, message, field, error }`, `field` being `"password"` or `""`), which a function in the
placement's `props` receives as `onRefused`, so the page can answer it (open the workspace's members on
`workspaces.owner.deletionRefused`, say).

`DELETE /api/account` (`settings.security.account.delete`, the signed-in person only) deletes the account once they
prove it is them:

- an account with a second factor proves it within the last ten minutes (`auth.secondFactor.required` otherwise;
  the section then opens `auth-web`'s `SecondFactorDialog` and, once the code is confirmed, sends the deletion again);
- the auth provider then asks for the password (`password` in the body; a wrong one is 400
  `auth.local.account.passwordInvalid`, with the message on the `password` field, which the section shows beside it),
  or, for an account without one (it signs in with Google or Apple), a sign-in within the last ten minutes;
- an account linked to Sign in with Apple also brings a fresh Apple authorization code (`appleAuthorizationCode`;
  inside the app the section gets it from the phone's Apple sheet), which the server exchanges and revokes at Apple
  (`/auth/revoke`), as Apple requires.

Only after that proof, `users-core` publishes `account.deletion-check` (`{ userId, email }`) on `runtime.events`: a
package or the application that must keep this account throws an error there (`console-core` refuses the console's
owner, 409 `console.owner.deletionRefused`, since the console would otherwise pass to the next person to sign in;
`workspaces-core` refuses someone who owns a workspace other people are active in, 409
`workspaces.owner.deletionRefused`, since the workspace would go with them: they hand it over or remove its members
first, while one-person workspaces go with the account), and nothing is removed. Listeners run in the order they
were registered, and JSKIT's packages register before the application, so an application check that must run before
every package's (to refuse in its own words, say) listens to `account.deletion-precheck` instead, which `users-core`
publishes first with the same `{ userId, email }`. A refusal's text comes from its code's message key, so an app
rewords `workspaces-core`'s refusal by defining `jskit.workspaces.owner.deletionRefused` in the `en` messages of the
vue-i18n instance it gives the client bootstrap
([Translating a JSKIT app](/guide/framework/translation#pass-the-app-s-vue-i18n-instance)); without that instance the
person reads JSKIT's English. The refusal's `params` carry `workspace`, the name of one workspace the person owns that
other people are in, so the app's words can name it; JSKIT's own English does not use it. The section's snackbar and
`onRefused`'s `message` both show the app's words.

```js
// src/locales/en.json, given to createI18n as messages.en.
{ "jskit": { "workspaces": { "owner": {
  "deletionRefused": "You run {workspace}, which other people use. Give it to someone else before you go."
} } } }
```

Then it publishes `account.deleting` (`{ userId, email }`), so every
package and the application delete their own records of that user (`push-core` forgets the user's devices and
settings), and deletes the user's profile and settings; then the provider deletes the sign-in account with its
sessions, app tokens, identities and second factor, and the session's cookies are cleared. A refused proof deletes
nothing. A provider without `deleteAccount` answers 501 `users.account.deletionUnsupported`.

```js
// An application's own records of a deleted account, in a feature that requires runtime.events.
events.register({
  id: "app.account-deleting",
  matches: (event) => event.type === "account.deleting",
  handle: ({ userId }) => notes.deleteWhere({ authorId: userId }, { context: systemContext("delete a deleted account's notes") })
});
```

