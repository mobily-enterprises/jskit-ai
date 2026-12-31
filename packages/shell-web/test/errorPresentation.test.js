import assert from "node:assert/strict";
import test from "node:test";
import {
  actionsFor,
  resolveBannerPlacement,
  resolveSeverityColor,
  resolveSeverityIcon,
  resolveTimeout,
  showsOnFields
} from "../src/client/error/presentation.js";

test("each severity has its color and icon, and anything else reads as an error", () => {
  assert.equal(resolveSeverityColor(" INFO "), "info");
  assert.equal(resolveSeverityColor("success"), "success");
  assert.equal(resolveSeverityColor("warning"), "warning");
  assert.equal(resolveSeverityColor("critical"), "error");
  assert.equal(resolveSeverityColor(""), "error");

  assert.equal(resolveSeverityIcon("info"), "$info");
  assert.equal(resolveSeverityIcon("success"), "$success");
  assert.equal(resolveSeverityIcon("warning"), "$warning");
  assert.equal(resolveSeverityIcon("error"), "$warning");
});

test("a snackbar times out unless it persists or shows nothing", () => {
  assert.equal(resolveTimeout(null), -1);
  assert.equal(resolveTimeout({ persist: true }), -1);
  assert.equal(resolveTimeout({ persist: false }), 5000);
});

test("an entry's actions list its action first and skip an empty one", () => {
  const action = { label: "Retry" };
  const additional = { label: "Details" };

  assert.deepEqual(actionsFor(null), []);
  assert.deepEqual(actionsFor({ action, additionalActions: [additional] }), [action, additional]);
  assert.deepEqual(actionsFor({ action: null, additionalActions: [additional] }), [additional]);
});

test("banners float below a top app bar and join the page without one", () => {
  assert.deepEqual(resolveBannerPlacement(0), { inline: true });
  assert.deepEqual(resolveBannerPlacement(), { inline: true });
  assert.deepEqual(resolveBannerPlacement(Number.NaN), { inline: true });
  assert.deepEqual(resolveBannerPlacement(64), { inline: false });
});

// A refusal whose every field error the screen shows beside its field (`fieldsShown`) is already in front of the
// person; one with a field error the screen does not show, or with none, is not.
test("a refusal shows on its fields only when every field error it carries is one the screen shows", () => {
  const fieldErrors = { email: "Email is already taken.", name: "" };
  assert.equal(showsOnFields({ fieldErrors, fieldsShown: ["email", "name"] }), true);
  // An empty message is no refusal of that field.
  assert.equal(showsOnFields({ fieldErrors, fieldsShown: ["email"] }), true);
  assert.equal(showsOnFields({ fieldErrors: { ...fieldErrors, plan: "Choose a plan." }, fieldsShown: ["email"] }), false);
  assert.equal(showsOnFields({ fieldErrors, fieldsShown: [] }), false);
  assert.equal(showsOnFields({ fieldErrors }), false);
  assert.equal(showsOnFields({ fieldErrors: null, fieldsShown: ["email"] }), false);
  assert.equal(showsOnFields({ fieldErrors: { name: "" }, fieldsShown: ["name"] }), false);
  assert.equal(showsOnFields(null), false);
});
