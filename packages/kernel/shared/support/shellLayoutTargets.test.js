import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizePlacementSurfaces,
  normalizePlacementTopologyDefinition,
  normalizeSemanticPlacementId,
  normalizeShellOutletTargetId,
  resolvePlacementTargetReference
} from "./shellLayoutTargets.js";

test("normalizeShellOutletTargetId validates host:position tokens", () => {
  assert.equal(normalizeShellOutletTargetId("shell-layout:primary-menu"), "shell-layout:primary-menu");
  assert.equal(normalizeShellOutletTargetId(" shell-layout : primary-menu "), "shell-layout:primary-menu");
  assert.equal(normalizeShellOutletTargetId(""), "");
  assert.equal(normalizeShellOutletTargetId("shell-layout"), "");
  assert.equal(normalizeShellOutletTargetId("shell-layout:"), "");
});

test("normalizeSemanticPlacementId takes lowercase dotted area.slot ids and refuses the rest", () => {
  assert.equal(normalizeSemanticPlacementId(" Shell.Primary-Nav "), "shell.primary-nav");
  assert.equal(normalizeSemanticPlacementId("app.settings.side_menu"), "app.settings.side_menu");
  for (const value of ["", "shell", "shell-layout:primary-menu", "shell..nav", ".nav", "shell.nav.", "shell.-nav", "shell.nav item", undefined]) {
    assert.equal(normalizeSemanticPlacementId(value), "", String(value));
  }
});

test("normalizePlacementSurfaces keeps known surfaces once each, and a * anywhere means every surface", () => {
  assert.deepEqual(normalizePlacementSurfaces([" App ", "admin", "app", "", "bad surface"]), ["app", "admin"]);
  assert.deepEqual(normalizePlacementSurfaces("console"), ["console"]);
  for (const value of [["app", "*", "admin"], ["*"], [], undefined, null, ["", "bad surface"]]) {
    assert.deepEqual(normalizePlacementSurfaces(value), ["*"], JSON.stringify(value));
  }
});

test("resolvePlacementTargetReference tells a semantic placement from a concrete outlet", () => {
  assert.deepEqual(resolvePlacementTargetReference(" Shell.Nav "), { id: "shell.nav", type: "semantic" });
  assert.deepEqual(resolvePlacementTargetReference("shell-layout : primary-menu"), { id: "shell-layout:primary-menu", type: "concrete" });
  for (const value of ["", "shell", "shell-layout:", undefined]) {
    assert.equal(resolvePlacementTargetReference(value), null, String(value));
  }
});

test("normalizePlacementTopologyDefinition refuses a semantic placement declared twice for the same owner", () => {
  const variants = {
    compact: { outlet: "shell-layout:bottom-nav" },
    medium: { outlet: "shell-layout:rail" },
    expanded: { outlet: "shell-layout:drawer" }
  };
  const placement = (id, owner) => ({ id, ...(owner ? { owner } : {}), variants });

  const { placements } = normalizePlacementTopologyDefinition({
    placements: [placement("shell.nav"), placement("shell.nav", "billing"), placement("shell.nav", "crm")]
  });
  assert.deepEqual(placements.map(({ id, owner }) => ({ id, owner })), [
    { id: "shell.nav", owner: "" },
    { id: "shell.nav", owner: "billing" },
    { id: "shell.nav", owner: "crm" }
  ]);

  assert.throws(() => normalizePlacementTopologyDefinition([placement("shell.nav"), placement("Shell.Nav")]), {
    message: 'placement topology contains duplicate semantic placement "shell.nav".'
  });
  assert.throws(
    () => normalizePlacementTopologyDefinition(
      { placements: [placement("shell.nav", "billing"), placement("shell.nav", "Billing")] },
      { context: "billing topology" }
    ),
    { message: 'billing topology contains duplicate semantic placement "shell.nav" for owner "billing".' }
  );
});
