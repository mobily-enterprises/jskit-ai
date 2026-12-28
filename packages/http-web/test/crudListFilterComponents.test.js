import assert from "node:assert/strict";
import test from "node:test";
import { h, nextTick } from "vue";
import { importComponent, mountNodes, stubComponents, textOf } from "./support/componentHarness.js";
import { FILTER_TYPING_DELAY_MS } from "../src/client/composables/support/filterTypingSupport.js";
import { useCrudListFilters } from "../src/client/composables/useCrudListFilters.js";

// Each filter component over a real filter runtime. A component's own children are stand-ins showing what they
// receive, so each test reads one component; the window is compact unless a test widens it.
const SHOWS_PROPS = 'import { h } from "vue"; export default { props: { filters: null, runtime: null, title: null, stacked: Boolean }, ' +
  'setup: (props) => () => h("output", { filters: props.filters, runtime: props.runtime, title: props.title, stacked: props.stacked }) };';
const WINDOW_SIZE_CLASS = "@jskit-ai/shell-web/client/composables/useShellWindowSizeClass";
const CrudListFilterSurface = await importComponent("CrudListFilterSurface.vue", {
  vueStubs: { "CrudListFilterSheet.vue": SHOWS_PROPS },
  moduleStubs: {
    [WINDOW_SIZE_CLASS]: 'import { computed, ref } from "vue"; export const compact = ref(true); ' +
      "export function useShellWindowSizeClass() { return { isCompact: computed(() => compact.value) }; }"
  }
});
const CrudListFilterSheet = await importComponent("CrudListFilterSheet.vue", { vueStubs: { "CrudListFilterControls.vue": SHOWS_PROPS } });
const CrudListFilterControls = await importComponent("CrudListFilterControls.vue");
const { compact } = await import(WINDOW_SIZE_CLASS);

const VUETIFY_TAGS = Object.freeze({
  VBtn: "button",
  VChip: "chip",
  VBottomSheet: "bottom-sheet",
  VDialog: "dialog",
  VCard: "div",
  VCardTitle: "div",
  VCardText: "div",
  VCardActions: "div",
  VSpacer: "span",
  VSwitch: "switch",
  VSelect: "select",
  VCombobox: "combobox",
  VTextField: "input"
});

function filterRuntime() {
  return useCrudListFilters({
    onlyStaff: { type: "flag", label: "Staff" },
    status: {
      type: "enumMany",
      label: "Status",
      options: [{ value: "active", label: "Active" }, { value: "archived", label: "Archived" }]
    },
    supplierId: { type: "recordId", label: "Supplier" },
    weight: { type: "numberRange", label: "Weight" }
  });
}

function mount(t, component, props) {
  return mountNodes(t, { render: () => h(component, props) }, (app) => stubComponents(app, VUETIFY_TAGS));
}

test("the filter chip row shows each on/off filter as a pressed chip and each other active filter as a chip that clears it", async (t) => {
  t.after(() => { compact.value = true; });
  const runtime = filterRuntime();
  runtime.values.status = ["active", "archived"];
  runtime.values.supplierId = "42";
  const { all, byText } = mount(t, CrudListFilterSurface, { filters: runtime.filters, runtime });
  const chips = () => all().filter((item) => item.type === "chip");

  // The Filters chip, with the count of active filters, then the flag chip, then a chip for each other value.
  assert.deepEqual(chips().map(textOf), ["Filters 3", "Staff", "Status: Active", "Status: Archived", "Supplier: 42"]);
  assert.equal(byText("chip", "Staff")[0].props["aria-pressed"], "false");
  // Each value chip is closable (a bare attribute, which Vuetify's chip reads as true) and names its close button.
  assert.deepEqual(chips().slice(2).map((chip) => [chip.props.closable, chip.props.closeLabel]), Array(3).fill(["", "Clear"]));

  byText("chip", "Staff")[0].props.onClick();
  await nextTick();
  assert.equal(runtime.values.onlyStaff, true);
  assert.equal(byText("chip", "Staff")[0].props["aria-pressed"], "true");

  byText("chip", "Status: Active")[0].props["onClick:close"]();
  await nextTick();
  assert.deepEqual(runtime.values.status, ["archived"]);
  assert.deepEqual(chips().map(textOf), ["Filters 3", "Staff", "Status: Archived", "Supplier: 42"]);

  byText("button", "Clear all")[0].props.onClick();
  await nextTick();
  assert.equal(runtime.hasActiveFilters.value, false);
  assert.deepEqual(chips().map(textOf), ["Filters", "Staff"]);
  assert.deepEqual(byText("button", "Clear all"), [], "With nothing to clear, Clear all goes.");
});

test("the Filters chip opens every control in a bottom sheet on a compact window and a dialog on a wider one", async (t) => {
  t.after(() => { compact.value = true; });
  const runtime = filterRuntime();
  const { all, byText } = mount(t, CrudListFilterSurface, { filters: runtime.filters, runtime });
  const sheet = () => all().find((item) => item.type === "bottom-sheet");
  const dialog = () => all().find((item) => item.type === "dialog");

  assert.equal(dialog(), undefined);
  assert.equal(sheet().props.modelValue, false);
  byText("chip", "Filters")[0].props.onClick();
  await nextTick();
  assert.equal(sheet().props.modelValue, true);
  const content = all().find((item) => item.type === "output");
  assert.equal(content.props.title, "Filters");
  assert.equal(content.props.runtime, runtime);
  assert.deepEqual(content.props.filters.map((filter) => filter.key), ["onlyStaff", "status", "supplierId", "weight"]);
  // The sheet's Apply (its close) closes it, as does closing the sheet itself.
  content.props.onClose();
  await nextTick();
  assert.equal(sheet().props.modelValue, false);
  byText("chip", "Filters")[0].props.onClick();
  await nextTick();
  sheet().props["onUpdate:modelValue"](false);
  await nextTick();
  assert.equal(sheet().props.modelValue, false);

  compact.value = false;
  await nextTick();
  assert.equal(sheet(), undefined);
  assert.equal(dialog().props.modelValue, false);
  assert.equal(dialog().props.maxWidth, "560");
});

test("the filter sheet's Clear all clears every filter and its Apply closes it, over its stacked controls", async (t) => {
  const runtime = filterRuntime();
  runtime.values.onlyStaff = true;
  runtime.values.status = ["active"];
  const closes = [];
  const filters = Object.values(runtime.filters);
  const { all, byText } = mount(t, CrudListFilterSheet, { filters, runtime, title: "Filters", onClose: () => closes.push(true) });

  assert.equal(textOf(all().find((item) => item.type === "h2")), "Filters");
  const controls = all().find((item) => item.type === "output");
  assert.equal(controls.props.runtime, runtime);
  assert.equal(controls.props.filters, filters);
  assert.equal(controls.props.stacked, true);

  byText("button", "Clear all")[0].props.onClick();
  assert.equal(runtime.values.onlyStaff, false);
  assert.deepEqual(runtime.values.status, []);
  assert.equal(runtime.hasActiveFilters.value, false);
  assert.deepEqual(closes, [], "Clearing keeps the sheet open.");

  byText("button", "Apply")[0].props.onClick();
  assert.deepEqual(closes, [true]);
});

test("a typed id or range bound reaches the filter once the person pauses or presses Enter, not with every key", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = filterRuntime();
  const { all } = mount(t, CrudListFilterControls, { filters: Object.values(runtime.filters), runtime });
  const field = (label) => all().find((item) => item.type === "input" && item.props.label === label);

  field("Supplier").props["onUpdate:modelValue"]("4");
  field("Supplier").props["onUpdate:modelValue"]("42");
  await nextTick();
  // The field shows what was typed while the filter keeps its value.
  assert.equal(field("Supplier").props.modelValue, "42");
  t.mock.timers.tick(FILTER_TYPING_DELAY_MS - 1);
  assert.equal(runtime.values.supplierId, "");
  t.mock.timers.tick(1);
  assert.equal(runtime.values.supplierId, "42");

  const minimum = all().find((item) => item.type === "input" && item.props.type === "number");
  assert.equal(minimum.props.label, "Weight min");
  minimum.props["onUpdate:modelValue"]("5");
  assert.equal(runtime.values.weight.min, "");
  minimum.props.onKeydown({ key: "Enter" });
  assert.equal(runtime.values.weight.min, "5");

  // Leaving the field sends what it holds at once.
  field("Supplier").props["onUpdate:modelValue"]("7");
  field("Supplier").props.onBlur();
  assert.equal(runtime.values.supplierId, "7");
});
