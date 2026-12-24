# Realtime

Install realtime only when the product needs server-to-client events or live
query refresh.

```bash
npx jskit add @jskit-ai/realtime
```

The package provides the server delivery capability and client listener
runtime. It adds no schema and needs no migration.

Use the `realtime/realtime-application` pattern for event delivery, optional
Redis configuration, client invalidation, and an explicit shell status
placement.

## Event contract

Successful actions may declare domain events. Realtime delivery occurs only
when an event has an explicit realtime name and audience. The event name,
scope, payload, and reconnect behavior are public product contracts—not a
generic “something changed” escape hatch.

The `event_scope` audience, the default for action entity-change and CRUD
`record.changed` events, delivers to the room of the event's `user`,
`workspace`, or `workspace_user` scope. An event without such a scope, for
example one written from a public route or by a job, reaches nobody and logs a
warning; `event_scope` never widens to all users. Broadcast to every signed-in
user only through the explicit `all_users` audience; a CRUD feature selects it
with `defineCrudFeature({ realtimeAudience: "all_users" })`.

An audience entry may also reach users that only a record's owner knows, such
as the person an invitation was sent to. It provides
`audienceUsers({ event, options })`, which answers, or resolves to, a list of
user ids; realtime adds each one's user room. It asks the owners' APIs (for
example `activeMemberIds(workspaceId, options)` of `workspaces.memberships`, or
the record owner's repository) and never the database directly. It runs once
for the event, however many sockets receive it, and `options.context` is the
event's own scope (its workspace, user, or user in a workspace), so the owners
answer for that scope and not for a request's. An event written on a customer's
or a public surface has a global scope, which reaches no room by itself: the
framework adds the workspace the request resolved as its `workspaceId`, so the
audience reads there and `all_workspace_users` reaches it. The payload never
chooses the scope, since a payload may copy an input id: an `audienceUsers`
reads with `options`, never with a workspace the payload names. An event with
no workspace and no user reads with no context. Realtime needs no database, so
those contexts come from `RealtimeAudienceScopeFeature`
(`@jskit-ai/realtime/server/RealtimeAudienceScopeFeature`): an application whose
action events declare such an audience registers it beside its other features,
or realtime refuses to boot and names the actions. An audience that reads only
public tables (users, workspaces, memberships, invitations) says so with
`publicTablesOnly: true` and reads with no context; an owned table would throw
`MissingScopeError` there. An audience given as a function of the execution is
not known at boot, so realtime checks it when the event is published: without
the feature, an entry that reads in the event's scope is logged as an error and
skipped. An `audienceUsers` that fails is logged as an error and skipped too,
and the event still reaches the audience's other rooms:

```js
realtime: {
  event: "users.bootstrap.changed",
  audience: {
    preset: "event_scope",
    audienceUsers: ({ event, options }) => invitations.recipientUserIds(event.entityId, options)
  }
}
```

Client features register listeners through `@jskit-ai/realtime`. Keep query
invalidation close to the resource that owns the query keys.

`useRealtimeSocket()` returns the application's socket. In an application without
the realtime provider it returns `NO_REALTIME_SOCKET`, which is never connected
and whose every call does nothing, so code calls the socket plainly. Compare with
`NO_REALTIME_SOCKET` only where absence changes what the code does.

Realtime invalidation from `useRealtimeQueryInvalidation()`, or a read
composable's `realtime` option, marks matching queries stale and reads again
only the active ones. It never cancels a read in flight, because the server
still runs a cancelled request in full. A query that is reading is read once
more after that read settles, and further events join that read, so a burst of
events costs at most two reads per query.

`useRealtimeEvent()` follows its Vue effect scope. Ordinary component listeners
detach when that component unmounts. A listener created inside an application-owned
detached scope remains active after its original screen unmounts and detaches when
that scope is stopped. Retain and release that scope with the resource's actual
owners; a hidden screen alone must not dispose a conversation still used by voice.

When the entire realtime surface is authenticated, the selected `auth.service`
can expose `realtime.requireAuthentication: true`. The realtime server then
rejects unauthenticated handshakes before a socket joins any broadcast room.
Clients must disconnect and reconnect after their login identity changes so a
new handshake establishes the current actor.

When `auth.service.authenticateRequest()` is present, each publish reauthenticates
every socket that could receive it before sending, and every socket is rechecked
every 30 seconds. A socket could receive a publish when the audience is
`all_clients` or `broadcast`, when it is already in a target room, or, when an
audience contributor is registered and a target room is a user or workspace
room, when its actor's contributed rooms include a target room or it has not
signed in yet. A socket joins only its own actor's contributed rooms, so a
publish to `workspace:7` checks that workspace's members' sockets, not every
connected one. To decide, the publish asks each contributor once about the
actors of every signed-in socket outside the target rooms, whatever their
number, naming only the target rooms' scopes, so a contributor reads only
those (a publish to `workspace:7` reads workspace 7's memberships among them,
and a publish to user rooms reads no memberships); meanwhile it looks up the
contributed rooms of the actors already inside, for their checks. Other
sockets are not checked for that publish; the 30-second check reaches them. Sockets whose authentication requests are identical, such as tabs of
one browser, share one `authenticateRequest()` call within a publish or a
30-second pass, and the sockets a publish or pass checks reuse that one lookup
of their contributed rooms; nothing is reused from one publish or pass to the
next. Redis peers select the sockets they check the same way. Revoked,
expired, or changed actors are disconnected by the first publish that could
reach them or the next 30-second check. Authentication lookup errors fail
closed.

A login that ends is not left to the 30-second check when its auth provider
announces it. Each socket remembers the provider identity it last
authenticated as (the actor's `authIdentityId`, such as `local:usr_1`). Once
a provider publishes the runtime event
`{ type: "auth.logins-ended", authIdentityIds: [...] }`, the server checks
those identities' sockets again at once and hands the announcement to the
other servers the way it hands them events (Redis or the
`realtime_deliveries` table), which do the same: a session that ended is
disconnected on every server within a moment, and a session of the same
person that is still signed in stays. Local sign-in on the database backend
(`@jskit-ai/auth-provider-local-db-core`) announces every write that ends a
login once its transaction ends: a session revoked (signing out, signing out
everywhere else, a password change or reset, `auth.local.sessions.revoke()`
and `revokeForUser()`), and an account disabled (`auth.local.accounts.disable()`)
or deleted. The 30-second check still reaches a login whose end nobody
announced, such as an expired session or one ended by another provider.

Revalidation calls
`authenticateRequest(request, { syncProfile: false, refreshSession: false })`:
it asks only who is signed in, so the local, OIDC and Supabase providers read
the existing app profile with `findByIdentity()` instead of synchronizing it and
running the profile lifecycle, such as workspace provisioning. A login whose app
profile does not exist is not signed in for that check. The connection
handshake synchronizes the profile as usual. A custom auth service may ignore
`syncProfile` and answer as it would for any request.

A socket keeps the cookies it connected with and cannot store a refreshed
session, so every socket check, handshake included, passes
`refreshSession: false`. A provider whose session check would spend a
single-use refresh token (Supabase, once its access token has expired) answers
`refreshRequired: true` instead. The handshake is then refused with the
`SESSION_REFRESH_REQUIRED` connection error, even when sign-in is optional, and
a connected socket is disconnected. The local and OIDC providers never need
this: their checks do not rotate tokens.

Packages that know which scopes an actor belongs to contribute them through
`runtime.realtime.registerAudienceContributor({ id, resolveActorsScopes })` during
setup. `resolveActorsScopes(actorIds)` answers for many actors at once, so read
them in one query rather than one per actor: it returns, or resolves to, a `Map`
from actor id to that actor's event scopes (`{ kind: "user", id }`,
`{ kind: "workspace", id }` or `{ kind: "workspace_user", workspaceId, userId }`);
an actor it leaves out has none. A single actor is asked as a list of one.
A publish asking whether actors outside its rooms belong to them calls
`resolveActorsScopes(actorIds, { scopes })` with those rooms' scopes: the
contributor may read only those scopes, and realtime keeps only them of its
answer, so a contributor that ignores `scopes` still answers correctly.
Realtime turns each scope into the same room an `event_scope` audience targets. Sockets
join those rooms on connection and, on every revalidation, leave the contributed
rooms the actor no longer belongs to; rooms joined by anything else are left
alone. `@jskit-ai/workspaces-core` contributes the actors' active workspace
memberships this way when realtime is installed, with
`listActiveWorkspaceIdsByUserIds()`: one memberships query per 1,000 actors.
Asked about some scopes, it reads only the memberships of the workspaces they
name, with `listActiveWorkspaceIdsByUserIdsAmong()`, and none when they name
no workspace.

The authentication request includes parsed cookies, the `Host`, `Origin` and
`X-Forwarded-Proto` headers when present, and the socket address and TLS state.
Applications own their origin policy and decide which proxy headers to trust;
forwarding this context does not itself authorize an origin.

For application-specific access rules, expose
`auth.service.realtime.authorizeEvent({ actor, event: { name, payload } })`.
Only an explicit `true` permits delivery. The actor is the current server-side
authentication result, so the application can reuse its HTTP read policy.
Audience rooms select candidates; they never bypass this authorization callback.
With Redis, each receiving server authorizes its own sockets before delivery.

Only the explicit realtime payload and canonical event fields (`type`, `source`,
`entity`, `operation`, `entityId`, `scope`, `actorId`, `commandId`,
`sourceClientId`, `occurredAt`) reach clients. Other domain metadata stays on the
server. Put intentional public fields in `realtime.payload`.

Realtime delivery errors are logged and do not reject the domain event or undo
a successful action. Domain listeners retain their own error semantics.
Refresh hints are best effort; use authoritative reads on reconnect to recover
missed events. There is no event journal, replay, or exactly-once guarantee.
Keep one completion publisher beside the mutation owner; lifecycle progress
events may still describe distinct intermediate states.

## WebSocket only

Realtime connects over WebSocket only. `createSocketIoClient` and
`createSocketIoServer` (`@jskit-ai/realtime/client/runtime` and
`@jskit-ai/realtime/server/runtime`, which the providers use) set Socket.IO's
`transports` to `["websocket"]` whatever options they are given, as they fix
its `path` to `/socket.io`. Socket.IO's own default opens each connection with
HTTP long-polling, which names the connection's Engine.IO session id in the
address of every later request (`/socket.io/?EIO=4&transport=polling&sid=...`)
and of its upgrade to WebSocket. Request logs, the application's and any
proxy's, keep those addresses, and whoever reads one could poll that
connection's events while it lives; scanners report it as a session id in the
URL (OWASP ZAP rule 3, a failure in Google's CASA assessment). A WebSocket
carries the session id inside the connection, so no address names one.

The server refuses any other transport with a 400 answer,
`{"code":0,"message":"Transport unknown"}`. Socket.IO answers on the HTTP
server outside Fastify's hooks, so realtime gives its answers, such a refusal
and the 101 that opens a WebSocket, `X-Content-Type-Options: nosniff` and
`Cache-Control: no-store, no-cache, must-revalidate`, as API answers get.

Socket.IO takes the WebSocket upgrades on `/socket.io/` and leaves every other
upgrade to the application's own WebSocket routes, such as a terminal or a
proxy. Node hands an upgrade's connection to the server's `upgrade` listeners
without the HTTP server's error handling, so realtime gives every upgrade's
connection an error listener before any other listener runs: a client that
resets its connection ends that connection alone, never the server. Realtime
refuses an upgrade that no listener takes with a `404 Not Found`, with the same
two headers, and closes it as soon as the listeners have run, the bare
`/socket.io` among them. A listener takes an upgrade by answering, ending or
reading its connection, or by listening to it.

An application with `upgrade` listeners of its own lists the paths they serve
in the server config's `realtime.upgradePaths`, each a path starting with `/`
that covers itself and what lies under it:

```js
// config/server.js
config.realtime = { upgradePaths: ["/vnc", "/terminal"] };
```

An upgrade to one of those paths waits up to 30 seconds for its listener to
take it, so a route that checks access before it touches the connection still
gets it; every other path is refused at once, so a client cannot hold a
connection open with an upgrade nobody serves. Socket.IO's
`destroyUpgradeTimeout` option, given to `createSocketIoServer`, sets the 30
seconds, and `createSocketIoServer({ upgradePaths })` takes the paths. A server
that has `upgrade` listeners of the application's own and no `upgradePaths`
fails as it starts listening, with an error naming the setting.
`@fastify/websocket`'s listener needs no entry: it hands every upgrade to
Fastify's routes at once, and Fastify answers a path no route serves with a 404.

Inside a Capacitor app the socket carries no cookies, so `auth-web` signs each
connection in with a ticket: the realtime client's `setHandshakeAuth(provide)`
sets what every handshake sends as its `auth`, which Socket.IO asks for on each
connection and reconnection, and inside an app `auth-web` sets it to a fresh
`socket` ticket from `POST /api/session/ticket`. The server takes the ticket
once at the handshake (`TICKET_INVALID` when it is spent, unknown or expired)
and keeps its credentials on the socket, so every later check of that socket,
the 30-second pass and each delivery's, reads the same app token; when the
token expires the socket is dropped and reconnects with a new ticket. A web
page's socket sends its cookies as before.

Whatever runs in front of the application, a proxy, load balancer or edge,
must pass WebSocket upgrades on `/socket.io`; the realtime package's Vite
development proxy does (`ws: true`). It must not offer WebSockets over HTTP/2
([No WebSockets over HTTP/2](#no-websockets-over-http-2)). Where a network
blocks WebSockets, realtime stays disconnected and Socket.IO keeps retrying
with its backoff, by default at most five seconds apart; pages and API calls
work as before, without live updates.

The browser connects with `socket.io-client`, whose Engine.IO client lists `ws`
for Node.js at `~8.21.0`, below 8.23.0, the first `ws` past GHSA-37g9-w4hg-h9qr.
A browser build never loads it (the client's `browser` field gives it the
browser's own WebSocket), so no app runs that `ws`, but `npm audit` reports it
high in every app with realtime until Engine.IO releases a client that takes
`ws` 8.23 (its source already does). Until then the app's root `package.json`
carries the override JSKIT's own does, and `npm install` then keeps one `ws`:

```json
"overrides": {
  "socket.io-client": {
    "engine.io-client": {
      "ws": "^8.23.0"
    }
  }
}
```

npm applies it in this nested form; keyed by `engine.io-client` alone, npm
11.17 leaves the lock as it was. Remove it once `socket.io-client`'s Engine.IO
client takes `ws` 8.23 by itself.

### No WebSockets over HTTP/2

Whatever runs in front of the application, a reverse proxy, load balancer or
CDN, must not offer WebSockets over HTTP/2 (RFC 8441, extended CONNECT). Where
it does, a browser opens each WebSocket as a stream on one of its HTTP/2
connections to the site, a stream that never ends. Chrome retires its HTTP/2
connections now and then, for example when its certificate verifier updates or
the front reloads and sends GOAWAY, but keeps a retired connection open, still
counted among its six connections to the site, while any stream on it is open.
With one realtime WebSocket per tab, the pinned connections add up to six, and
that browser then loads nothing from the site, not even a new tab's icon, until
those tabs close. The application's own WebSocket routes pin connections the
same way.

A front that does not announce extended CONNECT makes the browser open each
WebSocket on an HTTP/1.1 connection of its own, in Chrome's separate WebSocket
pool, while every other request keeps HTTP/2.

- HAProxy 3.x: set `h2-workaround-bogus-websocket-clients` in its `global`
  section.
- nginx: nothing to set; it offers no WebSockets over HTTP/2 to clients.
- Any other front: check it. Envoy offers them with `allow_connect`, Caddy and
  other Go servers may announce `SETTINGS_ENABLE_CONNECT_PROTOCOL`, and a CDN
  decides for itself.

To check a front, connect to it over HTTP/2 and read the settings it sends:
`enableConnectProtocol` must be `false`.

```js
import http2 from "node:http2";

const session = http2.connect("https://example.com");
session.on("remoteSettings", (settings) => {
  console.log(settings.enableConnectProtocol);
  session.close();
});
```

## Single process and Redis

Every server that shares the application's database delivers every server's
events to its own browsers, with no extra setting: realtime writes each event
to its `realtime_deliveries` table (its migration ships with
`@jskit-ai/realtime`) and the other servers read it, on PostgreSQL woken by
`NOTIFY` (an idle server asks its listening connection once a minute for an
event it missed), elsewhere every 500 ms. Each receiving server checks its own sockets
before delivering, as it does for its own events. Set `REALTIME_REDIS_URL` to
the same Redis on every server to carry events through Redis instead, for
example when the servers share no database or need lower latency on MySQL.
`diagnostics()` reports `redisConfigured` and `databaseFanout`. A server whose
database does not answer when it starts starts anyway: realtime warns once,
saying so, tries its first read again every 5 seconds, and delivers the other
servers' events once the database answers, while the app's own health check
reports the database down. A database that answers without the
`realtime_deliveries` table refuses the start, naming the migrations to run. A
server with neither a database nor Redis delivers only to its own browsers. Each browser's connection is one WebSocket, so the load balancer
needs no sticky sessions for it. Credentials stay outside Git and never enter
public client config. [Run on more than one server](/guide/app-setup/more-than-one-server)
covers the rest of what several copies need.

## Shutdown

When Fastify's close begins (its `preClose` hooks), Socket.IO refuses new
requests and closes every page's WebSocket, because Fastify's close waits for
every connection before any feature's shutdown runs: an open page would
otherwise hold the close until the page went away. Realtime shutdown then
closes its adapter and Redis connections. Clients see their transport close, as
with `Server#close()`, so Socket.IO's own reconnection reaches the next server;
the server never sends a disconnect that would stop it. It never closes the
HTTP server: that belongs to its owner (Fastify closes its own, then runs
feature shutdown), so another route's open WebSocket or stream does not hold
realtime shutdown, though it holds Fastify's close until its owner ends it.
Code that passes its own `httpServer` to `createSocketIoServer` closes that
server itself after `closeSocketIoServer`.

## Client updates

An open page keeps running the client code it loaded until it reloads, so after
an update it can run old code indefinitely. JSKIT's Vite plugin
(`createJskitClientBootstrapPlugin`) names each production-built HTML page's
build in `<meta name="jskit-client-build" content="...">`: a digest of the page,
whose content-hashed script and style names change whenever any built code or
style does. The same source builds the same id. Vite's development pages have
none.

On every connection, including the reconnection to a restarted server, the
realtime server sends `realtime.served-client-build` with `{ buildId }`: the
build of the page the app serves now, read from `dist/index.html` under
`runtime.app-root`. It is read for each connection, so a page rebuilt while the
server runs counts at once. With no built page, nothing is sent. The client
capability's `onServedClientBuild(listener)` calls the listener with each
announced id, and at once with the latest one; it returns the unsubscribe
function. There is no polling and no extra request.

When `@jskit-ai/shell-web` is installed, a page whose own build differs from the
served one reports an `app-recoverable` notice, a banner under the default
policy: "*Title* was updated. Reload to get the latest version.", where *Title*
is the page's `<title>` as it loaded ("This app" without one), with a **Reload**
action. The page never reloads by itself, because the person may be in the
middle of something. **Reload** checks that the server answers, then reloads
the same address. The notice appears once per served build: a reconnection to
the same build does not repeat it, closing it keeps it closed until a newer
build, and a server back on the page's own build withdraws it.

## Visible connection state

A status indicator is optional product UI. When wanted, register it through the
normal component and placement APIs. Installing realtime does not append it to
the shell.

The standard status indicator is a button while disconnected. Clicking it starts
a fresh connection attempt at once, even while Socket.IO is waiting out a
reconnection delay; application reconnect controls use `reconnectSocketIoClient`
from `@jskit-ai/realtime/client/runtime` for the same behavior. The client also
retries server-initiated disconnects and rejected handshakes, backing off from
one second to at most thirty seconds. Those extra retries pause while the page
is hidden or offline. When it becomes visible or online again, a disconnected
socket reconnects immediately instead of finishing a delay scheduled before the
device slept. Socket.IO continues to own ordinary transport reconnection.
Explicit client disconnection and `reconnection: false` remain respected.

Before each of those retries the client runs the step registered with
`realtime.setBeforeReconnect(prepare)`, which returns a function that removes
it. `@jskit-ai/auth-web` registers its session read, which refreshes an expired
session over HTTP and stores the new cookies, so the next handshake carries
them.

Every attempt goes through normal authentication. Reconnection does not restore
revoked access; an expired login still requires signing in. Applications should
preserve unsent input, distinguish disconnected status from running work, and
refresh authoritative state after reconnecting without resending mutations.

## Verification

Test in-process delivery, audience isolation, authenticated-handshake rejection
when selected, login-identity reconnects, disconnect/reconnect recovery,
duplicate listener cleanup, and live query refresh. When Redis is selected,
exercise delivery between two server processes.

Do not add realtime before event ownership is clear, invent undocumented
payloads, mutate placement source, or retain delivery receipts.
