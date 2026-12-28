import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/payment-account/", import.meta.url)) } });
const options = { tag: "@payments-web-browser-integration" };

// What needs a real browser and real Vuetify: the layout at each width (no overflow, no clipped text, 48-pixel targets)
// and the keyboard. The states (pending, denied, overdue, history, load error, loading) are paymentAccount.test.js's.
test("billing component lays out at every width without clipping and answers the keyboard", options, async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  const billing = page.getByRole("region", { name: "Subscription and billing", exact: true });
  const choose = billing.getByRole("button", { name: "Choose Studio plan" });
  await expect(choose).toBeEnabled();
  for (const [width, height] of [[390, 844], [768, 1024], [1024, 768], [1440, 1000], [1440, 500]]) {
    await page.setViewportSize({ width, height });
    await expect(billing).toBeVisible();
    const layout = await billing.evaluate((element) => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      targets: Array.from(element.querySelectorAll("button")).map((button) => button.getBoundingClientRect().height),
      clipped: Array.from(element.querySelectorAll(".v-list-item-title, .v-list-item-subtitle, .v-btn__content")).some((item) => item.scrollWidth > item.clientWidth + 1 || item.scrollHeight > item.clientHeight + 1)
    }));
    assert.ok(layout.overflow <= 1, `${width}: horizontal overflow`);
    assert.equal(layout.clipped, false, `${width}: clipped text`);
    assert.ok(layout.targets.every((height) => height >= 48), `${width}: small target`);
  }
  await choose.focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.paymentFixture.events.pop()), { name: "checkout", value: "studio" });
  await billing.getByRole("button", { name: "Next billing page" }).click();
  assert.deepEqual(await page.evaluate(() => window.paymentFixture.events.pop()), { name: "history", value: { collection: "transactions", after: "next-1" } });
  await billing.getByRole("button", { name: "Manage billing" }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => window.paymentFixture.events.pop().name), "portal");
  assert.deepEqual(errors, []);
});
