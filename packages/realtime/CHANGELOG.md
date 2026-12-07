# Changelog

## Unreleased

- **Breaking.** Several servers that share the application's database deliver each other's realtime events without Redis. Before, without `REALTIME_REDIS_URL`, an event reached only the sockets of the server that published it, so behind a router without sticky routing a browser connected to another copy never saw it (a chat message published on one copy reached no browser on the others). `RealtimeProvider` takes the optional `runtime.database`, and when Redis is not configured each server writes the events it publishes to the new `realtime_deliveries` table, which realtime owns (`migrations/realtime_deliveries.cjs`, declared in `jskit.migrations`). Every other server reads the events after the last id it read, a page of 200 at a time, and delivers each to its own sockets once, with the same per-socket checks as its own publishes (revalidation and `authorizeEvent`), as Redis peers do. A read costs the events it reads, never the stored history: a server starts after the last event stored when it starts, and events older than two minutes are deleted by the `created_at` index. An id that a later event's passed before it committed is read again until it commits (for 10 seconds), so concurrent publishes are not dropped. PostgreSQL wakes the other servers at once with `NOTIFY` on a `LISTEN` connection each server keeps from its pool, and reads every 5 seconds besides; MySQL, MariaDB and SQLite read every 500 ms. With `REALTIME_REDIS_URL` set, Redis carries the events as before and the table is not used, and a server without a database delivers to its own sockets only. `diagnostics()` reports `databaseFanout`. A server with a database refuses to start until the migration has run (`npm run db:migrate`).

- The socket handshake awaits its ticket (`takeTicket` may answer a promise), as auth-core's shared ticket store does.
- **Security.** A WebSocket upgrade that no listener takes no longer ends the server process, and is refused. `createSocketIoServer` starts Socket.IO with `destroyUpgrade: false`, so the application's own WebSocket routes keep their upgrades however long their access checks take. Node hands an upgrade's socket to the server's `upgrade` listeners without the HTTP server's error listener, so an upgrade to any other path, such as `/` or `/api/health`, had none and stayed open: a client that sent one and reset its connection ended the process with an unhandled `read ECONNRESET`, before any sign-in, in every app with realtime (the class of Engine.IO's GHSA-v775-f652-7rv6, whose fix in Engine.IO 6.6.13 runs only with `destroyUpgrade`, so moving Engine.IO alone does not close it). Every upgrade's socket now gets an error listener before any other listener runs, so a reset ends that connection alone. An upgrade that no listener takes is answered `404 Not Found`, with `X-Content-Type-Options: nosniff` and `Cache-Control: no-store, no-cache, must-revalidate`, and closed: once the listeners have run when Socket.IO's is the server's only `upgrade` listener, or else when none of the application's listeners has taken it 30 seconds later, as a route may still be checking its access. A listener takes an upgrade by answering, ending or reading its socket, or by listening to it; Socket.IO takes every upgrade on `/socket.io/`. Socket.IO's `destroyUpgradeTimeout` option sets those 30 seconds. JSKIT's own lock moves Engine.IO to 6.6.13.
- **Breaking. Security.** Realtime connects over WebSocket only. `createSocketIoClient` and `createSocketIoServer`, which the client and server providers use, set Socket.IO's `transports` to `["websocket"]` whatever options they are given, as they fix its `path`, so the server refuses a long-polling request with a 400 (`Transport unknown`). Before, every connection opened with HTTP long-polling, which names the connection's Engine.IO session id in the address of each later request and of its upgrade (`/socket.io/?EIO=4&transport=polling&sid=...`): request logs, the application's and any proxy's, kept it, whoever read one could poll that connection's events while it lived, and a scanner reports it as a session id in the URL (OWASP ZAP rule 3, a CASA failure). A WebSocket carries it inside the connection. Each browser's connection is now one WebSocket, so several copies behind a load balancer need no sticky sessions for realtime, and `realtimeClient: { options: { transports } }` no longer changes the transport. Whatever runs in front of the app passes WebSocket upgrades on `/socket.io`, as the package's Vite proxy entry does; where a network blocks WebSockets, realtime stays disconnected and retries while pages and API calls keep working.
- Engine.IO's answers, its refusals and the 101 that opens a WebSocket, carry `X-Content-Type-Options: nosniff` and `Cache-Control: no-store, no-cache, must-revalidate`, as the kernel's API answers do. Socket.IO answers on the HTTP server itself, outside Fastify's hooks, so they had none of the security headers the kernel gives every other answer, and a scanner reports the missing nosniff (OWASP ZAP rule 10021) and Engine.IO's bare `no-store` (rule 10015). `createSocketIoServer` sets both in an Engine.IO middleware, which runs for every request before Engine.IO checks it.
- The realtime application pattern asks whether staging or production needs a Redis backplane, where it said the deployment.
- **Breaking.** The Redis backplane's address is read from `REALTIME_REDIS_URL`, the name the realtime guide, the `realtime/realtime-application` pattern and its `.env.example` give. It was read from `REDIS_URL`, so an app that set the documented name stayed on the in-process adapter, and each of its copies behind a load balancer delivered events only to the browsers connected to that copy. An app that set `REDIS_URL` for realtime sets `REALTIME_REDIS_URL` instead; `REDIS_NAMESPACE` is unchanged. The pattern's test now reads the name from the runtime, so the two cannot drift apart again.
- A publish to a user or workspace room no longer reads the memberships of every online actor. It asks each audience contributor about the actors of the sockets outside its target rooms only for those rooms' scopes, `resolveActorsScopes(actorIds, { scopes })`, and keeps only those rooms of the answer, while the actors already inside are looked up in full for their checks. A contributor that ignores `scopes` still answers correctly. Before, every write action read the memberships of every signed-in socket's actor, so the cost grew with everyone online, also for an event to one user.
- Since 0.2.20, an event a background job publishes (an action run with no request, so no request workspace) no longer reads its audience's `audienceUsers` in the `workspaceId` its payload names: with no workspace or user in its scope it reads with no context, so an audience over an owned table reaches nobody. Run the job's action with the workspace in its context (`context.workspace`, or a visibility scope naming it) so its audience reads there.
- Since 0.2.20, `all_workspace_users` on an event written on a customer's or a public surface reaches the users of the workspace the request resolved; before, such an event reached no workspace's users. An audience meant for the writer alone names the user instead.
- **Security.** An event written on a customer's or a public surface (scoped globally) reads its audience's `audienceUsers` in the workspace the request resolved, which the kernel adds to its global scope as `workspaceId` (`forWorkspace` of `realtime.audience-scope`), and `all_workspace_users` reaches that workspace. The payload never chooses the scope: an app's payload may copy an input id, and reading in a workspace the payload named let one event read in, and reach, another workspace. Before, such an event read with no context, so an audience over an owned table reached no customer. A scope that names a workspace or a user keeps it, and an event with neither reads with no context.
- **Breaking.** An audience given as a function of the execution, which the boot check cannot see, is checked when its event is published: without `realtime.audience-scope`, an entry that reads in the event's scope (an `audienceUsers` without `publicTablesOnly: true`) is logged as an error naming the socket event and entity, and skipped; the event still reaches the audience's other rooms. Before, it read with no context and silently missed the users of an owned table.
- An audience entry whose `audienceUsers` fails no longer loses the whole event: the failure is logged as an error naming the socket event and entity, the entry is skipped, and the event still reaches the audience's presets, rooms, users and other entries. Before, one failing read dropped the event for everybody, logged only as a warning.
- **Breaking.** `RealtimeProvider` refuses to boot when an action's event declares an audience whose `audienceUsers` reads in the event's scope and no feature provides `realtime.audience-scope`, naming those actions; before, each delivery read with no context and missed the users of an owned table. It reads the declared events through the optional `runtime.actions`. An audience that reads public tables only says `publicTablesOnly: true` and still needs no scope; an audience given as a function of the execution is not checked.

- A server without `REDIS_URL` no longer loads Redis: `redis` and `@socket.io/redis-adapter`, about 650 modules and 0.3 s on their own, are imported only when the Socket.IO Redis adapter is configured. Real app boots load 480 fewer modules. `configureSocketIoRedisAdapter`'s `createRedisConnection` and `createRedisAdapter` still default to them.
- `SESSION_REFRESH_REQUIRED` has its English in the catalog, so it translates.
- A publish to a user or workspace room checks only the sockets that can receive it: those already in a target room, those whose actor's contributed rooms include a target, and those not signed in yet. Before, once any audience contributor was registered, every connected socket was authenticated and had its actor's rooms looked up (one memberships query per online actor) inside the mutating request, and again on each Redis peer. A socket that cannot receive the publish is rechecked by the 30-second pass, as a socket outside any other room already was. An actor granted membership still receives the very next publish, and a removed or revoked one does not.
- Breaking: audience contributors register `resolveActorsScopes(actorIds)`, which returns, or resolves to, a `Map` from actor id to scopes, instead of `resolveActorScopes(actorId)`. A publish, and each 30-second pass, asks each contributor once for every actor it needs, whatever the number of connected sockets, and the sockets it then checks share that answer.
- **Breaking (data-access redesign).** An audience entry reaches users that a record's owner knows through `audienceUsers({ event, options })`, which answers, or resolves to, a list of user ids. It is asked once per event, however many sockets receive it. With `RealtimeAudienceScopeFeature` registered, `options.context` is a system job context scoped to the event's workspace, its user in its workspace, or its user (`forWorkspace`, `forWorkspaceUser` or `forUser` of `realtime.audience-scope`), so the owners' APIs it calls answer for that scope; without it, `options` carries no context, which reaches public tables only. `userQuery({ knex, event })` is removed, and realtime no longer takes the optional `runtime.database`; `createRealtimeDelivery` no longer takes `database`.

- New `RealtimeAudienceScopeFeature` (`@jskit-ai/realtime/server/RealtimeAudienceScopeFeature`) provides `realtime.audience-scope`: it declares the system scope that reads the users an event's audience reaches and derives the event's scoped contexts from it. `RealtimeProvider` takes it as an optional capability, so a server without a database keeps realtime; an app whose audiences read owned tables registers the feature.

### Upgrading

- An app whose action events declare an `audienceUsers` audience registers `RealtimeAudienceScopeFeature`, or marks an audience that reads only public tables `publicTablesOnly: true`; otherwise it no longer boots.
- An app whose audiences call owners' APIs on owned tables registers `RealtimeAudienceScopeFeature` beside `RealtimeProvider`.
- An audience that provided `userQuery({ knex, event })` provides `audienceUsers({ event, options })` instead, asking the record's owner for the users (for example `activeMemberIds(workspaceId, options)` of `workspaces.memberships`) and answering their ids rather than rows.

### New codes (1)

<details><summary>Code list</summary>

- `SESSION_REFRESH_REQUIRED`

</details>

### New message keys (1)

<details><summary>Key list</summary>

- `jskit.errors.SESSION_REFRESH_REQUIRED`

</details>

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (6)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.realtime.indicator.connected`
- `jskit.realtime.indicator.connectedTooltip`
- `jskit.realtime.indicator.disconnected`
- `jskit.realtime.indicator.disconnectedTooltip`
- `jskit.realtime.indicator.reconnect`
- `jskit.realtime.indicator.unavailableTooltip`

</details>
