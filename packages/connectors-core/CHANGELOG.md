# Changelog

## Unreleased

## 0.2.109 - 2026-12-29

- An Env-seeded connection (`authentication.refreshTokenRef`) reseeds on the next call when its provider, client, `settings`, `scopes` or, for a provider with `refreshRequiresRedirectUri`, callback URL changed, as a replaced Env value already did, keeping the refresh token the provider rotated the Env value to. Before, such a change left it stuck: `status()` said connected while every `invoke` failed with `connector_reconnect_required` or `connector_scope_missing`, which the app cannot act on because `beginAuthorization` and `disconnect` refuse an Env-managed integration. The seeded connection now stores `requestedScopes`, so a connection seeded before this version reseeds once on its next call.
- `resumeAuthorization` reads the pending attempt with `withConnection(slot, work, { readOnly: true })`, so the "Show connection" poll (`resumeAuthorization` before `status`) takes no lock and creates no empty connection row. The SQL store offers `latestAttempt` to readOnly work. A custom store that honours `readOnly` must offer `latestAttempt` there too; without it `resumeAuthorization` throws a TypeError saying so.
- The SQL store's durable tests (encryption at rest, foreign keys, reopening through another pool, the calendar CLI end to end) run in `knexConnectionStore.mysql.test.js` on the run's MariaDB test database instead of skipping unless `CONNECTORS_TEST_DATABASE_URL` was set, which no CI job set.
- `providerStatusError` (and so `providerError`, the default refusal for a provider's failed response) maps a 404 to `connector_resource_not_found` (statusCode 404, "The provider could not find this resource.", messageCode `connectors.connection.providerResourceNotFound`) and a 409 to `connector_conflict` (statusCode 409, "The provider reported a conflicting change. Reload and try again.", messageCode `connectors.connection.providerConflict`). Before, both became `connector_provider_failed` with 502 and "Try again", which a retry does not fix. Mappings that providers make themselves still come first. New message keys `jskit.connectors.connection.providerResourceNotFound` and `jskit.connectors.connection.providerConflict`: a translated app supplies them.
- A plain-http OAuth callback URL is accepted on any loopback host (`127.0.0.2`, `app.localhost`), where only `localhost`, `127.0.0.1` and `[::1]` were; `http://127.attacker.example/...` is still refused (`connector_callback_invalid`). `test/connectionService.test.js` covers it.

## 0.2.108 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.108. Those releases did not date their entries, so they are not split by version.

- New message key `jskit.connectors.configuration.secretReference` ("Use a reference such as env:VARIABLE_NAME."), the field error for a credential reference that is not one, missing from 0.2.0's key list: a translated app supplies it.
- **Breaking:** With `APP_ENV` `staging` or `production`, `createFileConnectionStore` (`./server/file-storage`) throws at startup unless `JSKIT_CONNECTORS_FILE_STORE_STAGING_OR_PRODUCTION_ACK=true`, the operator's word that its directory is a folder every server shares (on a file system with atomic `mkdir` and `rename`, server clocks kept in step) or that the app runs as one server only. The error says why (an OAuth callback that reaches another server cannot find its attempt; a token one server refreshes is missing on the others) and names `createKnexConnectionStore` from `./server/storage` as the fix. Development and test are unchanged. `createFileConnectionStore` requires `env`, the application's environment (`runtime.env`, or `process.env` passed from the entry point), and throws `createFileConnectionStore needs env, ...` without it; a missing or unknown `APP_ENV` in it throws as everywhere; `./server/file-storage` exports the setting's name as `FILE_STORE_STAGING_OR_PRODUCTION_ACK_ENV_KEY`. The README says what the file store's lock and write guarantee on one machine and across machines.
- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- **Breaking:** `createConnectionService` takes `appEnv` (the application's `APP_ENV`, `appEnvironment(env)`) in place of `sideEffects`, and requires it: anything but the four environments throws `Supply appEnv, the application's APP_ENV: appEnvironment(env).` Only production sends an operation marked `sideEffect`; elsewhere it is checked, logged (`Staging: the resend emails.send request was logged, not sent: only production acts for real.`) and answered `{ simulated: true }`. `createConnectorsFeature` reads `APP_ENV` from `runtime.env` itself.
- An operation marked `sideEffect: true` (one that sends a message, posts, books, charges or triggers another system) runs only when the application's `SIDE_EFFECTS` is `live`. Otherwise it is checked exactly as a real one, logged with `logSimulatedSideEffect`, and `invoke` answers `{ simulated: true }` without reaching the provider or touching the connection's `verifiedAt`. `createConnectionService` takes `sideEffects` (default `simulate`) and an optional `logger`; `createConnectorsFeature` reads the setting from `runtime.env` and logs through `runtime.logger`, which it now requires, and its options cannot override it.
- A connection's status reads its row without a transaction or lock, and no longer creates an empty row for every person and integration whose status is viewed. `status()` calls `withConnection(slot, work, { readOnly: true })`; the SQL store reads the row with a plain get for such work, and the file store and a custom store that ignores the option still answer correctly.
- connector_authorization_attempts declares its foreign key, connection_key to connector_connections.connection_key (`foreignKeys`), so json-rest-api 3.1.0 can skip the visibility query a system-context read makes for a record such a key guarantees exists. `jskit test --databases` checks each against an app's test database. `knexConnectionStore.mysql.test.js` proves it matches the migration on the MariaDB test database.
- `@jskit-ai/database-runtime` and `@jskit-ai/resource-runtime` are optional peer dependencies, as they are of assistant-runtime, instead of dependencies: an app without a database installs, composes and starts the package without them, where installing them made boot refuse it for want of a database driver. An app that uses its knex connection store (`./server/storage`) has them through its database.
- `createKnexConnectionStore` owns the connector tables through resource-runtime's `createStandaloneResources`, with the connection store's declared system scope, instead of building a resource runtime and host of its own.
- `connectors.core` without a store requires `connectors.store` again, with a hint, so the kernel's startup error names the missing capability and says to register `createConnectionStoreFeature({ protection })` or pass `createConnectorsFeature({ store })`, instead of a check in its own setup.
- The connection store locks or creates each connection row with its handle's `lockOrCreate`, in place of a helper of its own with the same behaviour.
- `connectors.core` without a `store` and without `createConnectionStoreFeature({ protection })` fails at startup naming that feature and where to register it, where the runtime only said a capability was missing; `createConnectionService` given no store names the same fix.
- `withConnection` creates a missing connection row inside the work's own transaction (an insert that skips an existing id), so work that fails leaves no row behind. Two first uses of one connection that collide on that insert before either work runs (a deadlock on MySQL's and MariaDB's gap locks, a duplicate key elsewhere) run the loser again, up to three times; work that has started never runs again. An existing row costs one locking read, where the store read it once outside the transaction and again under the lock.
- `pruneExpiredAttempts` counts the deleted attempts in the database instead of reading their ids.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".
- `ConnectorError` carries `messageCode`/`messageParams`; `MESSAGE_KEY_SOURCE` links an English provider definition to its keyed original.
- `createEnglishProviderTexts(catalog)` renders a keyed provider definition to its English.

### New message keys (80)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.connectors.configuration.accountModeUnsupported`
- `jskit.connectors.configuration.apiKeyRegistration`
- `jskit.connectors.configuration.assistantActionUndeclared`
- `jskit.connectors.configuration.clientAuthenticationUnsupported`
- `jskit.connectors.configuration.clientId`
- `jskit.connectors.configuration.confidentialClientRequired`
- `jskit.connectors.configuration.credentialModeUnsupported`
- `jskit.connectors.configuration.duplicateScope`
- `jskit.connectors.configuration.invalid`
- `jskit.connectors.configuration.invalidJson`
- `jskit.connectors.configuration.noCredentials`
- `jskit.connectors.configuration.oauthFlowUnsupported`
- `jskit.connectors.configuration.otherCredentialModeField`
- `jskit.connectors.configuration.otherCredentialModeSetting`
- `jskit.connectors.configuration.providerSettings`
- `jskit.connectors.configuration.providerUnregistered`
- `jskit.connectors.configuration.refreshTokenClientCredentials`
- `jskit.connectors.configuration.refreshTokenOAuthOnly`
- `jskit.connectors.configuration.refreshTokenSharedOnly`
- `jskit.connectors.configuration.registrationSecret`
- `jskit.connectors.configuration.registrationUndefined`
- `jskit.connectors.configuration.requiredScopes`
- `jskit.connectors.configuration.schemaVersionUnsupported`
- `jskit.connectors.configuration.scopeRequired`
- `jskit.connectors.configuration.scopeUnsupported`
- `jskit.connectors.configuration.serviceAccountPerUser`
- `jskit.connectors.configuration.serviceAccountRegistration`
- `jskit.connectors.configuration.stableName`
- `jskit.connectors.configuration.valueRequired`
- `jskit.connectors.connection.ambiguousPermissionGrant`
- `jskit.connectors.connection.apiKeyBindingMissingInvalid`
- `jskit.connectors.connection.assistantActionDisabled`
- `jskit.connectors.connection.authorizationAttemptInvalidExpired`
- `jskit.connectors.connection.authorizationCallbackInvalid`
- `jskit.connectors.connection.callbackDoesNotMatchRegistration`
- `jskit.connectors.connection.callbackUrlDoesNotMeet`
- `jskit.connectors.connection.checkOperationInputValues`
- `jskit.connectors.connection.configureHttpsCallbackUrlLocal`
- `jskit.connectors.connection.connectAccountAgain`
- `jskit.connectors.connection.connectAgainPermissionRequiredOperation`
- `jskit.connectors.connection.connectAgainPermissionRequiredVerification`
- `jskit.connectors.connection.connectionNotAllowed`
- `jskit.connectors.connection.envRefreshTokenRejected`
- `jskit.connectors.connection.envSeeded`
- `jskit.connectors.connection.integrationNotConfigured`
- `jskit.connectors.connection.operationCancelled`
- `jskit.connectors.connection.operationRequiresDifferentMethod`
- `jskit.connectors.connection.operationRequiresPermissionAbsentApplication`
- `jskit.connectors.connection.providerClientIdNotConfigured`
- `jskit.connectors.connection.providerDeniedOperation`
- `jskit.connectors.connection.providerDoesNotDeclareAssistant`
- `jskit.connectors.connection.providerDoesNotImplementService`
- `jskit.connectors.connection.providerInvalidCredentialPath`
- `jskit.connectors.connection.providerNonPkceFlowRequires`
- `jskit.connectors.connection.providerOperationInvalidDestination`
- `jskit.connectors.connection.providerOperationNotAvailable`
- `jskit.connectors.connection.providerRequestFailedTryAgain`
- `jskit.connectors.connection.providerRequestLimitReached`
- `jskit.connectors.connection.providerRequiresJsonRequestBody`
- `jskit.connectors.connection.providerReturnedInvalidAccountLabel`
- `jskit.connectors.connection.providerReturnedInvalidPermissionGrant`
- `jskit.connectors.connection.providerReturnedInvalidServiceAccount`
- `jskit.connectors.connection.providerReturnedUnexpectedResponse`
- `jskit.connectors.connection.refreshTokenBindingMissingInvalid`
- `jskit.connectors.connection.requiredEnvironmentBindingMissing`
- `jskit.connectors.connection.requiredRegistrationBindingMissing`
- `jskit.connectors.connection.runtimeDoesNotYetSupport`
- `jskit.connectors.connection.selectClientCredentialsConnectService`
- `jskit.connectors.connection.selectMatchingCredentialModeVerify`
- `jskit.connectors.connection.selectServiceAccountCredentialsVerify`
- `jskit.connectors.connection.serviceAccountCredentialBindingMissing`
- `jskit.connectors.connection.serviceAccountsConnectWithoutBrowser`
- `jskit.connectors.connection.serviceAccountsDoNotUse`
- `jskit.connectors.connection.verificationScopeAbsent`
- `jskit.errors.connector_approval_required`
- `jskit.errors.connector_consent_denied`
- `jskit.errors.connector_credentials_unavailable`
- `jskit.errors.connector_provider_timeout`
- `jskit.errors.connector_storage_invalid`
- `jskit.errors.integration_configuration_invalid`

</details>

### Codes (80)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `connectors.configuration.accountModeUnsupported` | This provider does not support this account mode. |
| `connectors.configuration.apiKeyRegistration` | API keys do not use an OAuth registration. |
| `connectors.configuration.assistantActionUndeclared` | This provider does not declare this assistant action. |
| `connectors.configuration.clientAuthenticationUnsupported` | This provider does not support this client authentication method. |
| `connectors.configuration.clientId` | Check this provider's client identifier. |
| `connectors.configuration.confidentialClientRequired` | Client credentials require a confidential client. |
| `connectors.configuration.credentialModeUnsupported` | This provider configuration does not support this credential mode. |
| `connectors.configuration.duplicateScope` | Select each permission only once. |
| `connectors.configuration.invalid` | Invalid configuration. |
| `connectors.configuration.invalidJson` | Enter valid JSON. |
| `connectors.configuration.noCredentials` | This mode does not use credentials. |
| `connectors.configuration.oauthFlowUnsupported` | This provider does not support this OAuth flow. |
| `connectors.configuration.otherCredentialModeField` | This field belongs to another credential mode. |
| `connectors.configuration.otherCredentialModeSetting` | This setting belongs to another credential mode. |
| `connectors.configuration.providerSettings` | Check this provider's settings. |
| `connectors.configuration.providerUnregistered` | Install and register this provider before using it. |
| `connectors.configuration.refreshTokenClientCredentials` | Client credentials do not use a refresh token. |
| `connectors.configuration.refreshTokenOAuthOnly` | Only an OAuth connection can start from a refresh token. |
| `connectors.configuration.refreshTokenSharedOnly` | Only a shared connection can start from a refresh token in Env. |
| `connectors.configuration.registrationSecret` | Use the registration's secret reference. |
| `connectors.configuration.registrationUndefined` | Select a registration defined in this file. |
| `connectors.configuration.requiredScopes` | Include this provider's required permissions. |
| `connectors.configuration.schemaVersionUnsupported` | Use numeric schemaVersion 1; other versions require an explicit migration. |
| `connectors.configuration.scopeRequired` | Select at least one permission. |
| `connectors.configuration.scopeUnsupported` | A selected permission is not supported by this provider configuration. |
| `connectors.configuration.serviceAccountPerUser` | A service account cannot connect as each app user. |
| `connectors.configuration.serviceAccountRegistration` | Service-account credentials do not use a browser OAuth registration. |
| `connectors.configuration.stableName` | Use a stable lowercase name containing letters, digits and hyphens. |
| `connectors.configuration.valueRequired` | This value is required. |
| `connectors.connection.ambiguousPermissionGrant` | The provider did not return an unambiguous permission grant. |
| `connectors.connection.apiKeyBindingMissingInvalid` | The API key binding is missing or invalid. |
| `connectors.connection.assistantActionDisabled` | This assistant action is disabled. |
| `connectors.connection.authorizationAttemptInvalidExpired` | The authorization attempt is invalid or has expired. |
| `connectors.connection.authorizationCallbackInvalid` | The authorization callback is invalid. |
| `connectors.connection.callbackDoesNotMatchRegistration` | The callback does not match this registration. |
| `connectors.connection.callbackUrlDoesNotMeet` | The callback URL does not meet this provider's requirements. |
| `connectors.connection.checkOperationInputValues` | Check the operation's input values. |
| `connectors.connection.configureHttpsCallbackUrlLocal` | Configure an HTTPS callback URL, or a local development callback. |
| `connectors.connection.connectAccountAgain` | Connect this account again. |
| `connectors.connection.connectAgainPermissionRequiredOperation` | Connect again with the permission required for this operation. |
| `connectors.connection.connectAgainPermissionRequiredVerification` | Connect again with the permission required for verification. |
| `connectors.connection.connectionNotAllowed` | You cannot use this connection. |
| `connectors.connection.envRefreshTokenRejected` | The refresh token in Env no longer works; replace that Env value. |
| `connectors.connection.envSeeded` | This connection comes from an Env value; unlink or replace that value instead. |
| `connectors.connection.integrationNotConfigured` | This integration is not configured. |
| `connectors.connection.operationCancelled` | The operation was cancelled. |
| `connectors.connection.operationRequiresDifferentMethod` | This operation requires a different connection method. |
| `connectors.connection.operationRequiresPermissionAbsentApplication` | This operation requires a permission absent from the application's configuration. |
| `connectors.connection.providerClientIdNotConfigured` | The provider client ID is not configured. |
| `connectors.connection.providerDeniedOperation` | The provider denied this operation. |
| `connectors.connection.providerDoesNotDeclareAssistant` | This provider does not declare this assistant action. |
| `connectors.connection.providerDoesNotImplementService` | This provider does not implement service-account authorization. |
| `connectors.connection.providerInvalidCredentialPath` | This provider has an invalid credential path. |
| `connectors.connection.providerNonPkceFlowRequires` | This provider's non-PKCE flow requires a confidential client. |
| `connectors.connection.providerOperationInvalidDestination` | The provider operation has an invalid destination. |
| `connectors.connection.providerOperationNotAvailable` | This provider operation is not available. |
| `connectors.connection.providerRequestFailedTryAgain` | The provider request failed. Try again. |
| `connectors.connection.providerRequestLimitReached` | The provider's request limit was reached. |
| `connectors.connection.providerRequiresJsonRequestBody` | This provider requires a JSON request body. |
| `connectors.connection.providerReturnedInvalidAccountLabel` | The provider returned an invalid account label. |
| `connectors.connection.providerReturnedInvalidPermissionGrant` | The provider returned an invalid permission grant. |
| `connectors.connection.providerReturnedInvalidServiceAccount` | The provider returned an invalid service-account token. |
| `connectors.connection.providerReturnedUnexpectedResponse` | The provider returned an unexpected response. |
| `connectors.connection.refreshTokenBindingMissingInvalid` | The refresh token binding is missing or invalid. |
| `connectors.connection.requiredEnvironmentBindingMissing` | A required environment binding is missing. |
| `connectors.connection.requiredRegistrationBindingMissing` | A required registration binding is missing. |
| `connectors.connection.runtimeDoesNotYetSupport` | This runtime does not yet support the selected credential mode. |
| `connectors.connection.selectClientCredentialsConnectService` | Select client credentials to connect a service account. |
| `connectors.connection.selectMatchingCredentialModeVerify` | Select the matching credential mode to verify this connection. |
| `connectors.connection.selectServiceAccountCredentialsVerify` | Select service-account credentials to verify this connection. |
| `connectors.connection.serviceAccountCredentialBindingMissing` | The service-account credential binding is missing or invalid. |
| `connectors.connection.serviceAccountsConnectWithoutBrowser` | Service accounts connect without browser consent. |
| `connectors.connection.serviceAccountsDoNotUse` | Service accounts do not use an authorization callback. |
| `connectors.connection.verificationScopeAbsent` | Connection verification requires a permission absent from the application's configuration. |
| `connector_approval_required` | Approve this assistant action before continuing. |
| `connector_consent_denied` | Account access was declined. |
| `connector_credentials_unavailable` | Stored credentials could not be opened. |
| `connector_provider_timeout` | The provider request timed out. Try again. |
| `connector_storage_invalid` | Connection state could not be read safely. |
| `integration_configuration_invalid` | Integration configuration is invalid. |
