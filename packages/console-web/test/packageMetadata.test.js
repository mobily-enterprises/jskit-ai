import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };
import getPlacements from "../patterns/console-surface/example/src/placement.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("console-web publishes its console surface as a pattern, with no source mutations", () => {
  assert.equal(packageJson.jskit.mutations, undefined);
});

test("console-web metadata describes its semantic settings outlet, which its named source renders", async () => {
  const outlets = packageJson.jskit.metadata.ui.placements.outlets;
  assert.deepEqual(outlets, [{
    target: "console-settings:primary-menu",
    surfaces: ["console"],
    source: "patterns/console-surface/example/src/pages/console/settings.vue"
  }]);
  const source = await readFile(path.join(packageRoot, outlets[0].source), "utf8");
  assert.ok(source.includes(`target="${outlets[0].target}"`), `${outlets[0].source} renders no ${outlets[0].target} outlet`);
});

const pickPlacement = ({ id, target, kind, surfaces, order }) => ({ id, target, kind, surfaces: [...surfaces], order });

test("the console-surface example places every contribution package.json declares, from its named source", async () => {
  const declared = packageJson.jskit.metadata.ui.placements.contributions;
  assert.deepEqual(getPlacements().map(pickPlacement), declared.map(pickPlacement));
  for (const contribution of declared) {
    const source = await readFile(path.join(packageRoot, contribution.source), "utf8");
    assert.ok(source.includes(contribution.id), `${contribution.source} does not add ${contribution.id}`);
  }
});

test("the console-surface example shows each placement only when its declared condition holds", () => {
  const byId = new Map(getPlacements().map((placement) => [placement.id, placement]));
  const profileSwitch = byId.get("console.web.profile.menu.console");
  const settings = byId.get("console.web.menu.settings");
  const owner = { auth: { authenticated: true }, surfaceAccess: { consoleowner: true }, surface: "app" };

  assert.equal(profileSwitch.when(owner), true);
  assert.equal(profileSwitch.when({ ...owner, surface: "console" }), false);
  assert.equal(profileSwitch.when({ ...owner, surfaceAccess: { consoleowner: false } }), false);
  assert.equal(profileSwitch.when({ ...owner, auth: { authenticated: false } }), false);
  assert.equal(profileSwitch.when({ surface: "app" }), false);
  assert.equal(settings.when({ auth: { authenticated: true } }), true);
  assert.equal(settings.when({ auth: { authenticated: false } }), false);
});
