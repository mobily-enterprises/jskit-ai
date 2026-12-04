import { defineConfig } from "@playwright/test";
import { browserTestConfig } from "../../../../tooling/jskit-catalog/scripts/browser-tests.mjs";
import { fixtureHostServer } from "../../../../tooling/testUtils/fixtureHostSettings.mjs";

// The run test/browserFixtureTeardown.browser.test.js starts, on this folder's one spec: the repository's configuration,
// whose fixture host that test's own worker hands it as a managed target (PLAYWRIGHT_BASE_URL).
export default defineConfig({ ...browserTestConfig({ testDir: ".", ...fixtureHostServer }), testMatch: "lateRouteHandler.spec.mjs" });
