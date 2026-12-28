# Authentication

JSKIT separates provider-neutral authentication behavior, one selected identity
provider, and the browser authentication surface.

For local authentication:

```bash
npx jskit add @jskit-ai/auth-provider-local-core @jskit-ai/auth-web
```

For Supabase authentication:

```bash
npx jskit add @jskit-ai/auth-provider-supabase-core @jskit-ai/auth-web
```

To sign in through an accounts hub or another OpenID Connect issuer (see
[Sign in through an OIDC issuer](/guide/app-setup/sign-in-through-oidc-issuer)):

```bash
npx jskit add @jskit-ai/auth-provider-oidc-core @jskit-ai/auth-web
```

The dependency graph supplies `@jskit-ai/auth-core`. Do not install two
providers for the same `auth.service` capability.

With local auth, another application's server can also call the app's bearer
routes as one of its users at a time, with a service key an administrator
makes, or as one person, with that person's own user key: see
[Service keys](/guide/app-setup/service-keys).

## Provider ownership

The selected provider owns identity verification and sessions. The application
owns permitted login methods, visible OAuth providers, public routes,
post-login destinations, surface access policy, and secret injection.

Use the `auth/auth-surface` pattern for login, sign-out, reset, guards, profile
placements, HTTP integration, and the managed-preview login. Use
`auth/supabase-auth` for the Supabase environment and configuration shape, and
`auth/oidc-sign-in` for an OpenID Connect issuer.

## Managed-preview login is standard

An application with accounts always includes the managed-preview login, whether
or not anyone asked for it. Adding authentication adds both parts from the
`auth/auth-surface` pattern:

- the committed, executable `tools/preview-identity` from its example, which
  passes `runManagedPreviewIdentityCommand` the preview host's protocol id, the
  hostnames, besides loopback, that the host serves the app on, and the process
  environment;
- its declaration to the preview host in the form that host reads (for a host
  that reads the web `Outputs` target, the pattern's `#### Preview identity`
  block: Command `tools/preview-identity`, the same protocol id, Identity types
  `email` `user-id`, Enabled environment `AUTH_DEV_BYPASS_ENABLED`, Secret
  environment `AUTH_DEV_BYPASS_SECRET`, Runtimes `nodejs`).

The preview host supplies both environment values per run, so a managed
preview can sign its browser in as an existing account. Which accounts it may
use stays the person's choice; the application never creates users for it, and
the exchange is inert without both values.

An application whose browsers get in another way, where the development
login-as route is unreachable, passes `runManagedPreviewIdentityCommand` its own
`exchange`, which signs the preview browser in or out and returns its
Set-Cookie headers; its declaration then names no environment values (see the
`auth/auth-surface` pattern).

## Server boundary

`@jskit-ai/auth-core` exposes the policy, actor, extension, and action contracts.
Protected server operations declare an auth policy; they do not trust a hidden
button or a page-local session check. Other packages extend auth through the
public extension capability rather than replacing the auth service.

## When the app profile is synchronized

With users-core, every signed-in identity has an app profile (a `users` row),
and synchronizing it also ensures the user's settings and runs the profile-sync
lifecycle, where workspaces-core provisions the personal workspace. The
providers synchronize in full at sign-in, registration, account changes and
each session refresh (local auth: when the 15-minute access token has expired).
An ordinary request checks its session as always, then reads the
profile once: it synchronizes in full only when the profile is missing or its
email, whether that email is confirmed, its display name or its provider
identity no longer matches the identity the request carries.

So a name or email changed at the provider shows at the next request, while a
personal workspace, owner membership or settings row deleted while the person
is signed in comes back at their next sign-in or session refresh, not at their
next request. Authorization never rests on those rows: sign-out and revoked
sessions take effect at the next request.

Each request reads its session and its user, two statements with no
transaction around them (the local auth backend's `withRecords`, beside
`withTransaction`; a custom `auth.local.backend` implements both), so a
revoked session or a disabled account is refused from the next request on
without the request paying a transaction's `BEGIN` and `COMMIT`.

## Sign-in protection

Three limits slow down password guessing, and all are on by default.

**Per client address.** Every auth route that can be abused by repetition
declares a `rateLimit`, which the kernel enforces for each client address. A
request over it is refused with status 429, the code `kernel.http.rateLimited`
and a `Retry-After` header. `params.count` is the wait in `params.unit`
(`"second"`, `"minute"` or `"hour"`) and `params.retryAfterSeconds` the seconds
to wait: a wait under a minute is worded in seconds, one under an hour in
minutes, and one of an hour or more in hours, rounded up ("Too many requests.
Try again in 1 hour."), with the `messageCode` `kernel.http.rateLimitedMinutes`
or `kernel.http.rateLimitedHours` for minutes or hours. The
defaults, per minute: `login`, `register`, `registerConfirm`,
`loginOtpRequest`, `loginOtpVerify` and `emailChangeConfirm` 10;
`registerConfirmationResend`, `passwordForgot` and `emailChange` 5;
`oauthStart`, `oauthComplete`, `appleCallback` (Sign in with Apple's form post), `passSignIn`,
`passwordRecovery`, `passwordReset` and `registerConfirmationInspect` 20; `devLoginAs`,
`appSessionRefresh`, `appSessionRevoke` and `registerConfirmationStatus` 30; `sessionTicket`,
`sessionLink` and `appleNotifications` (Apple's servers' account notifications) 60. Change one in the application's server configuration;
`false` removes it:

```js
// config/server.js
config.auth = {
  ...config.auth,
  rateLimits: {
    login: { max: 5, timeWindow: "1 minute" },
    oauthStart: false
  }
};
```

A route name auth does not have, or a value that is neither
`{ max, timeWindow }` nor `false`, stops startup. `max` must be a positive
integer, and `timeWindow` a positive number of milliseconds or text such as
`"30 seconds"` or `"1 hour"`; anything else stops startup too.

The address is Fastify's `request.ip`. Behind a reverse proxy every request
comes from the proxy, so all clients would share one count. The app's
`server.js` creates Fastify with
`trustProxy: resolveTrustedProxies(runtimeEnv)` (from
`@jskit-ai/kernel/server/http`), which names the proxies in front of the
server. Only those proxies' `X-Forwarded-For` (and `-Host` and `-Proto`) is
believed, so each client behind them has its own count and a client that sends
the header itself changes nothing. Plain `jskit check` fails a `server.js` that
creates Fastify without a `trustProxy` option (`server/trust-proxy`), as an
application started before this setup does; a `trustProxy` the application sets
itself is its own choice.

- **On mobilynet, nothing needs setting.** mobilynet gives every app it runs
  `MOBILYNET_EDGE_ADDRESSES`: the addresses its edge connects to the app's
  machine from, comma-separated. With `TRUSTED_PROXIES` unset, the server
  believes those addresses and `loopback`. Each entry must be one IPv4 or IPv6
  address; a range, a range name, `true` or a hop count there stops startup
  with an error naming `MOBILYNET_EDGE_ADDRESSES` and the entry, because what
  the hosting provider sets must never make the server believe more than the
  addresses it lists.
- **Elsewhere, set `TRUSTED_PROXIES`:** the addresses or ranges of the proxies
  in front of the server, comma-separated, in Fastify's `trustProxy` syntax
  (`10.0.0.5`, `10.0.0.0/24`, `fd00::/8`, or `loopback`, `linklocal` or
  `uniquelocal`), for example `TRUSTED_PROXIES=loopback,10.0.0.5`. It is the
  app owner's choice: when it is set, it is the whole list, also on mobilynet,
  and `MOBILYNET_EDGE_ADDRESSES` is not read. `true` and hop counts stop
  startup, because they believe a header any client can send. Name the
  narrowest addresses that are only your proxies: a private range shared with
  other machines lets each of them choose its address.

With neither set, only a proxy on the same machine (`loopback`) is believed.

**Per account (local auth).** After 5 failed sign-ins in a row for one email,
that email must wait 30 seconds before its next attempt; each further failure
doubles the wait, up to an hour (NIST SP 800-63B's example). While it waits,
sign-in is refused, even with the right password, with status 429, the code
`auth.local.login.locked` (`params.count` minutes, `params.retryAfterSeconds`)
and `Retry-After`: "Password sign-in for this email address is paused for 2
minutes after too many failed attempts. Try again after that." Emails without an
account are counted the same way, and the refusal names the email address,
never an account, so the wait says nothing about which accounts exist.
`DefaultLoginView` then shows the wait and, beside it, the other ways forward
the app offers: **Reset your password** where password recovery is set up,
**Create an account** where registration is open to this visitor, and its
provider buttons where providers are configured. A successful sign-in forgets the
failures, and so does a day without one. Waits are temporary and password
recovery is never blocked: completing a password reset ends the wait, so an
attacker who keeps an account waiting cannot keep its owner out. The failures
are kept in the file store (`sign-in-failures.passwd`) or, with
`@jskit-ai/auth-provider-local-db-core`, in the `auth_local_sign_in_failures`
table (run `npm run db:migrate`).

**Attempts per account (local auth).** Each email address may try password
sign-in 10 times in 15 minutes, right passwords included, whether or not it has
an account. Each attempt is counted before its password is checked, in
`runtime.http.rate-limits`, so every server of an application with
`@jskit-ai/database-runtime` shares one count (the `http_rate_limits` table;
run `npm run db:migrate`), and attempts sent at once all count; without it,
each server counts its own. An attempt over the limit is refused, without
checking the password, until the window ends: status 429, the same code
`auth.local.login.locked` (so `DefaultLoginView` shows the other ways forward),
`messageCode` `auth.local.login.rateLimited` ("Password sign-in for this email
address is paused for 15 minutes after too many attempts. Try again after
that."), `params.count` minutes, `params.retryAfterSeconds` and `Retry-After`.
Provider sign-in, one-time pass sign-in and password recovery are not limited by
it, and sessions already signed in stay signed in.

| Env | Default | Meaning |
| --- | --- | --- |
| `AUTH_LOCAL_SIGN_IN_FAILURES_BEFORE_WAIT` | `5` | Failed sign-ins in a row before the account waits, 1 to 100. |
| `AUTH_LOCAL_SIGN_IN_FIRST_WAIT_SECONDS` | `30` | The first wait. |
| `AUTH_LOCAL_SIGN_IN_MAX_WAIT_SECONDS` | `3600` | The longest wait, at least the first. |
| `AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT` | `10` | Password sign-in attempts one email address may make in a window, right passwords included. |
| `AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS` | `900` | That window, at most 86400. |
| `AUTH_LOCAL_PASSWORD_MIN_LENGTH` | `8` | The shortest password local auth accepts, 8 to 64. |

NIST SP 800-63B-4 asks for at least 15 characters when a password is the only
sign-in factor, and at least 8 when it is used with another factor; set
`AUTH_LOCAL_PASSWORD_MIN_LENGTH=15` for password-only sign-in. Passwords up to
128 characters are accepted.

The login page shows either refusal, translated, with the wait.

**Sign-in events (local auth).** Each sign-in and each refused one is an
event, for a page that lists an account's sign-ins or for an audit log:
`type` (`signedIn` or `failed`), `method` (`password`, `registration`,
`confirmation`, `recovery`, `pass`, or `provider` with `provider`, such as
`google`), a refusal's `reason` (`invalidCredentials`, `locked`,
`unconfirmed` or `disabled`), `userId` (the local account, "" when the email
names none), `email`, the request's `ip` and `userAgent`, and `at`; never a
password, secret or token. An application that keeps them installs the
`auth.local.sign-in-events` capability, a function given each event
(`AuthLocalSignInEvent` in `@jskit-ai/auth-provider-local-core/server/types`),
and stores them in a table of its own, with how long it keeps them. It is
called after the request has answered, so a refused sign-in takes the same
time whatever it does; when it fails, local auth logs the failure, and a
stopping server waits for it a while. Without one, local auth logs each event.

## Sign-in cookies and SameSite

Local auth's cookies (access, refresh, recovery and OAuth attempt) and
auth-core's CSRF cookie are httpOnly, at `Path=/`, and in staging and production Secure
with the `__Host-` prefix. One setting gives them all their SameSite:

| Env | Default | Meaning |
| --- | --- | --- |
| `AUTH_COOKIE_SAME_SITE` | `lax` | `lax` or `strict`, letter case and spaces aside. Any other value, `none` included, stops startup, naming the setting. |

`lax` sends the cookies with a top-level navigation that another site starts,
such as a link in a webmail page; `strict` keeps them off every request
another site starts. A site is the scheme and registrable domain, so
applications on sibling subdomains of one registrable domain are one site and
their requests carry the cookies either way; the `__Host-` prefix is what
stops a sibling from setting them.

With `strict`, a page opened from another site loads without the cookies, and
its own requests then carry them, so it shows the person signed in. An
application's JSKIT server sends every page the same, whatever its cookies;
only `/api` requests read the session. Sign-in through Google, Microsoft or
GitHub keeps working: the provider's cross-site return to `/auth/login` only
loads the login page, and the attempt cookie is read by that page's own
`POST /api/oauth/complete`, a same-origin request, which carries Strict
cookies. What `strict` does change: an `/api` GET route that a link on another
site opens directly, such as a download, gets no session.

With the Supabase or OIDC provider the setting applies to the CSRF cookie only;
those providers' own cookies stay `Lax`.

## Second factor (local auth)

Local auth offers a second factor: codes from an authenticator app (TOTP,
RFC 6238), with ten single-use recovery codes for a person who loses the app.
Each account has at most one authenticator. Requiring it is the application's
choice, route by route or role by role; nothing asks for it by default.
OIDC and Supabase sign-in answer `AUTH_OPERATION_UNSUPPORTED`, and
`features.secondFactor` in the auth capabilities is false there.

**Setting it up.** In staging and production, set `AUTH_LOCAL_SECOND_FACTOR_KEY` to a
random secret of at least 32 characters, and `APP_PUBLIC_URL`, whose host the
authenticator app shows beside the codes; without the key a staging or production server
has no second factor. In development and test the session secret stands in for the
key. The key seals each account's authenticator secret (AES-256-GCM, bound to
the account) and keys the hashes of its recovery codes, so keep it: a factor
sealed under one key does not open under another, and verifying it then fails
as a server error until the factor is reset. With
`@jskit-ai/auth-provider-local-db-core`, run `npm run db:migrate` (the
`auth_local_second_factors` table and the sessions' `second_factor_at`
column); the file store keeps factors in `second-factors.passwd`.

**Asking for it.** A route asks with `secondFactor`, beside `auth: "required"`
(or `"own"`): `true` for a second factor proved at any time in the session,
`{ maxAgeSeconds }` for one proved that recently, for a dangerous action. A
session that has not proved it is refused, after its CSRF token, sign-in and
permission pass, with 403 `auth.secondFactor.required` (`params.maxAgeSeconds`
when the route names one):

```js
router.register("GET", "/api/console/accounts", { auth: "required", permission: "console.read", secondFactor: true }, listAccounts);
router.register("POST", "/api/console/refunds", { auth: "required", permission: "console.refund", secondFactor: { maxAgeSeconds: 300 } }, refund);
```

When the requirement depends on more than the route, such as the actor's role,
an action asks for it itself; a call without a request (the server's own code)
is refused too:

```js
import { requireSecondFactor } from "@jskit-ai/auth-core/server/secondFactor";
import { resolveRequest } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";

execute(input, context) {
  if (isStaff(context.actor)) {
    requireSecondFactor(resolveRequest(context), { maxAgeSeconds: 300 });
  }
  // ...
}
```

**What the person does.** `@jskit-ai/auth-web` adds the routes under
`/api/second-factor` and three components, each imported from its own path
under `@jskit-ai/auth-web/client/views/` so that only a page that shows one
loads it (the settings' QR code library included). `SecondFactorSettings`
sets an authenticator up (a QR code and the key as text, shown once, then the
app's first code), shows the recovery codes once (to copy, or to download as
`recovery-codes.txt`), replaces them, and removes the authenticator, each with
a code or a recovery code; an app places it as an account settings section,
whose title names it ("Authenticator app"). It emits `codes-saved` when the
person says they saved a new set of codes, so a page that needs an
authenticator before it goes on, such as a console's way in, goes on then.
`SecondFactorPrompt` proves the session's second factor on a page of the app's.
For a route that asks for a recent code, `useSecondFactorStepUp()` runs the
request, and when it is refused with `auth.secondFactor.required` opens
`SecondFactorDialog` and runs it again after the code; cancelling throws the
refusal to the caller. The dialog gives focus back to the element that had it
when it opened (the control that sent the request), after the code as after a
cancel:

```vue
<script setup>
import { useSecondFactorStepUp } from "@jskit-ai/auth-web/client";
import SecondFactorDialog from "@jskit-ai/auth-web/client/views/SecondFactorDialog";

const { open, run, verified, cancel } = useSecondFactorStepUp();
const refund = () => run(() => api.refund(orderId));
</script>

<template>
  <v-btn @click="refund">Refund</v-btn>
  <SecondFactorDialog :open="open" @verified="verified" @cancel="cancel" />
</template>
```

`isSecondFactorRequired(error)` from `@jskit-ai/auth-core/shared/authSecondFactor`
tells that refusal apart elsewhere, such as a page that asks for the second
factor before it shows anything. An app with its own design system builds the
prompt and the settings in its own look on the composables behind these
components, as "Sign-in screens in an app's own design" below says.

**Codes.** A code is accepted within one 30-second step either side of the
server's clock, and only once: no code of an accepted step or an earlier one
passes again (`auth.local.secondFactor.codeUsed`). Wrong codes make the
account wait as failed sign-ins do, counted apart from them under the same
`AUTH_LOCAL_SIGN_IN_*` settings: by default, after five the account waits 30
seconds, doubling up to an hour (429 `auth.local.secondFactor.locked`,
`params.count` minutes). Each route also
has a per-address limit (`secondFactorSetup`, `secondFactorSetupConfirm` and
`secondFactorVerify` 10 a minute, `secondFactorRecoveryCodes` and
`secondFactorRemove` 5), set like the sign-in limits above. Removing the
authenticator ends the second factor of every session of the account.

**Owners and audit.** An owner whose staff lost their authenticator resets it
from the application's own screen: `auth.service`'s
`resetSecondFactor({ userId, byUserId })` removes the account's factor and its
recovery codes, and `listSecondFactors({ userIds })` says which accounts have
one. Who may do either is the application's decision. Every change and every
failed attempt is an event (`setupStarted`, `setupConfirmed`, `verified`,
`failed` with its `reason`, `recoveryCodesReplaced`, `removed`, `reset`) with
the account id, the request's address and the time, never a secret or a code;
an application that keeps an audit log installs the
`auth.local.second-factor-events` capability, a function given each event after
it is stored. Without one, local auth logs them.

**A code for an account the application names.** A caller with no session of
the account, such as a command signed in with an API key that must show its
creator's code before it answers, asks `auth.service`'s
`verifySecondFactorOf({ userId, proof })`, `proof` being `{ code }` or
`{ recoveryCode }`. Whose account and when are the application's decision. It
is the session's own check: wrong codes through either count toward the same
wait, and a code or recovery code accepted by one is used up for both. It
answers `{ verifiedAt, method, recoveryCodesLeft }` and marks no session.
Each refusal throws with its code: 404
`auth.local.secondFactor.accountNotFound` (no account has that id), 403
`auth.local.secondFactor.accountDisabled` (the account is disabled, even with
the right code), 409 `auth.local.secondFactor.notSetUp` (no confirmed
authenticator), 429
`auth.local.secondFactor.locked` (the account waits; `Retry-After` gives the
seconds), and 400 `codeInvalid`, `codeUsed`, `recoveryCodeInvalid` or
`proofRequired`. The application records its own event from the answer or the
refusal. Local auth's second-factor events for it say `via: "application"`,
with no request's address (`ip` ""); a session's own events have no `via`.

To refuse before asking for the code, `accountStateOf({ userId })` answers
whether the account is `"active"`, `"disabled"` or `"missing"`, as
`verifySecondFactorOf` would find it: one read of the account, which checks no
code, spends no attempt and records no event. Like `verifySecondFactorOf`, it
is a second-factor operation (`features.secondFactor`).

## How a session was signed in (local auth)

An action that grants much (root on a machine, say) can ask more of the
session that requests it than that it is signed in: that it was signed in
recently, from the browser and network now asking, as an ordinary sign-in, and
that the account's password and email have not just changed. Local auth keeps
what that needs, and the auth policy hands it to every route that signs its
caller in, beside `request.secondFactorAt`:

- `request.sessionSignIn` is `{ at, ip, userAgent, purpose }`: when the
  session was signed in (`at`, its creation, which refreshing the session
  never renews), the address (`request.ip` of the request that signed it in,
  so behind a proxy other than mobilynet's edge set `TRUSTED_PROXIES`, as
  [sign-in protection](#sign-in-protection) says) and browser (its
  `User-Agent`, at most 512 characters) it was signed in from, and why
  (`purpose`: `normal` for an ordinary sign-in, by password, registration, a
  confirmation link, a provider or a one-time pass; `dev-auth` for a
  development sign-in; or what an application's own `auth.local.sessions`
  `update` set). They are written once, when the session is created, and
  never again: the session's `ip` and
  `userAgent` (where it was last seen) move with later requests, these do not.
- `request.credentialsChangedAt` is `{ password, email }`: when the account's
  password last changed (a reset or a change, also `auth.local.accounts`'
  `updatePassword`) and when its email last changed to a confirmed address
  (using an email-change link). Registering, confirming a new account's email
  and asking for an email change set neither.

Each value is ISO text, or "" when unknown. Both are null on a public route
and with a provider that keeps neither (OIDC, Supabase). A session's `ip` and
`userAgent` are "" when it was signed in without a request (the server's own
code), or before local auth kept them: **every session signed in before this
release has none**. Refuse such a session, so its person signs in again; a
change from before this release is "" too.

```js
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

const HOUR = 3_600_000;

// The browser as the session keeps it: its User-Agent's first 512 characters.
const browserOf = (request) => String(request.headers["user-agent"] || "").slice(0, 512);

function requireFreshSignIn(request) {
  const signIn = request.sessionSignIn;
  const fresh = signIn && signIn.purpose === "normal" && signIn.ip && signIn.userAgent &&
    Date.now() - Date.parse(signIn.at) <= 12 * HOUR && signIn.userAgent === browserOf(request);
  if (!fresh) {
    throw new AppError(403, "Sign in again on this device.", { code: "app.signInAgain" });
  }
  const changed = request.credentialsChangedAt;
  if ([changed?.password, changed?.email].some((at) => at && Date.now() - Date.parse(at) < 72 * HOUR)) {
    throw new AppError(403, "Your password or email changed recently.", { code: "app.recentlyChanged" });
  }
}
```

How near `request.ip` must be to `signIn.ip` (the same address, a /24, a
/56) is the application's decision, as is how it trusts its proxies. The
database backend keeps them in `auth_local_sessions.sign_in_ip` and
`sign_in_user_agent` and `auth_local_users.password_changed_at` and
`email_changed_at` (migration `auth_local_db_sign_in_facts`; run
`npm run db:migrate`), null for rows from before it; the file store in two more
fields of each session and account line, reading older lines as unknown.

## Email confirmation (local auth)

Local auth confirms the email address of each account it registers by
password, in every environment, unless `AUTH_LOCAL_EMAIL_CONFIRMATION=false`.
Two registrations whose email is already proven sign in at once instead: one
through an invitation that a feature's invitation context resolver (such as
workspace invites) resolves, still pending, for the registering email (letter
case aside) and before its `expiresAt`, since its link reached that address;
and the first account a staging or production server's setup code admits (see below). An
invitation passed through as given, with no resolver installed, or whose
context names no email, proves nothing. Any other registration keeps waiting,
with no account, profile or session, and answers
`requiresEmailConfirmation: true`; the sign-in page then waits for the email
(see [The sign-in page while an email is confirmed](#the-sign-in-page-while-an-email-is-confirmed)).
Confirming by the link takes the link's code and the password the
registration was made with (`POST /api/register/confirm` with
`{ token, password }`). Confirming creates the account and signs the person in. The
`auth.local.user.registered` hook runs then, not on registering. A missing or
wrong password creates nothing and keeps the registration and its link, with
status 400 and `auth.local.register.confirmationPasswordInvalid`. Signing in
with the right password while the registration waits is refused with status
403 and `auth.login.emailUnconfirmed`, and the sign-in page shows how to
confirm; a wrong password is an ordinary failed sign-in. The refusal holds
even after `AUTH_LOCAL_EMAIL_CONFIRMATION=false`, which offers no
confirming: the person registers again.

A link's code is random, carries the email it was sent to and when, under
`AUTH_LOCAL_SESSION_SECRET`, is kept only as a hash, works once and expires
after a day. Registering the same email again replaces the waiting
registration whole and its link, so a waiting registration never keeps the
email from its owner. Asking for a new link replaces the link and the code
(below) and keeps the registration, password and handle included; it answers
the same whether or not a registration waits, and sends nothing for an expired
one. The link proves the email and the password proves the registration:
whoever registers an email, before its owner or after, the account its link
creates has the password of the person who confirms it. A link its owner never
asked for confirms nothing with the owner's password; the owner registers
instead. For that reason opening a link always needs the password: a link
alone would create an account with whatever password whoever registered the
email chose.

A link no registration waits for is refused in plain words, never "register
again": 400 `auth.local.register.confirmationUsed` ("This link has already been
used. Sign in.") when its email got its account after the link was sent, and
400 `auth.local.register.confirmationExpired` ("This link has expired. Send a
new one.") otherwise. An expired, a replaced and an unknown link all read as
expired.

### Confirming with a code

The email also carries an 8-character code of letters and digits (Crockford's
base32: `0`-`9` and `A`-`Z` without `I`, `L`, `O` and `U`, each drawn from the
system's random source), which the browser that registered can type instead
of opening the link. Registering answers `pendingRegistration`, an
opaque handle of the waiting registration for that browser alone: random,
keyed to the email under `AUTH_LOCAL_SESSION_SECRET`, never containing it, and
kept only as a hash. The browser keeps it with the email it registered and
confirms with `POST /api/register/confirm` and
`{ email, pendingRegistration, code }`; the handle proves the registration as
the password does for a link, so no password is sent. Typing the code is
forgiving: case, spaces and dashes are ignored, and `O` reads as `0`, `I` and
`L` as `1`. The code is generated per registration from the system's random
source, kept only as a hash, compared in constant time and expires with the
registration; asking for a new link sends a new code too and kills the old
one, and the handle stays. The refusals:

| Status | Code | English |
| --- | --- | --- |
| 400 | `auth.local.register.confirmationCodeWrong` | That code isn't right. Check the email and try again. |
| 400 | `auth.local.register.confirmationCodeExpired` | That code has expired. Send a new one. |
| 400 | `auth.local.register.alreadyConfirmed` | This email address is already confirmed. Sign in. |
| 429 | `auth.local.register.confirmationCodeRateLimited` | Too many codes were tried from this network. Try again in {count} minutes. |

A code is expired once its registration expired or was replaced, once the
handle is not that registration's, and after 5 wrong guesses, until a new one
is sent. Each network address tries 10 codes in 15 minutes, right ones
included, counted in the `runtime.http.rate-limits` every server shares, and
the refusal carries `Retry-After`; the `registerConfirm` route limit applies
too.

Two reads, each a POST so neither the handle nor the link's code goes in an
address:

- `POST /api/register/confirmation/status` with `{ email, pendingRegistration }`
  answers `{ ok: true, status }`: `"pending"` while that browser's registration
  waits, `"confirmed"` once its email got its account after the handle was
  issued (by the link or the code, in any browser), `"expired"` otherwise. Any
  other handle, or the handle with another email, answers `"expired"`, as for an
  email nobody registered, so it tells nothing about other emails. A waiting
  tab can ask every few seconds (`registerConfirmationStatus`, 30 a minute).
- `POST /api/register/confirmation/inspect` with `{ token }` answers
  `{ ok: true, status, email }` for a link: `"pending"` while a registration
  waits for it, `"used"` once its email got its account after it was sent,
  `"expired"` otherwise, and `email`, the address it was sent to, which its
  holder already has; an unknown link answers `"expired"` with no `email`. A
  page opened from a link can say which email it confirms before confirming.

The link is emailed by the optional `auth.local.confirmation-sender`
capability, an async function accepting `{ email, confirmationUrl, code }`,
built like the recovery sender below; `code` is the 8-character code in
capitals with no space (`"7KQ2M9XD"`), which the email may show grouped, as
"7KQ2-M9XD". A
signed-in account's address confirmation goes through the same sender with no
`code`. JSKIT renders no email of its own: the sender writes it. With a sender,
`APP_PUBLIC_URL` is required and the link and code are never returned or
logged. In development and test without one, the link and code are in the
registration's answer (`confirmationUrl`, `confirmationCode`) and the log, and the sign-in page
shows the code as the code field's hint. In staging or production (`APP_ENV`)
without one, while anyone may register, the server refuses to start, naming
the ways out: install a sender, set `AUTH_LOCAL_EMAIL_CONFIRMATION=false`, or
set `AUTH_LOCAL_SELF_REGISTRATION=false`. For direct library
composition, pass the sender as `confirmationSender` to
`createLocalAuthService()`, with `emailConfirmationSender: true` in
`resolveLocalAuthConfig()`; without one, pass
`createLoggedConfirmationSender(logger)`.

An installed `auth.local.confirmation-sender` sends as `APP_ENV` says (see
[Environments](/guide/framework/environments)): in production to the address
that registered; in staging only to `STAGING_EMAIL_TO`, called with that
address as `email` and the registered one as `originalEmail`, which its email
should show (`markStagingEmail` from
`@jskit-ai/kernel/server/runtime/appEnvironment` does), or not at all when
`STAGING_EMAIL_TO` is unset; on a staging server that real people use
(`STAGING_REACHES_REAL_PEOPLE=true`) to the address that registered, as in
production; in development and test never. Where it is not
called, local auth logs each link for the person testing and keeps it out of
the answer. So no code may depend on the sender having run, such as code that
confirms a registration with the link its sender was given: in development,
test and staging without `STAGING_EMAIL_TO` that code gets no link. The
recovery sender is called the same way.

So that nobody waits for an email that never comes, local auth's capabilities
say how its emails reach people, in `features.emailDelivery`, worked out from
`APP_ENV` the same way: `"email"` in production and on a staging server that
real people use; `"staging-redirect"` in other staging with `STAGING_EMAIL_TO`
set; `"log"` in development, test and staging without `STAGING_EMAIL_TO`,
where each email is only written to the application's log. A provider that
does not say means `"email"`. Where it is `"log"`, the sign-in page's
"Check your email" screen says "This server sends no email: look in the app's
server log."; where it is `"staging-redirect"`, it says "This is a test copy:
the email went to the test inbox, not to {email}." in place of "We sent a code
and a link to {email}.". Where it is `"email"`, it names the address the email
went to.

An application that confirms new accounts at once while its email isn't set up
says so with the optional `auth.local.confirmation-mode` capability, a function
that receives `{ email }` for each registration that would wait for its link
and answers `"link"` (send the link, as without the capability) or
`"without-link"` (create the account and sign the person in at once, as a
confirmed registration does, with the `auth.local.user.registered` hook). The
account it creates has an address nobody proved, so answer `"without-link"`
only when the application accepts that. Any other answer means `"link"` and
logs a warning. Local auth asks only while email confirmation is on and the
address isn't proven already (an invitation or the first account's setup
code). The mode sends nothing, so it applies in every environment, whatever
happens to the sender's emails there. It does not stand in for a
sender: a staging or production server still needs one, or
`AUTH_LOCAL_EMAIL_CONFIRMATION=false`, and `"link"` registrations are sent
through it. An application that never sends a link sets
`AUTH_LOCAL_EMAIL_CONFIRMATION=false` instead.

```js
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";

// Beside the application's confirmation sender, which emails the link once email is set up.
export const ConfirmationModeProvider = defineProvider({
  id: "app.confirmation-mode",
  requires: { mail: "app.mail" },
  provides: { confirmationMode: "auth.local.confirmation-mode" },
  /** @param {{ mail: import("@local/mail/server/types").AppMail }} capabilities */
  setup({ mail }) {
    /** @type {import("@jskit-ai/auth-provider-local-core/server/types").AuthLocalConfirmationMode} */
    async function confirmationMode() {
      return (await mail.isSetUp()) ? "link" : "without-link";
    }
    return { confirmationMode };
  }
});
```

For direct library composition, pass it as `confirmationMode` to
`createLocalAuthService()`.

| Env | Default | Meaning |
| --- | --- | --- |
| `AUTH_LOCAL_EMAIL_CONFIRMATION` | on | `false` registers and signs in at once, without confirming the email. |
| `AUTH_LOCAL_SELF_REGISTRATION` | on | `false`: only invited accounts and the first account register, by password or by a provider (Google, Microsoft, GitHub, Apple); anyone else new is refused with 403 `auth.local.register.closed`. An existing account still signs in with its provider. |

Confirmation guards self-registration. An app whose accounts are only invited,
or created through the first account, sets `AUTH_LOCAL_SELF_REGISTRATION=false`
and needs no confirmation sender: an invitation counts when a feature's
invitation context resolver (such as workspace invites) resolves it for that
email, and the first account is admitted by its setup code. Those
registrations sign in at once, with or without a sender, except an invitation
whose resolver names no email, which confirms when a sender is installed. An
app that refused the register routes itself, with a 404 hook,
can drop the hook for this setting. The sign-in page then shows its Create
account tab only to an invited person (an `invitationToken` in its address) and, while
the app has no account, to the first one: local auth reports
`features.password.selfRegister: false` otherwise, and a provider that doesn't
report it offers registering whenever it supports it.

Accounts that exist already are confirmed: only registrations made after the
upgrade wait. Waiting registrations are kept in the file store
(`registrations.passwd`) or, with `@jskit-ai/auth-provider-local-db-core`, in
the `auth_local_registrations` table (run `npm run db:migrate`; migration
`auth_local_db_registrations_codes` adds the code's columns, and a registration
from before confirms by its link only). A custom `auth.local.backend`
implements the `registrations` collection, `lock(email)` included. Tests that
register and expect a session, in an app with no `auth.local.confirmation-sender`,
either confirm with the answer's `confirmationUrl` and the password they
registered with, or set `AUTH_LOCAL_EMAIL_CONFIRMATION=false`. With a sender
installed the answer carries no link, in test too, so a test sets
`AUTH_LOCAL_EMAIL_CONFIRMATION=false` or installs a stand-in sender that
records the `confirmationUrl` it is given.


### The sign-in page while an email is confirmed

`DefaultLoginView` (and `useLoginView()`, for an application's own design)
asks a person signing up for as little as it can, one plain sentence and one
next step per screen:

- **Waiting.** After registering, "Check your email" says "We sent a code and
  a link to {email}." (the address just typed, unmasked). It shows one field,
  "Code from the email" (`inputmode="text"`, `autocapitalize="characters"`,
  `autocomplete="one-time-code"`; case, spaces and dashes are ignored, and the
  eighth character or Enter confirms), one Confirm button, and two text buttons, "Send a
  new code" and "Use a different email". The code is confirmed with the
  `pendingRegistration` handle, which the tab keeps with the email in its
  session storage, so a reload keeps waiting; the password is never stored.
  A wrong code is said under the field; after the fifth, "That code has
  expired." offers "Send a new code". A whole link pasted in the field is
  confirmed with the password just chosen, which the tab holds in memory.
  Signing in to a registration this tab did not make shows "Open the email we
  sent to {email} to finish signing up." instead of the field.
- **The waiting tab moves on.** While it shows the field, the tab reads
  `POST /api/register/confirmation/status` every 4 seconds and when it is
  shown again. Once the email is confirmed elsewhere it signs in with the
  password it holds, or, after a reload, says "Your email is confirmed." with
  Continue to sign in. A registration that no longer waits says "That code has
  expired."; "Send a new code" then registers again with the password it holds.
- **A link opened.** `/auth/login?confirmation_token=...` reads
  `POST /api/register/confirmation/inspect` first, and the session check on
  focus does not carry the page into the app while it confirms. A used link
  says "This link has already been used." with Sign in; an expired or unknown
  one "This link has expired." with "Send a new one" (to the link's email, or
  a fresh sign-up where the link names none). Signed in as another account, it
  asks "You're signed in as {current}. This link confirms {email}.", with
  "Confirm {email}" (which signs the current account out first) and
  "Stay as {current}" (which leaves the registration waiting). Signed in as
  that account, it says "Your email is already confirmed.". Otherwise it asks
  once for the password, "For your security, enter the password you just
  chose.", unless another tab of the same browser still waits with that
  password: that tab confirms the link, told over a `BroadcastChannel`, and
  both go on into the app.

In development, where the register answer carries `confirmationCode`, the
code is the field's hint.

## Local accounts from application code (database backend)

Application code that works with local auth's records beside local auth, such
as an emailed sign-in link or a job that removes old sessions, requires their
owners' capabilities from `@jskit-ai/auth-provider-local-db-core` and never
reads or writes the `auth_local_*` tables. Every method takes the call's
`options` last and runs in `options.trx` when there is one. That transaction
must be a managed one: open it with one of the application's own table
resource handles, `handle.withTransaction(options, (txOptions) => …)`, and pass
`txOptions` on. Their writes refuse a transaction from `knex.transaction()`, and
a failed write fails the whole transaction even when the work catches its
error.

| Capability | Methods |
| --- | --- |
| `auth.local.accounts` | `create(account, options)`, `findById(userId, options)`, `findByEmail(email, options)`, `updatePassword(userId, passwordRecord, options)`, `updateProfile(userId, { displayName }, options)`, `markEmailVerified(userId, options)`, `disable(userId, { message }, options)`, `enable(userId, options)` |
| `auth.local.sessions` | `create(session, options)`, `update(sessionId, { purpose, expiresAt }, { ...options, onlyIf })`, `revoke(sessionId, options)`, `revokeForUser(userId, { ...options, exceptSessionId })`, `deleteExpired(now, options)`, `listForUser(userId, options)` |
| `auth.local.recovery` | `create(token, options)`, `findByTokenHash(tokenHash, options)`, `consume(tokenId, options)`, `consumeForUser(userId, { ...options, idPrefix })` |

`markEmailVerified` records that the account proved it owns its email address,
for example by using an emailed link, in the `email_verified_at` column (run
`npm run db:migrate`); the first proof is kept, and the account answers it as
`emailVerifiedAt` (empty until then). An account also answers
`passwordChangedAt` and `emailChangedAt`, which `updatePassword` and a used
email-change link set (see "How a session was signed in" above), and a session
`signInIp` and `signInUserAgent`, which `create` takes and nothing changes
after; an application that signs a person in with its own sessions passes the
request's address and browser there. `deleteExpired` deletes the sessions that
expired by `now` and answers how many.

`disable` stops an account signing in, for example while an application
suspends or closes it: every sign-in and every session of the account is
refused from its next request, until `enable`. `message`, at most 500
characters, is what the person is told when they sign in with the right
password, a linked provider or a one-time pass, such as `This account is
suspended until 14 Dec. We've emailed you why.`: status 403, the code
`auth.local.login.disabled`, and the message as the error's text, which the
sign-in page shows as written. Without a message the text is `This account is
disabled.`, translated like any other. A wrong password is an ordinary failed
sign-in, so only someone who could sign in learns that the account is
disabled. The message is kept in the `disabled_message` column (run
`npm run db:migrate`) until `enable` clears it. Both answer the account
(`disabled`, `disabledMessage`, "" when it has none), or null when there is no
such account, and refuse a missing id, as `disable` refuses a message that is
not text of at most 500 characters, with a `TypeError`. Neither signs the
account out: its sessions work again after `enable`, unless
`auth.local.sessions`' `revokeForUser` ended them.

Every session keeps where and when it was last seen: `ip` (the request's
address, Fastify's `request.ip`, so behind a proxy other than mobilynet's edge
set `TRUSTED_PROXIES`, as [sign-in protection](#sign-in-protection) says),
`userAgent` (the browser's `User-Agent`, at most 512 characters) and
`lastSeenAt`. Signing in sets them from the sign-in's request, and a request
that finds the session more than five minutes after it was last seen sets them
again, so most requests write nothing; one that does not say where it comes
from keeps the address and browser. Each is "" when unknown, as for sessions
from before (run `npm run db:migrate` for the `ip`, `user_agent` and
`last_seen_at` columns). `listForUser` answers the account's sessions that are
neither revoked nor expired, the newest first, every one of them, and refuses
a missing id with a `TypeError`. For a person's own list, name the account
from the request's authentication, never from what the client sends:
`authenticateRequest(request)` answers `actor.providerUserId` and the
request's own `sessionId`, which the list can mark as this browser. End one
session with `revoke(sessionId)` once the list showed it is that account's.

A recovery token's kind is the start of its id: local sign-in's password resets
are `rec_…`, and an app's own kind (a sign-in link, say) takes a prefix of its
own, such as `magic_…`. `consumeForUser` consumes the user's open tokens of the
kind `idPrefix` names and no others, so a new sign-in link leaves an open
password reset usable, and a completed reset leaves sign-in links open.
`update` with `onlyIf` (`userId`, `purpose`, `revokedAt`) changes the session
only while it still has those values, compared in the UPDATE itself, and
answers null, writing nothing, when it does not: promote a sign-in link's
session with
`update(sessionId, { purpose: "normal", expiresAt }, { ...options, onlyIf: { userId, purpose: "recovery", revokedAt: null } })`
and treat null as a refused link. Their types are `AuthLocalAccounts`,
`AuthLocalSessions` and `AuthLocalRecovery` in
`@jskit-ai/auth-provider-local-db-core/server/types`.

## The first account in staging and production (local auth)

The first account to register becomes the application's owner, so on a
staging or production server (`APP_ENV`) whose local auth has no account yet,
registering needs a one-time setup code that only the server's operator can
read. Development and test need no code.

Such a server derives its code, such as `7KQ2M-X9D4F-0RWHN-3TBZC`, from
`AUTH_LOCAL_SESSION_SECRET`, so every server sharing that secret and every
restart has the same code, and keeps only its hash. It writes the code:

- in the log, as one warning: `Local auth has no account yet: register the
  first account with this setup code.`, with the fields
  `firstAccountSetupCode` (the code) and `firstAccountSetupCodeFile`;
- in the file `first-account-setup-code` in `AUTH_LOCAL_STORE_DIR` (default
  `.jskit/auth`), mode 600, for a hosting tool to read. A store directory that
  cannot be written leaves only the log line.

While it waits, the sign-in page's registration form shows a "Setup code"
field (capability `features.firstAccountSetupCode`), and the register body
takes `setupCode`; letter case, spaces and dashes do not matter. A missing code
is refused with 403 `auth.local.setup.codeRequired`, a wrong one with 403
`auth.local.setup.codeInvalid`. A provider sign-in (Google, Microsoft, GitHub)
creates that first account only when it starts with the code: the page sends
the code it holds with the provider's start (`setupCode` in the start's query),
the pending sign-in keeps only its hash, and the sign-in's return checks it
when it would create the account, refused as above without the right code.
The phone's own Apple or Google sheet takes no code, so a phone app's owner
registers first. The registration then follows the ordinary rules, except that it
needs no email confirmation: only the operator can read the code, so it signs
the owner in at once. The code admits registrations
until an account exists; then it stops working and its file is deleted, and
registration needs no code again. A restart keeps the code. To replace a code
that leaked, replace `AUTH_LOCAL_SESSION_SECRET`, which signs no session while
there is no account: the next start logs a new code and the old one stops
working. Nothing but a hash is kept for checking it.

A hosting tool that shows the code to the operator itself supplies it in
`AUTH_LOCAL_SETUP_CODE`, at least 20 letters and digits, for example a
secret it generates for that server. The server then asks for that code at every start
and on every server, writes no `first-account-setup-code` file, and logs only
that the code is in `AUTH_LOCAL_SETUP_CODE`, never the code itself. In
development and test the variable is ignored.

## One-time pass sign-in (local auth)

An application whose people already signed in somewhere else, such as a
hosting site that opens each person's own server, can let that site sign them
in with no second password. The site, the issuer, signs a pass with its
Ed25519 private key; the application holds only the public key. A pass names
one person (`sub`), the application it is for (`aud`), one resource of that
application (`resource`, such as the one server it runs on) and its own id
(`jti`), and lasts a minute. The person's browser posts it to the application,
which signs in the account the pass names, once.

Three settings turn it on; without the key nothing changes: there is no pass
route and password sign-in stays as it is.

| Env | Meaning |
| --- | --- |
| `AUTH_PASS_PUBLIC_KEY` | The issuer's Ed25519 public key: a PEM block, or its base64 DER on one line (the PEM body without its header lines). |
| `AUTH_PASS_AUDIENCE` | The application every pass must name, such as `editor`. Required with the key. |
| `AUTH_PASS_RESOURCE` | The one resource every pass must name, such as this server's name. Required with the key. |

The application says which account a pass signs in with the
`auth.local.pass-identity` capability, a function given the verified pass
(`{ id, subject, audience, resource, issuedAt, expiresAt, usableUntil }`) that
answers the local account's id, or null when its subject has none here. With
the key set and no mapping installed, startup stops saying so.

```js
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";

export const PassIdentityProvider = defineProvider({
  id: "app.pass-identity",
  requires: { accounts: "auth.local.accounts" },
  provides: { passIdentity: "auth.local.pass-identity" },
  /** @param {{ accounts: import("@jskit-ai/auth-provider-local-db-core/server/types").AuthLocalAccounts }} capabilities */
  setup({ accounts }) {
    /** @type {import("@jskit-ai/auth-provider-local-core/server/types").AuthLocalPassIdentity} */
    async function passIdentity(pass) {
      // This issuer names each person by the email of their account here.
      return (await accounts.findByEmail(pass.subject))?.id ?? null;
    }
    return { passIdentity };
  }
});
```

For direct library composition, pass it as `passIdentity` to
`createLocalAuthService()`, whose `signInWithPass({ pass })` signs in and
answers as `login` does.

The browser posts the pass as the form field `pass` to `POST /api/login/pass`,
from a page of the issuer's that submits itself, so the pass never sits in an
address, a history or a log:

```html
<form method="post" action="https://app.example.com/api/login/pass">
  <input type="hidden" name="pass" value="PASS">
</form>
<script>document.forms[0].submit();</script>
```

A pass that signs in sets the session cookies and answers `303` to `/`. The pass
authenticates the post, so the route takes no CSRF token, and it is limited per
client address like the other sign-in routes (`passSignIn`, 20 a minute). A
refused pass answers `303` to `/auth/login` with `error=sign_in_unavailable`,
the reason in `error_description` and its code in `error_code`, and the sign-in
page shows the reason:

| Code | Status | Reason |
| --- | --- | --- |
| `auth.pass.malformed` | 401 | Not a pass, issued over 30 seconds ahead of this server's clock, or meant to last over five minutes. |
| `auth.pass.badSignature` | 401 | Not signed by the issuer's key, or changed after signing. |
| `auth.pass.wrongAudience` | 401 | For another application. |
| `auth.pass.wrongResource` | 401 | For another resource. |
| `auth.pass.expired` | 401 | Expired (30 seconds of clock difference are allowed). |
| `auth.pass.replayed` | 401 | Already used, on this server or another sharing its store. |
| `auth.pass.unmapped` | 403 | The mapping names no account. |
| `auth.local.login.disabled` | 403 | The mapping names a disabled account; the reason is the account's message (see `disable` above). |

Each pass signs in once. Local auth records each pass it accepts, by the hash
of its id, until it could no longer be used anyway (30 seconds after it
expired), before it asks the mapping: an unmapped pass is used up too. The
database backend keeps them in `auth_local_used_passes` (run
`npm run db:migrate`), so every server on the database refuses a pass another
accepted; the file backend keeps them in `passes.passwd` in its store. A pass
signs in an ordinary session: it does not prove a second factor, which a route
that asks for one still asks for.

The pass itself is `@jskit-ai/auth-pass`, a package that installs no providers.
The issuer signs passes with `signPass` from `@jskit-ai/auth-pass/server`, or
with any JOSE library: a pass is a compact JWS with the header
`{ "alg": "EdDSA", "typ": "pass+jwt" }` and the claims above plus `iat` and
`exp`, in seconds.

```js
import { signPass } from "@jskit-ai/auth-pass/server";

// On the issuer's server, which alone holds the private key (a KeyObject or PEM).
const pass = signPass({ privateKey, subject: "ada@example.com", audience: "editor", resource: "machine-7" });
```

Make the key pair with
`openssl genpkey -algorithm ed25519 -out pass-issuer.pem`, and the public key
the application is given with
`openssl pkey -in pass-issuer.pem -pubout`. The application trusts one key: to
change it, the issuer starts signing with the new key as the application
starts with it, and passes signed with the old key are refused. A person who
holds a valid pass of their own could post it from another person's browser
and sign that browser in as themselves, as with any sign-in link, so an issuer
signs passes only for its signed-in person, just before posting them.

An application with a sign-in of its own, not local auth, checks passes with
`@jskit-ai/auth-pass/server` alone. Depending on it installs nothing, while
depending on auth-core would install auth-core's auth policy, CSRF and auth
actions in that application. `resolvePassSignInFromEnv(env)` reads the same
three settings (null without the key). `verifyPass(token, settings)` answers
the verified pass or throws one of the refusals above. Single use and the
mapping are then the application's: it records `pass.id` until
`pass.usableUntil` and throws `createPassError(PASS_TEXTS.passReplayed)` for a
pass it saw before, then `createPassError(PASS_TEXTS.passUnmapped)` for a
subject it does not know.

## A server's one-off session

A server that must open the app's own pages as one person, with no request of
theirs (a headless browser drawing the screen that person sees, say), asks
local auth for a one-off session through the `auth.service` it receives:

```js
const session = await authService.oneOffSession({ userId, purpose: "screen-picture", ttlSeconds: 60 });
try {
  await page.setCookie(...session.cookies.map((cookie) => ({ ...cookie, url: origin })));
  // open the page and read it
} finally {
  await session.end();
}
```

It signs in an existing, enabled account for `ttlSeconds` (60 by default, at
most 120) with its access-token cookie alone: no refresh token, so nothing
renews it, and `end()` revokes it at once. Each `cookies` entry has `name`,
`value`, `path`, `httpOnly`, `sameSite` (the app's `AUTH_COOKIE_SAME_SITE`),
`secure` and `expires` (seconds since the epoch). A missing account is refused
with 404 `auth.local.oneOff.userMissing`, a disabled one as a sign-in is; a
`purpose` that isn't lowercase letters, digits and dashes, or a `ttlSeconds`
outside 1 to 120, throws a `TypeError`. Each one is a sign-in event
(`method: "one-off"`, with its `purpose`), a refused one too. No route reaches
it, so a client can never ask for one.

## Application-owned recovery email

Local auth owns recovery tokens, expiry and recovery-scoped sessions. The
application supplies the optional `auth.local.recovery-sender` capability as an
async function accepting `{ email, recoveryUrl }`. It owns message content,
sender address, provider credentials and delivery. The function must reject on
failure and must not log the recovery URL or raw provider credentials.

Wire the application's selected email integration or transport into this
capability using an ordinary application provider:

```js
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createRecoverySender } from "./recoverySender.js";

export const RecoveryEmailProvider = defineProvider({
  id: "app.recovery-email",
  requires: { mail: "app.mail" },
  provides: { recoverySender: "auth.local.recovery-sender" },
  /** @param {{ mail: import("@local/mail/server/types").AppMail }} capabilities */
  setup({ mail }) {
    return { recoverySender: createRecoverySender({ mail }) };
  }
});
```

```js
// recoverySender.js
/** @param {{ mail: import("@local/mail/server/types").AppMail }} dependencies */
function createRecoverySender({ mail }) {
  /** @type {import("@jskit-ai/auth-provider-local-core/server/types").AuthLocalRecoverySender} */
  async function sendRecoveryEmail({ email, recoveryUrl }) {
    await mail.send({
      to: email,
      subject: "Reset your password",
      text: `Open this link to reset your password:\n\n${recoveryUrl}\n`
    });
  }

  return sendRecoveryEmail;
}

export { createRecoverySender };
```

`app.mail` is an application-owned capability in this example, not a built-in
JSKIT email API. Its `send()` implementation owns the selected integration,
credential resolution and safe error mapping. A connected account or a domain
listing adapter alone does not implement email sending. Install this provider
alongside the application's mail provider and `AuthLocalProvider`.
[Typed features](/guide/framework/typed-features) describes how application
providers name and type the capabilities they receive.
For direct library composition, pass the same function as `recoverySender` to
`createLocalAuthService()`, with a configuration from
`resolveLocalAuthConfig({ appRoot, env, fileBackend, emailRecovery: true })`.

Set `APP_PUBLIC_URL` to the application's actual public URL. When a sender is
configured, auth requires this value and does not return or log the recovery
URL. Without a sender, staging and production have no recovery; explicit development
output remains available for local testing. A sender failure never falls back
to development output. The generic recovery delivery capability is `email`.

The sender runs after the request has answered. Asking for a password reset
answers at once, and the same, whether or not the email has an account, so
neither the answer nor its time tells anyone which emails have accounts: local
auth looks the account up, makes its link and calls the sender only once the
request has answered. When the sender rejects, local auth logs the failure
with the address (never the link), and the person sees the same answer as for
any email; a delivery failure someone must act on belongs in the sender's own
monitoring, since an answer that reported it would say the account exists. A
stopping server waits up to 10 seconds for the emails still being sent. The
request is also limited per client address (`passwordForgot`, 5 a minute by
default; see [Sign-in protection](#sign-in-protection)), and its link works
once. Asking
for a new confirmation link (`resendRegisterConfirmation`) and the
`auth.local.confirmation-sender` work the same way; a new registration's link
is still sent before its answer, which already says whether the email is
taken. A test that composes the library directly and reads the sent email
waits for it: it passes `deliveries: createLocalDeliveries({ logger })` to
`createLocalAuthService()` and awaits `deliveries.settled()`.

Where the reset link reaches nobody's inbox, the sign-in page's forgot
password screen says so, before and after sending: with
`features.passwordRecovery.delivery` `"dev-log"` (development without a
sender), or `"email"` with `features.emailDelivery` `"log"` (see
[Email confirmation](#email-confirmation-local-auth)), it says "This server
sends no email: the password reset link is written to the app's server log.",
and the answer to a request says "Reset requested. If an account exists for
that email, its reset link is in the app's server log: this server sends no
email.", still never whether the account exists. With `"email"` and
`"staging-redirect"` it says that emails go to the staging test inbox.
Development's `"dev-response"` delivery puts the link in the request's answer,
which the sign-in page does not show, so the screen says nothing there.

Staging and production are `APP_ENV=staging` and `APP_ENV=production` (see
[Environments](/guide/framework/environments)), which the host that serves the
application sets. A staging or production server with
`AUTH_LOCAL_RECOVERY_DEV_OUTPUT` set refuses to start and names the setting to
remove, rather than ignoring it.

### Pre-release migration

This is a V0 breaking change. There is one runtime path, with no old SMTP reader
or compatibility adapter.

1. Supply `auth.local.recovery-sender` (or the direct `recoverySender` argument)
   using your application’s chosen delivery implementation.
2. Move sender, reply-to and transport credentials into that implementation's
   configuration and private Env. Remove `AUTH_LOCAL_SMTP_HOST`,
   `AUTH_LOCAL_SMTP_PORT`, `AUTH_LOCAL_SMTP_SECURE`, `AUTH_LOCAL_SMTP_USER`,
   `AUTH_LOCAL_SMTP_PASSWORD`, `AUTH_LOCAL_SMTP_FROM` and
   `AUTH_LOCAL_SMTP_REPLY_TO`. These variables are no longer consumed by auth.
3. If retaining SMTP, explicitly install Nodemailer in the application and own
   its transport there. Local auth no longer installs or imports Nodemailer.
4. Retain `APP_PUBLIC_URL`. Replace direct-service `config.smtp` and
   `config.smtpConfigured` with the sender argument. Update consumers that
   inspect `features.passwordRecovery.delivery` from `smtp` to `email`, including
   Supabase-backed consumers: this describes delivery, not transport protocol.
5. Verify recovery delivery, unknown-account responses, delivery failures and
   the completed password-reset flow before releasing the updated application.
   This change does not alter identity, session or recovery-token storage.

## Email change (local auth)

A person changes their email by proving the new address: local auth sends it a
link, and only using the link changes the email.

- The signed-in person asks with their password: `POST /api/email-change`
  with `{ email, password }` (the action `auth.emailChange.request`, the
  service's `requestEmailChange(request, input)`). An account with no password
  sets one first, through a password reset.
- The application asks for an account it chose, without a password:
  `authService.requestEmailChangeForUser({ userId, email })`, for example an
  operator's change for a person who lost their old address. Who may ask is the
  application's decision, so it has no route; the application's own action
  checks its caller first.
- The link opens `/auth/email-change?token=...`, the `auth.email-change` route,
  whose page (`DefaultEmailChangeView` from `@jskit-ai/auth-web`) posts the
  token to `POST /api/email-change/confirm` (`confirmEmailChange({ token })`),
  public, since the link proves who uses it, and shows the new email. The
  application adds the page as it adds the reset page, rendering the view in
  `src/pages/auth/email-change.vue`.

The account keeps the new address as its waiting change until the link is
used; a newer request replaces it, so an earlier link stops working. A link
works for a day and once. Using it changes the email, ends the password resets
sent to the old address, and sends the old address a notice; the account's
sessions stay signed in and show the new email from their next request. Each
refusal has its code: `auth.local.emailChange.passwordInvalid` and `sameEmail`
(400), `emailTaken` (409, also when another account took the address after the
link was sent), `linkInvalid` (400: used, replaced, expired or altered) and
`accountNotFound` (404, the application's request for an id with no account).

The application sends the links and notices through the optional
`auth.local.email-change-sender` capability, an async function given
`{ type: "confirmation", email, currentEmail, confirmationUrl }` (to the new
address) or `{ type: "notice", email, newEmail }` (to the old one). It is wired
like the recovery sender above and sends as `APP_ENV` says, as it does:
production to each address, staging only to `STAGING_EMAIL_TO` (with
`originalEmail`), development and test to the log. It runs after the request
has answered, and a failure is logged with the address, never answered.
Without one, development and test log each link and notice, and a staging or
production server has no email change: `features.emailChange` is false and the
operations answer
`AUTH_OPERATION_UNSUPPORTED`. A sender needs `APP_PUBLIC_URL`, which its links
name. The database backend keeps the waiting change in
`auth_local_users.pending_email` (migration `auth_local_db_users_pending_email`)
and sets `email_verified_at` and `email_changed_at` when the link is used; the
account's sessions then answer that time as `request.credentialsChangedAt.email`.

### Confirming an existing account's address

An account registered while `AUTH_LOCAL_EMAIL_CONFIRMATION=false` never proved
its address: its `emailVerifiedAt` is empty, and its profile and actor carry
`emailVerified: false`, so features that act only on confirmed addresses (such
as showing workspace invitations) skip it. Local auth reports
`features.addressConfirmation: true`, and the signed-in person of such an
account asks for a link to their current address with
`authService.requestAddressConfirmation(request)`. It has no route of its own:
the application calls it from its own action, for example on the account
settings, where `getSecurityStatus()` answers `emailConfirmed` (whether
`emailVerifiedAt` is set).

- It answers `{ ok: true, email }`, the account's current address, and also
  `confirmationUrl` where a registration answers its link (development and
  test without a confirmation sender), never in staging or production.
- An address already confirmed is refused with status 409 and
  `auth.local.addressConfirmation.alreadyConfirmed` ("Your email address is
  already confirmed."); a request without a session with
  `auth.session.required`.
- The link goes through `auth.local.confirmation-sender`, given
  `{ email, confirmationUrl }` as for a registration's link and sent as
  `APP_ENV` says, after the request has answered. Without one, the link is
  only logged, in every environment, so a staging or production server needs
  the sender for the person to receive it.
- The link opens the email change page (`/auth/email-change?token=...`) and
  works for a day, even on a server without email change. Using it while the
  account still has that address sets `emailVerifiedAt` (an earlier proof is
  kept), updates the application's profile at once, and answers
  `{ ok: true, email, confirmed: true }`; the page then says "Your email
  address {email} is confirmed." A link whose address the account no longer
  has, an expired one and an altered one are refused with
  `auth.local.emailChange.linkInvalid`.

## Google, Microsoft and GitHub sign-in with local auth

Local auth signs people in through Google, Microsoft and GitHub when the
application sets each provider's client id and secret in private Env:

| Provider | Env pair | Protocol and scopes |
| --- | --- | --- |
| Google | `AUTH_GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_CLIENT_SECRET` | OpenID Connect discovery, `openid email profile` |
| Microsoft | `AUTH_MICROSOFT_CLIENT_ID`, `AUTH_MICROSOFT_CLIENT_SECRET` | OpenID Connect discovery through the `common` endpoint, `openid email profile` |
| GitHub | `AUTH_GITHUB_CLIENT_ID`, `AUTH_GITHUB_CLIENT_SECRET` | OAuth 2.0, `read:user user:email`, email from `GET /user/emails` |

A provider appears in `oauthLogin.providers` only when both values of its pair
are set; setting one without the other stops startup. `APP_PUBLIC_URL` is then
required, and every provider's app registration must allow exactly
`${APP_PUBLIC_URL}/auth/login` as its redirect address. The login page posts the
callback to `/api/oauth/complete`, which completes the provider the attempt
started with.

Register the Microsoft app for accounts in any organizational directory and
personal Microsoft accounts, and add the optional ID token claim `xms_edov`.

Security behavior:

- The authorization-code flow uses PKCE (`S256`) and `state`, plus `nonce` for
  OpenID Connect. The attempt is stored server-side, in the file store or the
  `auth_local_oauth_attempts` table, under the hash of a random httpOnly
  `jskit_local_oauth_attempt` cookie (`__Host-` in staging and production, SameSite from
  `AUTH_COOKIE_SAME_SITE`; see
  [Sign-in cookies and SameSite](#sign-in-cookies-and-samesite)), so it
  completes only in the starting browser and works across several servers. It
  is deleted when used and expires after ten minutes.
- ID tokens are verified against the provider's JWKS: signature, issuer,
  audience, expiry and nonce.
- Only a verified email signs in: Google's `email_verified`, GitHub's primary
  verified address, and for Microsoft a personal account or a work or school
  account whose token carries `xms_edov: true`. A Microsoft token without an
  email claim is refused.
- `returnTo` must be on the application's own origin; anything else returns to
  `/`.
- A sign-in started from an invitation (`invitationToken` on
  `GET /api/oauth/:provider/start`, which `DefaultLoginView` sends when its
  address has one) keeps the token with its attempt. At the end the invitation
  context resolver (workspace invitations, for example) resolves it for the
  signed-in account, and profile synchronization receives the result, as a
  registration's invitation is received, so provisioning knows the account came
  from an invitation. An invitation the resolver refuses (used, expired,
  withdrawn, or for another address where that matters) never fails the
  sign-in, which continues as one with no invitation.

A sign-in matches the provider subject first. Otherwise a verified email that
matches an existing user signs that user in and links the provider identity,
but only when that account's address is confirmed (by its emailed link, a
confirmed email change, or a provider) or it has no password. An account whose
address was never confirmed, such as one registered while email confirmation is
off, is refused with 409 `auth.local.oauth.emailUnconfirmed` and left as it is:
otherwise whoever registered someone else's address first would keep its
password and sessions after its owner signed in. Its owner signs in with the
password and links the provider in the account settings, or resets the
password from the emailed link first. A new email creates the user the way
`register` does, its address confirmed by the provider: the
`auth.local.user.registered` hook runs and profile synchronization provisions
the personal workspace. An account created this way has no password until
password recovery sets one. Sessions are ordinary local sessions; provider
tokens are discarded after sign-in.

With providers configured, the `providerLinking` capability is on. The security
status lists each provider as an `oauth:<provider>` method, where `canEnable`
means it can be linked and `canDisable` that it can be unlinked.
`GET /api/settings/security/oauth/:provider/start` links a provider to the
signed-in account and `DELETE /api/settings/security/oauth/:provider` unlinks
it. Unlinking the last sign-in method is refused, and so is linking an identity
that already belongs to another account. The `users/account-settings` pattern's
sign-in methods section offers both.

With `@jskit-ai/auth-provider-local-db-core`, run `npm run db:migrate` to create
the `auth_local_identities` and `auth_local_oauth_attempts` tables.

## Sessions in a phone app (local auth)

A Capacitor app's screens load from the app itself (`capacitor://localhost`
on iOS, `https://localhost` on Android), not from the server's site, so its
requests carry no cookies. It keeps its own session instead, and the server
accepts both kinds:

- **What makes a request an app's:** `x-jskit-client: app`, from one of the
  app origins: Capacitor's two, plus the comma-separated `AUTH_APP_ORIGINS`.
  Any other origin is refused (403, `auth.app.originRefused`). An app's
  request takes no CSRF token, since it sends no cookie, and is signed in only
  by its access token in `Authorization: Bearer`. CORS answers the app origins
  alone, never with credentials.
- **Signing in:** a sign-in from an app answers its tokens in the body,
  `appSession: { accessToken, refreshToken, expiresIn }`, instead of setting
  cookies. The access token lives 15 minutes, as a browser's does.
- **Refreshing:** `POST /api/session/app/refresh { refreshToken }` answers
  new tokens. The refresh token rotates on every use; a spent one presented
  again means a copy is in other hands, so the whole session is revoked. Two
  refreshes racing with one token (on two servers, say) are the same: the
  rotation writes only while the session still holds the presented token, so
  one wins and the other ends the session.
- **Signing out:** `POST /api/session/app/revoke { refreshToken }` ends the
  session. `auth-web`'s sign-out does it, then forgets the tokens.

Streams, sockets, images, downloads and frames sign in with a single-use
ticket (`POST /api/session/ticket`) or a signed link (`POST
/api/session/link`), on the web and in an app alike; `client-features.md`'s
"Streams, sockets and signed links" shows the helpers. Signed links are signed
with `AUTH_LINK_SECRET`; staging and production without it sign none (503,
`auth.link.unconfigured`), and development and tests make a key per process.
A frame's signed link to `/api/session/frame?to=<path>` starts the frame's own
session (a `frame` session, in `SameSite=None; Secure; Partitioned` cookies,
lasting no longer than the session that asked), then redirects to `path`. A
signed link covers its path and its query, so `to` cannot be changed; `to` is a
path on the server's own site (no `//` or `\` after its first `/`); and a
browser loading the link as a whole page rather than in a frame
(`Sec-Fetch-Dest: document`) is refused (403, `auth.frame.frameOnly`), so a
frame link sent to someone never signs their browser in as its sender.

On the phone, `auth-web` does this for every HTTP client on the page (through
`http-runtime`'s `configureAppCredentials`): the access token stays in memory,
the refresh token goes to the Keychain (iOS) or the Keystore (Android) through
`@capgo/capacitor-native-biometric` (^9), which the app installs, and a refused
request refreshes once and goes again. The token goes only to the app's own
server (a server path, or an address on `config.mobile.apiBaseUrl`'s origin);
a request to another site carries none. With
`config.mobile.auth.biometricUnlock: true`, the stored token is itself behind
Face ID, Touch ID or the Android biometric prompt; a cancelled prompt shows the
sign-in screen and keeps the session. A web page is unchanged: cookies and
CSRF, as below.

## Sign in with Apple and sign-in on the phone (local auth)

**Sign in with Apple** sits beside Google, Microsoft and GitHub, first in the
list, and an app in the App Store that offers another social sign-in must offer
it too (App Store guideline 4.8). Four settings turn it on, together:

- `AUTH_APPLE_CLIENT_ID`: the Services ID;
- `AUTH_APPLE_TEAM_ID`;
- `AUTH_APPLE_KEY_ID`;
- `AUTH_APPLE_PRIVATE_KEY`: the `.p8` key's text, whose line breaks may be
  written `\n`.

Some but not all of them stops startup. Local auth signs a fresh ES256 client
secret for each token request, so no secret expires. Register two addresses
with Apple:

- `<APP_PUBLIC_URL>/api/oauth/apple/callback` as the return URL. Apple answers
  there by `form_post`, and the route sends the browser on to `/auth/login`,
  which completes the sign-in as for any provider.
- `<APP_PUBLIC_URL>/api/oauth/apple/notifications` for server-to-server
  notifications. When the person stops using Sign in with Apple for the app,
  their sessions end; when they delete their Apple account, Apple is also
  unlinked.

Apple shares the person's name only on the first sign-in, and local auth keeps
it then. A private relay address (`@privaterelay.appleid.com`) is the
account's email.

**Inside a phone app**, sign-in never uses the browser's cookies:

- **Apple and Google** sign in from the phone's own sheet when the app
  installs `@capgo/capacitor-social-login@^9.0.0`, initialized from
  `config.mobile.auth.socialLogin`; a provider without settings there signs in
  through the system browser instead. The app asks
  `POST /api/session/app/native-nonce` for a nonce, the sheet signs in with it,
  and `POST /api/session/app/native-sign-in` checks the sheet's identity token:
  Apple's or Google's keys, the issuer, the token's age, the nonce (Apple may
  send its SHA-256) and the audience. Allowed audiences are
  `AUTH_APPLE_CLIENT_ID` plus the bundle ids in `AUTH_APPLE_APP_AUDIENCES`, and
  `AUTH_GOOGLE_CLIENT_ID` plus the ids in `AUTH_GOOGLE_APP_AUDIENCES`. The
  sheet only collects; the server decides who signed in. A nonce works once,
  within ten minutes.
  A whole-server test signs someone in from a stand-in sheet by providing
  `auth.local.identity-keys`: `{ apple, google }`, each a key set as jose's
  `createLocalJWKSet` makes one, in place of the published keys (a provider
  left out keeps its own). Startup refuses it unless `APP_ENV` is
  `development` or `test`, since whoever holds the stand-in's private key
  could sign in as anyone.
- **Every other provider** starts in JSON from the app: the start route answers
  the provider's address and an attempt key, which the app holds instead of a
  cookie. The provider opens in the system browser, its return opens the app
  again through the app's links (`config.mobile.auth.appLinkDomains`), and the
  completion sends the key back. An attempt completes once.

Either way the answer carries the app's tokens, as in
[Sessions in a phone app](#sessions-in-a-phone-app-local-auth).

## Browser boundary

`@jskit-ai/auth-web` owns the normal auth views, guard runtime, sign-out flow,
and auth-aware HTTP integration. `DefaultLoginView`, `DefaultResetPasswordView`,
`DefaultEmailChangeView` and `DefaultSignOutView` fill the window themselves: a
520px card in `surface-container-low` on the `surface`, centred and with its top
fixed so it stays put as the view changes mode, from 600px wide; the whole
screen on phones; and each screen's one `h1` ("Sign in", "Create your account",
"Choose a new password", ...).
Every app shows its identity there, so a person always sees which app they are
signing in to. It goes in their `brand` slot, which JSKIT lays out: a pane
beside the card on wide windows (`surface-container`, so the screen's one
focal point in colour stays its main action; its children from top to bottom,
the card's top lined up with the pane's first)
and a compact row above the card, lined up with it, below 960px. The slot gets `{ compact }`
to choose what to show, and holds no heading. The `auth/auth-surface` pattern
does this already: its pages render the app's view wrappers
(`src/views/auth/LoginView.vue`, `ResetPasswordView.vue`, `EmailChangeView.vue`,
`SignOutView.vue`),
and each fills the slot with `src/components/AppBrand.vue`: the app's mark, its
name as `index.html`'s `<title>` spells it, and on the pane one line about the
app. Renaming the app renames both:

```vue
<template>
  <DefaultLoginView>
    <template #brand="{ compact }">
      <AppBrand :compact="compact" />
    </template>
  </DefaultLoginView>
</template>
```

An app with a logo puts it in `AppBrand.vue` in place of the mark's initial,
keeping the name, and its own line about the product in `APP_TAGLINE`.

Each field has a leading icon: the mail glyph for the email address, the lock
for a password and the key for a code. A new password's field states its rule
("Use at least 8 characters.") before anything is typed. The form's submit
follows its fields, and the other ways in come after it, set apart by an "or":
the providers, Google's button with Google's own four-colour mark, and on sign
in **Email me a sign-in code**. Creating an account is "Create account" on its
tab and its submit. A way back to sign-in is named "Sign in", with the sign-in
icon (`$login`), beside the question it answers, and every text button's label is in `primary`. Buttons
are Material 3's 40dp and fields its 56dp outlined fields; on a phone the card's
content and the brand row keep the 16px compact margin. The remember checkbox
says what it keeps: "Shows your account here next time you sign in. It doesn't
keep you signed in." Each screen's title starts at the same place in its card. `DefaultLoginView` and
`DefaultResetPasswordView` take `fieldIcons`, naming the fields whose icon the
app changes (`email`, `password`, `confirmPassword`, `otpCode`,
`confirmationCode`, `setupCode`) as an icon alias, or `""` for none; the others
keep JSKIT's (`<DefaultLoginView :field-icons="{ email: '$person' }">`, in
the app's `LoginView.vue` wrapper). Both also take `titleVisibility`,
`"visible"` by default; `"hidden"` keeps the card's title as the page's one
`h1`, which screen readers still read, but draws it visually hidden (Vuetify's
`d-sr-only`), with no space left where it was, in every mode the view shows.
`DefaultLoginView` also takes `"hidden-with-switch"`, which hides the title
that way only while the Sign in and Create account switch shows, whose selected
segment already names the mode; forgot password, the one-time code, confirm
your email and the remembered account keep their title visible. An app that
finds the title repeats the switch uses `"hidden-with-switch"`
(`<DefaultLoginView title-visibility="hidden-with-switch">`, in the app's
`LoginView.vue` wrapper).

A failed sign-out is titled "Sign-out didn't finish" and is one tonal error
alert, `DefaultSignOutView`'s own: "This device may still be signed in" is its
title, and the reason and "Try again before you leave this device." its text.
Below it are **Retry sign out** and **Go to the app**, with the home icon
(`goToLogin`, which takes a device still signed in back to its page);
`useSignOutView()` gives the shell's error runtime nothing, so an own sign-out
view shows its `errorMessage` there too.
The new password page offers **Update password** always: pressed too early, it
names what is missing beside each field and sends nothing. An expired link
offers **Send a new link**.

A sign-in lands on the page its `returnTo` names. Without one, or with one
refused as on another origin or as a sign-in or sign-out page, it lands on
`DefaultLoginView`'s `fallbackReturnTo` prop, by default the root of the app's
default surface (`config.surfaceDefaultId`: `/home` in the foundations), so an
app whose `/` is a website, such as a static one its server serves, lands on
its own screens. An app names another landing there (`<DefaultLoginView
fallbackReturnTo="/account">`, in its `LoginView.vue` wrapper); an app without
surfaces lands on `/`. Sign-out passes its own `returnTo` on to sign-in, and
without one opens sign-in without one, so that landing applies after it too. A
browser the shell found signed in at boot is shown no form: the page checks the
session again and sends it on, and shows the form only if the session has
ended. A confirmation link or a provider's callback still shows its own state.

A sign-in link may name the address to sign in with (`/auth/login?email=...`,
as an invitation's link names the invited one). That address fills the form
even where the browser remembers another account, which is not offered on that
visit and stays remembered for the next.

The account is remembered on the device only by choice: "Remember me on this
device" (`rememberAccountOnDevice`) is off until the person ticks it, wherever
a sign-in or registration is offered, before the provider buttons. A sign-in
with it ticked keeps the email and display name, never a token, in
`localStorage` under `auth.rememberedAccount` with `chosen: true`; a provider
sign-in keeps the choice made before leaving for the provider. A record without
`chosen` (kept by earlier releases, which ticked the box by default) is not
offered and is removed. The remembered account's card offers "Use another
account", which hides it for this visit and keeps it, and "Forget"
(`forgetRememberedAccount()`, `data-testid="auth-remembered-forget"`), which
removes it. Signing in as the remembered account with the box clear forgets it
too; signing in as someone else leaves it.

A provider sign-in returns to the one fixed `/auth/login` address, with
neither the page asked for nor the invitation. `DefaultLoginView` therefore
keeps `{ provider, returnTo, invitationToken }` in the starting tab's session
storage when it starts one, and reads it back on the callback. After a Cancel
at the provider or a failed sign-in, the page still returns to that page and
keeps the invitation, so starting again goes where the first attempt meant to
go. Where the browser refuses storage, sign-in works as before, without that
way back. Completing the callback (`POST /api/oauth/complete` and the session
read after it) is limited to 20 seconds. Past that, the page stops it, says
"Signing in with the provider took too long, so it was stopped. Try again.",
and offers **Try again with** the same provider, to the same page.

A callback that lands on another page, as on Supabase's Site URL when Supabase
refuses the redirect address, is sent on to `/auth/login` with its params, and
the sign-in page completes it and returns to that page. A callback is what the
sign-in page completes: an authorization `code`, an `access_token` and
`refresh_token` pair, or an `error` (or `errorCode`). The params that come with
one (`state`, `type`, `token_type`, `expires_in` and the like) prove nothing
alone, so a page whose own query names them, such as a list filtered by
`?state=all` or `?type=build`, keeps its query on a link or a reload. A signed-in
page's own `?code=` or `?error=` still reads as a callback; name such a filter
otherwise.

Never restyle the views' own classes (`.login-screen`, `.auth-card`) or wrap
them in a frame of the app's; the brand slot is the one way into the Material
views. An app with its own design system writes its own views instead (below).

Initial load errors stay inside the affected surface. Failed login, reset, and
other transient mutations use the application toast and do not shift the form.
Loading uses skeletons when content geometry is known.

### Which pages need sign-in

Every page of a surface with `requiresAuth` needs sign-in, and a page of any
other surface does not, unless the route declares its own guard policy: `guard:
{ policy: "public" }` or `guard: { policy: "authenticated" }` in a package's
`metadata.ui.routes` entry, or the same object as a route's `meta.guard` or
`meta.jskit.guard`. Of the matched route records, the deepest one with a guard
decides, over its parents and over its surface. `"public"` opens the page to
anyone; any other policy, a misspelt one included, needs sign-in, so an unknown
policy fails closed. A page that needs sign-in is checked by the application's
guard evaluator, which may let it open, open the Not found page at the same
address, or redirect; an evaluator that throws refuses the navigation
(`resolveEffectiveRouteGuard` and `createShellBeforeEachGuard` in
`@jskit-ai/kernel`'s `client/shellRouting.js`).

## Sign-in screens in an app's own design

An app with its own design system writes its own sign-in screens with these
composables; Material stays JSKIT's default. Each `Default*View` is a Material
3 rendering of one composable, and the composable holds everything the screen
does. An app's own view calls the same composable, so it keeps every sign-in
behavior with its own markup and CSS, and needs no Vuetify. Each comes from its
own path, so a page loads only what it uses:

| Screen | Composable | Material view |
|---|---|---|
| Sign in, register, forgot password, one-time code, confirm your email | `useLoginView({ fallbackReturnTo })` from `@jskit-ai/auth-web/client/composables/useLoginView` | `DefaultLoginView` |
| Password reset | `useResetPasswordView()` from `@jskit-ai/auth-web/client/composables/useResetPasswordView` | `DefaultResetPasswordView` |
| Email change link | `useEmailChangeView()` from `@jskit-ai/auth-web/client/composables/useEmailChangeView` | `DefaultEmailChangeView` |
| Sign out | `useSignOutView()` from `@jskit-ai/auth-web/client/composables/useSignOutView` | `DefaultSignOutView` |
| A code or recovery code form | `useSecondFactorProof({ submit, onDone })` from `@jskit-ai/auth-web/client/composables/useSecondFactorProof` | `SecondFactorPrompt`, `SecondFactorDialog` |
| The authenticator settings | `useSecondFactorSettings()` from `@jskit-ai/auth-web/client/composables/useSecondFactorSettings` | `SecondFactorSettings` |
| A request asking for a fresh code | `useSecondFactorStepUp()` from `@jskit-ai/auth-web/client/composables/useSecondFactorStepUp` (also from `@jskit-ai/auth-web/client`) | `SecondFactorDialog` |

A proof form submits one of the second-factor requests from
`@jskit-ai/auth-web/client/runtime/secondFactorRequests`: `verifySecondFactor`
for a prompt, and `confirmSecondFactorSetup`,
`replaceSecondFactorRecoveryCodes` and `removeSecondFactor` for the settings,
which read with `readSecondFactor` and start with `startSecondFactorSetup`.

`useLoginView()` returns the mode (`isLogin`, `isRegister`, `isForgot`,
`isOtp`, `isEmailConfirmationPending`) with `switchMode(mode)`, what the
provider offers (`canUsePasswordLogin`, `canRegister`,
`canRequestPasswordRecovery`, `canUseOtp`, `canUseOAuth`, ...), the fields as
refs (`email`, `password`, `confirmPassword`, `otpCode`, `setupCode`,
`confirmationCode`) with their error messages (`emailErrorMessages`, ...,
shown once a field is touched or a submit was tried), `submitAuth`,
`canSubmit`, `submitLabel`, `authTitle` and `authSubtitle`, the provider
buttons (`oauthProviders`, `oauthProviderButtonLabel(provider)`,
`startOAuthSignIn(id)`, `oauthRetryProvider`), the remembered account, the
paused sign-in (`signInPausedMinutes`) and `redirectingSignedIn`, true while a
browser already signed in is sent on, when the view shows no form. It handles
invitations, the returnTo landing, a provider's callback and the session check
on mount and on return to the page, as for `DefaultLoginView`. A refusal sets
`errorMessage` (news such as a sent code sets `infoMessage`), which an own view
shows beside the form; it also reaches the shell's error runtime, as from the
Material view, whose host presents it. `oauthProviderIcon` is the Material view's
icon alias; an own view picks its icon from `provider.id`. Text comes from
`useJskitText()` of `@jskit-ai/kernel/client`, whose `jskit.auth.*` messages
are the ones the Material views show, so the app's translations apply.

The `auth/auth-surface` pattern still supplies the auth surface, the pages,
the brand and the managed-preview login; the `auth/own-design-sign-in` pattern
replaces its `src/views/auth/LoginView.vue` with a plain HTML and CSS view on
`useLoginView()` and adds a second-factor prompt in the app's design (a native
`<dialog>` on `useSecondFactorProof()`) for `useSecondFactorStepUp()`. The app
renders `AppBrand.vue` there in its own style, and keeps its colours in
`src/theme/`.

### JSKIT's screens with an app's own buttons, dialog and type

An app on Vuetify that keeps JSKIT's auth views, rather than writing its own,
gives them its design system's button, dialog frame and text classes through
shell-web's UI kit, `@jskit-ai/shell-web/client/ui`. It provides the kit once,
before the app mounts, for example as one of `bootstrapClientShellApp()`'s
`appPlugins` in `src/main.js`:

```js
import { provideShellUi } from "@jskit-ai/shell-web/client/ui";
import AppButton from "./components/ui/AppButton.vue";
import AppDialog from "./components/ui/AppDialog.vue";

const uiKit = {
  install: (app) =>
    provideShellUi(app, {
      Button: AppButton,
      Dialog: AppDialog,
      text: { title: "app-title", heading: "app-heading", body: "app-body", caption: "app-caption" }
    })
};
// appPlugins: [pinia, [VueQueryPlugin, { queryClient }], vuetify, uiKit]
```

The kit is partial: a role it leaves out, or a text role its `text` leaves out,
stays Material 3's, and an app that provides no kit sees the Material screens
as before. An unknown role or text role, a role that is not a Vue component or
a text class that is not a string throws when the app provides it. A view
reads the kit with `useShellUi()`, which returns `{ Button, Dialog, text }`.

`Button` draws every button of `DefaultLoginView`, `DefaultResetPasswordView`,
`DefaultEmailChangeView`, `DefaultSignOutView`, `SecondFactorSettings` and the
second-factor forms, with these props, and its label in its default slot:

| Prop | Values | Meaning |
|---|---|---|
| `emphasis` | `"high"`, `"medium"` (default), `"subtle"`, `"low"` | The screen's main action; a secondary action with a fill; a secondary action with an outline, such as one of several equal choices (the provider buttons); an action drawn as text alone. Material: flat, tonal, outlined, text. |
| `tone` | `"accent"` (default), `"neutral"`, `"danger"` | Material: primary, secondary, error. |
| `size` | `"default"`, `"large"` | A form's main action is `"large"`. |
| `type` | `"button"` (default), `"submit"` | |
| `disabled` | Boolean | |
| `pending` | Boolean | The action is running. |
| `block` | Boolean | The button takes its container's width. |
| `href` | String | The button is a link. |
| `icon` | String | A leading icon, as an icon alias (`"$google"`, `"$refresh"`); an app's button maps the aliases it draws. |

Other attributes reach the button: `class`, `data-testid`, `aria-*`, a
`@click` listener, and `form`, which the step-up dialog's Confirm uses to
submit the code form from the dialog's actions, so the app's button passes
them to its `<button>` (Vue does this for a single root element).

`Dialog` is `SecondFactorDialog`'s frame: props `open` (Boolean) and `title`
(the dialog's name and heading), the event `close` (Escape, a click outside or
the frame's own close control; the view closes it and gives focus back to the
control that sent the request), the body in its default slot and the actions,
Cancel and then Confirm, in its `actions` slot. A native `<dialog>` opened with
`showModal()` while `open`, named by its title, does all of it.

`text` maps each text role to a class: `title` (a screen's `h1`), `heading`,
`subheading`, `strong`, `lead`, `body` and `caption`; Material's are
`text-headline-medium`, `text-title-large`, `text-title-medium`,
`text-title-small`, `text-body-large`, `text-body-medium` and
`text-body-small`.

The fields, the Sign in and Create account switch, the remember-me checkbox, the
screen's card and its alerts stay Vuetify components drawn by the app's
Vuetify theme, so this app still runs Vuetify; an app with no Vuetify writes
its own screens on the composables above.

## Verification

Test successful and failed registration/login, sign-out, password reset,
protected direct navigation, return destinations, refresh, expired sessions,
and negative cross-origin behavior. For Supabase, also exercise callback and
refresh flows.

For direct localhost Playwright tests, enable the development auth bypass only
in the server process and use `loginAsExistingUser()` from
`@jskit-ai/auth-web/test/playwright`. The Node-side helper sends the private
`x-jskit-dev-auth-secret`; never pass that secret through browser code, URLs, or
client environment. Under `browserTestConfig()`, a `signIn` module signs each
worker in once with `loginRequestAsExistingUser()` instead of each test
signing in ([Upgrading JSKIT](/guide/app-setup/upgrading-jskit#sign-each-browser-worker-in-once)).

A managed host instead supplies authenticated state through
`PLAYWRIGHT_STORAGE_STATE` and the app-owned Playwright config. Treat the
file as a temporary secret, use relative URLs, and do not call the localhost
login helper or start a duplicate server.

The login state belongs to the host, which already fits it to the tested site.
Pass `process.env.PLAYWRIGHT_STORAGE_STATE` unchanged to `use.storageState`:
the config never reads, parses or edits that file or its `cookies` or
`origins`. `jskit/playwright-login-unchanged` reports a config that does, and
the host refuses to run its tests. If tests run signed out with the unchanged
state, that is a host defect: report it with the evidence; do not work around
it.

Never commit provider secrets, copy auth repositories into the app, or add an
installation questionnaire, mutation record, or setup receipt.
