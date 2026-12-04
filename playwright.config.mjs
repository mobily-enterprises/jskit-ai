import process from "node:process";
import { defineConfig } from "@playwright/test";
import { browserTestConfig } from "./tooling/jskit-catalog/scripts/browser-tests.mjs";
import { nodeBrowserTestFiles } from "./scripts/test-browser.mjs";

// JSKIT's own browser tests: every package's `test/*.browser.test.js` Playwright spec, with an app's configuration
// (`browserTestConfig()`: its workers, time bounds, trace and slowest-tests report), except that each spec file serves
// the fixture app it tests (`server: null`, and tooling/testUtils/browserTest.mjs's `fixtureApp`) instead of reaching
// one app server. A spec's tag names its CI group: `npx playwright test --grep @shell-web-browser-integration`.
// PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH runs another Chromium build than Playwright's own.
const executablePath = String(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "").trim();
const config = browserTestConfig({ testDir: "./packages", server: null });

export default defineConfig({
  ...config,
  testMatch: "*/test/*.browser.test.js",
  // The browser test files still written for node:test run through `npm run test:browser:node` until they are
  // converted.
  testIgnore: nodeBrowserTestFiles(),
  use: {
    ...config.use,
    // A failed test's trace without DOM snapshots: with them, the assistant transcript's scroll checks (which set a
    // list's scrollTop and read it back) read another position, and passed with them off (UI operations guide).
    trace: { ...config.use.trace, snapshots: false },
    ...(executablePath ? { launchOptions: { executablePath } } : {})
  }
});
