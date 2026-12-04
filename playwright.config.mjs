import process from "node:process";
import { defineConfig } from "@playwright/test";
import { browserTestConfig } from "@jskit-ai/jskit-catalog/browser-tests";
import { useTestAppEnvironment } from "./tooling/jskit-catalog/scripts/testing/environment.mjs";
import { fixtureHostServer } from "./tooling/testUtils/fixtureHostSettings.mjs";
import { OPT_IN_TAGS } from "./scripts/test-browser.mjs";

// JSKIT's own browser tests: every package's `test/*.browser.test.js` Playwright spec, with an app's configuration
// (`browserTestConfig()`). Its server is JSKIT's fixture host (tooling/testUtils/fixtureHost.mjs), one per worker as an
// app's servers are, which serves each spec file the fixture app it names (tooling/testUtils/browserTest.mjs's
// `fixtureApp`) and builds each one itself, on its first use; with PLAYWRIGHT_BASE_URL, a managed target's
// (genesis/stack.md's `test-app`, `jskit browser-test-server`). A spec's tag names its CI group:
// `npx playwright test --grep @shell-web-browser-integration`. An opt-in tag's tests run only where its switch is "1"
// (OPT_IN_TAGS): the Material 3 baselines (`@material-baselines`), which `npm run test:material-baselines` runs alone with
// JSKIT_MATERIAL_BASELINES=1, and every other run leaves out. PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH runs another Chromium
// build than Playwright's own.
const executablePath = String(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "").trim();
// The run and each of its workers (which load this config again) run as APP_ENV=test, LOG_LEVEL=warn unless set, as
// every `jskit test` file does, so a spec builds or runs a JSKIT app as a test; the fixture hosts are browserTestConfig()'s
// servers, which get it too.
useTestAppEnvironment(process.env, "JSKIT's browser tests");
const config = browserTestConfig({ testDir: "./packages", ...fixtureHostServer });
const leftOut = Object.entries(OPT_IN_TAGS).filter(([, name]) => process.env[name] !== "1").map(([tag]) => tag);

export default defineConfig({
  ...config,
  testMatch: "*/test/*.browser.test.js",
  ...(leftOut.length > 0 ? { grepInvert: new RegExp(leftOut.join("|"), "u") } : {}),
  use: {
    ...config.use,
    // A failed test's trace without DOM snapshots: with them, the assistant transcript's scroll checks (which set a
    // list's scrollTop and read it back) read another position, and passed with them off (UI operations guide).
    trace: { ...config.use.trace, snapshots: false },
    ...(executablePath ? { launchOptions: { executablePath } } : {})
  }
});
