---
title: Run on More than One Server
description: Run a JSKIT app as several copies behind a load balancer, with files in an S3 bucket, live updates through Redis, sessions in the database, the same secrets on every copy, a lock for scheduled work and one migration run.
---

# Run on More than One Server

Every JSKIT app is multi-instance by default: it runs as several copies, on
one machine or several, behind a load balancer that sends each request to any
of them, with no sticky routing. The copies share the database. What one copy
keeps on its own disk or in its own memory, the others never see, so state a
later request must find (a single-use ticket, a challenge, a lock) is kept in
the database or another store every copy shares, and only data that is truly
the process's own stays in its memory. Settle each item below before starting a
second copy; a gap JSKIT still has is listed as one, never as a reason to route
a browser to one copy.

## Files

`runtime.storage`, where uploads, profile pictures and mobile live-update
bundles go, keeps its files in a folder on the machine in development and
test, so a file saved through one copy would be missing on the others. In
staging and production it picks nothing for you: the app starts only with
`JSKIT_STORAGE_DRIVER=s3` and its settings, or with `JSKIT_STORAGE_DRIVER=fs`
and `JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true`. Point every copy at the
same bucket:

```bash
JSKIT_STORAGE_DRIVER=s3
JSKIT_STORAGE_S3_BUCKET=shop-files
JSKIT_STORAGE_S3_REGION=eu-west-1
# R2, MinIO or another S3-compatible store; empty for AWS.
JSKIT_STORAGE_S3_ENDPOINT=
JSKIT_STORAGE_S3_ACCESS_KEY_ID=
JSKIT_STORAGE_S3_SECRET_ACCESS_KEY=
```

A missing required setting stops the app at startup, naming it. A bucket
shared with another application takes `JSKIT_STORAGE_S3_PREFIX=jskit`: every
key goes under `jskit/`, and listing and clearing see only that folder. The
`@jskit-ai/storage-runtime` README lists what the `s3` driver does not do, such
as listing past 1,000 objects; JSKIT's own packages need none of it.

Keep `fs` only when `JSKIT_STORAGE_FS_BASE_PATH` is a folder every copy
mounts, such as a network share, or when the app runs as one copy only, and
say so with `JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true` next to
`JSKIT_STORAGE_DRIVER=fs`. Without either choice, a staging or production
server refuses to start and names both fixes.

## Live updates

With `@jskit-ai/realtime`, an event published on one copy reaches the
browsers connected to every copy. Without `REALTIME_REDIS_URL`, and with the
application's database installed (`runtime.database`), it goes through the
database every copy shares: each copy writes the events it publishes to its
`realtime_deliveries` table, and every other copy reads the events after the
last one it read and delivers each to its own sockets once, after the copy a
browser is connected to authenticates and authorizes that socket
(`authorizeEvent`) as it does for its own events. On PostgreSQL, `NOTIFY`
wakes the copies at once, and each copy keeps one connection from its pool
listening: an idle copy reads nothing, and asks that connection once a minute
for an event newer than the last it read, which also finds an event whose
`NOTIFY` never went out. On MySQL, MariaDB and SQLite each copy reads every
500 ms. Events older than two minutes are deleted when a copy publishes, at
most once every 30 seconds. Run `npm run db:migrate` before starting the new
version: a copy with a database refuses to start without the table. A copy
without a database delivers only to its own browsers. Alternatively, every
copy names the same Redis, which then carries the events and the table is
not used:

```bash
REALTIME_REDIS_URL=redis://redis.internal:6379
# Only when other apps share this Redis: keeps this app's channels apart.
REDIS_NAMESPACE=shop
```

Each browser's realtime connection is one WebSocket (realtime takes no
long-polling; see [WebSocket only](/guide/app-extras/realtime#websocket-only)),
so the load balancer needs no sticky sessions for it, only to pass WebSocket
upgrades on `/socket.io`.

An assistant conversation's live progress reaches only the browsers connected
to the copy running its turn, with or without Redis; a browser on another copy
sees the saved conversation when it opens it again.

## Sign-in sessions

- Local sign-in with `@jskit-ai/auth-provider-local-db-core` keeps accounts and
  sessions in the database, so any copy reads any session and a sign-out or
  revocation holds on all of them. Without that package, they are files in
  `AUTH_LOCAL_STORE_DIR` (`.jskit/auth`) on each machine, which several copies
  cannot share, not even on a shared folder: its lock assumes one machine.
- OIDC sign-in keeps sessions in the database, and Supabase sign-in in the
  browser's cookies; both work on any copy.
- Every copy needs the same `AUTH_LOCAL_SESSION_SECRET`,
  `AUTH_LOCAL_SECOND_FACTOR_KEY`, `AUTH_OIDC_SESSION_SECRET` and
  `OIDC_HUB_SECRET`, as the app uses them. Staging and production (`APP_ENV`,
  see [Environments](/guide/framework/environments)) refuse to start without
  the session secrets; in development and test a missing one is generated into
  a file on each machine, so set them there too for several copies.
- A stream's or socket's single-use ticket (`POST /api/session/ticket`) may be
  asked for on one copy and spent on another. Local sign-in's database
  backend keeps tickets in `auth_local_connection_tickets` (by the ticket's
  hash, for 30 seconds, taken once by one `DELETE`), which its migration
  creates. An app on another sign-in provider gives auth-core a shared store
  through the `auth.connection-tickets` capability (`put(ticket, entry)` and
  `take(ticket)`, which answers an entry once); without one, each copy keeps
  its own tickets and refuses the others' (401, `auth.ticket.invalid`).
- On an empty staging or production database every copy logs the same
  first-account setup code, derived from `AUTH_LOCAL_SESSION_SECRET`, which
  every copy already shares, and accepts it; a code given in
  `AUTH_LOCAL_SETUP_CODE` must be the same on every copy. Once one copy creates
  the first account, another copy stops offering first-account sign-up
  (`features.firstAccountSetupCode`) from the answer after its next check of
  the database; its first answer after the account appeared can still offer
  it, and a registration it receives then is refused or treated as an ordinary
  one.

## What each copy keeps to itself

- Request limits, a route's `rateLimit` (auth-web's sign-in, one-time code,
  password reset and second-factor limits, users-core's password change, and
  the limits of push-core, mobile-live-updates-core and store-purchases-core),
  count each client address's requests in `runtime.http.rate-limits`. An
  application with `@jskit-ai/database-runtime` counts them in its database,
  in the `http_rate_limits` table its migrations create, so every copy shares
  one count. Each request is one atomic write, and each copy deletes the
  windows that ended every 5 minutes. Run the migrations before a copy serves
  traffic: a limited route answers 500 until the table exists, and while the
  database cannot be reached, since the limiter never lets a request through
  uncounted. Windows are measured by each copy's clock, so keep the clocks
  synchronised. An application without a database counts in each copy's
  memory, so N copies allow up to N times each limit. Local sign-in's wait for
  an account after repeated failures is kept in the database too.
- An assistant conversation's one-turn-at-a-time check, steer and stop act on
  the copy running the turn. Sent to another copy, a second message is not
  refused and a stop does not stop the turn. This is a gap JSKIT has yet to
  close.
- `@jskit-ai/agent-runtime` writes command output under the system's temporary
  folder, so another copy cannot read a command's full output; point
  `createCommands`' `outputDir` at a folder every copy shares.

## Scheduled work

Work the app runs on a timer inside its own process, with `setInterval` or a
cron library, runs once in every copy. Make each run take a lock before it
works, as `@jskit-ai/agent-runtime`'s goal, run and summary loops do: one copy
claims a lease row with a conditional update, and the others find it taken
and skip. Work that only deletes expired rows can run in every copy, as the
OIDC hub's upkeep does.

## Migrations

Where the host has a Migrate step, run migrations once per release through
it, `npm run db:migrate` (`<name>-migrate` in a
[Nix package](/guide/app-setup/package-with-nix)), before the new copies
start. `npm run db:prepare` also runs the app's seed, so it runs once too, not
on every copy. A host with no such step migrates from each copy's start
(`<name> --migrate`) and restarts a copy that fails: Knex's migration lock
lets one copy migrate, and on PostgreSQL the others wait and then find nothing
left to do, while on MySQL they fail and start again, as the Nix guide's
[Migrations](/guide/app-setup/package-with-nix#migrations) section says.
