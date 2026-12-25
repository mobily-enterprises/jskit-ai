# Changelog

## Unreleased

## 0.2.134 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.134. Those releases did not date their entries, so they are not split by version.

- The console's owner can't delete their account (409 `console.owner.deletionRefused`, on users-core's `account.deletion-check`): the console's owner key is set to null when its user goes, and the next person to sign in would then become the owner. `ConsoleFeature` now requires `runtime.events`.
- The console settings routes name the action they run (`actionId`), so the action's checks come before the route validates its body (#497).
- `console_core_generic_initial-collation`, a migration Knex runs just before `console_core_generic_initial` (run `npm run db:migrate`): on MySQL and MariaDB it creates `console_settings`, where it does not exist yet, in the collation of the existing tables (`console_settings`, then `users`, then `auth_local_users`) rather than the database's default, and converts it when recorded in another collation and no character can be lost. It changes nothing where it matches.
- console_settings declares its foreign key, owner_user_id to users (`foreignKeys`), so json-rest-api 3.1.0 can skip the visibility query a system-context read makes for a record such a key guarantees exists. `jskit test --databases` checks each against an app's test database. `usersForeignKeyMigration.test.js` proves it matches the migrations.
- `console.settings` reads and writes its record with only the caller's context and transaction (`passedOn(options)`) and its own settings: a caller's `format`, `lockVersion` or `returning` no longer reaches its `get` and `patch`.
- `@jskit-ai/database-runtime` and `@jskit-ai/resource-runtime` are peer dependencies, required and at the same versions, where they were dependencies: its settings are a table resource, and the app holds one copy of the table runtime that every package shares, as it does the kernel. npm installs a required peer as it installed the dependency, so an app installs the same packages and versions; a release whose versions disagree now fails the install with ERESOLVE instead of nesting a second copy.
- **Breaking (data-access redesign).** The console settings operations are an API contract, `consoleSettingsContract`, which replaces `consoleSettingsResource`, with the two its routes serve: view (GET) and patch (PATCH), each with the method of the route that serves it.
- The console resources' validation feedback names the catalog key `jskit.console.feedback.validationFailed` instead of plain English; JSKIT's forms render it with `text()`, so the English shown is unchanged. `apiValidation` is sent in the coded form with `validation_failed`.
- **Breaking (data-access redesign).** The console's settings record is its owner's capability, `console.settings` (the console settings repository: `getSingleton(options)` reads `{ id, ownerUserId, settings, createdAt, updatedAt }`), provided by `ConsoleFeature`; `console.core` no longer has `repositories`. Its type is `ConsoleSettings`.

### Upgrading

- Code that read `repositories.settings` of `console.core` requires `console.settings`.

### New message keys (1)

<details><summary>Key list</summary>

- `jskit.console.feedback.validationFailed`

</details>

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (3)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.console.owner.invalidUser`
- `jskit.console.owner.authenticationRequired`
- `jskit.console.owner.forbidden`

</details>

### Codes (3)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `console.owner.invalidUser` | Invalid console user. |
| `console.owner.authenticationRequired` | Authentication required. |
| `console.owner.forbidden` | Forbidden. |
