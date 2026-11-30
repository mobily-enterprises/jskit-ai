---
id: auth/auth-surface
title: Authentication surface
summary: Compose JSKIT authentication routes, views, profile controls, and public surface configuration without generated source.
keywords: account, auth, login, logout, password, placement, profile, reset, surface
requires: @jskit-ai/auth-core, @jskit-ai/auth-web, @jskit-ai/shell-web
---

# Authentication surface

## Use when

Use this pattern when an application needs browser login, sign-out, password
reset, and authenticated profile controls through JSKIT's auth runtime.

## Do not use when

Do not use this pattern for an API-only service, an application that delegates
all authentication UI to another product, or a second auth stack beside JSKIT.

## Product decisions

Choose the auth provider, permitted login methods, public routes, post-login
destination, account language, and which profile actions belong in the shell.
Those choices must be known before adapting the example.

## Framework APIs

Use the views, auth guard, HTTP client integration, sign-out runtime, providers,
and Playwright auth helper exported by `@jskit-ai/auth-web`. The sign-in, reset,
email change and sign-out screens show the app's identity: the pages render the app's view
wrappers (`src/views/auth/`), and each wrapper fills the default view's `brand`
slot (given `{ compact }`) with `src/components/AppBrand.vue`: the app's mark
(its initial on a `primary` tile, until the app has a logo), its name as
`index.html`'s `<title>` spells it, and on the pane one quiet line about the app
(`APP_TAGLINE`, in body-large and `on-surface-variant`, so the card's title and
message keep the eye). JSKIT lays the slot out as a pane beside the card on wide
windows and a row above it, lined up with the card, on phones and tablets;
never restyle the views' own classes. Use auth policies from `@jskit-ai/auth-core` for server
authorization.

Every application with accounts includes the managed-preview login. It is
standard, not optional: adding this pattern adds it, so a managed host's
preview can sign its browser in as an existing account without anyone asking
for it. Copy the app-owned `tools/preview-identity` executable (keep it
executable). It passes `runManagedPreviewIdentityCommand` the two facts only
the preview host knows, as that host documents them:

- `protocol`: the protocol id the host's requests carry and the responses
  echo (JSKIT's default is `jskit.preview-identity.command.v1`);
- `localHostnames`: the hostname patterns, besides loopback, that the host
  serves the preview application on (none by default).

It also passes the process environment as `env`, where the host supplies the
two exchange values per run.

Declare the executable to the host in the form the host reads. A host that
reads the project's web `Outputs` target takes this block, with the same
protocol id the executable passes:

```markdown
#### Preview identity

- Command: `tools/preview-identity`
- Protocol: `<the host's protocol id>`
- Identity types: `email` `user-id`
- Enabled environment: `AUTH_DEV_BYPASS_ENABLED`
- Secret environment: `AUTH_DEV_BYPASS_SECRET`
- Runtimes: `nodejs`
```

The preview host supplies fresh output-run-scoped values for both environment
names; users do not set them by hand, and the exchange stays disabled without
them. The person using the host chooses which existing accounts the preview may
sign in as; the application never creates users for it. JSKIT owns this
executable/library pattern; the host owns its declaration grammar, its
protocol id and its runtime behavior. The executable calls the exported
managed-preview identity library directly; it does not require a JSKIT CLI. A
project without a managed host keeps the executable; it is inert unless both
environment values are present.

An application whose browsers get in another way, so that the development
login-as route is unreachable (for example one that opens with its own key),
passes its own `exchange` instead. It receives the operation, the existing
user a `login-as` names (`{ email }` or `{ userId }`), the checked local target
origin and the fetch to reach it with, and resolves with the browser's
Set-Cookie headers and, for `login-as`, the user signed in; a refusal is an
error with a `code` and `statusCode`. JSKIT still reads and checks the request
and writes the response, and needs no development values then, so the
declaration drops the two environment names.

Choose local-auth storage through the installed capability provider. A
database-backed application installs `@jskit-ai/auth-provider-local-db-core`,
which provides `auth.local.backend`; no environment switch selects it. When no
backend package provides that capability, local auth deliberately uses its file
store. Managed preview selectors name an existing auth-backend user whose
application profile already exists; preview identity never creates or projects
a user as a side effect.

## Invariants

- Credentials and provider secrets come from environment values.
- An application with accounts ships the executable `tools/preview-identity`,
  passes it its preview host's protocol id and hostnames, and declares it to
  that host.
- Auth backend selection comes from the installed provider graph, not an
  `AUTH_LOCAL_BACKEND` environment value.
- The selected auth backend and the storage containing the application's users
  agree before registration, login, session bootstrap, or preview identity is
  exercised.
- Public auth routes do not require an existing session.
- Protected routes use the framework auth policy rather than page-local checks.
- Login, sign-out, reset and email change views use the public auth
  components/composables.
- The sign-in, reset, email change and sign-out pages render the app's view
  wrappers, which fill the `brand` slot with the app's identity (`AppBrand.vue`): a person
  always sees which app they are signing in to. Renaming the app renames
  `AppBrand.vue` with `index.html`'s `<title>`; the brand adds no heading.
- A custom login view must preserve the default view's initial session check:
  already authenticated people return to the validated requested destination.
  Process incoming login callbacks before that redirect, and keep signed-out
  people on the login form. This also covers managed preview identity changes.
- Profile placements are conditional on the current authenticated state.
- Transient mutation failures use the application toast; initial load failures
  remain in the affected surface.

## Example files

`example/` contains concrete route wrappers, editable view wrappers that show
the app's brand (`src/components/AppBrand.vue`), and the client runtime helpers
needed by an authentication surface. It also contains
the standard app-owned managed-preview identity executable,
`tools/preview-identity`. Compose their
surface and placement declarations into the application's ordinary config and
placement files.

The pages live under `src/pages/auth/`, so the app defines an `auth` surface
open to everyone in `config/public.js`, under the foundations' `public` access
policy (`surfaceAccessPolicies.public = {}`):

```js
config.surfaceDefinitions.auth = {
  id: "auth",
  label: "Sign in",
  pagesRoot: "auth",
  requiresAuth: false,
  requiresWorkspace: false,
  accessPolicyId: "public"
};
```

## Variation points

Change provider, routes, labels, page wrappers, permitted login methods, profile
placements, and post-auth destinations while retaining the runtime contracts.
An app with its own design system, not Material 3, replaces the view wrappers
with its own views on the composables behind the default views, keeping these
pages: see [Sign-in screens in an app's own design](../own-design-sign-in/PATTERN.md).

## Verification

Check that the sign-in, reset, email change and sign-out screens show the
app's name, in the pane on a wide window and in the row on a phone. Exercise
failed and successful login, sign-out, reset, an email change link, protected
navigation,
keyboard interaction, warm-cache return navigation, and browser refresh.
Open the login route with an existing authenticated session and confirm it
returns to the requested screen; repeat signed out and confirm the form remains.
Confirm `tools/preview-identity` is committed as executable, passes the protocol
id the host's declaration names, and is declared to the host as above.

## Avoid

- storing credentials in source
- copying auth repositories or session mechanics into the app
- redirect loops between public and protected surfaces
- generator commands, mutation metadata, or setup receipts
