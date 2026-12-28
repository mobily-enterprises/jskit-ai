import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { computed, h, nextTick, ref } from "vue";
import {
  SHELL_PAGE_ACTIONS_REGISTRY_KEY,
  createShellPageActionsRegistry,
  resolveFoldedPageActions
} from "../src/client/support/pageActions.js";
import { importSfcs } from "./support/importSfc.js";
import { mountWithStubs } from "./support/mountComposable.js";

function action(label, { primary = false, close = false, overflow = false } = {}) {
  return { id: label, state: computed(() => ({ label, primary, close, overflow })), attrs: {}, activate() {}, anchor: null };
}

function menuLabels(registry) {
  return registry.menuEntries.value.map((entry) => entry.state.value.label);
}

test("a compact top app bar keeps only the primary action, and wider bars every action", () => {
  const isCompact = ref(true);
  const registry = createShellPageActionsRegistry({ isCompact });
  const releases = ["Edit", "Share"].map((label) => registry.register(action(label)).release);
  assert.deepEqual(menuLabels(registry), ["Edit", "Share"], "a compact bar keeps its place for the account avatar");
  assert.equal(registry.hasPrimary.value, false);

  const save = registry.register(action("Save", { primary: true }));
  assert.deepEqual(menuLabels(registry), ["Edit", "Share"], "the primary action takes the place");
  assert.equal(registry.hasPrimary.value, true);

  isCompact.value = false;
  assert.deepEqual(menuLabels(registry), [], "wider windows show every action");
  assert.equal(registry.hasPrimary.value, true);

  save.release();
  releases.forEach((release) => release());
  assert.deepEqual(menuLabels(registry), []);
  assert.equal(registry.hasPrimary.value, false);
});

test("overflow actions go to the menu at every width, in bar order, and an overflow primary action takes no place", () => {
  const isCompact = ref(false);
  const registry = createShellPageActionsRegistry({ isCompact });
  const edit = action("Edit");
  const duplicate = action("Duplicate", { overflow: true });
  registry.register(edit);
  registry.register(duplicate);
  registry.register(action("Delete"));
  assert.deepEqual(menuLabels(registry), ["Duplicate"]);
  assert.equal(registry.inMenu(duplicate), true);
  assert.equal(registry.inMenu(edit), false);

  registry.register(action("Publish", { primary: true, overflow: true }));
  assert.equal(registry.hasPrimary.value, false);
  isCompact.value = true;
  assert.deepEqual(menuLabels(registry), ["Edit", "Duplicate", "Delete", "Publish"]);
});

test("a wider bar folds its last actions that don't fit into the menu, in bar order, and never the primary one", () => {
  const isCompact = ref(false);
  const registry = createShellPageActionsRegistry({ isCompact });
  const [edit, share, duplicate, save, archive] = [
    action("Edit"),
    action("Share"),
    action("Duplicate", { overflow: true }),
    action("Save", { primary: true }),
    action("Archive")
  ];
  [edit, share, duplicate, save, archive].forEach((entry) => registry.register(entry));
  assert.deepEqual(registry.foldable.value.map((entry) => entry.state.value.label), ["Edit", "Share", "Archive"]);

  registry.fold(1);
  assert.deepEqual(menuLabels(registry), ["Duplicate", "Archive"]);
  assert.equal(registry.inMenu(archive), true);
  assert.equal(registry.inMenu(share), false);
  registry.fold(2);
  assert.deepEqual(menuLabels(registry), ["Share", "Duplicate", "Archive"], "the menu keeps bar order");
  registry.fold(5);
  assert.deepEqual(menuLabels(registry), ["Edit", "Share", "Duplicate", "Archive"], "the primary action stays in the bar");
  assert.equal(registry.inMenu(save), false);

  registry.fold(0);
  isCompact.value = true;
  assert.deepEqual(menuLabels(registry), ["Edit", "Share", "Duplicate", "Archive"], "a compact bar keeps its own rule");
});

test("a page's way out (`close`), such as an app's Close beside its register, never folds, at any width", () => {
  const isCompact = ref(false);
  const registry = createShellPageActionsRegistry({ isCompact });
  const [close, edit, submit] = [
    action("Close new Document", { close: true }),
    action("Edit"),
    action("Submit Record", { primary: true })
  ];
  [close, edit, submit].forEach((entry) => registry.register(entry));
  assert.deepEqual(registry.foldable.value.map((entry) => entry.state.value.label), ["Edit"],
    "the bar's fold counts Close with the primary action, as room it keeps");

  registry.fold(3);
  assert.deepEqual(menuLabels(registry), ["Edit"], "a bar with too little room folds every other action");
  assert.equal(registry.inMenu(close), false);
  assert.equal(registry.inMenu(submit), false);

  registry.fold(0);
  isCompact.value = true;
  assert.deepEqual(menuLabels(registry), ["Edit"], "a compact bar keeps it beside the primary action");
  assert.equal(registry.inMenu(close), false);
  assert.equal(registry.hasPrimary.value, true);
});

test("a wider bar folds as few of its last actions as leave the rest and the overflow button beside the whole title", () => {
  // 400px beside the title for four 100px actions; the overflow button is 48px.
  const bar = { room: 400, fixed: 0, actions: [100, 100, 100, 100], menuButton: 48, menuShown: false };
  assert.equal(resolveFoldedPageActions(bar), 0, "four actions that fit to the pixel, with no menu");
  assert.equal(resolveFoldedPageActions({ ...bar, room: 399 }), 1, "one pixel short: the last action and the button");
  assert.equal(resolveFoldedPageActions({ ...bar, room: 348 }), 1, "three actions and the button, to the pixel");
  assert.equal(resolveFoldedPageActions({ ...bar, room: 347 }), 2);
  assert.equal(resolveFoldedPageActions({ ...bar, menuShown: true }), 1, "the menu's own actions need the button too");
  assert.equal(resolveFoldedPageActions({ ...bar, room: 400, fixed: 120 }), 2, "the primary action takes its width first");
  assert.equal(resolveFoldedPageActions({ ...bar, room: 20 }), 4, "too little room: every one folds");
  assert.equal(resolveFoldedPageActions({ ...bar, room: -50 }), 4, "a title wider than the bar");
  assert.equal(resolveFoldedPageActions({ ...bar, actions: [] }), 0);
});

test("ShellPageAction, ShellPageActionsTarget and ShellPrimaryAction compile without template errors", async () => {
  for (const file of ["ShellPageAction.vue", "ShellPageActionsTarget.vue", "ShellPrimaryAction.vue"]) {
    const componentPath = new URL(`../src/client/components/${file}`, import.meta.url);
    const { descriptor, errors } = parse(await readFile(componentPath, "utf8"), { filename: componentPath.pathname });
    assert.deepEqual(errors, [], file);
    const script = compileScript(descriptor, { id: file });
    const compiled = compileTemplate({
      id: file,
      filename: componentPath.pathname,
      source: descriptor.template.content,
      compilerOptions: { bindingMetadata: script.bindings }
    });
    assert.deepEqual(compiled.errors, [], file);
  }
});

// The window size class the components read, set by each test; the fold measures a drawn bar, so it does nothing here.
const sizeClassStubUrl = `data:text/javascript,${encodeURIComponent(
  "import { computed, ref } from \"vue\";" +
  "export const windowSizeClass = ref(\"compact\");" +
  "export function useShellWindowSizeClass() { return {" +
  " isCompact: computed(() => windowSizeClass.value === \"compact\")," +
  " isMedium: computed(() => windowSizeClass.value === \"medium\") }; }"
)}`;
const foldStubUrl = `data:text/javascript,${encodeURIComponent("export function useShellPageActionsFold() {}")}`;
const pendingStubUrl = `data:text/javascript,${encodeURIComponent("export const vPending = {};")}`;
// ShellPrimaryAction's wide form: the bar's actions and an action, drawn as nodes that keep their props.
const nestedStubUrl = (name) => `data:text/javascript,${encodeURIComponent(
  "import { h } from \"vue\";" +
  `export default { name: "${name}", inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h("${name}", attrs, slots.default?.()) };`
)}`;
const componentUrl = (file) => new URL(`../src/client/components/${file}`, import.meta.url).href;
const [ShellPageAction, ShellPageActionsTarget, ShellPrimaryAction] = await importSfcs(
  ["ShellPageAction.vue", "ShellPageActionsTarget.vue", "ShellPrimaryAction.vue"].map(componentUrl),
  (specifier) => ({
    "../composables/useShellWindowSizeClass.js": sizeClassStubUrl,
    "../composables/useShellPageActionsFold.js": foldStubUrl,
    "../directives/vPending.js": pendingStubUrl,
    "./ShellPageActions.vue": nestedStubUrl("ShellPageActions"),
    "./ShellPageAction.vue": nestedStubUrl("ShellPageActionStub")
  })[specifier] || null
);
const { windowSizeClass } = await import(sizeClassStubUrl);

// Mounts the components with Vuetify's as stubs that keep their props; an activator slot gets the props Vuetify's
// tooltip and menu give theirs. Lists every node it draws.
function mountActions(render, registry) {
  return mountWithStubs(render, {
    stubs: ["VBtn", "VTooltip", "VMenu", "VList", "VListItem", "VSheet", "VFab"],
    activatorProps: {
      VTooltip: { "aria-describedby": "tooltip-1" },
      VMenu: { "aria-haspopup": "menu", "aria-expanded": "false" }
    },
    provide: registry ? [[SHELL_PAGE_ACTIONS_REGISTRY_KEY, registry]] : []
  });
}

const forwarded = { type: "submit", form: "contact-form", "data-testid": "contact-save", "aria-keyshortcuts": "Control+S" };
function assertForwarded(props, where) {
  for (const [name, value] of Object.entries(forwarded)) {
    assert.equal(props[name], value, `${where}: ${name}`);
  }
}

test("ShellPageAction puts its attributes on the button, as an icon button with a tooltip or a labelled button", () => {
  windowSizeClass.value = "compact";
  const iconOnly = mountActions(() => h(ShellPageAction, { label: "Save", icon: "$save", ...forwarded }));
  const [iconButton] = iconOnly.ofType("VBtn");
  assertForwarded(iconButton.props, "compact icon button");
  assert.equal(iconButton.props["aria-describedby"], "tooltip-1", "the tooltip's activator props reach the button too");
  assert.equal(iconButton.props["aria-label"], "Save");
  assert.equal(iconButton.props.icon, "$save");
  const slot = iconOnly.all().find((item) => item.props.class === "shell-page-action-slot");
  assert.equal(slot.props["data-testid"], undefined, "the action's place in the bar takes none of them");
  iconOnly.app.unmount();

  windowSizeClass.value = "expanded";
  const labelled = mountActions(() => h(ShellPageAction, { label: "Save", icon: "$save", color: "error", ...forwarded }));
  const [button] = labelled.ofType("VBtn");
  assertForwarded(button.props, "labelled button");
  assert.deepEqual([button.props.variant, button.props.color, button.props["prepend-icon"]], ["text", "error", "$save"]);
  assert.equal(labelled.all().find((item) => item.type === "text" && item.text.trim())?.text.trim(), "Save");
  assert.equal(labelled.ofType("VTooltip").length, 0);
  labelled.app.unmount();
});

test("an action in the bar's overflow menu is a menu item of the target with the action's attributes", async () => {
  windowSizeClass.value = "compact";
  const registry = createShellPageActionsRegistry({ isCompact: ref(true) });
  const { app, ofType } = mountActions(() => [
    h(ShellPageActionsTarget),
    h(ShellPageAction, { label: "Share", icon: "$share", ...forwarded })
  ], registry);
  // The action registers as it mounts, after the target drew; the target draws its menu on its next render.
  await nextTick();
  assert.deepEqual(menuLabels(registry), ["Share"], "the action registers with the bar");
  assert.equal(ofType("VBtn").filter((item) => item.props["data-testid"] === "contact-save").length, 0,
    "it draws no button of its own in the bar");

  const [overflow] = ofType("VBtn");
  assert.deepEqual([overflow.props["aria-label"], overflow.props["aria-haspopup"]], ["More actions", "menu"]);
  const [list] = ofType("VList");
  assert.equal(list.props.role, "menu");
  const [item] = ofType("VListItem");
  assertForwarded(item.props, "menu item");
  assert.deepEqual([item.props.role, item.props.title, item.props.prependIcon], ["menuitem", "Share", "$share"]);

  app.unmount();
  assert.deepEqual(menuLabels(registry), [], "and leaves it when it goes");
});

test("ShellPrimaryAction is an extended floating action button on compact and medium windows, else the bar's primary action", () => {
  const props = { label: "New contact", to: "/contacts/new", "data-testid": "contact-new" };
  for (const sizeClass of ["compact", "medium"]) {
    windowSizeClass.value = sizeClass;
    const { app, ofType } = mountActions(() => h(ShellPrimaryAction, props));
    const [fab] = ofType("VFab");
    assert.deepEqual(
      [fab.props["data-testid"], fab.props.app, fab.props.extended, fab.props.text, fab.props.to, fab.props["prepend-icon"]],
      // A boolean attribute reaches a stub as "", which Vuetify's own boolean props read as true.
      ["contact-new", "", "", "New contact", "/contacts/new", "$add"],
      sizeClass
    );
    assert.equal(ofType("ShellPageActions").length, 0, sizeClass);
    app.unmount();
  }

  windowSizeClass.value = "expanded";
  const { app, ofType } = mountActions(() => h(ShellPrimaryAction, props));
  assert.equal(ofType("VFab").length, 0);
  assert.equal(ofType("ShellPageActions").length, 1);
  const [action] = ofType("ShellPageActionStub");
  assert.deepEqual(
    [action.props["data-testid"], action.props.primary, action.props.label, action.props.to],
    ["contact-new", "", "New contact", "/contacts/new"]
  );
  app.unmount();
});
