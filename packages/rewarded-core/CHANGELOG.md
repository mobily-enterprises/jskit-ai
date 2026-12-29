# Changelog

## Unreleased

## 0.2.135 - 2026-12-29

- `grantReward` enforces the rule's daily limit and cooldown when it grants, in its transaction: a grant that would pass either is refused with 409 `rewarded.session.dailyLimitReached` or `rewarded.session.cooldownActive` (with `details.cooldownUntil`), and the watch session stays `started`. They were checked only when `start` created a session, so several sessions started while the gate was blocked could each be granted, past `rules.daily_limit` and inside `cooldown_minutes`. Grants of different sessions at the same moment are not serialized against each other, so two concurrent grants can still both pass the last remaining slot.
- `closeSession` locks the watch session's row in a transaction, as `grantReward` does, so a close that arrives with a grant waits for it and then answers `closed: false` (`already-rewarded`) instead of overwriting the rewarded session with `closed`. A grant of a watch that is rewarded answers with its receipt even when the session is marked closed, where it answered 409 `rewarded.session.closed`.
- `dailyLimitRemaining` is the number of receipts the rule still allows today on an `already-unlocked` or `cooldown-active` gate too, where it reported the rule's whole `dailyLimit`. It costs one count of today's receipts when the rule has a daily limit.

### New message keys (2)

<details><summary>Key list</summary>

- `jskit.rewarded.session.cooldownActive`
- `jskit.rewarded.session.dailyLimitReached`

</details>

## 0.2.134 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.134. Those releases did not date their entries, so they are not split by version.

- A watch is rewarded once, however many grants of it arrive at the same moment, on one server or several: `grantReward` locks the watch session's row (`lock`) in its transaction, so a second grant waits for the first and answers with its receipt, as a repeated grant does. Two grants at once could each read the session before either rewarded it and write two receipts for one watch. `grantOnce.integration.test.js`, with its PostgreSQL twin `grantOnce.postgres.test.js`, grants one watch from two services on one database at once.
- The Rewarded gate routes name the action they run (`actionId`), so the action's checks come before the route validates its query, path or body (#497).
- A companion migration that Knex runs just before each table migration (`rewarded_*_initial-collation`; run `npm run db:migrate`): on MySQL and MariaDB it creates the table, where it does not exist yet, in the collation of the existing tables (`rewarded_provider_configs`, then `users`, then `auth_local_users`) rather than the database's default, and converts one recorded in another collation when no character can be lost. They change nothing where the tables match.
- A gate check reads the one receipt that still unlocks the gate (a new server-only `unlockedAfter` receipt filter, `unlockedUntil > now`), and the latest receipt only when the rule has a cooldown, instead of the gate's 25 newest receipts. A gate unlocked before 25 newer receipts that have since expired stayed locked; it now unlocks.
- Its table resources declare the foreign keys their migrations create (`foreignKeys`), so json-rest-api 3.1.0 can skip the visibility query a system-context read makes for a record such a key guarantees exists. `jskit test --databases` checks each against an app's test database: each table's workspace_id to workspaces, the unlock receipts' and watch sessions' user_id to users and provider_config_id to rewarded_provider_configs, and rewarded_unlock_receipts.watch_session_id to rewarded_watch_sessions. `foreignKeysMigration.integration.test.js` proves the declarations match the migrations on MySQL.
- `@jskit-ai/database-runtime` and `@jskit-ai/resource-runtime` are peer dependencies, required and at the same versions, where they were dependencies: its rules, provider settings, watch sessions and unlock receipts are table resources, and the app holds one copy of the table runtime that every package shares, as it does the kernel. npm installs a required peer as it installed the dependency, so an app installs the same packages and versions; a release whose versions disagree now fails the install with ERESOLVE instead of nesting a second copy.
- `@jskit-ai/database-runtime` is a dependency again: the foreign-key migration (`migrations/constraints/rewarded_foreign_keys.cjs`) imports its `server/foreignKeyMigrations` in `up` and `down`, which resolved only through hoisting since the CRUD features moved to the resource runtime.
- The rewarded table resources no longer declare their own `id` search entry: their handles' `id` filter takes one id or a list.
- The package requires `crud.contracts`, the registry of served CRUD contracts its CRUD features register with, so an application that installs it also loads crud-core's `CrudContractsProvider`.
- The rewarded CRUD contracts name every field they show and accept, since a contract now shows only the fields it names; what each one shows and accepts is unchanged.
- **Breaking (data-access redesign).** Each rewarded table is one table resource with a CRUD contract on it: `rewardedRuleTableResource`/`rewardedRuleCrud`, `rewardedProviderConfigTableResource`/`rewardedProviderConfigCrud`, `rewardedWatchSessionTableResource`/`rewardedWatchSessionCrud` and `rewardedUnlockReceiptTableResource`/`rewardedUnlockReceiptCrud`, exported from `./shared`, which replace `rewardedRuleResource`, `rewardedProviderConfigResource`, `rewardedWatchSessionResource` and `rewardedUnlockReceiptResource`. The HTTP routes, namespaces and fields are unchanged.
- The rewarded resources' save, delete and validation feedback names catalog keys under `jskit.rewarded.feedback.*` instead of plain English; JSKIT's forms render them with `text()`, so the English shown is unchanged.

### New message keys (5)

<details><summary>Key list</summary>

- `jskit.rewarded.feedback.fixInvalidValues`
- `jskit.rewarded.feedback.recordSaved`
- `jskit.rewarded.feedback.recordSaveFailed`
- `jskit.rewarded.feedback.recordDeleted`
- `jskit.rewarded.feedback.recordDeleteFailed`

</details>

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (14)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.errors.rewarded_unlock_required`
- `jskit.errors.rewarded_cooldown_active`
- `jskit.errors.rewarded_daily_limit_reached`
- `jskit.errors.rewarded_not_configured`
- `jskit.errors.rewarded_unlock_blocked`
- `jskit.errors.rewarded_gate_state_invalid`
- `jskit.rewarded.auth.required`
- `jskit.rewarded.request.workspaceSlugRequired`
- `jskit.rewarded.request.gateKeyRequired`
- `jskit.rewarded.request.sessionIdRequired`
- `jskit.rewarded.session.notFound`
- `jskit.rewarded.session.grantNotAuthorized`
- `jskit.rewarded.session.closed`
- `jskit.rewarded.session.ruleMissing`

</details>

### Codes (14)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `rewarded_unlock_required` | Rewarded unlock required. |
| `rewarded_cooldown_active` | Rewarded unlock is cooling down. |
| `rewarded_daily_limit_reached` | Rewarded unlock limit reached. |
| `rewarded_not_configured` | Rewarded gate is not configured. |
| `rewarded_unlock_blocked` | Rewarded unlock is required before this action can continue. |
| `rewarded_gate_state_invalid` | Rewarded gate returned an invalid state. |
| `rewarded.auth.required` | Authentication required. |
| `rewarded.request.workspaceSlugRequired` | workspaceSlug is required. |
| `rewarded.request.gateKeyRequired` | gateKey is required. |
| `rewarded.request.sessionIdRequired` | sessionId is required. |
| `rewarded.session.notFound` | Watch session not found. |
| `rewarded.session.grantNotAuthorized` | Reward grant is not authorized. |
| `rewarded.session.closed` | Watch session is already closed. |
| `rewarded.session.ruleMissing` | No rewarded rule is configured for this session. |
