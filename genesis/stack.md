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

- Files of `application`, listed with `--list`: `npm` `run` `test:packages`
- Lint of `application`: `npm` `exec` `--no` `--` `eslint` `--max-warnings=0`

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
