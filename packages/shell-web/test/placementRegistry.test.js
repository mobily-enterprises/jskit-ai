import assert from "node:assert/strict";
import test from "node:test";
import { createPlacementRegistry } from "../src/client/placement/registry.js";

test("placement registry stores unique entries and builds immutable array", () => {
  const registry = createPlacementRegistry();

  const firstAdded = registry.addPlacement({
    id: "example.profile",
    target: "shell.status",
    surfaces: ["*"],
    componentToken: "example.profile.component"
  });
  const duplicateAdded = registry.addPlacement({
    id: "example.profile",
    target: "shell.status",
    surfaces: ["*"],
    componentToken: "example.profile.component.duplicate"
  });

  assert.equal(firstAdded, true);
  assert.equal(duplicateAdded, false);
  assert.equal(registry.hasPlacement("example.profile"), true);

  const placements = registry.build();
  assert.equal(Array.isArray(placements), true);
  assert.equal(Object.isFrozen(placements), true);
  assert.throws(() => placements.push({ id: "late" }), TypeError);
  assert.equal(placements.length, 1);
  assert.equal(placements[0].componentToken, "example.profile.component");
});

test("placement registry accepts explicit non-global surface ids", () => {
  const registry = createPlacementRegistry();

  const added = registry.addPlacement({
    id: "example.admin",
    target: "shell.status",
    surfaces: ["admin"],
    componentToken: "example.admin.component"
  });

  assert.equal(added, true);
  assert.deepEqual(registry.build()[0].surfaces, ["admin"]);
});

test("placement registry requires target", () => {
  const registry = createPlacementRegistry();

  assert.throws(
    () => registry.addPlacement({
      id: "example.split",
      host: "shell-layout",
      position: "top-right",
      componentToken: "example.split.component"
    }),
    /requires semantic target/
  );
});

test("a placement on a concrete host:position outlet needs internal: true, and a component placement its componentToken", () => {
  const registry = createPlacementRegistry();

  assert.throws(
    () => registry.addPlacement({
      id: "example.top",
      target: "shell-layout:top-right",
      componentToken: "example.top.component"
    }),
    {
      name: "TypeError",
      message: 'placement contribution "example.top" targets concrete outlet "shell-layout:top-right" without internal: true.'
    }
  );
  assert.throws(
    () => registry.addPlacement({ id: "example.widget", target: "shell.status", kind: "component" }),
    { name: "TypeError", message: 'placement contribution "example.widget" requires componentToken.' }
  );
  assert.deepEqual(registry.build(), []);

  assert.equal(registry.addPlacement({
    id: "example.top",
    target: "shell-layout:top-right",
    componentToken: "example.top.component",
    internal: true
  }), true);
});
