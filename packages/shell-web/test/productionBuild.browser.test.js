import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "../../../tooling/testUtils/browserTest.mjs";

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.resolve(TEST_DIRECTORY, "../fixtures/production-build");
const options = { tag: "@shell-web-browser-integration" };
// The fixture app built as `vite build` builds it, and as development builds it, each served in turn by the worker's
// fixture host (`apps.serve(name)`).
test.use({
  fixtureApps: {
    production: { fixtureRoot: FIXTURE_ROOT, mode: "production" },
    development: { fixtureRoot: FIXTURE_ROOT }
  }
});
// The controls Vuetify's reset (button, input, select, textarea { font: inherit }) would restyle if it came after
// Vuetify's component styles.
const CONTROLS = Object.freeze({
  button: "[data-testid=button-control]",
  link: "[data-testid=link-control]",
  input: "[data-testid=input-control] input",
  textarea: "[data-testid=textarea-control] textarea",
  select: "[data-testid=select-control] input:not([type=hidden])"
});

// Buttons whose state layer (Vuetify's overlay and underlay) must take the button's own shape, round or full.
const STATE_LAYERS = Object.freeze({
  iconButton: "[data-testid=icon-control]",
  avatarButton: "[data-testid=avatar-control]",
  disabledButton: "[data-testid=disabled-control]"
});

async function readControls(page) {
  await page.locator(CONTROLS.select).waitFor({ state: "attached" });
  return page.evaluate(({ controls, stateLayers }) => {
    const type = Object.entries(controls).map(([name, selector]) => {
      const style = window.getComputedStyle(document.querySelector(selector));
      const { fontFamily, fontSize, fontWeight, letterSpacing, lineHeight } = style;
      return [name, { fontFamily, fontSize, fontWeight, letterSpacing, lineHeight }];
    });
    const shapes = Object.entries(stateLayers).map(([name, selector]) => {
      const button = document.querySelector(selector);
      const radius = (node) => window.getComputedStyle(node).borderTopLeftRadius;
      return [name, {
        button: radius(button),
        overlay: radius(button.querySelector(".v-btn__overlay")),
        underlay: radius(button.querySelector(".v-btn__underlay"))
      }];
    });
    return Object.fromEntries([...type, ...shapes]);
  }, { controls: CONTROLS, stateLayers: STATE_LAYERS });
}

// A production build links its shared component chunks' stylesheets before the entry's (the fixture's page links one
// such stylesheet first), which named vuetify-components before vuetify-core: every <button> v-btn lost
// label-large. The page JSKIT's Vite plugin builds names Vuetify's layer order first.
test("a production build styles buttons and fields as development does, with label-large on every button", options, async ({ page, apps }) => {
  test.setTimeout(180_000);
  const production = await apps.serve("production");
  await page.goto(production.baseURL);
  const built = await readControls(page);
  assert.deepEqual([built.button.fontSize, built.button.fontWeight], ["14px", "500"], "a <button> v-btn is label-large");
  assert.deepEqual(built.link, built.button, "an <a> v-btn and a <button> one look alike");
  for (const name of Object.keys(STATE_LAYERS)) {
    const { button, overlay, underlay } = built[name];
    assert.notEqual(button, "0px", `${name} has its shape`);
    assert.deepEqual({ overlay, underlay }, { overlay: button, underlay: button }, `${name}'s state layer takes its shape`);
  }
  const development = await apps.serve("development");
  await page.goto(development.baseURL);
  assert.deepEqual(built, await readControls(page), "every control styles as in development");
});
