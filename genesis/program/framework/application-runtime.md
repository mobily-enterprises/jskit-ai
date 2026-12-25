# Application runtime composition

Provides the capability, feature, action, HTTP, storage, realtime, and mobile
runtime primitives from which applications assemble their own behavior.

## Sources

- Main: `packages/kernel/server/features/index.js`
- `packages/kernel/server/http/lib/actionRouteScope.js`
- `packages/kernel/server/http/lib/routeRateLimits.js`
- `packages/kernel/shared/support/loopback.js`
- `packages/http-runtime/src/client/index.js`
- `packages/storage-runtime/src/server/providers/StorageProvider.js`
- `packages/realtime/src/server/runtime.js`
- `packages/realtime/src/server/realtimeFanout.js`
- `packages/realtime/src/server/realtimeDelivery.js`
- `packages/http-web/src/client/composables/useRealtimeQueryInvalidation.js`
- `packages/mobile-capacitor/src/client/runtime/mobileCapacitorRuntime.js`

## Public contract

Applications import explicit npm entry points and compose named capabilities,
providers, actions, and runtime adapters. Long-running work and application
policy remain owned by the consuming application. Missing requirements fail at
composition or at the relevant operation boundary rather than being resolved
through a global service locator.

`createActionRouteScope(http, { routeBase, relativePath, surface,
strictParams, wrapHandler })` groups an application's HTTP routes under one
base path, the same path `resolveScopedApiBasePath` returns for those options.
Its `actionRoute(method, suffix, { actionId, buildInput, ...options })`
registers a route that runs `request.executeAction({ actionId, input })` with
`buildInput(request)` (default `{}`) as the input; `serviceRoute(method, suffix,
options, handler)` registers an ordinary handler. Every route record keeps its
`actionId` (empty for routes that run no action), so `router.list()` and static
inspection can tell which action a route runs. An optional `wrapHandler(handler,
{ method, path, options })` wraps both kinds with the application's own request
behavior. Static inspection recognises the routes when the scope options are
string literals or imported constant strings, and each `actionRoute`'s method,
suffix and `actionId` are literals, template literals or elements of an
enclosing literal array's `.map` or `for...of`.

A route's `rateLimit` is `{ max, timeWindow }`: a positive integer, and
milliseconds or text such as "1 minute"; any other field stops registration.
Each limited route counts each client address's requests on its own. A refusal
is 429 `kernel.http.rateLimited`, worded in seconds for a short wait and, rounded
up, in minutes from two minutes (`kernel.http.rateLimitedMinutes`) and in hours
from two hours (`kernel.http.rateLimitedHours`); its params carry `count`,
`unit` and `retryAfterSeconds`, the wait `Retry-After` also gives.
`normalizeRouteRateLimit` and `rateLimitRouteConfig`, from
`@jskit-ai/kernel/server/http`, check and apply a `rateLimit` the way the router
does, for a route a package registers outside `runtime.http`'s router.

`isLoopbackAddress` and `isLoopbackHostname`, from
`@jskit-ai/kernel/shared/support` and `@jskit-ai/kernel/shared/support/loopback`,
are the one check for "this machine": an IPv4 loopback address is `127.x.y.z`
with four numbers of at most 255 (so `127.attacker.example` is not one), `::1`
and an IPv4-mapped `::ffff:127.x.y.z` are too, and a hostname may also be
`localhost` or a name under it.

JSKIT's Vite plugin names each built HTML page's build in a
`jskit-client-build` meta tag, a digest of the page's content-hashed script and
style names. On every connection, including the reconnection to a restarted
server, realtime sends the build of the page the app serves now
(`dist/index.html`), and its client capability passes it to
`onServedClientBuild` listeners. No polling or extra request is involved.

Realtime action events reach only the rooms their audience names. The default
`event_scope` audience delivers to the event's user, workspace, or
workspace-user room and to nobody when the event has no such scope. Every
signed-in user is reached only through the explicit `all_users` audience, which
a CRUD feature selects with its `realtimeAudience` option.

With an authenticating `auth.service`, each publish reauthenticates, before
sending, every socket that could receive it: all sockets for a broadcast, the
target rooms' members otherwise, and every socket when a registered audience
contributor could add a target user or workspace room. Identical socket
requests share one check, and one actor's sockets one room lookup, within that
publish; no result outlives it. These checks read the existing app profile
without synchronizing it, and no socket check refreshes a session: a login that
needs one is refused at the handshake or disconnected, and the client refreshes
the session over HTTP before reconnecting. A revoked login or removed membership therefore stops
the very next publish that would reach it, and a 30-second pass rechecks every
socket. When an auth provider publishes `auth.logins-ended` (signed out,
revoked, or the account disabled or deleted), the sockets of the identities it
names are checked again at once on every server, without waiting for that pass.

Events reach the sockets held by other servers of the same application through
Redis when `REALTIME_REDIS_URL` is set. Without Redis, and with a database, they
travel through the package-owned `realtime_deliveries` table: each server
inserts the events it publishes and reads the ones published after the last it
read (woken by PostgreSQL's `LISTEN`/`NOTIFY`, polled every half second on MySQL,
MariaDB and SQLite), and rows older than two minutes are deleted. A database
that answers without that table refuses the start, naming the migrations.

On the client, realtime invalidation never cancels a read in flight; a query
that is reading is read once more after it settles, so a burst of events costs
at most two reads per query.
