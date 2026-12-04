import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, otherSite, test } from "../../../tooling/testUtils/browserTest.mjs";

const options = { tag: "@kernel-framing-browser-integration" };
// The application and an editor whose page frames it, both routes of the fixture app (fixtures/framing/vite.config.mjs).
test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/framing/", import.meta.url)) } });
test.describe.configure({ timeout: 120_000 });

/** An editor on another site than the application's (the host's other loopback name), whose page frames the application. */
function editorOf(vite) {
  const origin = otherSite(vite.baseURL).replace(/\/$/u, "");
  return Object.freeze({
    origin,
    page: (applicationUrl) => `${origin}/__framing/editor?app=${encodeURIComponent(applicationUrl)}`
  });
}

/**
 * The application, served by Fastify through JSKIT's installed runtime, started afresh with `env` and `config`.
 * @param {{ baseURL: string }} vite
 * @param {{ env: Record<string, string>, config?: Record<string, unknown> }} options
 */
async function startApplication(vite, { env, config = {} }) {
  const response = await fetch(`${vite.baseURL}/__framing/application`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ env, config })
  });
  assert.equal(response.status, 200, await response.text());
  return `${vite.baseURL}/`;
}

/**
 * Opens the editor, which frames the application, and returns its page.
 * @param {import("@playwright/test").Browser} browser
 * @param {string} editorPage
 */
async function openEditor(browser, editorPage) {
  const page = await browser.newPage();
  await page.goto(editorPage);
  await expect(page.getByText("Editor")).toBeVisible();
  return page;
}

test.describe("a preview frames the application in development and, when configured, in production", () => {
  test("development: the framed page loads and its injected script runs", options, async ({ browser, vite }) => {
    const editor = editorOf(vite);
    const page = await openEditor(browser, editor.page(await startApplication(vite, { env: { APP_ENV: "development" } })));
    const preview = page.frameLocator("iframe");
    await expect(preview.getByText("Application page")).toBeVisible();
    await expect(preview.getByText("Bridge ran")).toBeVisible();
    await page.close();
  });

  test("production: another origin cannot frame the application by default", options, async ({ browser, vite }) => {
    const editor = editorOf(vite);
    const applicationUrl = await startApplication(vite, { env: { APP_ENV: "production", NODE_ENV: "production" } });
    const page = await openEditor(browser, editor.page(applicationUrl));
    await expect.poll(() => page.frames().find((frame) => frame !== page.mainFrame())?.url() || "").toMatch(/^chrome-error:/u);
    await expect(page.frameLocator("iframe").getByText("Application page")).toHaveCount(0);
    await page.close();
  });

  test("production: an editor named in frameAncestors frames the application and its script runs", options, async ({ browser, vite }) => {
    const editor = editorOf(vite);
    const applicationUrl = await startApplication(vite, {
      env: { APP_ENV: "production", NODE_ENV: "production" },
      config: { securityHeaders: { frameAncestors: ["'self'", editor.origin] } }
    });
    const page = await openEditor(browser, editor.page(applicationUrl));
    const preview = page.frameLocator("iframe");
    await expect(preview.getByText("Application page")).toBeVisible();
    await expect(preview.getByText("Bridge ran")).toBeVisible();
    assert.ok(page.frames().every((frame) => !frame.url().startsWith("chrome-error:")));
    await page.close();
  });
});
