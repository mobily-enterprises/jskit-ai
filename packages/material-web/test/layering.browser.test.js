import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "../../../tooling/testUtils/browserTest.mjs";

const options = { tag: "@material-web-browser" };
test.describe.configure({ timeout: 120_000 });
test.use({
  fixtureApp: { fixtureRoot: fileURLToPath(new URL("./fixtures/layering", import.meta.url)), configFile: "vite.config.js" },
  viewport: { width: 390, height: 844 },
  contextOptions: { reducedMotion: "reduce" }
});

const CONTROLS = Object.freeze(["button", "chip", "list-item", "card", "avatar"]);

// material.css draws a control's state layers under its content, and the content parts it lifts above them must not
// become what an absolutely placed child is placed in: an attention dot at a 144px button's top right (a host app's
// resource indicator) moved onto the 120px content inside it, over the readings it marks.
test("a mark placed absolutely in a button's, chip's, list item's, card's or avatar's content sits at the control's corner", options, async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("avatar-mark").waitFor({ state: "attached" });

  const placed = {};
  const corners = {};
  for (const control of CONTROLS) {
    // The top right corner of the control's padding box, inside its border, where top: 0 and right: 0 put a child the
    // control contains; and where the mark is drawn, to a tenth of a pixel.
    corners[control] = await page.getByTestId(control).evaluate((element) => {
      const box = element.getBoundingClientRect();
      const round = (value) => Math.round(value * 10) / 10;
      return [round(box.top + element.clientTop), round(box.left + element.clientLeft + element.clientWidth)];
    });
    placed[control] = await page.getByTestId(`${control}-mark`).evaluate((element) => {
      const box = element.getBoundingClientRect();
      return [Math.round(box.top * 10) / 10, Math.round(box.right * 10) / 10];
    });
  }
  assert.deepEqual(placed, corners);
});
