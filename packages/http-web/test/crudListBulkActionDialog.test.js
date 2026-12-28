import assert from "node:assert/strict";
import test from "node:test";
import { h, nextTick } from "vue";
import { importComponent, mountNodes, stubComponents, textOf } from "./support/componentHarness.js";
import { useCrudListBulkActions } from "../src/client/composables/useCrudListBulkActions.js";

// The window size comes from the stand-in, an expanded window: the actions are buttons in the bar.
const CrudListBulkActionSurface = await importComponent("CrudListBulkActionSurface.vue", {
  moduleStubs: {
    "@jskit-ai/shell-web/client/composables/useShellWindowSizeClass":
      'import { computed } from "vue"; export function useShellWindowSizeClass() { return { isCompact: computed(() => false) }; }'
  }
});

// Two selected records and a Remove action the person confirms first.
function mountSurface(t) {
  const removed = [];
  const runtime = useCrudListBulkActions([
    {
      key: "remove",
      label: "Remove",
      confirmLabel: "Remove all",
      color: "error",
      run(context) {
        removed.push(context.selectedIds);
      }
    }
  ], { resolveRecordId: (record) => record.id });
  runtime.setRecordSelected({ id: "10" }, 0, true);
  runtime.setRecordSelected({ id: "11" }, 1, true);
  const mounted = mountNodes(t, { render: () => h(CrudListBulkActionSurface, { runtime }) }, (app) => stubComponents(app, {
    VBtn: "button",
    VDialog: "dialog",
    VCard: "div",
    VCardTitle: "h2",
    VCardText: "div",
    VCardActions: "div",
    VSpacer: "span"
  }));
  const dialog = () => mounted.all().find((item) => item.type === "dialog");
  const button = (label) => mounted.byText("button", label)[0];
  return { ...mounted, runtime, removed, dialog, button };
}

test("an action with confirmLabel opens a dialog headed by its label, and runs only from its confirm button", async (t) => {
  const { runtime, removed, dialog, button } = mountSurface(t);
  assert.equal(dialog().props.modelValue, false);
  assert.equal(dialog().children.filter((item) => item.type !== "comment").length, 0, "A closed dialog shows nothing.");

  await button("Remove").props.onClick();
  await nextTick();
  assert.deepEqual(removed, []);
  assert.equal(dialog().props.modelValue, true);
  assert.equal(dialog().props.role, "alertdialog");
  const headline = dialog().children.flatMap((card) => card.children).find((item) => item.type === "h2");
  assert.equal(textOf(headline), "Remove");
  assert.equal(dialog().props["aria-labelledby"], headline.props.id);
  const description = dialog().children.flatMap((card) => card.children).find((item) => item.type === "div" && item.children.some((child) => child.type === "p"));
  assert.equal(textOf(description), "This applies to the 2 selected records.");
  assert.equal(dialog().props["aria-describedby"], description.children[0].props.id);

  await button("Remove all").props.onClick();
  await nextTick();
  assert.deepEqual(removed, [["10", "11"]]);
  assert.equal(runtime.pendingConfirmation.value, null);
  assert.equal(dialog().props.modelValue, false);
});

test("Cancel, and closing the dialog any other way, put the action away without running it", async (t) => {
  const { runtime, removed, dialog, button } = mountSurface(t);

  await button("Remove").props.onClick();
  await nextTick();
  button("Cancel").props.onClick();
  await nextTick();
  assert.equal(runtime.pendingConfirmation.value, null);
  assert.equal(dialog().props.modelValue, false);

  await button("Remove").props.onClick();
  await nextTick();
  // Escape or a click outside closes it.
  dialog().props["onUpdate:modelValue"](false);
  await nextTick();
  assert.equal(runtime.pendingConfirmation.value, null);
  assert.equal(dialog().props.modelValue, false);
  assert.deepEqual(removed, []);
});
