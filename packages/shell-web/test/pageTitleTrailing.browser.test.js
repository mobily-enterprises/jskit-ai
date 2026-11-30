import assert from "node:assert/strict";
import process from "node:process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { createChromiumLaunchOptions, startViteFixture, stopProcess } from "../../../tooling/testUtils/browserFixture.mjs";

const RUN_BROWSER_TEST = process.env.JSKIT_SHELL_WEB_BROWSER_INTEGRATION === "1";
const options = { skip: RUN_BROWSER_TEST ? false : "set JSKIT_SHELL_WEB_BROWSER_INTEGRATION=1", timeout: 90_000 };
// CompAS Next's job page (fixtures/adaptive-shell/src/JobPage.vue): the ship's name, then the job's status chips.
const TITLE = "MINERAL HELLAS";
const STATUSES = ["Enroute", "Prefunding not received", "Archived", "3 notes to review"];
const LONG_TITLE = "MINERAL HELLAS, voyage 118 from Piraeus to Rotterdam by way of Gibraltar";
// The room an expanded or large bar leaves its title before a page action folds (appBarWidths.js).
const WIDE_TITLE_FLOOR = 200;
const SHELL_BAR = "[data-testid=jskit-shell-app-bar]";
const OWN_BAR = "[data-testid=fixture-own-bar]";

let vite = null;
let browser = null;

before(async () => {
  if (!RUN_BROWSER_TEST) return;
  vite = await startViteFixture({ fixtureRoot: fileURLToPath(new URL("../fixtures/adaptive-shell/", import.meta.url)) });
  browser = await chromium.launch(createChromiumLaunchOptions());
});

after(async () => {
  await browser?.close();
  await stopProcess(vite);
});

async function openPage(t, path, viewport) {
  const page = await browser.newPage({ baseURL: vite.baseURL, viewport });
  t.after(() => page.close());
  await page.goto(path);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return page;
}

// What a bar draws on its title's row: whether the chips are there, inside the h1 or after it, on one line, centred on
// the title, and how far after it; whether the title or the chips are clipped, and the title's width; whether the bar's
// row overflows or the chips' place ends past it; and the page actions in the bar, clipped, and in its overflow menu.
function readTitleRow(page, barSelector) {
  return page.evaluate((selector) => {
    const bar = document.querySelector(selector);
    const row = bar.querySelector(".shell-layout__app-bar-row") || bar.querySelector(".v-toolbar__content");
    const title = bar.querySelector("[data-testid=jskit-shell-page-title]");
    const trailing = bar.querySelector("[data-testid=jskit-shell-page-title-trailing]");
    const chips = trailing ? [...trailing.querySelectorAll("[data-testid=fixture-job-status]")] : [];
    const place = trailing?.parentElement ?? null;
    const box = (element) => element.getBoundingClientRect();
    const centre = (rect) => rect.top + rect.height / 2;
    const titleBox = box(title);
    const text = document.createRange();
    text.selectNodeContents(title);
    const actionsBox = row.querySelector(".shell-page-actions-target");
    const actions = actionsBox ? [...actionsBox.querySelectorAll("[data-testid^=fixture-job-]")] : [];
    return {
      chips: chips.map((chip) => chip.textContent.trim()),
      insideTitle: trailing ? title.contains(trailing) : null,
      afterTitle: trailing ? Boolean(title.compareDocumentPosition(trailing) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
      oneLine: chips.every((chip) => Math.abs(box(chip).top - box(chips[0]).top) < 1),
      centred: chips.every((chip) => Math.abs(centre(box(chip)) - centre(titleBox)) <= 1),
      gap: chips.length > 0 ? Math.round(box(chips[0]).left - titleBox.right) : null,
      titleClipped: title.scrollWidth > title.clientWidth + 1,
      titleWidth: Math.floor(titleBox.width),
      wholeTitle: Math.ceil(Math.max(title.scrollWidth, text.getBoundingClientRect().width)),
      chipsClipped: place ? place.scrollWidth > place.clientWidth + 1 : null,
      overflows: row.scrollWidth > row.clientWidth,
      placePastRow: place ? box(place).right > box(row).right + 0.5 : null,
      actionsInBar: actions.map((element) => element.textContent.trim()),
      actionsClipped: actions.filter((element) => box(element).right > box(actionsBox).right + 0.5).length,
      menuButton: Boolean(row.querySelector("[data-testid=jskit-shell-page-actions-overflow]"))
    };
  }, barSelector);
}

// The row once it has settled: two reads in a row the same, after the bar has measured and folded what it does.
async function settledTitleRow(page, barSelector, at) {
  let previous = null;
  let current = null;
  await expect.poll(async () => {
    previous = current;
    current = await readTitleRow(page, barSelector);
    return previous !== null && JSON.stringify(previous) === JSON.stringify(current);
  }, { message: `${at}: the bar settles`, intervals: [100, 200, 400], timeout: 15_000 }).toBe(true);
  return current;
}

test("a job page's status chips sit right after its title in a 1280px top app bar, outside the h1 and on its line, and leave it for the page's own row in a 390px window", options, async (t) => {
  const page = await openPage(t, "/home/job", { width: 1280, height: 900 });
  await expect(page.getByTestId("jskit-shell-app-bar")).toHaveAttribute("data-size-class", "large");
  // The chips are not part of the page's name: the h1 holds the title alone.
  await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName(TITLE);
  await expect(page.getByTestId("fixture-job-status-row")).toHaveCount(0);

  const wide = await settledTitleRow(page, SHELL_BAR, "1280px");
  const { titleWidth, wholeTitle, actionsInBar, actionsClipped, menuButton, ...drawn } = wide;
  assert.deepEqual(drawn, {
    chips: STATUSES,
    insideTitle: false,
    afterTitle: true,
    oneLine: true,
    centred: true,
    gap: 8,
    titleClipped: false,
    chipsClipped: false,
    overflows: false,
    placePastRow: false
  }, `1280px: ${JSON.stringify(wide)}`);

  // A phone: the page shows its chips in a row of its own, and the bar's place after the title takes no room.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("jskit-shell-app-bar")).toHaveAttribute("data-size-class", "compact");
  await expect(page.getByTestId("fixture-job-status-row").getByTestId("fixture-job-status")).toHaveText(STATUSES);
  await expect(page.getByTestId("jskit-shell-app-bar").getByTestId("jskit-shell-page-title-trailing")).toHaveCount(0);
  await expect(page.locator("#jskit-shell-page-title-trailing")).toHaveCSS("display", "none");
  const phone = await settledTitleRow(page, SHELL_BAR, "390px");
  assert.deepEqual({ chips: phone.chips, titleClipped: phone.titleClipped, overflows: phone.overflows },
    { chips: [], titleClipped: false, overflows: false }, `390px: ${JSON.stringify(phone)}`);
});

test("the title gives up its width first: beside the chips, two actions and whs2's six items in a 1280px bar, a long title ends in an ellipsis and keeps its floor while the actions fold, and the chips stay whole", options, async (t) => {
  // Without the chips counted, the bar kept both actions and left the title 91px, under its floor.
  const page = await openPage(t, `/home/job?actions=2&topRight=6&title=${encodeURIComponent(LONG_TITLE)}`, { width: 1280, height: 900 });
  await expect(page.getByTestId("jskit-shell-page-title")).toHaveText(LONG_TITLE);
  await expect(page.getByTestId("jskit-shell-page-title")).toHaveCSS("text-overflow", "ellipsis");

  const bar = await settledTitleRow(page, SHELL_BAR, "1280px, a long title");
  const at = `1280px, a long title: ${JSON.stringify(bar)}`;
  assert.deepEqual({
    chips: bar.chips,
    oneLine: bar.oneLine,
    titleClipped: bar.titleClipped,
    chipsClipped: bar.chipsClipped,
    overflows: bar.overflows,
    placePastRow: bar.placePastRow,
    actionsClipped: bar.actionsClipped
  }, {
    chips: STATUSES,
    oneLine: true,
    titleClipped: true,
    chipsClipped: false,
    overflows: false,
    placePastRow: false,
    actionsClipped: 0
  }, at);
  assert.ok(bar.titleWidth >= Math.min(bar.wholeTitle, WIDE_TITLE_FLOOR) - 1, `${at}: the title keeps its floor beside the chips`);
  // The last actions fold into More actions to make that room; every action is in the bar or there.
  const folded = ["Edit job", "Duplicate job"].slice(bar.actionsInBar.length);
  assert.ok(folded.length > 0, `${at}: an action folds to keep the chips whole beside the title's floor`);
  assert.deepEqual(bar.actionsInBar, ["Edit job", "Duplicate job"].slice(0, bar.actionsInBar.length), at);
  assert.equal(bar.menuButton, folded.length > 0, `${at}: More actions holds the folded actions`);
  if (folded.length > 0) {
    await page.getByTestId("jskit-shell-page-actions-overflow").click();
    await expect(page.getByRole("menuitem")).toHaveText(folded);
    await page.keyboard.press("Escape");
  }
});

test("chips a page shows after its title in a 390px bar never overflow it: the title gives up its whole width first, then the chips are clipped at the bar's end", options, async (t) => {
  const page = await openPage(t, "/home/job?trailing=always", { width: 390, height: 844 });
  await expect(page.getByTestId("jskit-shell-app-bar")).toHaveAttribute("data-size-class", "compact");
  await expect(page.getByTestId("jskit-shell-app-bar").getByTestId("fixture-job-status").first()).toBeVisible();

  const bar = await settledTitleRow(page, SHELL_BAR, "390px, chips always");
  assert.deepEqual({
    chips: bar.chips,
    insideTitle: bar.insideTitle,
    oneLine: bar.oneLine,
    titleClipped: bar.titleClipped,
    titleWidth: bar.titleWidth,
    chipsClipped: bar.chipsClipped,
    overflows: bar.overflows,
    placePastRow: bar.placePastRow
  }, {
    chips: STATUSES,
    insideTitle: false,
    oneLine: true,
    titleClipped: true,
    titleWidth: 0,
    chipsClipped: true,
    overflows: false,
    placePastRow: false
  }, `390px, chips always: ${JSON.stringify(bar)}`);
});

test("a layout that draws its own top app bar gets the place after the title from ShellPageTitle", options, async (t) => {
  const page = await openPage(t, "/home/studio-job", { width: 1280, height: 900 });
  const ownBar = page.getByTestId("fixture-own-bar");
  await expect(ownBar.getByRole("heading", { level: 1 })).toHaveAccessibleName(TITLE);
  await expect(ownBar.getByTestId("fixture-job-status")).toHaveText(STATUSES);

  const bar = await settledTitleRow(page, OWN_BAR, "own bar, 1280px");
  assert.deepEqual({
    insideTitle: bar.insideTitle,
    afterTitle: bar.afterTitle,
    oneLine: bar.oneLine,
    centred: bar.centred,
    chipsClipped: bar.chipsClipped,
    overflows: bar.overflows
  }, { insideTitle: false, afterTitle: true, oneLine: true, centred: true, chipsClipped: false, overflows: false },
  `own bar, 1280px: ${JSON.stringify(bar)}`);
});

test("without a layout that owns a top app bar, what a page shows after its title renders where the page writes it", options, async (t) => {
  const page = await openPage(t, "/bare-job", { width: 1280, height: 900 });
  await expect(page.locator(SHELL_BAR)).toHaveCount(0);
  const trailing = page.getByTestId("fixture-job").getByTestId("jskit-shell-page-title-trailing");
  await expect(trailing.getByTestId("fixture-job-status")).toHaveText(STATUSES);
  await expect(page.locator("#jskit-shell-page-title-trailing")).toHaveCount(0);
  const inPlace = await trailing.evaluate((element) => element.parentElement.dataset.testid);
  assert.equal(inPlace, "fixture-job", "in the page's own section, where it is written");
});
