---
title: UI operations
description: Build JSKIT routes, surfaces, placements, responsive UI, and browser verification through framework-owned seams.
---

# UI operations

Read this for routes, pages, surfaces, placements, responsive UI, and browser
verification. Also read the complete [Material 3 contract](./material-3).

## Pages, surfaces, and placements

Take the surface and navigation role from the request, product context, and
current app. They control routes, access, placement visibility, and often
ownership. Inspect `app/shell-foundation` plus the narrow matching entry in
the [source pattern library](/patterns/) before authoring source.

Create route files and placement declarations as normal application code.
Use semantic placement ids and shell public helpers; use concrete outlet ids
only when defining or diagnosing topology. Resolve current dynamic parameters
to an absolute URL or route object for sibling/child links—never bind a route
template or relative string raw to Vue Router `to`.

## Navigation and Up

Follow [Navigation and Up](./material-3.md#navigation-and-up), a MUST that
plain `jskit check` enforces: the shell owns the Up arrow (one, in the top app
bar, on every inner page) and the per-tab trail. An app declares each inner
page's parent as route meta `jskit.parent`, resolves every inner link through
JSKIT navigation, finishes custom forms with `useShellNavigation().finish()`,
and never writes back logic, `router.back()`, `history.back()`,
`window.location` navigation or a "Back to X" control. Keep Up distinct from
Cancel, Close, and a wizard's Previous step; keep existing unsaved-change
guards.

`createShellRouter()` owns scroll position (`shell/application-shell`
pattern); never reset scroll in page components. An app's own scroll behaviour
is its `scrollBehavior` option, never a `createRouter` wrapper's (that throws);
a hash target opens below its `scroll-margin-top`.

## Application-owned files

Pattern source is ordinary customizable application source. When replacing a
starter route, adapt its smoke test to the new canonical route instead of
discarding browser coverage. Do not retain a generated-file marker, template
hash, pattern receipt, or tool-owned source declaration.

## Screen behavior

- Keep screens phone/task-first with drawer-independent primary actions.
- Use direct surfaces instead of needless nested cards.
- Render all meaningful loading, empty, error, permission, and retry states.
- Extend shared CRUD screens through public slots and composables.
- Keep row actions and filters near the screen unless the framework owns them.
- Import neutral request and CRUD UI APIs from `@jskit-ai/http-web`. Install
  `users-web` only for actual account/profile/user UI.

Ordinary GET/HEAD reads have 30-second deadlines; custom queries pass `signal`.

## Adaptive shell drawer

Use Vuetify Material navigation. Compact close dismisses the temporary drawer;
wide layouts default to `desktopDrawerClosedMode="rail"`. Use `hidden` only
when another navigation affordance remains.

The drawer omits the app bar's surface label. Open and rail icons share a
centreline. It uses a 12px outer item inset; `navigationItemSpacing` controls
icon/label and label/end gaps. The normal 80px rail centres 48px targets;
`railWidth` and `drawerWidth` are public density/width controls: the drawer fits
its labels up to 360dp unless `drawerWidth` is `"material"` (the full 360dp) or a
number. Restyle shell
chrome only through the `--shell-*` tokens in the `shell/application-shell`
pattern, never its private CSS.

## Browser verification

Exercise user-facing changes with Playwright at compact, medium, and expanded
widths. Check overflow, clipped text, duplicate navigation, route placement,
actions, skeleton replacement, error feedback, and target sizes. Use relative
URLs. With `PLAYWRIGHT_BASE_URL` set, start no duplicate server. For Up
(`shellBackButton(page)` and `pressShellBack(page)` from
`@jskit-ai/shell-web/test/shellNavigation`), reach a page from two origins (one
sideways) and verify each Up returns to its own origin and that chains unwind;
open the page directly and verify Up reaches its declared parent; verify
main-menu destinations show no arrow, a reload keeps the trail, and Save or
Cancel never leaves the form in it. Find a field by its exact label:
`page.getByLabel("Email", { exact: true })`.

Each browser test fails by name past its time budget, 30 s unless the app's
`test-time-bounds.json` gives it a measured exception, and every run ends with
its slowest tests against their budgets. A test past its budget is made
faster; a spec's own `test.setTimeout()` does not lift it. Only a test whose
work truly needs longer gets an exception: run it with `--timeout=0` (through
the managed runner below where the host provides one), then
`npx jskit test-bounds record --browser --reason "<why its work needs it>"`.
A `--reporter` on the command line replaces JSKIT's time reporter: keep it
with `--reporter=list,@jskit-ai/jskit-catalog/browser-test-times`. `record`
never removes an entry; it names those the last run did not see, for you to
remove when the test was renamed or deleted
([test files run in parallel](/guide/framework/typed-features#test-files-run-in-parallel)).

Where the host provides a managed browser runner, such as Vibe64's, every
Playwright suite runs through it from the first run, on a declared test target:
give the runner the package script (on Vibe64,
`vibe64-helper playwright --target test-app npm-run test:e2e`), and never start
`npx playwright test`, `playwright test` or `npm run test:e2e` yourself. Specs
that write run only on a test target with its own database, never on the
person's development target or database. The host owns its browser and may
provide `PLAYWRIGHT_STORAGE_STATE`; never print or commit that value, bypass
it, or install another browser. If tests run signed out despite that state,
report the host defect with evidence and stop; never rewrite its cookies or add
a login.

A test target runs `jskit browser-test-server` on the host's ports: `{workers}`
servers of the app's own `browserTestConfig()`, each with the production build,
the database its `prepare` module gives that worker and `APP_ENV=test`. Keep
`BROWSER_TEST_DB_NAME` distinct from `TEST_DB_NAME`, which the Node tests'
copies come from. A Vibe64 project declares it in `genesis/stack.md`'s
`## Outputs` (Genesis's `jskit` Stack piece writes it into a new project); one
without it adds:

```md
### Target `test-app`: Test Preview

- Mode: `interactive`
- Data: `test`
- Runtimes: `nodejs`
- Run `Serve on the test database`: `node_modules/.bin/jskit` `browser-test-server` `{host}` `{port}` `{workers}`

#### Presentation

- Kind: `web`
- URL path: `/`
- Ready when: `GET` `/api/health` returns `200`
```

Every test of a worker reaches its server from one address, 127.0.0.1, as a
different person each time, so a browser test server counts no per-address
rate limit: a route's `rateLimit`, auth's sign-in limits and the accounts hub's
per-address counters. The servers' launcher sets `JSKIT_BROWSER_TEST_SERVER=1`,
and a server with it whose `APP_ENV` is not `test` refuses to start. Prove a
limit with a Node test against an ordinary server.

An app whose server builds what it serves passes `build: null` to
`browserTestConfig()`: the run starts its servers with no build of its own. JSKIT's
own package browser tests (`<name>.browser.test.js`) do: their server is a fixture
host, one per worker, which builds each package's fixture app on its first use,
reuses that build while its sources are unchanged, and serves at its root the
app the worker's spec file names (in JSKIT's repository,
`tooling/testUtils/browserTest.mjs`: `test.use({ fixtureApp: { fixtureRoot } })`).
A fixture app's server side, such as its API or the page of another site a test
opens (an identity provider's), is part of its Vite config, which the host
serves with the app, so no spec starts a server or a browser of its own.
JSKIT's `genesis/stack.md` declares it as its `test-app` target, with `jskit
browser-test-server`, as an app does.

The build and the snapshot are reused while their sources are unchanged, so a
focused check after an edit to a test, or to server code the client never
imports, never rebuilds them, not even after `npm ci`: the record of the last
build lives in the user's cache folder (`$XDG_CACHE_HOME` when it is
absolute, else `~/.cache`, under `jskit/browser-test-builds/`), not in
`node_modules`. The build's inputs,
each by its contents, are what it read: its modules, the files its Vite config
imports and the source files of the assets it emits, which
`createJskitClientBootstrapPlugin()` in the app's Vite config records, and
every file its Node processes read through `node:fs`, inside the app or
outside it, such as a style sheet's `@import` or Sass partial, a small asset
Vite inlines from `url()` or a locale file a plugin loads (npm's own reads are
left out); the names in each folder holding one of them
and in each parent folder up to the app's root, so an added file counts, with
those folders' `package.json`, `tsconfig.json` and `jsconfig.json`. With them
come every file at the app's root but other dotfiles and notes (`index.html`,
`vite.config.*`, `package.json`, `package-lock.json`, the `.env` files), every
file of Vite's public folder, the installed packages, every file of a package
linked into `node_modules` from outside it, `patches/`, the build command,
Node's version, every variable with Vite's env prefix (`VITE_`) and each
upper-case name in its Vite config, or every variable when the config reads
one by a computed name. Files Git ignores are inputs only when the build read
them. A file that only a native tool reads, outside Node, is not seen. A build that records no modules, or leaves files in its output
folder it did not record, is keyed on every source file (`src/`, `packages/`,
`shared/`, `config/`, `node_modules/@jskit-ai/`). Every file it left in
`dist/` must still be the one it made, and a build during which an input
changed is not kept. A run that builds says why, such as `Frontend built in
15.4s, as src/pages/home.vue changed since its last build.` After a change to
the browser-test setup, run the suite twice: the second run says `Frontend
unchanged since its last build: reused (built <time>)` and passes the same
tests.

The servers' ready line says where the start's time went:
`jskit browser tests: 2 server(s) ready in 31.4s (frontend 15.4s beside
preparation 11.6s, servers 15.3s, served build check 0.4s)`. The frontend
build and the `prepare` module run side by side, then the servers start, each
one's own line giving when it first answered and the CPU its start used, and
each one's log is in `test-results/browser-test-servers/`.

For explicitly enabled direct-local auth, use
`loginAsExistingUser()` from `@jskit-ai/auth-web/test/playwright`; never expose
the exchange secret to browser code, URLs, or client environment.

Without a managed runner, `npm run test:e2e` runs the whole suite locally,
each worker on its own server, port and database; run the narrow test
directly:

```bash
npx playwright test <test-file> -g "<changed behavior>"
```

A test that must run without live updates closes the realtime socket with
`context.routeWebSocket(/\/socket\.io\//, (socket) => socket.close())` before
its page opens. JSKIT's realtime connects by WebSocket only, which
`page.route()` and `context.route()` never see, so an HTTP route that aborts
`/socket.io` changes nothing. Any HTTP route also turns the browser's cache off
for its page or context, so a guard that only watches requests listens to
`page.on("request")` instead.

`browserTestConfig()` keeps a failed test's trace with DOM snapshots. To take
them, Playwright runs a script in every frame, and Chromium logs `Blocked script
execution in 'about:srcdoc' because the document's frame is sandboxed and the
'allow-scripts' permission is not set.` for each frame sandboxed without
`allow-scripts`, such as an email preview. That is the sandbox doing its job,
not the app failing: a test that fails on console errors leaves out that line,
and only that line.

Taking DOM snapshots also changes what a test of scroll positions sees: six of
JSKIT's own assistant transcript checks, which set a list's `scrollTop` and
read it back, read another position with snapshots on and passed with them
off, each time. A suite whose tests measure scroll positions keeps the trace
without them, `trace: { ...config.use.trace, snapshots: false }`, as JSKIT's
own `playwright.config.mjs` does.
