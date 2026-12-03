import assert from "node:assert/strict";
import test from "node:test";
import { pageHasUnsavedEdits, registerUnsavedEdits } from "./unsavedEdits.js";

test("the page has unsaved edits while any registered form has some, and a form that unregisters stops counting", () => {
  let draft = false;
  const removeDraft = registerUnsavedEdits(() => draft);
  const removeClean = registerUnsavedEdits(() => false);
  try {
    assert.equal(pageHasUnsavedEdits(), false);
    draft = true;
    assert.equal(pageHasUnsavedEdits(), true);
    removeDraft();
    assert.equal(pageHasUnsavedEdits(), false);
  } finally {
    removeDraft();
    removeClean();
  }
});
