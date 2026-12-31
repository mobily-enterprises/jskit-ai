---
title: Speed pass
description: Where a JSKIT app's screens and server spend their time, the JSKIT tools that measure each wait, and the fixes each one takes.
---

# Speed pass

A speed pass makes an app take the time its work needs.
Genesis's speed pass skill (`genesis-speed-pass`) holds the method: measure
each wait first on a realistic build at realistic sizes, fix its cause, measure
again the same way, and never raise a time limit, add retries, or shrink
realistic data or coverage to get faster. This page says where each wait lives
in a JSKIT app and which JSKIT tools measure and fix it. The rules it applies
are already in [Typed features](/guide/framework/typed-features),
[Client features](/guide/framework/client-features),
[Data access](/guide/framework/data-access) and the
[sanity checks](/guide/framework/sanity-checks). Query counts, narrowing and
indexes belong to the [data pass](/guide/framework/data-pass): when a wait is
database time, apply that page to the path. The test suite's time belongs to
the [test pass](/guide/framework/test-pass).

## Client speed

### Measure

- Build with `npm run build` and read Vite's report: every chunk with its
  size and its gzip size. `dist/index.html` names the entry script and the
  chunks it preloads (`<link rel="modulepreload">`): together they are the
  JavaScript every page loads before it shows anything. Vite's warning about
  a chunk over 500 kB is a finding to follow to its import, never a limit to
  raise with `build.chunkSizeWarningLimit`.
- Serve that build and open each main screen with a cold cache. In a
  Playwright spec, `page.on("request", ...)` counts the `/api` requests a
  screen or an action makes; look for the same request twice, one request per
  row, and requests made on a timer.

### Fix

- **Screens load with their routes.** A page under `src/pages` loads as its
  own chunk when its route is first visited. A library one page uses is
  imported by that page or a component it shows, never by `src/main.js`, a
  client provider or a layout every page renders. A heavy component that a
  page shows only sometimes loads with
  `defineAsyncComponent(() => import("./HeavyChart.vue"))`.
- **Packages keep their screens out of every page.** Each client provider is
  exported by a subpath of its own, and its file imports only what every page
  needs ([Provider subpaths](/guide/framework/client-features#provider-subpaths)).
  A provider without one, or a `./client` that declares `routeComponents` or
  `clientRoutes` or uses `export *`, brings all of `./client` to every page.
  On the accounts starter, loading users-web's provider through its subpath
  instead of all of its `./client` took the JavaScript a page loads before it
  starts from 1,302 KB to 778 KB.
- **One request for related records.** A list shows its related records with
  `include` and the including contract's `includeFields`, in the same request,
  never with a request per row; `fields[<type>]` narrows what an included
  record carries ([Layer 2: the CRUD surface](/guide/framework/data-access#layer-2-the-crud-surface)).
  A picker reads its selected values past the loaded page by id, all in one
  request (`filter[id]`, which `useCrudListFilterLookups()` sends for a lookup
  filter), and searches on the server with `q`
  ([Wire list search with the initial resource](/guide/framework/crud-operations#wire-list-search-with-the-initial-resource),
  [Search on the server](/guide/framework/client-features#search-on-the-server)).
- **One read for the same data.** Read through http-web's composables
  (`useList`, `useView` and the CRUD screens), which keep each read under its
  query key, so components showing the same list with the same parameters
  share one request, instead of a `fetch` of their own in each component.
- **Events, not polling.** A list or record refreshes on the realtime events
  that change it: a read composable's `realtime` option or
  `useRealtimeQueryInvalidation()` marks the matching reads stale and reads
  again only those a mounted screen uses, at most twice a query for a burst of
  events
  ([Realtime](/guide/app-extras/realtime#event-contract)). A `setInterval`
  that refetches is a finding. Where no event exists and a list must poll, the
  poll calls `reload({ firstPageOnly: true })` on its `useList`, which reads
  only the first page again instead of every page shown. That reload drops the
  later pages the person scrolled into; they come back with `loadMore()`.
- **Render what is visible.** A long list reads pages and renders with pages
  or `v-virtual-scroll`
  ([Screens](/guide/framework/sanity-checks#screens)).

### Prove

Report the entry chunk and its preloads (gzip) from the build before and
after, the requests each main screen and action makes, and the main actions'
time from click to result on the production build, cold and warm. Keep a
request count in the spec that reaches the screen, as a count, never as a
time.

## Serving the build

A page load asks the server for the page and every file of the build it
names: often more than eighty scripts and stylesheets. Vite names each file
under `dist/assets/` after its content (`index-BxY3kz9a.js`), and a new build
names new files, so a browser keeps those files for good and asks again only
for the page. An app's `server.js` sends the build through the kernel's
`createWebBuildResponses({ distRoot })` from `@jskit-ai/kernel/server/http`,
as the foundations' `example/server.js` does:

- `sendFile(reply, path)` sends a file of `dist/`, which the app registers
  `@fastify/static` on. A content-hashed file under `assets/` answers
  `Cache-Control: public, max-age=31536000, immutable`, and a hashed script,
  stylesheet or other text over 1 KB is sent compressed with brotli or gzip,
  whichever the browser accepts (`Vary: Accept-Encoding`), each file
  compressed once per server process. Any other file is revalidated on each
  load.
- `sendDocument(reply, document)` sends the page, `dist/index.html`'s text,
  with `Cache-Control: no-cache`, so every load asks whether a new build
  replaced it. The page stays uncompressed: the server adds the app
  environment's tag to it as it sends it.

Two checks hold an app to it, and both fail. They only warned for one JSKIT
release, which has passed:

- Every local browser run, once its servers answer, asks the first one for
  `/` and for each content-hashed file that page names, as a browser that
  accepts brotli and gzip would, and stops before its tests, naming the file
  and the fix, when the page is not revalidated (`no-cache`, `no-store`, or
  `max-age=0` with `must-revalidate`), when a hashed file is kept for less than
  a year or without `immutable`, or when a script, stylesheet or other text
  over 1 KB is sent uncompressed. It asks the app's own server, serving the
  build the run made, so it checks what browsers will get.
- Plain `jskit check` fails on each `reply.sendFile()` call in `server.js`
  (`server/web-build-cache`), naming its line: send the build with
  `createWebBuildResponses()` instead. A call on the object
  `createWebBuildResponses()` returned, `webBuild.sendFile(reply, path)`,
  passes. A server that already sends its build as browsers should keep it
  some other way (its own precompressed copies, say) says why on the line
  before the call, `// readable-check: allow server/web-build-cache - <reason>`;
  a comment without a reason excuses nothing, and every local browser run
  still checks what that server sends.

A spec that mocks requests with `page.route()` turns Playwright's HTTP cache
off, so it still fetches every file on each navigation.

## Server speed

### Measure

- Boot the server in a test as [Tests](/guide/framework/data-access#tests)
  shows, seed a realistic size in `TEST_DB_NAME`, and time the main routes
  over `app.inject`, the first request after boot and later ones.
  `countQueries(knex, work)`, or `countRuntimeQueries(work)` for a booted
  server, from `@jskit-ai/database-runtime/server/testDatabases`, gives the
  statements, so you can tell database time from the rest.
- Start the server with `node --cpu-prof` to see where a slow route or a slow
  start spends its computing time, in the `.cpuprofile` file it writes.
- After the app has been idle, list the server's child processes, timers and
  connections, and the jobs still running.

### Fix

- **Do once what does not change.** A feature builds what does not change
  between requests (a parsed configuration, a compiled schema, a client for an
  outside service) in `setup()` and starts it in `boot()`, never per request
  ([Owned state](/guide/framework/typed-features#owned-state)).
- **Nothing runs without real use.** A process, worker or timer a feature
  starts has its owner stop it in `shutdown()`
  ([Shutdown mirrors setup](/guide/framework/typed-features#shutdown-mirrors-setup)),
  and one that serves only some requests starts on its first real use and
  stops when idle. A periodic job's timer is `unref()`ed.
- **Work nobody waits for leaves the request.** Work over many rows or every
  workspace runs as a background job with `systemScope`
  ([Background work](/guide/framework/data-access#background-work)).
- **Database time is the data pass's.** A count that grows with the rows, a
  read narrowed in code, a write that reads its row back with
  `returning: "record"` when it does not use it, and a missing index are
  fixed as the [data pass](/guide/framework/data-pass) says.

### Prove

Report each main route's time before and after, with its statement count, at
the realistic size, the first after boot and later ones. Keep an
`expectFlatQueries()` test for each path whose count you changed.

Then run `npx jskit check`. `npm run verify`, the whole run, runs once, at the
end, only with the person's OK.
