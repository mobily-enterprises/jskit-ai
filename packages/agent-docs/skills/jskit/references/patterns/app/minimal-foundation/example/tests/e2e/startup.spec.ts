import { expect, test } from "@playwright/test";

const WIDTHS = Object.freeze([390, 768, 1280]);

// The held-script flow and the mount run once; only the layout depends on the width, so only it repeats at each one.
test("startup remains visible before JavaScript at every width, then the app mounts", async ({ page }) => {
  let releaseScripts!: () => void;
  const scriptsHeld = new Promise<void>(resolve => { releaseScripts = resolve; });
  let scriptRequests = 0;
  await page.route("**/*", async route => {
    if (route.request().resourceType() === "script") {
      scriptRequests += 1;
      await scriptsHeld;
    }
    await route.continue();
  });
  const status = page.getByRole("status").filter({ hasText: "Loading application…" });
  const reload = page.getByRole("link", { name: "Reload page" });
  try {
    await page.goto("/home", { waitUntil: "commit" });
    await expect(status).toHaveText("Loading application…");
    await expect(status).toBeVisible();
    await expect(reload).toBeVisible();
    await expect.poll(() => scriptRequests).toBeGreaterThan(0);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth
      }));
      expect(overflow.scrollWidth, `${width}px`).toBeLessThanOrEqual(overflow.width + 1);
      expect((await reload.boundingBox())?.height ?? 0, `${width}px`).toBeGreaterThanOrEqual(48);
    }
  } finally {
    releaseScripts();
  }
  await expect(page.getByText("Recent work, saved records, and next actions will appear here once this app has data.")).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect(reload).toHaveCount(0);
});

test("built assets are kept for good and the page itself is revalidated", async ({ page }) => {
  test.skip(Boolean(process.env.PLAYWRIGHT_BASE_URL), "A managed target's server and proxy set its own caching.");
  const assets: string[] = [];
  page.on("response", response => {
    if (new URL(response.url()).pathname.startsWith("/assets/")) assets.push(response.headers()["cache-control"] ?? "");
  });
  const document = await page.goto("/home");
  await page.waitForLoadState("load");
  expect(document?.headers()["cache-control"]).toBe("no-cache");
  expect(assets.length).toBeGreaterThan(0);
  expect(new Set(assets)).toEqual(new Set(["public, max-age=31536000, immutable"]));
});
