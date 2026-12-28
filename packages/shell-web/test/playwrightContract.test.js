import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  isRequestedOrDescendantLocation
} from "../src/test/adaptiveShellSmoke.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// What the smoke does is proven by running it (adaptiveShell.browser.test.js); these guard only what a run cannot show.
test("adaptive shell smoke takes its address from Playwright's baseURL, never a written one", async () => {
  const source = await readFile(path.join(PACKAGE_ROOT, "src/test/adaptiveShellSmoke.js"), "utf8");

  assert.doesNotMatch(source, /PLAYWRIGHT_BASE_URL/u);
  assert.doesNotMatch(source, /https?:\/\/(?:127\.0\.0\.1|localhost)/u);
});

test("adaptive shell navigation accepts canonical descendants without accepting prefix siblings", () => {
  const requested = new URL("https://example.test/home/settings?tab=profile");

  assert.equal(
    isRequestedOrDescendantLocation(
      new URL("https://example.test/home/settings?tab=profile"),
      requested
    ),
    true
  );
  assert.equal(
    isRequestedOrDescendantLocation(
      new URL("https://example.test/home/settings/general?tab=profile"),
      requested
    ),
    true
  );
  assert.equal(
    isRequestedOrDescendantLocation(
      new URL("https://example.test/home/settings-other?tab=profile"),
      requested
    ),
    false
  );
  assert.equal(
    isRequestedOrDescendantLocation(
      new URL("https://example.test/home/settings/general?tab=security"),
      requested
    ),
    false
  );
});

test("adaptive shell smoke waits for what it checks, never a fixed time, and finds the drawer's scrim by its place", async () => {
  const source = await readFile(path.join(PACKAGE_ROOT, "src/test/adaptiveShellSmoke.js"), "utf8");

  assert.doesNotMatch(source, /await new Promise.*setTimeout|waitForTimeout/u);
  assert.doesNotMatch(source, /v-navigation-drawer__scrim/u);
  assert.doesNotMatch(source, /viewport\.name === "compact"/u);
});
