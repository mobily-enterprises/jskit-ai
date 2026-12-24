# Subsystems

## `framework-packages` Framework packages

Owns the published JSKIT libraries, application patterns, package migrations,
browser-facing components, server runtimes, and the human and distributed agent
documentation. Packages expose explicit npm entry points so applications can
compose only the capabilities they need. The packages own the tables their
migrations create: their schemas, constraints and every query against them.
Those tables are created in the database of each application that installs the
package, by that package's migrations, so changing one is a schema change
shipped to every such application; this repository runs no database of its
own. By owning package: `agent-runtime` (agent runs, goals, summaries, summary
queue, commands), `assistant-runtime` (assistant configuration, conversations,
messages, turn requests, turn leases, memories), `auth-provider-local-db-core` (local accounts and
their identities, sessions, OAuth attempts, second factors, recovery,
registrations, sign-in failures, used passes and connection tickets),
`auth-provider-oidc-core` (OIDC clients, sessions and logout tokens),
`oidc-issuer-core` (the accounts hub's accounts, clients, email tokens, models,
rate limits and signing keys), `connectors-core` (connections and
authorization attempts), `console-core` (console settings), `database-runtime`
(HTTP rate limits), `mobile-live-updates-core` (live bundles and channels),
`payments-core` (payment accounts, catalogues, customers, entries and
top-ups),
`push-core` (push devices, settings and pauses), `realtime` (deliveries between
servers), `rewarded-core` (rewarded provider configurations, rules, unlock
receipts and watch sessions), `store-purchases-core` (purchase intents and
ledger), `users-core` (users and user settings) and `workspaces-core`
(workspaces, memberships, invites and settings). The `users` table that
`users-core` creates is referenced by the `push-core`, `store-purchases-core`
and `workspaces-core` migrations, among others.

### Source
- Directory `packages`

### Program
- `genesis/program/framework/application-runtime.md`
- `genesis/program/framework/data-and-resources.md`
- `genesis/program/framework/identity-and-workspaces.md`
- `genesis/program/framework/assistant-and-integrations.md`
- `genesis/program/framework/web-experiences.md`
- `genesis/program/framework/phone-apps.md`
- `genesis/program/framework/agents.md`
- `genesis/program/framework/material-design.md`
- `genesis/program/documentation/guidance.md`

### Data owned
- Table `database` `default` `agent_runs`
- Table `database` `default` `agent_goals`
- Table `database` `default` `agent_summaries`
- Table `database` `default` `agent_summary_queue`
- Table `database` `default` `agent_commands`
- Table `database` `default` `assistant_config`
- Table `database` `default` `assistant_conversations`
- Table `database` `default` `assistant_messages`
- Table `database` `default` `assistant_turn_requests`
- Table `database` `default` `assistant_turn_leases`
- Table `database` `default` `assistant_memories`
- Table `database` `default` `auth_local_users`
- Table `database` `default` `auth_local_identities`
- Table `database` `default` `auth_local_sessions`
- Table `database` `default` `auth_local_oauth_attempts`
- Table `database` `default` `auth_local_second_factors`
- Table `database` `default` `auth_local_recovery`
- Table `database` `default` `auth_local_registrations`
- Table `database` `default` `auth_local_sign_in_failures`
- Table `database` `default` `auth_local_used_passes`
- Table `database` `default` `auth_local_connection_tickets`
- Table `database` `default` `auth_oidc_clients`
- Table `database` `default` `auth_oidc_sessions`
- Table `database` `default` `auth_oidc_logout_tokens`
- Table `database` `default` `oidc_issuer_accounts`
- Table `database` `default` `oidc_issuer_clients`
- Table `database` `default` `oidc_issuer_email_tokens`
- Table `database` `default` `oidc_issuer_models`
- Table `database` `default` `oidc_issuer_rate_limits`
- Table `database` `default` `oidc_issuer_signing_keys`
- Table `database` `default` `connector_connections`
- Table `database` `default` `connector_authorization_attempts`
- Table `database` `default` `console_settings`
- Table `database` `default` `http_rate_limits`
- Table `database` `default` `mobile_bundles`
- Table `database` `default` `mobile_bundle_channels`
- Table `database` `default` `payment_accounts`
- Table `database` `default` `payment_catalogues`
- Table `database` `default` `payment_customers`
- Table `database` `default` `payment_entries`
- Table `database` `default` `payment_top_ups`
- Table `database` `default` `push_devices`
- Table `database` `default` `push_settings`
- Table `database` `default` `push_pauses`
- Table `database` `default` `realtime_deliveries`
- Table `database` `default` `rewarded_provider_configs`
- Table `database` `default` `rewarded_rules`
- Table `database` `default` `rewarded_unlock_receipts`
- Table `database` `default` `rewarded_watch_sessions`
- Table `database` `default` `store_purchase_intents`
- Table `database` `default` `store_purchase_ledger`
- Table `database` `default` `users`
- Table `database` `default` `user_settings`
- Table `database` `default` `workspaces`
- Table `database` `default` `workspace_memberships`
- Table `database` `default` `workspace_invites`
- Table `database` `default` `workspace_settings`

### Data used
- Nothing.

## `developer-tooling` Developer tooling

Owns the package catalogue, package-graph checks, shared lint configuration,
test helpers used to develop the workspace, the published release tool
(`tooling/jskit-release`, `@jskit-ai/release` with its `jskit-release` command)
that prepares, publishes and pins releases, and the Material 3 screenshot
baselines (`tooling/material-baselines`) that `npm run test:material-baselines`
compares against. The repository-operations subsystem calls the release tool
through the root `package.json` scripts.

### Source
- Directory `tooling`

### Program
- `genesis/program/tooling/catalogue.md`
- `genesis/program/operations/release.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `repository-operations` Repository operations

Owns workspace-level verification, generated-artifact checks, the root scripts
that run release preparation and publication, and continuous-integration
orchestration.
The more specific package and tooling directories retain ownership of their own
implementation.

### Source
- Directory `.`

### Program
- `genesis/program/operations/repository-lifecycle.md`

### Data owned
- Nothing.

### Data used
- Nothing.
