import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { sharedBrowserFixture } from "../../../tooling/testUtils/browserFixture.mjs";

const SKIP = process.env.JSKIT_MATERIAL_WEB_BROWSER === "1" ? false : "set JSKIT_MATERIAL_WEB_BROWSER=1";
const AXE_PATH = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const open = sharedBrowserFixture({
  fixtureRoot: fileURLToPath(new URL("./fixtures/tonal-buttons", import.meta.url)),
  configFile: "vite.config.js"
});

// The fixture's colours, each with a container role (fixtures/tonal-buttons).
const COLORS = Object.freeze(["primary", "secondary", "tertiary", "error", "warning", "info", "success"]);

// For each tonal button on the page, by its data-testid: axe's color-contrast verdict on its label (passed, failed or
// unjudged), the label's colour and the background axe measured under it, and their ratio; and the page theme's
// colour pair for it, its on-container and container roles, as hex.
async function judgedButtonLabels(page) {
  await page.addScriptTag({ path: AXE_PATH });
  return page.evaluate(async (colors) => {
    const results = await globalThis.axe.run(document, { runOnly: { type: "rule", values: ["color-contrast"] } });
    const theme = getComputedStyle(document.querySelector(".v-application"));
    const hex = (role) => `#${theme.getPropertyValue(`--v-theme-${role}`).split(",").map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;
    const judged = {};
    for (const [outcome, found] of [["passed", results.passes], ["failed", results.violations], ["unjudged", results.incomplete]]) {
      for (const node of found.flatMap((rule) => rule.nodes)) {
        const button = document.querySelector(node.target[0])?.closest(".v-btn[data-testid]");
        if (!button) continue;
        const data = node.any[0]?.data || {};
        judged[button.dataset.testid] = {
          outcome,
          fg: String(data.fgColor || "").toLowerCase(),
          bg: String(data.bgColor || "").toLowerCase(),
          ratio: data.contrastRatio
        };
      }
    }
    return Object.fromEntries(colors.map((color) => [color, {
      verdict: judged[color] || null,
      pair: `${hex(`on-${color}-container`)} on ${hex(`${color}-container`)}`
    }]));
  }, COLORS);
}

// Mercbot (1 Dec 2026): in its monochrome scheme a tonal primary button's label, on-primary-container (white in light,
// black in dark), lay on Vuetify's 10% tint of primary (black in light, white in dark) over the page: 1.05:1 to 1.6:1.
// Material 3's tonal button is its colour's container with its label in the colour's on-container role: every tonal
// button in a colour with a container role is drawn so, in JSKIT's own schemes and in an app's monochrome one, in light
// and dark, and axe judges each label so.
test("a tonal button in each colour with a container role is its container with its label in the on-container role, at 4.5:1 or more, in JSKIT's schemes and a monochrome one, in light and dark: WCAG 1.4.3 (axe color-contrast)", {
  skip: SKIP,
  timeout: 120_000
}, async (t) => {
  const { vite, browser } = await open(t);
  const seen = {};
  const expected = {};
  for (const scheme of ["seed", "monochrome"]) {
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({ baseURL: vite.baseURL, colorScheme, reducedMotion: "reduce", viewport: { width: 800, height: 800 } });
      try {
        await page.goto(`/?scheme=${scheme}`);
        await expect(page.locator(".v-btn")).toHaveCount(COLORS.length);
        await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
        const buttons = await judgedButtonLabels(page);
        for (const color of COLORS) {
          const at = `${scheme} ${colorScheme} ${color}`;
          const { verdict, pair } = buttons[color];
          seen[at] = !verdict ? "not judged" : verdict.outcome === "passed" ? `passed: ${verdict.fg} on ${verdict.bg}`
            : `${verdict.outcome} at ${verdict.ratio}:1: ${verdict.fg} on ${verdict.bg}`;
          expected[at] = `passed: ${pair}`;
        }
        if (scheme === "monochrome") {
          // The app's monochrome scheme is the page's: white on-primary-container in light, black in dark.
          seen[`${scheme} ${colorScheme} on-primary-container`] = buttons.primary.pair.split(" on ")[0];
          expected[`${scheme} ${colorScheme} on-primary-container`] = colorScheme === "light" ? "#ffffff" : "#000000";
        }
      } finally {
        await page.close();
      }
    }
  }
  assert.deepEqual(seen, expected);
});
