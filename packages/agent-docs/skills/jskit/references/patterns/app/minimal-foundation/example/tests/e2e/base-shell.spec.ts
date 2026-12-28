import { expect, test } from "@playwright/test";

const VIEWPORTS = Object.freeze([
  Object.freeze({ name: "compact", width: 390, height: 844 }),
  Object.freeze({ name: "medium", width: 768, height: 1024 }),
  Object.freeze({ name: "expanded", width: 1280, height: 900 })
]);

// The page loads and shows its text once; only the overflow depends on the width, so only it repeats at each one.
test("home route renders its empty state without horizontal overflow at every width", async ({ page }) => {
  await page.goto("/home");
  await expect(page.getByText("Recent work, saved records, and next actions will appear here once this app has data.")).toBeVisible();

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    const dimensions = await page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth
    }));
    expect(dimensions.scrollWidth, viewport.name).toBeLessThanOrEqual(dimensions.clientWidth + 1);
  }
});
