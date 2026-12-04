import { defineConfig } from "@playwright/test";
import { browserTestConfig } from "../../../../tooling/jskit-catalog/scripts/browser-tests.mjs";

// The run test/browserFixtureTeardown.browser.test.js starts: the repository's configuration, on this folder's one spec.
export default defineConfig({ ...browserTestConfig({ testDir: ".", server: null }), testMatch: "lateRouteHandler.spec.mjs" });
