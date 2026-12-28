import assert from "node:assert/strict";
import test from "node:test";
import { createActionCatalogue } from "./actionCatalogue.js";

test("the action catalogue refuses a registration that is no contributor object", () => {
  const catalogue = createActionCatalogue();
  for (const registration of [null, "settings", ["settings.read"]]) {
    assert.throws(() => catalogue.register(registration), {
      name: "TypeError",
      message: "Action catalogue registration must be an action contributor object."
    });
  }
});

test("the action catalogue refuses a context contributor without an id, without contribute() or with a taken id", () => {
  const catalogue = createActionCatalogue();
  const contribute = () => ({});

  assert.throws(() => catalogue.registerContextContributor({ id: "  ", contribute }), {
    name: "TypeError",
    message: "Action context contributor id is required."
  });
  assert.throws(() => catalogue.registerContextContributor(), {
    name: "TypeError",
    message: "Action context contributor id is required."
  });
  assert.throws(() => catalogue.registerContextContributor({ id: "tenant", contribute: {} }), {
    name: "TypeError",
    message: 'Action context contributor "tenant" requires contribute().'
  });
  assert.equal(catalogue.registerContextContributor({ id: " tenant ", contribute }), catalogue);
  assert.throws(() => catalogue.registerContextContributor({ id: "tenant", contribute }), {
    name: "Error",
    message: 'Action context contributor "tenant" is duplicated.'
  });
});
