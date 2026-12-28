import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect, test } from "../../../tooling/testUtils/browserTest.mjs";

const options = { tag: "@foundation-startup-integration" };
const WIDTHS = Object.freeze([390, 768, 1280]);
test.use({ serviceWorkers: "block" });

// Each foundation's document loads once and shows its loading text once; only the layout depends on the width, so only
// the overflow and the Reload link's height repeat at each one.
test.describe("foundation documents remain usable before JavaScript at every viewport", () => {
  for (const foundation of ["minimal-foundation", "shell-foundation"]) {
    test(foundation, options, async ({ page }) => {
      const html = await readFile(new URL(`../patterns/${foundation}/example/index.html`, import.meta.url), "utf8");
      let releaseScripts;
      const held = new Promise(resolve => { releaseScripts = resolve; });
      try {
        let scripts = 0;
        await page.route("**/*", async route => {
          if (route.request().resourceType() === "script") {
            scripts += 1;
            await held;
            return route.abort();
          }
          return route.fulfill({ contentType: "text/html", body: html });
        });
        await page.goto("http://foundation.test/home", { waitUntil: "commit" });
        await expect(page.getByRole("status")).toHaveText("Loading application…");
        await expect(page.getByRole("status")).toBeVisible();
        const reload = page.getByRole("link", { name: "Reload page" });
        await expect(reload).toBeVisible();
        await expect.poll(() => scripts).toBeGreaterThan(0);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          const overflow = await page.evaluate(() => ({
            width: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth
          }));
          assert.ok(overflow.scrollWidth <= overflow.width + 1, `${foundation} overflows at ${width}px`);
          const box = await reload.boundingBox();
          assert.ok(box && box.height >= 48, `${foundation}'s Reload link is ${box?.height}px tall at ${width}px`);
        }
      } finally {
        releaseScripts();
      }
    });
  }
});
