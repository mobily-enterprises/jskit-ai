import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

// A command button keeps keyboard focus while its action runs: ShellPageAction and ShellPrimaryAction with `pending`
// or `loading`, and any button with v-pending, read as unavailable, ignore a second activation and never hand focus to
// the page body, which is where a focused button that becomes `disabled` sends it in Chromium. Each test reaches the
// button with Tab, presses Enter, holds the action, then settles it.
const options = { tag: "@shell-web-browser-integration" };
const FIXTURE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/adaptive-shell");
test.use({ fixtureApp: { fixtureRoot: FIXTURE_ROOT, configFile: "vite.config.mjs" } });
const COMPACT = Object.freeze({ width: 390, height: 844 });
const EXPANDED = Object.freeze({ width: 1280, height: 900 });

// Each page a test opens has a context of its own (browser.newPage), closed with the page once the test ends.
const openedPages = [];
test.afterEach(async () => {
  await Promise.all(openedPages.splice(0).map((page) => page.close()));
});

async function openPage({ browser, vite }, viewport, url) {
  const page = await browser.newPage({ baseURL: vite.baseURL, viewport, reducedMotion: "reduce" });
  openedPages.push(page);
  await page.goto(url);
  return page;
}

// Records, at every frame until read, each time focus is on the page body (or nowhere).
async function watchFocus(page) {
  await page.evaluate(() => {
    const lost = [];
    let watching = true;
    const sample = () => {
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement) {
        lost.push(performance.now());
      }
      if (watching) {
        requestAnimationFrame(sample);
      }
    };
    requestAnimationFrame(sample);
    globalThis.jskitPendingFocusWatch = () => {
      watching = false;
      return lost.length;
    };
  });
  return () => page.evaluate(() => globalThis.jskitPendingFocusWatch());
}

// The button inside `locator` when it wraps one (a FAB), else the element itself.
function buttonOf(locator) {
  return locator.locator("xpath=self::button | self::a | .//button | .//a").first();
}

// Presses Tab until `locator` has focus, as a keyboard user reaches it.
async function tabTo(page, locator, { max = 80 } = {}) {
  await locator.waitFor({ state: "visible", timeout: 10_000 });
  for (let presses = 0; presses <= max; presses += 1) {
    if (await locator.evaluate((element) => element === document.activeElement)) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${locator}`);
}

const presses = (page) => page.getByTestId("fixture-pending-presses");

// Resolves once the page has drawn twice since the keys pressed before it: a press the page counted (its handler counts
// as the key's event runs) has drawn its count by then.
function drawn(page) {
  return page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// Resolves after the timers of 0 ms the page set before it, such as v-pending's move of focus as an action settles.
function timersRun(page) {
  return page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

// Tab to the action's button, press Enter, and check it while it runs: focused, unavailable, a second Enter ignored;
// then settle it and check focus stayed on it throughout.
async function checkPendingAction(page, { testId, name, running, idle }) {
  const button = buttonOf(page.getByTestId(testId));
  await tabTo(page, button);
  const framesOnBody = await watchFocus(page);
  await page.keyboard.press("Enter");
  await expect(presses(page)).toContainText(`${name}=1`);
  if (running) {
    await expect(button).toContainText(running);
  }
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(button).not.toHaveAttribute("disabled");
  await page.keyboard.press("Enter");
  await page.keyboard.press(" ");
  await drawn(page);
  await expect(presses(page)).toContainText(`${name}=1`);
  await expect(button).toBeFocused();

  await page.evaluate((action) => globalThis.settleFixtureAction(action), name);
  if (idle) {
    await expect(button).toContainText(idle);
  }
  await expect(button).not.toHaveAttribute("aria-disabled", "true");
  await expect(button).toBeFocused();
  assert.equal(await framesOnBody(), 0, `focus fell to the page body while ${name} was pending`);
}

test("page actions keep focus while they run: `pending`, and the primary one with `loading`", options, async ({ browser, vite }) => {
  const page = await openPage({ browser, vite }, EXPANDED, "/home/pending");
  await expect(page.getByTestId("fixture-pending-sync")).toBeVisible();
  await checkPendingAction(page, { testId: "fixture-pending-sync", name: "sync", running: "Syncing…", idle: "Sync" });
  await checkPendingAction(page, { testId: "fixture-pending-save", name: "save" });
});

test("the screen's primary action keeps focus while it runs, as a FAB and as the bar's primary action", options, async ({ browser, vite }) => {
  for (const viewport of [COMPACT, EXPANDED]) {
    const page = await openPage({ browser, vite }, viewport, "/home/pending");
    await expect(page.getByTestId("fixture-pending-send")).toBeVisible();
    await checkPendingAction(page, { testId: "fixture-pending-send", name: "send", running: "Sending…", idle: "Send" });
    await page.close();
  }
});

test("a dialog's v-pending action keeps focus, ignores a second press and focuses the field a refusal marks", options, async ({ browser, vite }) => {
  const page = await openPage({ browser, vite }, EXPANDED, "/home/pending-dialog");
  await tabTo(page, page.getByTestId("fixture-open-invite"));
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const send = page.getByTestId("fixture-send-invite");
  await tabTo(page, send, { max: 8 });
  const framesOnBody = await watchFocus(page);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("fixture-invite-presses")).toHaveText("1");
  await expect(send).toHaveText("Sending…");
  await expect(send).toBeFocused();
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await drawn(page);
  await expect(page.getByTestId("fixture-invite-presses")).toHaveText("1");

  await page.evaluate(() => globalThis.settleFixtureInvite("Already invited."));
  await expect(dialog.getByText("Already invited.")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Email" })).toBeFocused();
  assert.equal(await framesOnBody(), 0, "focus fell to the page body while Send invite was pending");

  // Accepted, focus stays on the button.
  await tabTo(page, send, { max: 8 });
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("fixture-invite-presses")).toHaveText("2");
  await page.evaluate(() => globalThis.settleFixtureInvite());
  await expect(send).toHaveText("Send invite");
  await timersRun(page);
  await expect(send).toBeFocused();

  // A refusal that marks a radio group whose first choice is disabled focuses its first enabled choice.
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("fixture-invite-presses")).toHaveText("3");
  await page.evaluate(() => globalThis.settleFixtureInvite("Choose a larger plan.", "plan"));
  await expect(dialog.getByText("Choose a larger plan.")).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "Larger plan" })).toBeFocused();
});

test("a form's implicit submission does nothing while its v-pending submit button runs", options, async ({ browser, vite }) => {
  const page = await openPage({ browser, vite }, EXPANDED, "/home/pending-dialog");
  await page.getByTestId("fixture-open-invite").click();
  const name = page.getByRole("dialog").getByRole("textbox", { name: "Name" });
  await name.fill("Ada");
  await name.press("Enter");
  await expect(page.getByTestId("fixture-invite-presses")).toHaveText("1");
  await expect(page.getByTestId("fixture-send-invite")).toHaveText("Sending…");
  await name.press("Enter");
  await drawn(page);
  await expect(page.getByTestId("fixture-invite-presses")).toHaveText("1");
  await page.evaluate(() => globalThis.settleFixtureInvite());
  await expect(page.getByTestId("fixture-send-invite")).toHaveText("Send invite");
  // Focus was never on the button, so the settled action leaves it in the field.
  await expect(name).toBeFocused();
});
