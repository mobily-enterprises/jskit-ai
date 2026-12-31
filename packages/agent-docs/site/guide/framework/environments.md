---
title: Environments
description: APP_ENV says where an application runs, development, test, staging or production, and decides everything that depends on it; NODE_ENV only picks optimised builds.
---

# Environments

Where an application runs is one environment variable, `APP_ENV`, with four
values. Everything JSKIT does differently by place reads it: what the
application sends, the development shortcuts, the security headers and the
banner on each page. `NODE_ENV` decides nothing else: it only picks optimised
builds, and staging and production set it to `production`.

| `APP_ENV` | Where | Email and SMS | Push, webhooks, connector writes | Payments | Development shortcuts | Banner |
| --- | --- | --- | --- | --- | --- | --- |
| `development` | a developer's machine, a session, a preview | logged | logged | sandbox only | allowed | "Development" |
| `test` | automated test runs | logged | logged | sandbox only | allowed | "Test" |
| `staging` | a copy on a server for checking the application before production | only to `STAGING_EMAIL_TO` and `STAGING_SMS_TO`; logged when unset; sent when real people use it (`STAGING_REACHES_REAL_PEOPLE=true`) | logged | sandbox only | refused | "Staging" ("Staging · real people" when real people use it) |
| `production` | the application serving real people | sent | sent | live | refused | none |

The development shortcuts are dev sign-in (`AUTH_DEV_BYPASS_ENABLED`), cookies
without `Secure`, links in answers (`AUTH_LOCAL_RECOVERY_DEV_OUTPUT`), a first
account without a setup code, test databases, and a server that refuses to
start over a role grant no action requires (staging and production log it
instead). Staging and production add HSTS and the content security policy, and
each needs secrets of its own, such as `AUTH_LOCAL_SESSION_SECRET` and a sender
for the emails it sends.

## Who sets what

The host sets `APP_ENV`; a request never chooses it. JSKIT's own commands set
it where they own the run.

| Who | `APP_ENV` | `NODE_ENV` | `STAGING_EMAIL_TO`, `STAGING_SMS_TO` | `STAGING_REACHES_REAL_PEOPLE` |
| --- | --- | --- | --- | --- |
| `npm run develop`, `npm run dev` on a developer's machine | `development`, set by the scripts | unset | unset | unset |
| A session or preview in an editor | `development` | unset | unset | unset |
| `jskit test` and the browser test servers | `test`, set by JSKIT | anything | unset | unset |
| A build-check machine that starts the packaged build to see it start and answer health | `staging` | `production` | unset, so everything is logged | unset |
| A staging server | `staging` | `production` | the testers' inbox and phone | unset |
| A staging server that real people use, while there is no production | `staging` | `production` | not used | `true`, set by the host |
| A production server | `production` | `production` | ignored | unset |

A server started with `npm start` reads `APP_ENV` from its environment, or from
`.env` (`APP_ENV=development` on a developer's machine; the foundations'
`.env.example` says so). A host puts both variables in the server's
environment, beside its other settings:

```sh
APP_ENV=staging NODE_ENV=production STAGING_EMAIL_TO=qa@example.com npm start
```

`jskit test` and the browser test servers run as `APP_ENV=test` whatever the
shell says, and refuse to run where `APP_ENV` is `staging` or `production`.

## Starting refuses what is not clear

A server stops at startup, saying what to do, when:

- `APP_ENV` is missing: `APP_ENV is not set. Set APP_ENV to development, test,
  staging or production: development on a developer's machine or in a preview,
  staging or production (with NODE_ENV=production) on a server.`
- `APP_ENV` is anything else: `APP_ENV is "dev", which is not an environment
  JSKIT knows. Set APP_ENV to development, test, staging or production.`
- `APP_ENV` is `staging` or `production` and `NODE_ENV` is not `production`:
  `APP_ENV is staging, so NODE_ENV must be production, and it is not set. Set
  NODE_ENV=production: it only picks optimised builds, and APP_ENV decides
  everything else.`
- A variable JSKIT no longer reads is set, in any environment (test database
  preparation refuses it too), each with its fix:
  - `SIDE_EFFECTS`, which `APP_ENV` replaced: `SIDE_EFFECTS was replaced by
    APP_ENV: remove SIDE_EFFECTS. APP_ENV=production acts for real; staging
    sends email and SMS only to STAGING_EMAIL_TO and STAGING_SMS_TO;
    development and test only log.`
  - `PROD_DB_NAME`, which `STAGING_DB_NAME` and `PRODUCTION_DB_NAME` replaced:
    `PROD_DB_NAME is no longer read: name that database in STAGING_DB_NAME
    (your Staging database) or PRODUCTION_DB_NAME (your Production
    database).`
  - `AUTH_LOCAL_FILE_PRODUCTION_ACK`, which
    `AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK` replaced:
    `AUTH_LOCAL_FILE_PRODUCTION_ACK is no longer read: set
    AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK=true instead, which the local
    file auth backend needs in staging and production.`
- A development-only setting is set in staging or production, for example
  `AUTH_LOCAL_RECOVERY_DEV_OUTPUT is for development only and APP_ENV is
  staging. Remove it from the staging environment.`
- `STAGING_REACHES_REAL_PEOPLE` is set outside staging: `STAGING_REACHES_REAL_PEOPLE
  is set and APP_ENV is production. It says real people use a staging server,
  so only APP_ENV=staging takes it: remove STAGING_REACHES_REAL_PEOPLE from the
  production environment.` Any value but `true` is refused too:
  `STAGING_REACHES_REAL_PEOPLE is "yes". Set it to true when real people use
  this staging server, or leave it unset.`

It then logs one line saying where it runs and what that means, such as
`APP_ENV is staging: email goes only to qa@example.com (STAGING_EMAIL_TO), SMS
is logged (STAGING_SMS_TO is not set); …`.

## Staging's test addresses

Staging runs the code production will run, with settings of its own and nobody
real at the other end.
`STAGING_EMAIL_TO` is one address, such as the testers' shared inbox; every
email goes there instead of to its recipient. The email's first line, in its
text and HTML, says `Staging: this email was for ada@example.com.`, it carries
an `X-Staging-Original-To` header, and the log says
`Staging: the password reset email to *@example.com was sent to
*@example.com (STAGING_EMAIL_TO) instead.` `STAGING_SMS_TO` is one phone
number, and SMS goes there the same way. Unset, each is logged with what a
tester needs, such as its link. Staging's logs name every email address by its
domain alone (`*@example.com`) and the SMS recipient by its last two digits
(`*11`), in the message and in its fields, since more people read staging's
logs than its mail; development and test log them in full (`deliverMessage`).
Push notifications,
webhooks and connector writes are always logged in staging, and live payments
are refused there, as everywhere but production.

## A staging server that real people use

Sometimes real people already use a staging server, because the application
has no production yet. Its host then sets `STAGING_REACHES_REAL_PEOPLE=true`
beside `APP_ENV=staging`, and email and SMS go to the people they are for:
`deliverMessage` sends each one to its recipient, unmarked (`originalTo` is
empty, so `markStagingEmail` leaves it as it is), and logs, masked as above,
`Staging: the password reset email to *@example.com was sent to
*@example.com, since real people use this staging
(STAGING_REACHES_REAL_PEOPLE).` Everything else
stays as staging has it: `APP_ENV` is still `staging`, with its own settings
and databases; `STAGING_EMAIL_TO` and `STAGING_SMS_TO` are not used (the
startup line says so when they are set); push notifications, webhooks and
connector writes are logged; payments use the sandbox; development shortcuts
are refused. Every page names it in a second meta tag,
`jskit-staging-reaches-real-people`, and the banner reads "Staging · real
people" ("Staging that real people use: email and text messages reach the
people they are for, …").

The setting is the host's word, never the application's: only `true` means
anything, only `APP_ENV=staging` takes it, and a server refuses to start with
it in any other environment. An application decides nothing from it but who
receives its email and SMS, and reads it through
`stagingReachesRealPeople(env)` from
`@jskit-ai/kernel/shared/support/appEnvironment` when it sends some other way.

## What JSKIT does

- Every HTML page the server sends, and every page the Vite development server
  sends, names its environment in a `jskit-app-environment` meta tag (and,
  on a staging server that real people use, `jskit-staging-reaches-real-people`
  after it). The shell (`@jskit-ai/shell-web`) shows a small "Development",
  "Test", "Staging" or "Staging · real people" banner from them, with no
  application code, and none in production.
  It hangs from the top edge in a 24px band that `ShellLayout` reserves above
  its app bar, so it covers none of the bar's items nor the page title. A
  layout of the app's own gets no band: it reserves one itself while
  `appEnvironmentBannerShown()` is true, `APP_ENVIRONMENT_BAND_HEIGHT` pixels
  tall, both from `@jskit-ai/shell-web/client`.
  The banner never takes a click or a tap. Screen readers read it as a note,
  with a sentence such as "Development: emails and messages are logged, not
  sent; payments use the sandbox." as its description. It has no label, so a
  browser test's `getByLabel("Email")` never finds it.
- Local-password emails (confirmation and password reset) with an installed
  sender go out as the table says. In staging the sender gets
  `STAGING_EMAIL_TO` as `email` and the person's address as `originalEmail`,
  which its email should show (`markStagingEmail` does); on a staging server
  that real people use it gets the person's address and an empty
  `originalEmail`, as in production. An application that
  confirms new accounts at once while its email isn't set up uses
  `auth.local.confirmation-mode`, which applies everywhere (see
  [Authentication](/guide/app-setup/authentication)).
- Workspace invitations with a provided mailer go out as the table says, the
  staging copy marked with whom it was for. A logged invitation answers
  `status: "simulated"`, and the inviter copies the link.
- Accounts-hub email goes out as the table says.
- Connector operations that act on the world (send an email or message, post,
  book or cancel, charge, invoice, trigger another system's events) are marked
  `sideEffect`. Outside production they are checked like real ones, then
  logged, and `invoke` answers `{ simulated: true }`. Reads run for real.
  `createConnectorsFeature` reads `APP_ENV` itself; give
  `createConnectionService` and `createPaymentCheckoutService`
  `appEnv: appEnvironment(env)`, which they require.
- Payment checkout, top-ups and the billing portal in the live payment
  environment are refused outside production with `payment_sandbox_only`; the
  sandbox environment works everywhere.
- A live Stripe key (`sk_live_`, `rk_live_`) is refused outside production:
  `createStripePaymentAdapter` requires `appEnv: appEnvironment(env)` and
  throws `payment_live_key_refused`, naming the fix (a test key). Test keys
  work in every environment. Its `apiBaseUrl`, a stand-in for Stripe's API
  that keeps tests off Stripe, is taken only in development and test.

Supabase sends its own authentication emails from Supabase's servers; JSKIT
cannot redirect them. Point development and staging at a separate Supabase
project.

## The application's own side effects

Code the application writes that reaches the world follows the same rule. Send
email and SMS through `deliverMessage`, which sends, redirects or logs each as
`APP_ENV` (and, in staging, `STAGING_REACHES_REAL_PEOPLE`) says; log anything
else outside production with `logSideEffect`.

```js
import { deliverMessage, logSideEffect, markStagingEmail } from "@jskit-ai/kernel/server/runtime/appEnvironment";
import { appEnvironment } from "@jskit-ai/kernel/shared/support/appEnvironment";

function sendReminder({ env, logger, mailer }, message) {
  return deliverMessage({
    env,
    logger,
    channel: "email",
    to: message.to,
    summary: `the reminder to ${message.to}`,
    details: { subject: message.subject },
    send: (to, { originalTo }) => mailer.send(markStagingEmail({ ...message, to }, originalTo))
  });
}

async function notifyDevice({ env, logger, push }, notification) {
  const appEnv = appEnvironment(env);
  if (appEnv !== "production") {
    logSideEffect(logger, appEnv, {
      kind: "push notification",
      summary: `the reminder to device ${notification.deviceId}`,
      details: { deviceId: notification.deviceId }
    });
    return { simulated: true };
  }
  return push.send(notification);
}
```

- Read `env` from the `runtime.env` capability, never a request.
- A configured driver or key (`EMAIL_DRIVER=ses`, a live payment key) does not
  make anything real; only `APP_ENV=production` does, and, for email and SMS
  alone, `STAGING_REACHES_REAL_PEOPLE=true` on staging.
- Test each environment the code treats differently. A test that proves a real
  sender against a fake transport passes `APP_ENV: "production"` (and
  `NODE_ENV: "production"` when it starts a whole server), and a staging test
  sets `STAGING_EMAIL_TO` and checks that only that address received it; one
  for a staging server that real people use adds
  `STAGING_REACHES_REAL_PEOPLE: "true"` and checks that the recipient did.
