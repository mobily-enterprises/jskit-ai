---
title: Security pass
description: Where a JSKIT app decides who may do what, scopes rows to a workspace or a user, limits repeated requests, keeps sessions and secrets, and runs as production, and how to try each one.
---

# Security pass

A security pass makes an app refuse what it should. Genesis's security pass
skill (`genesis-security-pass`) holds the method: map every way in, work
through authorization, sign-in, input, secrets, staging and production settings and
dependencies, prove each finding by sending the input that breaks it, and keep
a test that fails without each fix. This page says where each of those lives in
a JSKIT app. The rules it applies are already in [Typed features](/guide/framework/typed-features),
[Data access](/guide/framework/data-access), [Authentication](/guide/app-setup/authentication),
[Workspace tenancy](/guide/app-setup/multi-homing) and the [sanity checks](/guide/framework/sanity-checks).

## Who may call each route and action

- A route's `auth` is `"public"` unless it says otherwise, so a route
  registered without `auth` answers anyone. List every `/api` route with its
  `auth` (`"required"`, or `"own"` with `ownerParam` naming the route parameter
  that must be the signed-in user's id) and its `permission`, and keep each
  public route public on purpose. `"optional"` is open to anyone like
  `"public"`, but knows a caller whose session signs them in (`request.user`):
  for a route that tells its own signed-in caller more than anyone else, such
  as an invitation's full address to the account it was sent to. A signed-out
  caller is answered as on a public route, never refused.
- A workspace route registers under `/api/w/:workspaceSlug/...` with
  `contextPolicy: "required"`: the server resolves the workspace and the
  caller's membership from the slug and the session, and answers 404 before
  the handler runs, alike for a slug no workspace has and a workspace the
  caller is not in, so the answer never says a workspace exists
  ([Workspace-scoped features and routes](/guide/app-setup/multi-homing#workspace-scoped-features-and-routes)).
- A surface's access policy guards pages in the browser only; the server reads
  just `requireWorkspaceMembership: false` from it. A page hidden by
  `requireAnyPermissions`, or a command whose `useCommand({ runPermissions })`
  is false, still needs the route's own `auth` and `permission`.
- An action's `permission` is checked by the kernel before its input. A route
  that bypasses actions, reading with `await request.callOptions()`, runs no
  action permission, so its own `auth` and `permission` are its only gate
  ([Layer 1](/guide/framework/data-access#layer-1-the-table-resource)).
  An action on the `automation` channel is a tool the assistant may call as
  the typing user.
- A rule that depends on the role reads `hasPermission(context.permissions, …)`,
  never `includes()`, which misses `*` and `bookings.*` grants, and lists the
  permission in `roleCatalog.customPermissions`
  ([Role permissions](/guide/app-setup/multi-homing#role-permissions)).

## Rows stay in their workspace

- A table resource's `ownership` (`workspace`, `user`, `workspace_user`,
  `workspace_or_shared`, `system` or `public`) and its row policy scope every
  handle call to the call's `options.context`, and only the owner feature
  reaches the table ([The resource is the only door](/guide/framework/data-access#the-resource-is-the-only-door)).
  Knex past the handle, a repository that drops the call's `options`, or a
  context built by hand skips that scope: search for each. Confirm every
  `public` table is meant to be read by anyone.
- Who acts is `resolveActor(context)`; the workspace comes from the context
  only, and so does the user whose `user` or `workspace_user` rows a request
  reaches (the signed-in user, on every route), never from the body or another
  input
  ([Request context](/guide/framework/typed-features#request-context)). A row
  policy decides from `caller` and the server-resolved `context.workspace`,
  `context.membership` and `context.permissions`, never from request input.
- Jobs declare `systemScope` and narrow `systemContext(reason)` with
  `forWorkspace`, `forUser` or `forWorkspaceUser`; work done as one member runs
  in `workspaces.memberContext(…)`, which refuses a removed member as their
  request would ([Background work](/guide/framework/data-access#background-work)).
- `expectScoped()` from `@jskit-ai/resource-runtime/test` runs a path as owner
  A before and after seeding owner B, and fails when B's rows change A's answer
  or B's rows change ([Tests](/guide/framework/data-access#tests)). Give each
  workspace path one.

## Sign-in, sessions and limits

- Auth's routes are limited per client address, and local auth makes an
  account wait after repeated failures; both are on by default.
  `config.auth.rateLimits` changes a limit and `false` removes one: a removed
  limit is a finding unless the person chose it. Behind a proxy,
  `TRUSTED_PROXIES` names it (on mobilynet, the `MOBILYNET_EDGE_ADDRESSES`
  mobilynet sets names its edge), or every client shares one count
  ([Sign-in protection](/guide/app-setup/authentication#sign-in-protection)).
- Any other route that repetition can abuse (sending email or codes,
  invitations, costly reads, calls to a paid service) declares
  `rateLimit: { max, timeWindow }`, refused with 429 `kernel.http.rateLimited`.
  Each limit gets a test expecting the 429.
- Sign-in cookies are httpOnly, and in staging and production `Secure` with the `__Host-`
  prefix; `AUTH_COOKIE_SAME_SITE` is `lax` or `strict`
  ([Sign-in cookies and SameSite](/guide/app-setup/authentication#sign-in-cookies-and-samesite)).
  Every unsafe `/api` method checks its CSRF token unless the route sets
  `csrfProtection: false`; each route that does must authenticate its request
  another way, as the pass sign-in route does with its signed pass.
- A dangerous action asks for a recent second factor with `secondFactor`
  where the app uses one, and password-only sign-in sets
  `AUTH_LOCAL_PASSWORD_MIN_LENGTH=15`
  ([Second factor](/guide/app-setup/authentication#second-factor-local-auth)).
- Password recovery and a new confirmation link answer the same whether or not
  an account exists. Give the app's own invitation, lookup and sign-up routes
  the same answer.

## Staging and production settings and secrets

- `APP_ENV=staging` or `APP_ENV=production`, with `NODE_ENV=production`, set by
  the Deployment's Serve step, makes a server a staging or production server
  ([Environments](/guide/framework/environments)). There local auth requires
  `AUTH_LOCAL_SESSION_SECRET`, refuses `AUTH_DEV_BYPASS_ENABLED` and
  `AUTH_LOCAL_RECOVERY_DEV_OUTPUT`, and refuses to start without a confirmation
  sender while anyone may register
  ([Staging and production settings](/guide/framework/sanity-checks#staging-and-production-settings)).
- On an empty staging or production database the first account needs the
  setup code (403 `auth.local.setup.codeRequired`), so whoever reaches a new
  staging or production server first cannot own it. A registration or admin bootstrap of the app's own
  needs the same protection
  ([The first account in staging and production](/guide/app-setup/authentication#the-first-account-in-staging-and-production-local-auth)).
- `AUTH_LOCAL_SESSION_SECRET` and every other secret live in private Env, read
  on the server, and the Deployment generates the session secret. Nothing
  secret goes in `config/public.js`, which the browser imports, or in a
  committed `.env` file or example.
- An internal failure is a plain `Error`, which the caller sees as "Internal
  server error."; an `AppError`'s message is shown at any status, so it never
  carries internals
  ([Internal failures are plain errors](/guide/framework/typed-features#internal-failures-are-plain-errors)).
- `config.securityHeaders` sets the security headers. Staging and production
  add transport security, framing protection and a content security policy that is
  reported, not enforced, by default; enforce it once the pages run without
  violations, and read the headers on a production build
  ([Security headers](/guide/app-setup/initial-scaffolding#security-headers)).

## Try each refusal

- Boot the server in a route test and sign each person in over `app.inject`,
  one cookie jar each, sending the session's `csrfToken` as `csrf-token` with
  every write ([Tests](/guide/framework/data-access#tests)).
- Send each attack and expect its refusal: no session (401
  `auth.session.required`), a member without the route's permission (403), a
  slug of a workspace the caller is not in (404, the same answer as a slug no
  workspace has), another workspace's record id
  and `workspaceId` in the body (refused, or answered in the caller's own
  workspace), a write without `csrf-token`, and one request past each
  `rateLimit` (429). A query, path or body that does not validate, sent
  without a session or by a member without the permission of the route's
  action, must get the refusal, not field errors
  ([Routes](/guide/framework/typed-features#routes)).
- Staging and production settings: start the server with `APP_ENV=staging`, `NODE_ENV=production` and the
  test database, and check that it stops without `AUTH_LOCAL_SESSION_SECRET`,
  that registering asks for the setup code, and the response headers.
- Run `npm audit` and the focused tests of the changed files. `npm run verify`,
  the whole run, runs once, at the end, only with the person's OK.
