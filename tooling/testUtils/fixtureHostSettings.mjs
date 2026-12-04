import { fileURLToPath } from "node:url";

// What JSKIT's browser test configurations give browserTestConfig() for the fixture host (fixtureHost.mjs), the server
// each Playwright worker's spec files reach their fixture apps on, and the paths the host and browserTest.mjs speak.
const FIXTURE_HOST = fileURLToPath(new URL("./fixtureHost.mjs", import.meta.url));
// The host's own paths, apart from every fixture app's.
const FIXTURE_HEALTH_PATH = "/__jskit/health";
// POST selects the fixture app the host serves at its root (browserTest.mjs's `fixtureApp`); DELETE stops serving it.
const FIXTURE_SELECT_PATH = "/__jskit/fixture";
// The selected fixture app's output (its build's and its server's), streamed from its selection on.
const FIXTURE_OUTPUT_PATH = "/__jskit/fixture/output";

// How long the host may take to serve a fixture app it has not built yet: its build (about a second on an idle machine,
// far more while many browser test files run at once), then its server's start. A spec's worker waits for it outside
// every test's time limit.
const FIXTURE_SERVE_TIMEOUT_MS = 210_000;

/**
 * browserTestConfig()'s server settings for the fixture host: its command, no build of its own (the host builds each
 * fixture app on its first use, and reuses that build while its sources are unchanged) and its health path.
 */
const fixtureHostServer = Object.freeze({
  server: `node ${FIXTURE_HOST}`,
  build: null,
  health: FIXTURE_HEALTH_PATH
});

export { FIXTURE_HEALTH_PATH, FIXTURE_OUTPUT_PATH, FIXTURE_SELECT_PATH, FIXTURE_SERVE_TIMEOUT_MS, fixtureHostServer };
