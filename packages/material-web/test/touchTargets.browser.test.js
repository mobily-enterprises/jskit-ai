import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "../../../tooling/testUtils/browserTest.mjs";

const options = { tag: "@material-web-browser" };
test.describe.configure({ timeout: 120_000 });
test.use({
  fixtureApp: { fixtureRoot: fileURLToPath(new URL("./fixtures/touch-targets", import.meta.url)), configFile: "vite.config.js" },
  viewport: { width: 390, height: 1280 },
  contextOptions: { reducedMotion: "reduce" }
});

const STANDALONE = ["switch", "switch-on", "switch-bare", "checkbox", "checkbox-bare", "checkbox-comfortable", "checkbox-compact", "switch-compact"];
const GROUPS = ["radios", "radios-inline", "radios-comfortable", "radios-compact"];
// The box Vuetify draws a checkbox or radio's state layer in, at each density, and the Material switch's track.
const CONTROL_BOX = { default: 40, comfortable: 36, compact: 28 };
const SWITCH_TRACK = [52, 32];

// Every selection control in the blocks the page names by test id, each with where its parts are drawn (left, top,
// width, height, to a quarter pixel) and how far a press reaches from the centre of its control box in each direction:
// the pixels up, down, left and right of that centre (the centre's own pixel counted down and right) in which the
// element under the press is the control's input, or a switch's track, which toggles it too. Presses land on whole
// pixels, as the browser hit-tests them. `corners` says whether a press on each corner pixel of the 48px square centred
// there reaches it.
function selectionControls(page, testIds) {
  return page.evaluate((ids) => {
    const quarter = (value) => Math.round(value * 4) / 4;
    const box = (element) => {
      if (!element) return null;
      const { left, top, width, height } = element.getBoundingClientRect();
      return [left, top, width, height].map(quarter);
    };
    return ids.flatMap((testId) => {
      const block = document.querySelector(`[data-testid="${testId}"]`);
      return [...block.querySelectorAll(".v-selection-control")].map((control, index) => {
        const input = control.querySelector("input");
        const controlBox = control.querySelector(".v-selection-control__input");
        const track = control.querySelector(".v-switch__track");
        const presses = (element) => element === input || (track !== null && element === track);
        const rect = controlBox.getBoundingClientRect();
        const centre = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
        const reach = (x, y) => {
          const first = x + y < 0 ? 1 : 0;
          let pixels = 0;
          while (pixels < 64 && presses(document.elementFromPoint(centre.x + x * (first + pixels), centre.y + y * (first + pixels)))) {
            pixels += 1;
          }
          return pixels;
        };
        return {
          name: `${testId} #${index + 1}`,
          testId,
          index,
          count: block.querySelectorAll(".v-selection-control").length,
          reach: { up: reach(0, -1), down: reach(0, 1), left: reach(-1, 0), right: reach(1, 0) },
          corners: [[-24, -24], [23, -24], [-24, 23], [23, 23]].every(([x, y]) => (
            presses(document.elementFromPoint(centre.x + x, centre.y + y))
          )),
          drawn: {
            block: box(block),
            row: box(control.closest(".v-input")),
            control: box(control),
            wrapper: box(control.querySelector(".v-selection-control__wrapper")),
            controlBox: box(controlBox),
            icon: box(controlBox.querySelector(".v-icon")),
            track: box(track),
            thumb: box(control.querySelector(".v-switch__thumb")),
            label: box(control.querySelector(":scope > .v-label"))
          }
        };
      });
    });
  }, testIds);
}

// Vuetify's own input over a selection control: its control box exactly, unlayered so it wins over material.css's
// layers.
const VUETIFY_INPUT = ".v-selection-control__input > input { inset: 0 auto auto 0; width: 100%; height: 100%; }";

const densityOf = (testId) => testId.endsWith("-comfortable") ? "comfortable" : testId.endsWith("-compact") ? "compact" : "default";

// Material 3 gives every switch, checkbox and radio a 48dp touch target, which may reach beyond the control. Vuetify's
// is the control's box: 40px at the default density (Online's "Takes checks" switch measured 40px), 36px comfortable
// and 28px compact. Each now reaches 48px centred on its box without moving or resizing anything drawn. In a radio
// group, where the radios sit closer than 48px, each one's target stops at its neighbour's box, so a press on a
// radio's box always selects that radio; the group's outer edges and the other axis still reach 24px.
test("switches, checkboxes and radios have a 48dp touch target centred on their control at every density, and draw exactly as before", options, async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("radios-compact").locator(".v-selection-control").last().waitFor();
  const ours = await selectionControls(page, [...STANDALONE, ...GROUPS]);
  assert.equal(ours.length, STANDALONE.length + GROUPS.length * 3, "every control is measured");

  for (const { name, testId, index, count, reach, corners, drawn } of ours) {
    const size = CONTROL_BOX[densityOf(testId)];
    if (testId.startsWith("switch")) {
      assert.deepEqual(drawn.track.slice(2), SWITCH_TRACK, `${name}: the Material switch's 52x32 track`);
    } else {
      assert.deepEqual(drawn.controlBox.slice(2), [size, size], `${name}: Vuetify's ${size}px control box`);
    }
    if (STANDALONE.includes(testId)) {
      assert.deepEqual([reach.up, reach.down], [24, 24], `${name}: a 48px target top to bottom, centred`);
      assert.ok(reach.left >= 24 && reach.right >= 24, `${name}: a target at least 48px wide, centred (${reach.left} + ${reach.right})`);
      if (!testId.startsWith("switch")) assert.deepEqual([reach.left, reach.right], [24, 24], `${name}: a 48px target side to side`);
      assert.ok(corners, `${name}: a press at each corner of the 48px target reaches the control`);
    } else if (testId === "radios-inline") {
      // An inline radio after the first follows a label of fractional width, so its box starts between pixels, which
      // the browser's hit testing rounds: across the row its reach is read to within a pixel.
      const across = (actual, expected) => Math.abs(actual - expected) <= (index === 0 ? 0 : 1);
      assert.deepEqual([reach.up, reach.down], [24, 24], `${name}: a 48px target top to bottom`);
      assert.ok(across(reach.right, 24), `${name}: its target reaches 24px into its label (${reach.right})`);
      assert.ok(across(reach.left, index === 0 ? 24 : size / 2), `${name}: its target reaches 24px before it, or stops at the label before it (${reach.left})`);
    } else {
      assert.deepEqual([reach.left, reach.right], [24, 24], `${name}: a 48px target side to side`);
      assert.equal(reach.up, index === 0 ? 24 : size / 2, `${name}: its target reaches 24px above it, or stops at the radio above`);
      assert.equal(reach.down, index === count - 1 ? 24 : size / 2, `${name}: its target reaches 24px below it, or stops at the radio below`);
    }
  }

  await page.addStyleTag({ content: VUETIFY_INPUT });
  const theirs = await selectionControls(page, [...STANDALONE, ...GROUPS]);
  for (const [index, { name, drawn }] of ours.entries()) {
    assert.deepEqual(drawn, theirs[index].drawn, `${name} is drawn where Vuetify's own control box draws it`);
  }
  assert.ok(theirs.some(({ reach }) => reach.up < 24), "Vuetify's own input is the smaller target the test measures against");
});

// A press inside the 48dp target, outside the control's box, toggles the control; a press just inside a radio's box,
// at the edge it shares with the radio beside it, selects that radio and never its neighbour.
test("a press in a control's touch target outside its box toggles it, and a press on a grouped radio's box selects that radio", options, async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("radios-compact").locator(".v-selection-control").last().waitFor();
  const centreOf = async (control) => {
    const { x, y, width, height } = await control.locator(".v-selection-control__input").boundingBox();
    return { x: x + width / 2, y: y + height / 2, width, height };
  };

  for (const [testId, dx, dy] of [["switch", 0, -23], ["switch-bare", 0, 23], ["checkbox", -23, 0], ["checkbox-bare", 0, 23], ["checkbox-compact", 0, -23], ["switch-compact", 0, 23]]) {
    const control = page.getByTestId(testId).locator(".v-selection-control");
    const input = control.locator("input");
    assert.equal(await input.isChecked(), false, `${testId} starts off`);
    const centre = await centreOf(control);
    await page.mouse.click(centre.x + dx, centre.y + dy);
    assert.equal(await input.isChecked(), true, `${testId}: a press ${Math.abs(dx || dy)}px from its centre, outside its box, turns it on`);
  }

  for (const testId of GROUPS) {
    const group = page.getByTestId(testId).locator(".v-selection-control");
    const inline = testId === "radios-inline";
    for (let index = 0; index < 3; index += 1) {
      const radio = group.nth(index);
      const centre = await centreOf(radio);
      const edges = inline ? [[-(centre.width / 2 - 1), 0]] : [[0, -(centre.height / 2 - 1)], [0, centre.height / 2 - 1]];
      for (const [dx, dy] of edges) {
        await page.mouse.click(centre.x + dx, centre.y + dy);
        assert.equal(await radio.locator("input").isChecked(), true, `${testId} #${index + 1}: a press 1px inside its box (${dx}, ${dy}) selects it`);
      }
    }
  }
});
