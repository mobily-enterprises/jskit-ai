import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

// The assistant settings pane in the shell: the top app bar carries its title and its Save, a submit button for the
// pane's form, and the pane shows a note and no Save until it has settings to edit.
const FIXTURE_ROOT = fileURLToPath(new URL("../fixtures/settings/", import.meta.url));
const options = { tag: "@assistant-runtime-browser-integration" };
test.describe.configure({ timeout: 120_000 });

// canUpdate is the server's answer to whether the signed-in person may change the settings.
function settingsDocument(targetSurfaceId, systemPrompt, workspaceId = null, { canUpdate = true } = {}) {
  return {
    contentType: "application/vnd.api+json",
    json: {
      data: {
        type: "assistant-settings",
        id: targetSurfaceId,
        attributes: { targetSurfaceId, scopeKey: targetSurfaceId, workspaceId, settings: { systemPrompt }, canUpdate }
      }
    }
  };
}

// One shell server for the file, warmed before the first test (the worker's `fixtureApp`): a server per test made each
// test's first page load wait on the server compiling the shell's modules, past the 15 s limit with many files at once.
test.use({ fixtureApp: { fixtureRoot: FIXTURE_ROOT } });

/**
 * The file's shell and browser for one test, whose end closes its pages. Its last hook prints each page's errors and
 * console errors, so a fixture that fails to render says why.
 */
function startFixture({ browser, vite, after }) {
  const pages = [];
  after(() => {
    for (const { errors, console: messages } of pages) {
      if (errors.length + messages.length > 0) console.log(`page errors: ${JSON.stringify(errors)}; console errors: ${JSON.stringify(messages)}`);
    }
  });
  return { vite, browser, pages };
}

/** One page with the settings API behind it: `routes` answers "METHOD /path"; anything else fails the test. */
async function openPage({ vite, browser, pages }, { viewport, routes }) {
  const page = await browser.newPage({ baseURL: vite.baseURL, viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(15_000);
  const api = { page, requests: [], unexpected: [], errors: [], console: [] };
  pages.push(api);
  page.on("pageerror", (error) => api.errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") api.console.push(message.text().slice(0, 600));
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    if (key === "GET /api/session") {
      await route.fulfill({ json: { authenticated: true, csrfToken: "fixture-csrf" } });
      return;
    }
    api.requests.push({ key, body: request.postDataJSON() });
    const answer = routes[key];
    if (!answer) {
      api.unexpected.push(key);
      await route.fulfill({ status: 500, json: { error: `unexpected ${key}` } });
      return;
    }
    await route.fulfill(typeof answer === "function" ? await answer(request.postDataJSON()) : answer);
  });
  return api;
}

async function finish(api) {
  assert.deepEqual(api.unexpected, []);
  assert.deepEqual(api.errors, []);
  await api.page.close();
}

const barSave = (page) => page.locator(".v-app-bar").getByRole("button", { name: "Save", exact: true });
const prompt = (page) => page.getByLabel("System prompt");

// A page load fetches the built app, its document and the build's files, never each module of its source as the dev
// server serves it: those ~320 requests cost Chromium and Playwright ~3 s of CPU a page load, which made page loads
// 4.5 s with six browser files at once and past the 15 s limit on a loaded machine.
test("a page load fetches the built app, never each module of its source", options, async ({ browser, vite, after }) => {
  const fixture = startFixture({ browser, vite, after });
  const api = await openPage(fixture, {
    viewport: { width: 1280, height: 900 },
    routes: { "GET /api/assistant/console/settings": settingsDocument("console", "Answer briefly.") }
  });
  const { page } = api;
  const origin = new URL(fixture.vite.baseURL).origin;
  const fetched = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && !url.pathname.startsWith("/api/")) fetched.push(url.pathname);
  });
  await page.goto("/settings/console");
  await expect(prompt(page)).toHaveValue("Answer briefly.");
  assert.deepEqual(fetched.filter((pathname) => pathname !== "/settings/console" && !pathname.startsWith("/assets/")), []);
  await finish(api);
});

test("the app bar's Save submits the assistant settings, on phones and wide windows", options, async ({ browser, vite, after }) => {
  const fixture = startFixture({ browser, vite, after });
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const answer = Promise.withResolvers();
    const api = await openPage(fixture, {
      viewport,
      routes: {
        "GET /api/assistant/console/settings": settingsDocument("console", "Answer briefly."),
        "PATCH /api/assistant/console/settings": () => answer.promise
      }
    });
    const { page } = api;
    await page.goto("/settings/console");
    await expect(prompt(page)).toHaveValue("Answer briefly.");
    // The bar's title is the page's one h1, and its Save submits the pane's form; the card has no Save of its own.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assistant settings");
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    const save = barSave(page);
    await expect(save).toBeVisible();
    await expect(save).toHaveAttribute("type", "submit");
    await expect(save).toHaveAttribute("form", "assistant-settings-form");
    await expect(page.locator("#assistant-settings-form")).toHaveCount(1);
    await expect(page.locator("main").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);

    await prompt(page).fill("Answer in two sentences.");
    await save.click();
    await expect(save).toHaveClass(/v-btn--loading/u);
    const patched = () => api.requests.find((request) => request.key === "PATCH /api/assistant/console/settings");
    await expect.poll(() => Boolean(patched())).toBe(true);
    const saved = patched();
    assert.deepEqual(saved.body, { data: { type: "assistant-settings", attributes: { systemPrompt: "Answer in two sentences." } } });
    answer.resolve(settingsDocument("console", "Answer in two sentences."));
    await expect(save).not.toHaveClass(/v-btn--loading/u);
    await expect(prompt(page)).toHaveValue("Answer in two sentences.");
    assert.deepEqual(await page.evaluate(() => window.settingsFixture.reports), []);
    await finish(api);
  }
});

// The settings are read again while the person edits the prompt (here the window regaining focus refetches them), and
// another person saved a new prompt meanwhile.
test("settings read again keep an unsaved prompt and say when the server changed it", options, async ({ browser, vite, after }) => {
  const fixture = startFixture({ browser, vite, after });
  let systemPrompt = "Answer briefly.";
  const api = await openPage(fixture, {
    viewport: { width: 1280, height: 900 },
    routes: { "GET /api/assistant/console/settings": () => settingsDocument("console", systemPrompt) }
  });
  const { page } = api;
  await page.goto("/settings/console");
  await expect(prompt(page)).toHaveValue("Answer briefly.");

  await prompt(page).fill("Answer in two sentences.");
  systemPrompt = "Answer in French.";
  const readAgain = page.waitForResponse((response) =>
    response.request().method() === "GET" && response.url().endsWith("/api/assistant/console/settings"));
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await readAgain;
  // The notice comes from the same merge of the response that would have replaced the prompt: once it shows, the
  // page has applied the response, and the prompt is still what the person typed.
  const notice = page.locator(".assistant-settings-client-element").getByRole("status");
  await expect(notice).toContainText("System prompt changed to “Answer in French.” while you were editing.");
  await expect(prompt(page)).toHaveValue("Answer in two sentences.");
  await notice.getByRole("button", { name: "Use the new System prompt" }).click();
  await expect(prompt(page)).toHaveValue("Answer in French.");
  await expect(notice.getByRole("button")).toHaveCount(0);
  await finish(api);
});

test("someone the server does not let change the settings sees them read-only, without Save", options, async ({ browser, vite, after }) => {
  const fixture = startFixture({ browser, vite, after });
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const api = await openPage(fixture, {
      viewport,
      routes: { "GET /api/assistant/console/settings": settingsDocument("console", "Answer briefly.", null, { canUpdate: false }) }
    });
    const { page } = api;
    await page.goto("/settings/console");
    await expect(prompt(page)).toHaveValue("Answer briefly.");
    await expect(prompt(page)).toHaveAttribute("readonly", "");
    await expect(page.getByText("Read-only", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    // Enter in the read-only form sends nothing.
    await prompt(page).press("Enter");
    assert.deepEqual(api.requests.map(({ key }) => key), ["GET /api/assistant/console/settings"]);
    await finish(api);
  }
});

test("a refused save shows the prompt's message and reports the failure", options, async ({ browser, vite, after }) => {
  const fixture = startFixture({ browser, vite, after });
  const api = await openPage(fixture, {
    viewport: { width: 1280, height: 900 },
    routes: {
      "GET /api/assistant/console/settings": settingsDocument("console", "Answer briefly."),
      "PATCH /api/assistant/console/settings": {
        status: 422,
        json: { error: "Validation failed.", details: { fieldErrors: { systemPrompt: "That prompt is refused." } } }
      }
    }
  });
  const { page } = api;
  await page.goto("/settings/console");
  await expect(prompt(page)).toHaveValue("Answer briefly.");
  await prompt(page).fill("Something refused");
  await barSave(page).click();
  await expect(page.getByText("That prompt is refused.")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.settingsFixture.reports.at(-1)?.source)).toBe("assistant.settings");
  await expect(prompt(page)).toHaveValue("Something refused");
  await finish(api);
});

test("workspace settings show a note and no Save until the address names a workspace", options, async ({ browser, vite, after }) => {
  const fixture = startFixture({ browser, vite, after });
  const api = await openPage(fixture, {
    viewport: { width: 1280, height: 900 },
    routes: { "GET /api/w/alpha/assistant/admin/settings": settingsDocument("admin", "Workspace prompt.", "42") }
  });
  const { page } = api;
  await page.goto("/settings/admin");
  await expect(page.getByText("Select a workspace to configure assistant settings.")).toBeVisible();
  await expect(barSave(page)).toHaveCount(0);
  await expect(prompt(page)).toHaveCount(0);
  assert.deepEqual(api.requests.map(({ key }) => key), []);

  await page.goto("/settings/admin?workspace=alpha");
  await expect(prompt(page)).toHaveValue("Workspace prompt.");
  await expect(barSave(page)).toBeVisible();
  await finish(api);
});
