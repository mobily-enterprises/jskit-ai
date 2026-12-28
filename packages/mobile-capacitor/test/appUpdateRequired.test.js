import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent, h, nextTick, ref } from "vue";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The "please update" screen as the app renders it, without a browser, driven as the person drives it: Update opens
// the store with the app's own store ids, says "Opening the store…" while it opens, and says so when the store didn't
// open. Vuetify's components are stand-ins that show what the screen gives them, drawn by a renderer that keeps
// elements as plain objects so the button can be pressed.
const VIEW = new URL("../src/client/components/AppUpdateRequired.vue", import.meta.url);
const STUBS = Object.freeze({
  "vuetify/components": "export const { VAlert, VBtn, VDialog, VIcon } = globalThis.__appUpdateRequiredTest;",
  "@jskit-ai/shell-web/client/directives/vPending": "export const vPending = {};"
});

globalThis.__appUpdateRequiredTest = {
  VAlert: defineComponent({
    props: { type: { type: String, default: "" }, text: { type: String, default: "" } },
    setup: (props) => () => h("alert", { "data-type": props.type }, props.text)
  }),
  VBtn: defineComponent({ inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h("button", { onClick: attrs.onClick }, slots.default?.()) }),
  VDialog: defineComponent({
    props: { modelValue: { type: Boolean, default: false } },
    setup: (props, { slots }) => () => (props.modelValue ? h("dialog", slots.default?.()) : null)
  }),
  VIcon: defineComponent({ setup: () => () => h("icon") })
};

const node = (type, text = "") => Object.defineProperty({ type, text, props: {}, children: [] }, "parent", { value: null, writable: true });
const renderer = createRenderer({
  createElement: node,
  createText: (text) => node("#text", text),
  createComment: () => node("#comment"),
  setText: (item, text) => { item.text = text; },
  setElementText: (item, text) => { item.children = text ? [Object.assign(node("#text", text), { parent: item })] : []; },
  patchProp: (item, key, _previous, value) => { item.props[key] = value; },
  parentNode: (item) => item.parent,
  nextSibling: (item) => item.parent?.children[item.parent.children.indexOf(item) + 1] ?? null,
  insert(item, parent, anchor) {
    if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1);
    item.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(item); else parent.children.splice(index, 0, item);
  },
  remove(item) {
    if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1);
    item.parent = null;
  }
});
const textOf = (item) => (item.type === "#text" ? item.text : item.children.map(textOf).join(" "));
const find = (item, type) => (item.type === type ? item : item.children.map((child) => find(child, type)).find(Boolean) ?? null);
const clean = (text) => text.replace(/\s+/gu, " ").trim();

/** The screen over a store that opens when the test says: `opened.resolve()` or `opened.reject()` for the latest call. */
async function screen() {
  const AppUpdateRequired = await importComponent(VIEW, STUBS);
  const calls = [];
  let settle = null;
  const mobile = {
    updateRequired: ref(true),
    config: { ios: { appStoreId: "1234567890" }, android: { packageName: "com.example.app" } },
    appShell: {
      openStore: (ids) => new Promise((resolve, reject) => {
        calls.push(ids);
        settle = { resolve, reject };
      })
    }
  };
  const root = node("#root");
  renderer.createApp({ render: () => h(AppUpdateRequired, { mobile }) }).mount(root);
  return {
    calls,
    opened: { resolve: () => settle.resolve(), reject: () => settle.reject(new Error("No store app.")) },
    text: () => clean(textOf(root)),
    button: () => clean(textOf(find(root, "button"))),
    alert: () => find(root, "alert"),
    press: () => find(root, "button").props.onClick(),
    // The store's answer reaches the screen: openStore's await and finally, then Vue's next render.
    settle: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await nextTick();
    }
  };
}

test("the screen says the app needs updating and offers Update, with no error", async () => {
  const view = await screen();
  assert.equal(view.text(), "Update to keep going This version of the app is no longer supported. Get the latest version from the store to carry on. Update");
  assert.equal(view.alert(), null);
});

test("Update opens the store with the app's own ids, saying so while it opens", async () => {
  const view = await screen();
  view.press();
  await nextTick();
  assert.deepEqual(view.calls, [{ appStoreId: "1234567890", packageName: "com.example.app" }]);
  assert.equal(view.button(), "Opening the store…");
  view.opened.resolve();
  await view.settle();
  assert.equal(view.button(), "Update");
  assert.equal(view.alert(), null);
});

test("a store that didn't open says so, and pressing Update again clears it while it tries", async () => {
  const view = await screen();
  view.press();
  view.opened.reject();
  await view.settle();
  assert.equal(view.button(), "Update");
  assert.equal(view.alert().props["data-type"], "error");
  assert.equal(clean(textOf(view.alert())), "The store didn't open. Open it yourself and update the app.");
  view.press();
  await nextTick();
  assert.equal(view.alert(), null, "a new try clears the last failure");
  assert.equal(view.button(), "Opening the store…");
  assert.equal(view.calls.length, 2);
});
