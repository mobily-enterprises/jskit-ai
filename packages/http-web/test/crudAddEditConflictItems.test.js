import assert from "node:assert/strict";
import test from "node:test";
import { h } from "vue";
import { importComponent, mountNodes, stubComponents } from "./support/componentHarness.js";

// The form's conflict notice, as the form gives it its lines: the stand-in shows the items it receives, which
// editConflictNotice.test.js turns into words.
const CrudAddEditScreen = await importComponent("CrudAddEditScreen.vue", {
  vueStubs: {
    "EditConflictNotice.vue":
      'import { h } from "vue"; export default { props: { items: Array }, setup: (props) => () => h("output", { items: props.items }) };',
    "ShellPageActions.vue": "export default { render: () => null };"
  },
  moduleStubs: {
    "@jskit-ai/shell-web/client/navigation/useShellNavigation":
      'import { ref } from "vue"; export function useShellNavigation() { return { upTarget: ref(null), canGoUp: ref(false), finish() {} }; }',
    "@jskit-ai/shell-web/client/composables/useShellPageClose": "export function useShellPageClose() {}"
  }
});

const FORM_FIELDS = Object.freeze([
  { key: "supplierId", label: "Supplier", component: "lookup" },
  { key: "ownerId", label: "Owner", relation: { kind: "lookup" } },
  { key: "featured", label: "Featured", type: "boolean" },
  { key: "archived", label: "Archived", type: "boolean" },
  { key: "tags", type: "string" },
  { key: "notes", label: "Notes", type: "string" }
]);

// While the person edited, the server changed each of these fields.
const CONFLICTS = Object.freeze([
  { key: "supplierId", value: "7" },
  { key: "ownerId", value: "9" },
  { key: "featured", value: true },
  { key: "archived", value: false },
  { key: "tags", value: ["rare", "signed"] },
  { key: "notes", value: null }
]);

function conflictItemsOf(t, lookupProps = {}) {
  const screen = {
    mode: "edit",
    saveLabel: "",
    cancelTo: "/books",
    formState: {},
    formRuntime: { formFields: FORM_FIELDS, showFormSkeleton: false },
    addEdit: {
      conflicts: CONFLICTS,
      loadError: "",
      isSaving: false,
      submit() {},
      acceptServerValue() {},
      keepOwnValue() {}
    },
    resolveFieldErrors: () => [],
    resolveCancelTo: (target) => target
  };
  const { all } = mountNodes(t, { render: () => h(CrudAddEditScreen, { screen, ...lookupProps }) }, (app) =>
    stubComponents(app, { VForm: "form", VRow: "div", VSkeletonLoader: "div", VBtn: "button", VIcon: "i" }));
  return all().find((item) => item.type === "output").props.items;
}

test("the form names a changed lookup by its option's label, a yes/no field in words, and a list by its entries", (t) => {
  // Only the supplier's options hold its new value; the owner's do not.
  const options = { supplierId: [{ value: "3", label: "Acme" }, { value: "7", label: "Bright Hives" }], ownerId: [] };
  const items = conflictItemsOf(t, { resolveLookupItems: (fieldKey) => options[fieldKey] });

  assert.deepEqual(items, [
    { key: "supplierId", label: "Supplier", value: "Bright Hives" },
    // An id whose option is not loaded: the notice says the field changed, not the bare id.
    { key: "ownerId", label: "Owner", value: null },
    { key: "featured", label: "Featured", value: "Yes" },
    { key: "archived", label: "Archived", value: "No" },
    // A field without a label is named by its key.
    { key: "tags", label: "tags", value: "rare, signed" },
    { key: "notes", label: "Notes", value: "" }
  ]);
});

test("a form without lookup options names no lookup's new value", (t) => {
  const items = conflictItemsOf(t);

  assert.deepEqual(items.slice(0, 2), [
    { key: "supplierId", label: "Supplier", value: null },
    { key: "ownerId", label: "Owner", value: null }
  ]);
});
