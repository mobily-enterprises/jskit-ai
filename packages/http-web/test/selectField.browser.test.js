import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

const FIELDS = Object.freeze(["Service", "Retired service", "Extras"]);

function field(page, label) {
  return page.locator(".v-input").filter({ has: page.getByText(label, { exact: true }) });
}

async function readModels(page) {
  return JSON.parse(await page.getByTestId("select-field-models").textContent());
}

async function assertNoStoredIdShown(page) {
  for (const label of FIELDS) {
    const words = (await field(page, label).innerText()).split(/\s+/u);
    assert.ok(!words.some((word) => /^\d+$/u.test(word)), `${label} shows a stored id: ${words.join(" ")}`);
  }
}

test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/select-field/", import.meta.url)) } });
const options = { tag: "@http-web-select-field-browser" };

test("SelectField never shows a stored id while options load, names its loading bar, and titles unmatched values afterwards", options, async ({ page }) => {
  test.setTimeout(120_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/", { waitUntil: "networkidle" });

  // Options are still loading: unresolved values are hidden and the fields show their loading state.
  await expect(field(page, "Extras")).toContainText("Bath");
  await assertNoStoredIdShown(page);
  for (const label of FIELDS) {
    await expect(field(page, label).locator(".v-field--loading")).toHaveCount(1);
  }

  // Each loading bar has a name for screen readers (axe aria-progressbar-name), with or without a field label.
  for (const label of FIELDS) {
    await expect(field(page, label).getByRole("progressbar")).toHaveAccessibleName(`Loading options for ${label}`);
  }
  await expect(page.getByTestId("unlabeled-field").getByRole("progressbar")).toHaveAccessibleName("Loading options");

  // Removing the visible chip keeps the value hidden while its options load.
  await field(page, "Extras").locator(".v-chip__close").click();
  assert.deepEqual(await readModels(page), { service: 53, retired: 99, serviceIds: [53] });

  await page.evaluate(() => window.releaseOptions());
  await expect(field(page, "Service")).toContainText("Daycare - One Day");
  await expect(field(page, "Retired service")).toContainText("Unavailable option");
  await expect(field(page, "Extras")).toContainText("Daycare - One Day");
  await expect(page.locator(".v-field--loading")).toHaveCount(0);
  await assertNoStoredIdShown(page);
  assert.deepEqual(await readModels(page), { service: 53, retired: 99, serviceIds: [53] });
  assert.deepEqual(errors, []);
});
