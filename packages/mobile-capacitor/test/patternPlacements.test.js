import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const declared = packageJson.jskit.metadata.ui.placements.contributions;

const pick = ({ id, target, kind, surfaces, order, componentToken }) => ({
  id,
  target,
  kind,
  surfaces: [...surfaces],
  order,
  componentToken
});

for (const pattern of ["android-application", "ios-application"]) {
  test(`the ${pattern} pattern's example places every screen package.json declares`, async () => {
    const { default: getPlacements } = await import(`../patterns/${pattern}/example/src/placement.js`);
    assert.deepEqual(
      getPlacements().map(pick),
      declared.map(pick),
      "an app built from the example renders \"please update\" and \"Updating…\""
    );
  });
}
