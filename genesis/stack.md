# Stack

## Stack packages
- `genesis-stack`

## Components
- `nodejs`
- `jskit`
- `vue`
- `mysql`
- `postgresql`
- `sqlite`
- `shell`

## Environment files

- Nothing.

## Environment defaults

- Default `DB_CLIENT`: `mysql2`

## Resources

```json genesis-resource
{
  "id": "database",
  "kind": "mysql",
  "environmentAlternatives": [
    {
      "bindings": {
        "database": "DB_NAME",
        "host": "DB_HOST",
        "password": "DB_PASSWORD",
        "port": "DB_PORT",
        "username": "DB_USER"
      },
      "allowEmpty": ["password"],
      "preferred": true
    }
  ],
  "optionalBindings": {
    "testDatabase": "TEST_DB_NAME"
  }
}
```

## Verification

- Verify `application`: `npm` `run` `verify`

## Test files

- Files of `application` matching `packages/**/*.test.js` `tooling/**/*.test.js` `tooling/**/*.test.mjs`: `npm` `run` `test:packages` `--`
- Lint of `application`: `npm` `exec` `--no` `--` `eslint` `--max-warnings=0`

## Test locations

- `packages/agent-docs/patterns/minimal-foundation/example/tests/`
- `packages/agent-docs/patterns/shell-foundation/example/tests/`
- `packages/agent-docs/skills/jskit/references/patterns/app/minimal-foundation/example/tests/`
- `packages/agent-docs/skills/jskit/references/patterns/app/shell-foundation/example/tests/`
- `packages/agent-docs/skills/jskit/references/patterns/shell/application-shell/example/tests/`
- `packages/agent-docs/test/`
- `packages/agent-runtime/test/`
- `packages/agent/test/`
- `packages/architecture-inspector/test/`
- `packages/assistant-core/test/`
- `packages/assistant-runtime/fixtures/route-teardown/`
- `packages/assistant-runtime/test/`
- `packages/assistant-voice-sherpa/test/`
- `packages/assistant-voice/test/`
- `packages/auth-core/test/`
- `packages/auth-pass/test/`
- `packages/auth-provider-local-core/test/`
- `packages/auth-provider-local-db-core/test/`
- `packages/auth-provider-oidc-core/test/`
- `packages/auth-provider-supabase-core/test/`
- `packages/auth-web/test/`
- `packages/connector-google-calendar/test/`
- `packages/connectors-catalog/test/`
- `packages/connectors-core/test/`
- `packages/connectors-web/test/`
- `packages/console-core/test/`
- `packages/console-web/test/`
- `packages/crud-core/test/`
- `packages/database-runtime-mysql/test/`
- `packages/database-runtime-postgres/test/`
- `packages/database-runtime/test/`
- `packages/http-runtime/test/`
- `packages/http-web/test/`
- `packages/kernel/client/appConfig.test.js`
- `packages/kernel/client/asyncModuleRecovery.test.js`
- `packages/kernel/client/componentInteraction.test.js`
- `packages/kernel/client/componentRegistry.test.js`
- `packages/kernel/client/i18n.test.js`
- `packages/kernel/client/moduleBootstrap.test.js`
- `packages/kernel/client/pageRedirects.test.js`
- `packages/kernel/client/shellBootstrap.test.js`
- `packages/kernel/client/shellRouting.test.js`
- `packages/kernel/client/unsavedEdits.test.js`
- `packages/kernel/client/vite/clientBootBundle.test.js`
- `packages/kernel/client/vite/clientBootstrapPlugin.test.js`
- `packages/kernel/client/vite/clientBuildId.test.js`
- `packages/kernel/client/vite/clientDependencyScan.test.js`
- `packages/kernel/internal/node/installedPackages.test.js`
- `packages/kernel/server/actions/actionCatalogue.test.js`
- `packages/kernel/server/actions/actionDefinitions.test.js`
- `packages/kernel/server/actions/actionEvents.test.js`
- `packages/kernel/server/actions/actionPolicy.test.js`
- `packages/kernel/server/actions/executionContext.test.js`
- `packages/kernel/server/actions/policies.test.js`
- `packages/kernel/server/actions/registry.test.js`
- `packages/kernel/server/exportPolicy.test.js`
- `packages/kernel/server/features/defineFeature.test.js`
- `packages/kernel/server/http/appEnvironmentPage.test.js`
- `packages/kernel/server/http/capabilityHttpRuntime.test.js`
- `packages/kernel/server/http/closingConnections.test.js`
- `packages/kernel/server/http/errorHandling.test.js`
- `packages/kernel/server/http/lib/actionRouteScope.test.js`
- `packages/kernel/server/http/lib/routeValidator.test.js`
- `packages/kernel/server/http/processRateLimits.test.js`
- `packages/kernel/server/http/redirectHosts.test.js`
- `packages/kernel/server/http/responseSerializationFailure.test.js`
- `packages/kernel/server/http/responseSerializerFactory.test.js`
- `packages/kernel/server/http/routeActionAuthorization.test.js`
- `packages/kernel/server/http/routeRateLimits.test.js`
- `packages/kernel/server/http/routeResults.test.js`
- `packages/kernel/server/http/routeSecondFactor.test.js`
- `packages/kernel/server/http/routeValidationSchemas.test.js`
- `packages/kernel/server/http/securityHeaders.test.js`
- `packages/kernel/server/http/trustedProxies.test.js`
- `packages/kernel/server/http/validationErrorCodes.test.js`
- `packages/kernel/server/http/webBuild.test.js`
- `packages/kernel/server/i18n.test.js`
- `packages/kernel/server/platform/installedRuntime.test.js`
- `packages/kernel/server/platform/providerRuntime/capabilityProviderLoader.test.js`
- `packages/kernel/server/platform/providerRuntime/packageCatalog.test.js`
- `packages/kernel/server/platform/staticInstalledRuntime.test.js`
- `packages/kernel/server/platform/surfaceRuntime.test.js`
- `packages/kernel/server/runtime/appEnvironment.test.js`
- `packages/kernel/server/runtime/bootstrapRuntime.test.js`
- `packages/kernel/server/runtime/errors.test.js`
- `packages/kernel/server/runtime/eventRuntime.test.js`
- `packages/kernel/server/runtime/healthRuntime.test.js`
- `packages/kernel/server/runtime/requestUrl.test.js`
- `packages/kernel/server/runtime/serviceAuthorization.test.js`
- `packages/kernel/server/support/appConfig.test.js`
- `packages/kernel/server/support/appConfigFiles.test.js`
- `packages/kernel/server/support/fileLock.test.js`
- `packages/kernel/server/support/importFreshModuleFromAbsolutePath.test.js`
- `packages/kernel/server/support/symlinkSafeRequire.test.js`
- `packages/kernel/shared/capabilities/runtime.test.js`
- `packages/kernel/shared/i18n/index.test.js`
- `packages/kernel/shared/support/formatDateTime.test.js`
- `packages/kernel/shared/support/jsonApiFieldsets.test.js`
- `packages/kernel/shared/support/linkPath.test.js`
- `packages/kernel/shared/support/listenerSet.test.js`
- `packages/kernel/shared/support/loopback.test.js`
- `packages/kernel/shared/support/mobileConfig.test.js`
- `packages/kernel/shared/support/normalize.test.js`
- `packages/kernel/shared/support/permissions.test.js`
- `packages/kernel/shared/support/pickOwnProperties.test.js`
- `packages/kernel/shared/support/providerLogger.test.js`
- `packages/kernel/shared/support/queryPath.test.js`
- `packages/kernel/shared/support/queryResilience.test.js`
- `packages/kernel/shared/support/returnToPath.test.js`
- `packages/kernel/shared/support/shellLayoutTargets.test.js`
- `packages/kernel/shared/support/sorting.test.js`
- `packages/kernel/shared/support/visibility.test.js`
- `packages/kernel/shared/surface/apiPaths.test.js`
- `packages/kernel/shared/surface/registry.test.js`
- `packages/kernel/shared/surface/runtime.test.js`
- `packages/kernel/shared/validators/composeSchemaDefinitions.test.js`
- `packages/kernel/shared/validators/createCursorListValidator.test.js`
- `packages/kernel/shared/validators/cursorPaginationQueryValidator.test.js`
- `packages/kernel/shared/validators/jsonRestSchemaFieldErrors.test.js`
- `packages/kernel/shared/validators/mergeObjectSchemas.test.js`
- `packages/kernel/shared/validators/recordIdParamsValidator.test.js`
- `packages/kernel/shared/validators/resourceRequiredMetadata.test.js`
- `packages/kernel/shared/validators/schemaDefinitions.test.js`
- `packages/kernel/test/`
- `packages/material-web/test/`
- `packages/mobile-capacitor/test/`
- `packages/mobile-live-updates-core/test/`
- `packages/oidc-issuer-core/test/`
- `packages/payments-core/test/`
- `packages/payments-web/test/`
- `packages/push-core/test/`
- `packages/push-web/test/`
- `packages/realtime/test/`
- `packages/resource-core/test/`
- `packages/resource-crud-core/test/`
- `packages/resource-runtime/test/`
- `packages/rewarded-core/test/`
- `packages/rewarded-web/test/`
- `packages/shell-web/patterns/application-shell/example/tests/`
- `packages/shell-web/test/`
- `packages/storage-runtime/test/`
- `packages/store-purchases-core/test/`
- `packages/store-purchases-web/test/`
- `packages/uploads-image-web/test/`
- `packages/uploads-runtime/test/`
- `packages/users-core/test/`
- `packages/users-web/test/`
- `packages/workspaces-core/test/`
- `packages/workspaces-web/test/`
- `scripts/build-agent-docs.test.mjs`
- `scripts/check-ci-contract.test.mjs`
- `scripts/check-generated-files.test.mjs`
- `scripts/check-generated-reference-paths.test.mjs`
- `scripts/check-runtime-dependencies.test.mjs`
- `scripts/test-browser.test.mjs`
- `scripts/test-packages.test.mjs`
- `scripts/test-postgres.test.mjs`
- `scripts/test-sqlite.test.mjs`
- `tooling/config-eslint/test/`
- `tooling/jskit-catalog/test/`
- `tooling/jskit-release/test/`
- `tooling/testUtils/test/`

## Deployment

- Production: managed by `GitHub Pages` at `https://mobily-enterprises.github.io/jskit-ai/`

## Outputs

### Target `docs`: Documentation site

- Default.
- Mode: `interactive`
- Runtimes: `nodejs`
- Run `Develop`: `npm` `run` `docs:dev` `--` `--host` `{host}` `--port` `{port}`

#### Presentation

- Kind: `web`
- Preferred port: `3000`
- URL path: `/`
- Ready when: `GET` `/` returns `200`

### Target `test-app`: Browser test fixtures

- Mode: `interactive`
- Data: `test`
- Runtimes: `nodejs`
- Run `Serve the browser test fixtures`: `node_modules/.bin/jskit` `browser-test-server` `{host}` `{port}` `{workers}`

#### Presentation

- Kind: `web`
- URL path: `/`
- Ready when: `GET` `/__jskit/health` returns `200`

## Resource estimates

### Output `docs`

- Startup typical MiB: `1024`
- Startup high MiB: `1536`
- Running typical MiB: `768`
- Running high MiB: `1536`

### Output `test-app`

- Startup typical MiB: `128`
- Startup high MiB: `256`
- Running typical MiB: `256`
- Running high MiB: `512`

### Workspace setup

- Typical MiB: `1024`
- High MiB: `1536`

## UI discovery

### Discovery `vue-pages`: Documentation pages

- Adapter: `jskit`
- Surface: `docs`
- Mode: `filesystem`
- Page root: `packages/agent-docs/site`
- Registration: `packages/agent-docs/site/.vitepress/config.mjs`
- Component root: `packages/agent-docs/site/.vitepress/theme`

## Package discovery

### Discovery `npm`: Direct dependencies of the root and of each workspace package

- Adapter: `npm`
- Manifest: `package.json`
- Manifest: `packages/agent/package.json`
- Manifest: `packages/agent-docs/package.json`
- Manifest: `packages/agent-runtime/package.json`
- Manifest: `packages/architecture-inspector/package.json`
- Manifest: `packages/assistant-core/package.json`
- Manifest: `packages/assistant-runtime/package.json`
- Manifest: `packages/assistant-voice/package.json`
- Manifest: `packages/assistant-voice-sherpa/package.json`
- Manifest: `packages/auth-core/package.json`
- Manifest: `packages/auth-pass/package.json`
- Manifest: `packages/auth-provider-local-core/package.json`
- Manifest: `packages/auth-provider-local-db-core/package.json`
- Manifest: `packages/auth-provider-oidc-core/package.json`
- Manifest: `packages/auth-provider-supabase-core/package.json`
- Manifest: `packages/auth-web/package.json`
- Manifest: `packages/connector-google-calendar/package.json`
- Manifest: `packages/connectors-catalog/package.json`
- Manifest: `packages/connectors-core/package.json`
- Manifest: `packages/connectors-web/package.json`
- Manifest: `packages/console-core/package.json`
- Manifest: `packages/console-web/package.json`
- Manifest: `packages/crud-core/package.json`
- Manifest: `packages/database-runtime/package.json`
- Manifest: `packages/database-runtime-mysql/package.json`
- Manifest: `packages/database-runtime-postgres/package.json`
- Manifest: `packages/http-runtime/package.json`
- Manifest: `packages/http-web/package.json`
- Manifest: `packages/resource-runtime/package.json`
- Manifest: `packages/kernel/package.json`
- Manifest: `packages/material-web/package.json`
- Manifest: `packages/mobile-capacitor/package.json`
- Manifest: `packages/mobile-live-updates-core/package.json`
- Manifest: `packages/oidc-issuer-core/package.json`
- Manifest: `packages/payments-core/package.json`
- Manifest: `packages/payments-web/package.json`
- Manifest: `packages/push-core/package.json`
- Manifest: `packages/push-web/package.json`
- Manifest: `packages/realtime/package.json`
- Manifest: `packages/resource-core/package.json`
- Manifest: `packages/resource-crud-core/package.json`
- Manifest: `packages/rewarded-core/package.json`
- Manifest: `packages/rewarded-web/package.json`
- Manifest: `packages/shell-web/package.json`
- Manifest: `packages/storage-runtime/package.json`
- Manifest: `packages/store-purchases-core/package.json`
- Manifest: `packages/store-purchases-web/package.json`
- Manifest: `packages/uploads-image-web/package.json`
- Manifest: `packages/uploads-runtime/package.json`
- Manifest: `packages/users-core/package.json`
- Manifest: `packages/users-web/package.json`
- Manifest: `packages/workspaces-core/package.json`
- Manifest: `packages/workspaces-web/package.json`
- Manifest: `tooling/config-eslint/package.json`
- Manifest: `tooling/jskit-catalog/package.json`
- Manifest: `tooling/jskit-release/package.json`
- Manifest: `tooling/testUtils/package.json`
- Package root: `node_modules`

## Workspace setup

- Prepare `Install dependencies` with `nodejs` when `package-lock.json` exists: `npm` `ci`

## Connected development

- Default package type: `npm`
