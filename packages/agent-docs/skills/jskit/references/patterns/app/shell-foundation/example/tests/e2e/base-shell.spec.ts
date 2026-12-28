import { expect, test } from "@playwright/test";

// adaptive-shell.spec.ts opens /home at every width and checks its layout and overflow; this spec checks, once, that
// the home route shows the product's empty state.
test("home route renders its empty state", async ({ page }) => {
  await page.goto("/home");
  await expect(page.getByText("Recent work, saved records, and next actions will appear here once this app has data.")).toBeVisible();
});
