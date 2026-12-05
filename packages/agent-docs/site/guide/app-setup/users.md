# Users

Authentication proves an identity. `@jskit-ai/users-core` gives that identity a
persistent application profile and settings model; `@jskit-ai/users-web`
provides self-service account UI.

```bash
npm install @jskit-ai/users-web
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

## Deleting an account

People delete their own account from the account settings, as the App Store requires of an app that lets them make
one (guideline 5.1.1(v)). Place `users-web`'s section, `users.web.account.delete`, at `account-settings:sections` with
`value: "delete-account"`; it is two taps from the account screen, and it says that a subscription bought in the App
Store or Google Play is the store's to cancel, linking the stores' subscription pages. An app that sells no
subscriptions leaves that notice out with `storeSubscriptions: false` in the placement's `props`.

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
first, while one-person workspaces go with the account), and nothing is removed. Then it publishes `account.deleting` (`{ userId, email }`), so every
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

