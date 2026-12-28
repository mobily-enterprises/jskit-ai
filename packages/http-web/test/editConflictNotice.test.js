import assert from "node:assert/strict";
import test from "node:test";
import { h } from "vue";
import { importComponent, mountNodes, stubComponents, textOf } from "./support/componentHarness.js";

const EditConflictNotice = await importComponent("EditConflictNotice.vue");

// 200 characters of words: the notice shows the first 160, less the space it was cut at, then an ellipsis.
const LONG_PROMPT = "word ".repeat(40);

function mountNotice(t, items) {
  const events = [];
  const mounted = mountNodes(t, {
    render: () => h(EditConflictNotice, {
      items,
      onAccept: (key) => events.push(["accept", key]),
      onKeep: (key) => events.push(["keep", key])
    })
  }, (app) => stubComponents(app, { VAlert: "div", VBtn: "button", VSpacer: "span" }));
  return { ...mounted, events };
}

test("the conflict notice says a cleared value, a change it cannot name, and the start of a long value", (t) => {
  const { all, byText, events } = mountNotice(t, [
    { key: "notes", label: "Notes", value: "" },
    { key: "supplierId", label: "Supplier", value: null },
    { key: "prompt", label: "Prompt", value: LONG_PROMPT },
    { key: "title", label: "Title", value: "Kindred" }
  ]);

  const region = all().find((item) => item.props.role === "status");
  assert.equal(region.props["aria-live"], "polite");
  // One line per field: the alert's text before its two buttons.
  const lines = all().filter((item) => item.props.role === "none").map((alert) => textOf(alert.children[0].children[0]));
  assert.deepEqual(lines, [
    "Notes was cleared while you were editing.",
    "Supplier changed while you were editing.",
    `Prompt changed to “${"word ".repeat(31)}word…” while you were editing.`,
    "Title changed to “Kindred” while you were editing."
  ]);

  // Each line's choices name its field and answer its key.
  byText("button", "Use the new Supplier")[0].props.onClick();
  byText("button", "Keep your Prompt")[0].props.onClick();
  byText("button", "Use the new Notes")[0].props.onClick();
  assert.deepEqual(events, [["accept", "supplierId"], ["keep", "prompt"], ["accept", "notes"]]);
});
