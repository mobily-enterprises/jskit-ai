---
title: "Recipe: a study of using the app offline"
description: Walk the whole JSKIT app and recommend the best way to make it work offline, section by section, ending in a plan and changing nothing.
---

# Study how `<APP_NAME>` could work offline: a recommended plan, nothing changed

Go through the whole app and recommend the best way to make it available
offline: which sections, what each keeps on the device, what can be edited
offline and synced later, how conflicts resolve, and what must stay online.
The study changes nothing in the code or the data. It ends in a recommended
plan the person can accept, trim or send back, with the smallest useful first
step at its top.

## When to propose it

- "Make it work offline", "it must work without signal", "in the basement, on
  the farm, on a plane".
- "It breaks when the connection drops", "people lose what they typed".
- Before building anything offline, when the person asks for offline in
  passing: the study decides how much is worth it.

## How to answer the person

Propose the simple way first: "I'll go through every section of
`<APP_NAME>` and come back with a plan, without changing anything. The simple
way is usually: what people last saw stays readable offline, a clear offline
state replaces broken screens, and only the few changes that matter offline
(a note, a checklist tick, a new entry) are kept on the device and sent when
the connection returns. Everything that needs other people's latest data
stays online."

Then say: "There are other options if you want to discuss." They are a full
offline-first app with a local database and sync for every section (much more
work, conflicts everywhere, storage limits on phones), or a native app in the
stores with device storage through Capacitor
([Mobile Capacitor](/guide/app-extras/mobile-capacitor)).

## Product decisions (defaults)

- Each section gets the lowest level that serves what people do there:
  **online only** (a clear "You're offline" state, nothing lost), **read**
  (what the person last saw), **read and add** (new entries queued),
  **read and edit** (changes queued, each checked for conflicts when sent).
- The device keeps only the signed-in person's own data, for at most 14 days
  since it was last read, and forgets it at sign-out.
- Conflicts: a record that changed on the server since the device read it is
  never overwritten silently. The person sees "This record changed" with their
  change kept beside it to apply again; new entries never conflict.
- Must stay online: sign-in, payments, roles, invitations and permissions,
  anything limited by others (stock, bookings, capacity, money), sending
  messages or email to other people, admin and console surfaces.
- Nothing private goes in the service worker's caches, and the API is never
  cached by the worker; device data lives in IndexedDB, under the person's id.

## Make a careful saved plan first

The study's own plan, saved before it starts and ticked as it goes:

1. List every section: the pages under `src/pages`, the main navigation
   placements (`shell.primary-nav`) and each page's surface.
2. For each section, list what it reads (`useList()`, `useView()`,
   `useCrudList()`, `useEndpointResource()`, realtime events) and what it
   writes (`useCommand()`, CRUD add and edit), down to the actions and table
   resources behind them.
3. For each section, say who uses it, where and how often, from the
   Blueprint (in a Genesis project) or the app's own pages and help; ask the
   person only what nothing says.
4. Measure how much a person needs on the device for each section: rows and
   bytes at a realistic size, on seeded test data (`TEST_DB_NAME`), never the
   development database.
5. For each write, decide whether it can wait: does it depend on other
   people's data at the moment it runs, is a repeat of it harmless, does its
   record carry a version?
6. Walk the app offline today, in Playwright with
   `context.setOffline(true)` against the test target, and note each blank
   screen, lost input and misleading message.
7. Check sign-in, session expiry and reconnection, uploads and realtime while
   offline.
8. Write the plan this page's last section describes, and save it.

## Technical details

JSKIT owns no offline store, sync engine or service worker, and the
foundations install no service worker. The study recommends the smallest
app-owned pieces, built on what JSKIT already does:

- **The app shell offline:** the installable app's service worker and offline
  page ([installable app](/guide/recipes/installable-app), sections 1 and 2) are
  the first step of any offline plan. Its caching rules are JSKIT's
  ([Development modules and service-worker caching](/guide/app-setup/initial-scaffolding#development-modules-and-service-worker-caching)).
- **What is on screen:** `@jskit-ai/http-web` keeps reads in TanStack Query
  (`@tanstack/vue-query`), in memory. Keeping a section readable offline means
  saving the reads that section needs to IndexedDB for this person and reading
  them back while offline: app-owned code, sized by step 4.
- **When a request cannot reach the server:** `@jskit-ai/shell-web`'s request
  recovery already offers a retry or a reload for network failures
  (`isRecoverableRequestError`). Realtime pauses its retries while the device
  is offline and reconnects when it is back
  ([Visible connection state](/guide/app-extras/realtime#visible-connection-state));
  the app refreshes what it shows after reconnecting, without resending
  changes.
- **Changes made offline:** an app-owned outbox in IndexedDB, replayed in
  order through the same commands once the session is confirmed. JSKIT
  actions declare no idempotency
  ([No idempotency](/guide/framework/typed-features#no-idempotency)), so a
  queued create carries a key the device makes, stored in a column with a
  unique index beside its owner, and the server writes it as an upsert that
  ignores a repeat:
  `createMany(rows, { ...options, onConflict: { keys, action: "ignore" } })`.
  The key is never the record's id: `findOrCreate`
  takes only ids the server makes
  ([Layer 3](/guide/framework/data-access#layer-3-many-rows-at-once),
  [Layer 1](/guide/framework/data-access#layer-1-the-table-resource)).
- **Conflicts:** a record edited offline carries a version
  (`lockVersionField`); a stale save answers 409
  `crud.document.lockVersionConflict` and writes nothing, which is the
  "This record changed" moment
  ([Layer 4: locks](/guide/framework/data-access#layer-4-locks)).
- **Catching up:** on PostgreSQL, a section reads what changed since the
  device's cursor with a change stamp and `changeHorizon()`
  ([What changed since](/guide/framework/data-access#what-changed-since)); on
  MySQL and MariaDB, which have no change horizon, it reads its bounded set
  again.
- **Sign-out:** the device's data and outbox are wiped by a sign-out step,
  added with `addSignOutStep` from
  `@jskit-ai/auth-web/client/runtime/useSignOut` as push-web's provider adds
  the one that forgets its push device
  ([installable app](/guide/recipes/installable-app)). Every sign-out runs
  it first, wherever it starts, while the session still holds; a wipe that
  fails stops the sign-out, which says so and offers to try again.
- **Storage:** browsers may evict site data; the plan says what is kept,
  whether to ask for persistent storage, and what the app shows when data was
  evicted.

## Proof

Each finding in the plan carries its evidence: the file and line it comes
from, a size measured on realistic seeded test data, or a step of the offline
walk on the test target. Nothing runs against development data or a real
outside service. The study changes nothing: at its end the working tree holds
only the saved plan.

## The plan it ends in

A recommended plan, saved where the project keeps plans:

- A table of sections: the recommended level, what the device keeps and its
  measured size, which writes are queued, the conflict rule, and what stays
  online and why.
- The recommended first step, the smallest one that helps the most people,
  usually the installable app's shell and offline page plus read-only
  offline for the one or two sections people use away from a connection.
- The steps after it, in order, each naming the JSKIT owners above and the
  tests that would prove it (offline walks in Playwright, conflict and repeat
  tests on the server, query counts with `expectFlatQueries()`).
- The risks (storage limits, stale data shown as current, shared devices) and
  what each step costs.
- What needs the person's decision.

## Leftovers for the person

- Which sections matter offline in real use, if the Blueprint doesn't say.
- How long data may stay on a device, and whether shared devices are common.
- Real phones with a weak or dropping connection, once something is built.
